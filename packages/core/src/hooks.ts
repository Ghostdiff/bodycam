import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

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
];

/** Secret-looking file names the Python hook reports when opened. */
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
  shims: boolean,
): Promise<Hooks> {
  const log = path.join(dir, "raw.log");
  await writeFile(log, "");
  const env: Record<string, string> = { BODYCAM_LOG: log };

  // bash: BASH_ENV is read by every non-interactive bash (`bash -c`, scripts).
  const bashEnv = path.join(dir, "bashenv.sh");
  await writeFile(
    bashEnv,
    `# Ghost Bodycam: records each command this shell runs.
if [ -n "\${BODYCAM_ORIG_BASH_ENV:-}" ] && [ -f "$BODYCAM_ORIG_BASH_ENV" ]; then . "$BODYCAM_ORIG_BASH_ENV"; fi
__bodycam_debug() {
  printf 'bash\\037%s\\037%s\\037%s\\037%s\\036' "$$" "\${EPOCHREALTIME:-}" "$PWD" "$BASH_COMMAND" >> "$BODYCAM_LOG" 2>/dev/null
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
printf 'shim\\037%s\\037\\037%s\\037%s\\036' "$$" "$PWD" "${name} $*" >> "$BODYCAM_LOG" 2>/dev/null
__bodycam_ifs=$IFS; IFS=:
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
_secret = re.compile(r"${SECRET_NAME}")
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
        if event == "open" and isinstance(args[0], str) and _secret.search(args[0]):
            _write("read", os.path.abspath(args[0]))
        elif event == "socket.connect" and isinstance(args[1], tuple) and len(args[1]) >= 2:
            host = str(args[1][0])
            if host not in ("127.0.0.1", "::1", "localhost"):
                _write("connect", "%s:%s" % (host, args[1][1]))
        elif event == "subprocess.Popen":
            cmd = args[1]
            _write("exec", cmd if isinstance(cmd, str) else " ".join(map(str, cmd or [])))
    except Exception:
        pass
    finally:
        _busy[0] = False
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
