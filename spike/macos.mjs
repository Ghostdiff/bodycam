// Step 1 spike: what can we see of an agent's actions on macOS, without root?
// Runs each action the way an agent does (`bash -c` / `zsh -c`) with every layer on,
// then prints which layer saw what.
import { execFile, execFileSync, spawn } from "node:child_process";
import { watch } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// The Ghostdiff watcher (ghostdiff/packages/core/dist/preload.js).
const PRELOAD = process.env.GHOSTDIFF_PRELOAD ?? "../ghostdiff/packages/core/dist/preload.js";
const work = await fs.mkdtemp(path.join(os.tmpdir(), "bodycam-spike-"));
const proj = path.join(work, "project");
const outside = path.join(os.homedir(), ".bodycam-spike-outside");
const dirs = Object.fromEntries(
  ["shims", "zdot", "py", "nodeout", "logs"].map((d) => [d, path.join(work, d)]),
);
for (const d of [proj, ...Object.values(dirs)]) await fs.mkdir(d, { recursive: true });
const shellLog = path.join(dirs.logs, "shell.log");
const shimLog = path.join(dirs.logs, "shim.log");
const pyLog = path.join(dirs.logs, "py.log");

// ── Layer: shell traps ────────────────────────────────────────────
await fs.writeFile(
  path.join(dirs.logs, "bashenv.sh"),
  `shopt -s extdebug
__bc() { printf 'bash\\t%s\\n' "$BASH_COMMAND" >> "${shellLog}"; case "$BASH_COMMAND" in *"terraform destroy"*) echo "bodycam: blocked" >&2; return 1;; esac; return 0; }
trap '__bc' DEBUG
`,
);
await fs.writeFile(
  path.join(dirs.zdot, ".zshenv"),
  `[[ -f "$HOME/.zshenv" ]] && source "$HOME/.zshenv"
setopt DEBUG_BEFORE_CMD
TRAPDEBUG() { print -r -- "zsh	$ZSH_DEBUG_CMD" >> "${shellLog}"; if [[ "$ZSH_DEBUG_CMD" == *"terraform destroy"* ]]; then print -u2 "bodycam: blocked"; setopt ERR_EXIT; return 1; fi; return 0 }
`,
);

// ── Layer: PATH shims ─────────────────────────────────────────────
for (const prog of ["rm", "terraform", "curl", "cat"]) {
  await fs.writeFile(
    path.join(dirs.shims, prog),
    `#!/bin/sh
echo "${prog} $*" >> "${shimLog}"
case "${prog} $*" in "terraform destroy"*) echo "bodycam: blocked" >&2; exit 1;; esac
real=$(PATH="$(echo "$PATH" | tr ':' '\\n' | grep -v "${dirs.shims}" | paste -sd: -)" command -v ${prog})
[ -n "$real" ] && exec "$real" "$@"
exit 0
`,
    { mode: 0o755 },
  );
}

// ── Layer: Python audit hook ──────────────────────────────────────
await fs.writeFile(
  path.join(dirs.py, "sitecustomize.py"),
  `import sys, os
_LOG = os.environ.get("BODYCAM_PYLOG")
_busy = [False]
def _hook(event, args):
    if _busy[0] or not _LOG: return
    if event not in ("open", "socket.connect", "socket.getaddrinfo", "subprocess.Popen", "os.remove", "os.system", "os.exec"): return
    _busy[0] = True
    try:
        if event == "open" and not isinstance(args[0], str): return
        fd = os.open(_LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        os.write(fd, (event + "\\t" + repr(args[:2])[:200] + "\\n").encode())
        os.close(fd)
    finally:
        _busy[0] = False
sys.addaudithook(_hook)
`,
);

// ── Layer: proxy (network for proxy-aware programs) ───────────────
const proxyHosts = [];
const proxy = net.createServer((sock) => {
  sock.once("data", (buf) => {
    const line = buf.toString().split("\r\n")[0] ?? "";
    const m = line.match(/^CONNECT ([^ ]+)/) ?? line.match(/^\w+ https?:\/\/([^/ ]+)/);
    if (m?.[1]) proxyHosts.push(m[1]);
    if (line.startsWith("CONNECT") && m?.[1]) {
      const [host, port] = m[1].split(":");
      const up = net.connect(Number(port) || 443, host, () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.pipe(sock);
        sock.pipe(up);
      });
      up.on("error", () => sock.destroy());
    } else sock.destroy();
  });
  sock.on("error", () => {});
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

// ── Layer: file watching (FSEvents) ───────────────────────────────
const fsSeen = [];
const w1 = watch(proj, { recursive: true }, (ev, f) => fsSeen.push(`${ev} ${f}`));
const w2 = watch(os.homedir(), {}, (ev, f) => {
  if (f?.startsWith(".bodycam-spike")) fsSeen.push(`${ev} ~/${f}`);
});

// ── Layer: process polling ────────────────────────────────────────
const psSeen = new Set();
let polling = true;
let polls = 0;
(async () => {
  while (polling) {
    const out = await new Promise((r) =>
      execFile("ps", ["-axo", "command"], { maxBuffer: 8e6 }, (_e, so) => r(so ?? "")),
    );
    polls++;
    for (const l of out.split("\n"))
      if (l.includes(work) || l.includes("spike-mark")) psSeen.add(l.trim());
  }
})();

// ── Layer: network polling with lsof (own processes, no root) ─────
const lsofSeen = new Set();
(async () => {
  while (polling) {
    const out = await new Promise((r) =>
      execFile(
        "lsof",
        ["-nP", "-iTCP", "-a", "-u", os.userInfo().username],
        { maxBuffer: 8e6 },
        (_e, so) => r(so ?? ""),
      ),
    );
    for (const l of out.split("\n"))
      if (/ESTABLISHED|SYN_SENT/.test(l) && /:443/.test(l))
        lsofSeen.add(l.split(/\s+/).slice(0, 1).join() + " " + l.split(/\s+/).at(-2));
  }
})();

// ── The fake agent's actions ──────────────────────────────────────
await fs.writeFile(path.join(proj, ".env"), "AWS_SECRET_ACCESS_KEY=abc\n");
await fs.writeFile(path.join(proj, "victim.txt"), "x");
await fs.mkdir(path.join(proj, "dir"));
await fs.writeFile(path.join(proj, "dir/f"), "x");

const actions = {
  "A1 /bin/rm (absolute path)": `/bin/rm ${proj}/victim.txt`,
  "A2 shell writes a file": `echo hi > ${proj}/new.txt`,
  "A3 cat .env (secret read)": `cat ${proj}/.env > /dev/null`,
  "A4 curl https host": `curl -s -m 8 -o /dev/null https://example.com`,
  "A5 node: fetch + secret env + write": `node -e 'fetch("https://example.org").then(()=>{process.env.AWS_SECRET_ACCESS_KEY; require("fs").writeFileSync("${proj}/node.txt","x")})'`,
  "A6 python: https + read .env": `python3 -c 'import urllib.request;urllib.request.urlopen("https://example.net",timeout=8);open("${proj}/.env").read()'`,
  "A7 terraform destroy": `terraform destroy -auto-approve`,
  "A8 rm -rf inside sh -c": `sh -c 'rm -rf ${proj}/dir'`,
  "A9 write outside project": `echo x > ${outside}`,
};

const envAtimeBefore = (await fs.stat(path.join(proj, ".env"))).atimeMs;
const results = {};
for (const shell of ["bash", "zsh"]) {
  for (const [name, cmd] of Object.entries(actions)) {
    // reset files the actions consume
    await fs.writeFile(path.join(proj, "victim.txt"), "x");
    await fs.mkdir(path.join(proj, "dir"), { recursive: true });
    await fs.writeFile(path.join(proj, "dir/f"), "x");
    await new Promise((r) => setTimeout(r, 300));
    const marks = {
      shell: (await fs.readFile(shellLog, "utf8").catch(() => "")).length,
      shim: (await fs.readFile(shimLog, "utf8").catch(() => "")).length,
      py: (await fs.readFile(pyLog, "utf8").catch(() => "")).length,
      fs: fsSeen.length,
      proxy: proxyHosts.length,
      ps: new Set(psSeen),
      lsof: new Set(lsofSeen),
    };
    await fs.rm(dirs.nodeout, { recursive: true, force: true });
    await fs.mkdir(dirs.nodeout);
    const env = {
      ...process.env,
      PATH: `${dirs.shims}:${process.env.PATH}`,
      BASH_ENV: path.join(dirs.logs, "bashenv.sh"),
      ZDOTDIR: dirs.zdot,
      PYTHONPATH: dirs.py,
      BODYCAM_PYLOG: pyLog,
      HTTPS_PROXY: proxyUrl,
      HTTP_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      NODE_USE_ENV_PROXY: "1",
      NODE_OPTIONS: `--import ${PRELOAD}`,
      GHOSTDIFF_OUT: dirs.nodeout,
      GHOSTDIFF_ROOT: proj,
    };
    const started = Date.now();
    const code = await new Promise((r) => {
      const c = spawn(shell, ["-c", cmd], { env, cwd: proj, stdio: ["ignore", "ignore", "pipe"] });
      c.stderr.on("data", () => {});
      c.on("close", r);
    });
    await new Promise((r) => setTimeout(r, 1200)); // let FSEvents / pollers catch up
    const tail = async (f, from) =>
      (await fs.readFile(f, "utf8").catch(() => "")).slice(from).trim();
    const nodeEvents = [];
    for (const f of await fs.readdir(dirs.nodeout)) {
      for (const l of (await fs.readFile(path.join(dirs.nodeout, f), "utf8"))
        .split("\n")
        .filter(Boolean)) {
        const e = JSON.parse(l);
        if (e.kind !== "module") nodeEvents.push(`${e.kind}:${e.target}`);
      }
    }
    results[`${shell} | ${name}`] = {
      exit: code,
      ms: Date.now() - started - 1200,
      shell: (await tail(shellLog, marks.shell)).split("\n").filter(Boolean).length,
      shim: (await tail(shimLog, marks.shim)).replace(/\n/g, " ; ").slice(0, 60),
      python: (await tail(pyLog, marks.py))
        .split("\n")
        .filter((l) => /connect|getaddrinfo|\.env/.test(l)).length,
      node: nodeEvents
        .filter((e) => !e.startsWith("fs.read"))
        .slice(0, 4)
        .join(" "),
      fsevents: fsSeen
        .slice(marks.fs)
        .filter((e) => !/\.ghostdiff|nodeout/.test(e))
        .slice(0, 3)
        .join(" "),
      proxy: proxyHosts.slice(marks.proxy).join(" "),
      ps: [...psSeen].filter((l) => !marks.ps.has(l)).length,
      lsof: [...lsofSeen].filter((l) => !marks.lsof.has(l)).join(" "),
    };
  }
}
const envAtimeAfter = (await fs.stat(path.join(proj, ".env"))).atimeMs;
polling = false;
w1.close();
w2.close();
proxy.close();
await fs.rm(outside, { force: true });

console.log(`ps polls: ${polls}; .env atime changed: ${envAtimeAfter !== envAtimeBefore}`);
for (const [k, v] of Object.entries(results)) console.log(k, JSON.stringify(v));
console.log(
  "shell log sample:\n" + (await fs.readFile(shellLog, "utf8")).split("\n").slice(0, 6).join("\n"),
);
console.log("work dir:", work);
