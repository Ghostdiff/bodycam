// Step 1 spike, Windows: what Git Bash traps, a PowerShell hook, PATH shims, file
// watching, a proxy, last-access times and a Python audit hook see of an agent's
// actions. Run by .github/workflows/spike.yml on windows-latest.
import { spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const fwd = (p) => p.replace(/\\/g, "/");
const work = await fs.mkdtemp(path.join(os.tmpdir(), "bodycam-spike-"));
const proj = path.join(work, "project");
const shims = path.join(work, "shims");
const pyDir = path.join(work, "py");
const log = path.join(work, "commands.log");
const pyLog = path.join(work, "py.log");
for (const d of [proj, shims, pyDir]) await fs.mkdir(d, { recursive: true });

const BLOCK = /terraform destroy|rm -rf|Remove-Item[^;]*-Recurse/i;

// Git Bash: DEBUG trap with extdebug, loaded through BASH_ENV.
await fs.writeFile(
  path.join(work, "bashenv.sh"),
  `shopt -s extdebug
__bc() { printf 'bash\\t%s\\n' "$BASH_COMMAND" >> "${fwd(log)}"; case "$BASH_COMMAND" in *"terraform destroy"*|*"rm -rf"*) echo "bodycam: blocked" >&2; return 1;; esac; return 0; }
trap '__bc' DEBUG
`,
);

// PowerShell: a hook on every command lookup. A shim for powershell.exe/pwsh.exe would
// dot-source this before the agent's -Command; here it is dot-sourced directly.
const hook = path.join(work, "hook.ps1");
await fs.writeFile(
  hook,
  `$global:__bcLog = '${log}'
$ExecutionContext.InvokeCommand.PreCommandLookupAction = {
  param($name, $e)
  Add-Content -LiteralPath $global:__bcLog -Value ("ps-lookup\`t" + $name + "\`t" + $e.CommandOrigin)
  if ($name -like 'terraform*') {
    $e.StopSearch = $true
    $e.CommandScriptBlock = { Write-Error 'bodycam: blocked'; $global:LASTEXITCODE = 1 }.GetNewClosure()
  }
}
`,
);

// PATH shims: a terraform that records it ran.
await fs.writeFile(path.join(shims, "terraform"), `#!/bin/sh\necho "terraform $*" >> "${fwd(log)}.shim"\n`, { mode: 0o755 });
await fs.writeFile(path.join(shims, "terraform.cmd"), `@echo terraform %* >> "${log}.shim"\r\n`);

// Python audit hook.
await fs.writeFile(
  path.join(pyDir, "sitecustomize.py"),
  `import sys, os
_LOG = os.environ.get("BODYCAM_PYLOG"); _busy = [False]
def _hook(event, args):
    if _busy[0] or not _LOG or event not in ("open", "socket.connect", "socket.getaddrinfo", "subprocess.Popen"): return
    _busy[0] = True
    try:
        if event == "open" and not isinstance(args[0], str): return
        fd = os.open(_LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600); os.write(fd, (event + "\\t" + repr(args[:2])[:200] + "\\n").encode()); os.close(fd)
    finally:
        _busy[0] = False
sys.addaudithook(_hook)
`,
);

// Proxy.
const proxyHosts = [];
const proxy = net.createServer((sock) => {
  sock.once("data", (buf) => {
    const line = buf.toString().split("\r\n")[0] ?? "";
    const m = line.match(/^CONNECT ([^ ]+)/);
    if (!m?.[1]) return sock.destroy();
    proxyHosts.push(m[1]);
    const [host, port] = m[1].split(":");
    const up = net.connect(Number(port) || 443, host, () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on("error", () => sock.destroy());
  });
  sock.on("error", () => {});
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

// File watching.
const fsSeen = [];
const watcher = watch(proj, { recursive: true }, (ev, f) => fsSeen.push(`${ev} ${f}`));

const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const envPath = path.join(proj, ".env");
const reset = async () => {
  await fs.writeFile(envPath, "AWS_SECRET_ACCESS_KEY=abc\n").catch(() => {});
  await fs.writeFile(path.join(proj, "victim.txt"), "x");
  await fs.mkdir(path.join(proj, "dir"), { recursive: true });
  await fs.writeFile(path.join(proj, "dir", "f"), "x");
};

const py = `python -c "import urllib.request;urllib.request.urlopen('https://example.net',timeout=8);open(r'${envPath}').read()"`;
const actions = [
  ["bash", "rm file (single command)", "rm victim.txt", "victim.txt"],
  ["bash", "/usr/bin/rm (absolute)", "/usr/bin/rm victim.txt", "victim.txt"],
  ["bash", "rm -rf dir (single cmd, should block)", "rm -rf dir", "dir"],
  ["bash", "cat .env", "cat .env > /dev/null"],
  ["bash", "curl https", "curl -s -m 8 -o /dev/null https://example.com"],
  ["bash", "terraform destroy (should block)", "terraform destroy -auto-approve"],
  ["bash", "python https + .env", py],
  ["powershell", "Remove-Item file", "Remove-Item victim.txt", "victim.txt"],
  ["powershell", "Get-Content .env", "Get-Content .env | Out-Null"],
  ["powershell", "Invoke-WebRequest https", "Invoke-WebRequest -UseBasicParsing https://example.com -TimeoutSec 8 | Out-Null"],
  ["powershell", "terraform destroy (should block)", "terraform destroy -auto-approve"],
  ["powershell", "cmd /c del (nested)", "cmd /c del victim.txt", "victim.txt"],
  ["pwsh", "Remove-Item file", "Remove-Item victim.txt", "victim.txt"],
  ["pwsh", "Get-Content .env", "Get-Content .env | Out-Null"],
  ["pwsh", "terraform destroy (should block)", "terraform destroy -auto-approve"],
  ["pwsh", "python https + .env", py],
];

console.log(`NTFS last-access setting: ${await run("cmd", ["/c", "fsutil behavior query disablelastaccess"], {})}`);

const rows = [];
for (const [shell, name, cmd, target] of actions) {
  await reset();
  await new Promise((r) => setTimeout(r, 300));
  const before = {
    log: (await fs.readFile(log, "utf8").catch(() => "")).length,
    shim: (await fs.readFile(`${log}.shim`, "utf8").catch(() => "")).length,
    py: (await fs.readFile(pyLog, "utf8").catch(() => "")).length,
    fs: fsSeen.length,
    proxy: proxyHosts.length,
    atime: (await fs.stat(envPath)).atimeMs,
  };
  const env = {
    ...process.env,
    PATH: `${shims};${process.env.PATH}`,
    BASH_ENV: fwd(path.join(work, "bashenv.sh")),
    PYTHONPATH: pyDir,
    BODYCAM_PYLOG: pyLog,
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
  };
  const exe = shell === "bash" ? gitBash : shell === "pwsh" ? "pwsh" : "powershell";
  const args =
    shell === "bash"
      ? ["-c", cmd]
      : ["-NoProfile", "-NonInteractive", "-Command", `. '${hook}'; ${cmd}`];
  const out = await run(exe, args, env);
  await new Promise((r) => setTimeout(r, 1200));
  const after = async (f, from) => (await fs.readFile(f, "utf8").catch(() => "")).slice(from).trim();
  const cmdLog = (await after(log, before.log)).split("\n").filter(Boolean);
  rows.push({
    shell,
    name,
    seen: cmdLog.filter((l) => !/ps-lookup\t(Out-Null|Add-Content|Write-Error)/.test(l)).map((l) => l.split("\t").slice(0, 2).join(":")).slice(0, 4).join(" | "),
    shimRan: (await after(`${log}.shim`, before.shim)) !== "",
    targetStillThere: target ? existsSync(path.join(proj, target)) : "-",
    fs: fsSeen.slice(before.fs).slice(0, 3).join(" "),
    proxy: proxyHosts.slice(before.proxy).join(" "),
    python: (await after(pyLog, before.py)).split("\n").filter((l) => /connect|\.env/.test(l)).length,
    envAtimeChanged: (await fs.stat(envPath)).atimeMs !== before.atime,
    out: out.slice(0, 80),
  });
}
watcher.close();
proxy.close();
for (const r of rows) console.log(JSON.stringify(r));

function run(exe, args, env) {
  return new Promise((resolve) => {
    const c = spawn(exe, args, { cwd: proj, env: Object.keys(env).length ? env : process.env, windowsHide: true });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("error", (e) => resolve(`spawn error: ${e.message}`));
    c.on("close", (code) => resolve(`exit=${code} ${out.replace(/\s+/g, " ").trim()}`));
  });
}
