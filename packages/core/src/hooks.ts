import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DANGER_WORDS, PREFILTER } from "./guard.js";

/** Programs that get a PATH shim, so they are seen even when a script starts them. */
export const SHIMMED = [
  "rm",
  "rmdir",
  "mv",
  "cp",
  "dd",
  "chmod",
  "chown",
  "ln",
  "cat",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "nc",
  "git",
  "gh",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "pip",
  "pip3",
  "uv",
  "terraform",
  "tofu",
  "pulumi",
  "kubectl",
  "helm",
  "docker",
  "aws",
  "gcloud",
  "az",
  "psql",
  "mysql",
  "mongosh",
  "redis-cli",
  "dropdb",
  "prisma",
  "supabase",
  "vercel",
  "fly",
  "heroku",
  "find",
  "pulumi",
  "terragrunt",
  "cdk",
  "oc",
  "gsutil",
  "doctl",
  "railway",
  "flyctl",
  "netlify",
  "podman",
  "sqlite3",
  "mariadb",
  "mongo",
  "dropuser",
  "rails",
  "rake",
  "cargo",
  "gem",
  "twine",
  "xh",
  "http",
];

/**
 * When a shim asks the guard: a sh `case` pattern over " $* ", or always.
 * Programs not listed are only recorded.
 */
const SHIM_CHECK: Record<string, string> = {
  rm: `*" -"*[rR]*|*" --recursive "*`,
  rmdir: "",
  find: `*" -delete "*`,
  dd: `*" of=/dev/"*`,
  git: `*" push "*|*" clean "*|*" filter-"*`,
  npm: `*" publish "*|*" unpublish "*|*" deprecate "*`,
  pnpm: `*" publish "*`,
  yarn: `*" publish "*`,
  bun: `*" publish "*`,
  cargo: `*" publish "*|*" yank "*`,
  gem: `*" push "*|*" yank "*`,
  docker: `*" volume "*|*" system "*`,
  podman: `*" volume "*|*" system "*`,
  scp: `*`,
  rsync: `*`,
  nc: `*`,
};
const ALWAYS_CHECK = new Set([
  "curl",
  "wget",
  "xh",
  "http",
  "terraform",
  "tofu",
  "terragrunt",
  "pulumi",
  "cdk",
  "kubectl",
  "oc",
  "helm",
  "aws",
  "gcloud",
  "gsutil",
  "az",
  "doctl",
  "railway",
  "fly",
  "flyctl",
  "heroku",
  "vercel",
  "netlify",
  "psql",
  "mysql",
  "mariadb",
  "sqlite3",
  "mongosh",
  "mongo",
  "redis-cli",
  "dropdb",
  "dropuser",
  "prisma",
  "supabase",
  "rails",
  "rake",
  "twine",
]);

/** Asks the recorder's guard about a command. Exit 0: go on. Exit 1: stopped (message on stderr). */
const GUARD_CLIENT = `// Ghost Bodycam: asks the guard before a command that may be dangerous.
const [, , source, cwd, ...rest] = process.argv;
const q = (a) => (/^[\\w@%+=:,./-]+$/.test(a) ? a : "'" + a.replaceAll("'", "'\\\\''") + "'");
const text = source === "shim" ? rest.map(q).join(" ") : rest.join(" ");
const url = new URL(process.env.BODYCAM_GUARD);
const body = JSON.stringify({ source, cwd, text });
const req = require("node:http").request(
  url,
  { method: "POST", headers: { "content-type": "application/json" } },
  (res) => {
    let out = "";
    res.on("data", (c) => (out += c));
    res.on("end", () => {
      let r;
      try { r = JSON.parse(out); } catch { process.exit(0); }
      if (r.allow) process.exit(0);
      process.stderr.write(r.message + "\\n");
      process.exit(1);
    });
  },
);
req.on("error", () => process.exit(0)); // the recorder is gone: do not break the agent
req.end(body);
`;

function shimGuard(name: string): string {
  const check = `[ -n "\${BODYCAM_GUARD:-}" ] && { NODE_NO_WARNINGS=1 NODE_USE_ENV_PROXY= "$BODYCAM_NODE" "$BODYCAM_GUARD_JS" shim "$PWD" ${name} "$@" || exit 126; }\n`;
  if (ALWAYS_CHECK.has(name)) {
    return `case " $* " in *[Dd]elete*|*DELETE*|*destroy*|*terminate*|*uninstall*|*remove*|*" rb "*|*" rm "*|*" down "*|*prune*|*[Dd]rop*|*DROP*|*[Tt]runcate*|*TRUNCATE*|*[Ff]lush*|*FLUSH*|*reset*|*purge*|*wipe*|*fresh*|*data-loss*|*schema:load*|*@*|*" -T "*|*upload*|*mutation*|*.env*|*id_*|*credentials*|*.pem*|*.key*|*rc" "*) ${check.trim()} ;; esac\n`;
  }
  const pattern = SHIM_CHECK[name];
  if (!pattern) return "";
  return `case " $* " in ${pattern}) ${check.trim()} ;; esac\n`;
}

/** Secret-looking file names the Python hook reports when opened. */
/** Public certificate bundles end in .pem too, but hold no secrets. */
export const PUBLIC_CERTS = String.raw`(^|/)(etc/ssl|usr/lib/ssl|etc/pki|usr/share/ca-certificates|usr/local/share/ca-certificates|usr/local/etc/ca-certificates|usr/local/etc/openssl[^/]*|opt/homebrew/etc/(ca-certificates|openssl[^/]*)|certifi)/|(^|/)(cert|cacert|ca-bundle|ca-certificates|tls-ca-bundle)\.pem$`;
const SECRET_NAME = String.raw`(^|/)(\.env(\..*)?|id_(rsa|ed25519|ecdsa|dsa)|credentials|\.npmrc|\.netrc|\.pypirc|.*\.pem|.*\.key)$`;

export interface Hooks {
  /** Environment for the agent. */
  env: Record<string, string>;
  /** The raw log the hooks append to. */
  log: string;
}

/**
 * Writes the shell traps, PATH shims and Python audit hook into `dir` and returns the
 * environment that turns them on. Each piece also loads the user's own setup files.
 */
export async function writeHooks(
  dir: string,
  base: NodeJS.ProcessEnv,
  /** "record": shims record and guard. "guard": they only guard. */
  shims: "record" | "guard" | false,
  guardUrl?: string,
): Promise<Hooks> {
  const log = path.join(dir, "raw.log");
  await writeFile(log, "");
  const env: Record<string, string> = { BODYCAM_LOG: log };
  if (guardUrl) {
    const client = path.join(dir, "guard.cjs");
    await writeFile(client, GUARD_CLIENT);
    env.BODYCAM_GUARD = guardUrl;
    env.BODYCAM_GUARD_RE = PREFILTER;
    env.BODYCAM_GUARD_WORDS = DANGER_WORDS;
    env.BODYCAM_GUARD_JS = client;
    env.BODYCAM_NODE = process.execPath;
  }

  // bash: BASH_ENV is read by every non-interactive bash (`bash -c`, scripts).
  const bashEnv = path.join(dir, "bashenv.sh");
  await writeFile(
    bashEnv,
    `# Ghost Bodycam: records each command this shell runs.
if [ -n "\${BODYCAM_ORIG_BASH_ENV:-}" ] && [ -f "$BODYCAM_ORIG_BASH_ENV" ]; then . "$BODYCAM_ORIG_BASH_ENV"; fi
__bodycam_debug() {
  printf 'bash\\037%s\\037%s\\037%s\\037%s\\036' "$$" "\${EPOCHREALTIME:-}" "$PWD" "$BASH_COMMAND" >> "$BODYCAM_LOG" 2>/dev/null
  if [ -n "\${BODYCAM_GUARD:-}" ] && [[ "$BASH_COMMAND" =~ $BODYCAM_GUARD_RE ]] && [[ "$BASH_COMMAND" =~ $BODYCAM_GUARD_WORDS ]]; then
    NODE_NO_WARNINGS=1 NODE_USE_ENV_PROXY= "$BODYCAM_NODE" "$BODYCAM_GUARD_JS" bash "$PWD" "$BASH_COMMAND" || exit 126
  fi
  return 0
}
trap '__bodycam_debug' DEBUG
`,
  );
  if (base.BASH_ENV) env.BODYCAM_ORIG_BASH_ENV = base.BASH_ENV;
  env.BASH_ENV = bashEnv;
  // A bash whose stdin is a socket (Node starts children with socketpairs) and whose
  // SHLVL is below 2 thinks sshd started it: it loads ~/.bashrc and skips BASH_ENV.
  // With SHLVL set, the first bash is level 2 and reads BASH_ENV as usual.
  if (!base.SHLVL) env.SHLVL = "1";

  // zsh: ZDOTDIR points at our startup files, which load the user's own.
  const zdot = path.join(dir, "zsh");
  await mkdir(zdot, { recursive: true });
  const original = base.ZDOTDIR || base.HOME || "";
  env.BODYCAM_ORIG_ZDOTDIR = original;
  env.ZDOTDIR = zdot;
  const load = (name: string) =>
    `if [[ -f "$BODYCAM_ORIG_ZDOTDIR/${name}" ]]; then __bodycam_z="$ZDOTDIR"; ZDOTDIR="$BODYCAM_ORIG_ZDOTDIR"; source "$BODYCAM_ORIG_ZDOTDIR/${name}"; ZDOTDIR="$__bodycam_z"; unset __bodycam_z; fi\n`;
  await writeFile(
    path.join(zdot, ".zshenv"),
    `# Ghost Bodycam: records each command this shell runs.
${load(".zshenv")}zmodload -F zsh/datetime p:EPOCHREALTIME 2>/dev/null
TRAPDEBUG() {
  [[ "$zsh_eval_context" == *file* ]] && return 0
  print -rn -- "zsh"$'\\x1f'"$$"$'\\x1f'"\${EPOCHREALTIME:-}"$'\\x1f'"$PWD"$'\\x1f'"$ZSH_DEBUG_CMD"$'\\x1e' >> "$BODYCAM_LOG" 2>/dev/null
  if [[ -n "\${BODYCAM_GUARD:-}" && "$ZSH_DEBUG_CMD" =~ $BODYCAM_GUARD_RE && "$ZSH_DEBUG_CMD" =~ $BODYCAM_GUARD_WORDS ]]; then
    NODE_NO_WARNINGS=1 NODE_USE_ENV_PROXY= "$BODYCAM_NODE" "$BODYCAM_GUARD_JS" zsh "$PWD" "$ZSH_DEBUG_CMD" || exit 126
  fi
  return 0
}
`,
  );
  for (const name of [".zprofile", ".zshrc", ".zlogin", ".zlogout"]) {
    await writeFile(path.join(zdot, name), load(name));
  }

  // PATH shims.
  if (shims) {
    const shimDir = path.join(dir, "shims");
    await mkdir(shimDir, { recursive: true });
    for (const name of SHIMMED) {
      const file = path.join(shimDir, name);
      await writeFile(
        file,
        `#!/bin/sh
# Ghost Bodycam shim: records that ${name} ran, then runs the real one.
${shims === "record" ? `printf 'shim\\037%s\\037\\037%s\\037%s\\036' "$$" "$PWD" "${name} $*" >> "$BODYCAM_LOG" 2>/dev/null\n` : ""}${shimGuard(name)}__bodycam_ifs=$IFS; IFS=:
for __bodycam_d in $PATH; do
  [ "$__bodycam_d" = "$BODYCAM_SHIMS" ] && continue
  if [ -x "$__bodycam_d/${name}" ] && [ ! -d "$__bodycam_d/${name}" ]; then IFS=$__bodycam_ifs; exec "$__bodycam_d/${name}" "$@"; fi
done
IFS=$__bodycam_ifs
echo "${name}: command not found" >&2
exit 127
`,
      );
      await chmod(file, 0o755);
    }
    env.BODYCAM_SHIMS = shimDir;
    env.PATH = `${shimDir}${path.delimiter}${base.PATH ?? ""}`;
  }

  // Python: sitecustomize adds an audit hook, then loads the user's own sitecustomize.
  const py = path.join(dir, "python");
  await mkdir(py, { recursive: true });
  await writeFile(
    path.join(py, "sitecustomize.py"),
    `# Ghost Bodycam: records secret file reads, connections and programs started by Python.
import os, re, sys, time
_log = os.environ.get("BODYCAM_LOG")
_guard = os.environ.get("BODYCAM_GUARD")
_guard_re = re.compile(os.environ.get("BODYCAM_GUARD_RE", "^$").replace("[:alnum:]", "a-zA-Z0-9"))
_guard_words = re.compile(os.environ.get("BODYCAM_GUARD_WORDS", "^$").replace("[:space:]", r"\\s"))
_secret = re.compile(r"${SECRET_NAME}")
_public = re.compile(r"${PUBLIC_CERTS}")
_busy = [False]
def _write(kind, text):
    fd = os.open(_log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        os.write(fd, ("python\\x1f%d\\x1f%.6f\\x1f%s\\x1f%s %s\\x1e" % (os.getpid(), time.time(), os.getcwd(), kind, text)).encode("utf-8", "replace"))
    finally:
        os.close(fd)
def _hook(event, args):
    if _busy[0] or not _log:
        return
    _busy[0] = True
    try:
        if event == "open" and isinstance(args[0], str) and _secret.search(args[0]) and not _public.search(args[0]):
            _write("read", os.path.abspath(args[0]))
        elif event == "socket.connect" and isinstance(args[1], tuple) and len(args[1]) >= 2:
            host = str(args[1][0])
            if host not in ("127.0.0.1", "::1", "localhost"):
                _write("connect", "%s:%s" % (host, args[1][1]))
        elif event == "subprocess.Popen" or event == "os.system":
            cmd = args[1] if event == "subprocess.Popen" else args[0]
            if isinstance(cmd, bytes):
                cmd = cmd.decode("utf-8", "replace")
            text = cmd if isinstance(cmd, str) else " ".join(_quote(str(a)) for a in (cmd or []))
            _write("exec", text)
            _check(text)
        elif event == "shutil.rmtree":
            _check("rm -rf " + _quote(os.fsdecode(args[0])))
    except _Stopped:
        raise
    except Exception:
        pass
    finally:
        _busy[0] = False
class _Stopped(PermissionError):
    pass
def _quote(a):
    return a if re.match(r"^[\\w@%+=:,./-]+$", a) else "'" + a.replace("'", "'\\\\''") + "'"
def _check(text):
    if not _guard or not _guard_re.search(text) or not _guard_words.search(text):
        return
    import json, urllib.request
    req = urllib.request.Request(_guard, data=json.dumps({"source": "python", "cwd": os.getcwd(), "text": text}).encode(), headers={"content-type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        r = json.loads(opener.open(req, timeout=300).read())
    except Exception:
        return
    if not r.get("allow"):
        sys.stderr.write(r.get("message", "bodycam stopped this command") + "\\n")
        raise _Stopped(r.get("message", "bodycam stopped this command"))
if _log:
    sys.addaudithook(_hook)
_here = os.path.dirname(os.path.abspath(__file__))
sys.path[:] = [p for p in sys.path if os.path.abspath(p or ".") != _here]
del sys.modules["sitecustomize"]
try:
    import sitecustomize  # the user's own, if any
except ImportError:
    pass
`,
  );
  env.PYTHONPATH = base.PYTHONPATH ? `${py}${path.delimiter}${base.PYTHONPATH}` : py;

  return { env, log };
}
