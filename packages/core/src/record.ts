import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readHead, seal, writeHead } from "./chain.js";
import {
  homeSecretFiles,
  isInside,
  isSecretName,
  outsideFolders,
  projectSecretFiles,
  type SecretWatch,
  watchFiles,
  watchSecrets,
} from "./files.js";
import type { GuardAction } from "./guard.js";
import { type AskMode, readGuardConfig, startGuard } from "./guard-server.js";
import { writeHooks } from "./hooks.js";
import type {
  EventKind,
  EventSource,
  SessionEvent,
  SessionFooter,
  SessionHeader,
} from "./index.js";
import { maskSecrets } from "./mask.js";
import { isHarnessProcess, isWrapperCommand } from "./noise.js";
import { startProxy } from "./proxy.js";
import { newSessionId, sessionsDir } from "./session.js";
import { parseShellLog } from "./shell-log.js";
import { startSnapshots } from "./snapshot.js";
import { parseStrace } from "./strace.js";

export interface RecordOptions {
  /** The agent and its arguments. */
  command: string[];
  /** The project folder. Default: the current folder. */
  root?: string;
  env?: NodeJS.ProcessEnv;
  /** Where to print notes from the recorder. Default: stderr. */
  log?: (line: string) => void;
  /** Watch folders outside the project (home, ~/.ssh, …). Default: true. */
  watchOutside?: boolean;
  /** Snapshot the project so changes can be undone. Default: true. */
  snapshots?: boolean;
  /** Use strace on Linux when it works. Default: true. */
  strace?: boolean;
  /** Pipe the agent's output instead of sharing the terminal (for tests). */
  quiet?: boolean;
  /**
   * Stop dangerous commands before they run. Default: on, with a dialog for "ask" rules.
   * Rules can also be set in `.bodycam.json`.
   */
  guard?: false | { overrides?: Record<string, GuardAction>; ask?: AskMode };
}

export interface RecordResult {
  id: string;
  dir: string;
  exitCode: number;
  counts: Partial<Record<EventKind, number>>;
}

/** Same secret read again within this time is the same read seen twice. */
const SAME_READ_MS = 3000;
/** A host is recorded again only after this long (agents call their API constantly). */
const SAME_HOST_MS = 60_000;

/** Paths where deletes are normal background work, not the agent's doing. */
const TEMP_PATHS = /^(\/tmp|\/var|\/private|\/proc|\/dev|\/run|\/sys)(\/|$)/;
const HOME_CACHE =
  /^\.(cache|npm|pnpm-store|local\/share|claude[^/]*|config\/claude|bun|yarn|cargo\/registry|rustup|vscode-server)(\/|$)/;

/** Runs the agent and records what it does into `.bodycam/sessions/<id>/events.ndjson`. */
export async function record(options: RecordOptions): Promise<RecordResult> {
  // Real path, so paths reported by programs (e.g. /private/var on macOS) match.
  const root = await realpath(path.resolve(options.root ?? process.cwd()));
  const baseEnv = options.env ?? process.env;
  const note = options.log ?? ((line: string) => process.stderr.write(`bodycam: ${line}\n`));
  const [program, ...args] = options.command;
  if (!program) throw new Error("No agent command given.");

  const id = newSessionId();
  const dir = path.join(sessionsDir(root), id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(root, ".bodycam", ".gitignore"), "*\n");
  const work = await mkdtemp(path.join(os.tmpdir(), "bodycam-"));

  const started = Date.now();
  const eventsFile = path.join(dir, "events.ndjson");
  const out = createWriteStream(eventsFile, { flags: "w" });
  const events: SessionEvent[] = [];
  const lastSeen = new Map<string, SessionEvent>();
  const home = os.homedir();
  const show = (file: string) => {
    const abs = path.resolve(root, file);
    if (isInside(root, abs)) return path.relative(root, abs) || ".";
    return isInside(home, abs) ? `~/${path.relative(home, abs)}` : abs;
  };
  const emit = (event: Omit<SessionEvent, "at"> & { at?: number }) => {
    const at = event.at ?? Date.now() - started;
    const key = `${event.kind}\0${event.target}`;
    const window =
      event.kind === "fs.read" ? SAME_READ_MS : event.kind === "network" ? SAME_HOST_MS : 0;
    const previous = lastSeen.get(key);
    if (window > 0 && previous && Math.abs(at - previous.at) < window) {
      // Seen twice: keep the one that knows which program and the exact time.
      if (previous.source === "secrets" && event.source !== "secrets") {
        previous.source = event.source;
        previous.at = at;
      }
      return;
    }
    const full: SessionEvent = { ...event, at, target: maskSecrets(event.target) };
    lastSeen.set(key, full);
    events.push(full);
    out.write(`${JSON.stringify(full)}\n`);
  };

  // Ways of watching.
  const linux = process.platform === "linux";
  const windows = process.platform === "win32";
  const useStrace = linux && options.strace !== false && straceWorks();
  const layers: EventSource[] = ["bash", "zsh", "python", "files", "secrets"];
  const guard =
    options.guard === false
      ? undefined
      : await startGuard({
          root,
          overrides: { ...(await readGuardConfig(root)), ...options.guard?.overrides },
          ask: options.guard?.ask ?? "dialog",
          onDecision: (d) => {
            const what = d.allowed
              ? "allowed by you"
              : d.how === "rule"
                ? "blocked"
                : `blocked (${d.how})`;
            emit({
              kind: "guard",
              target: d.match,
              source: d.source as EventSource,
              detail: `${what}: ${d.reason}`,
              cwd: show(d.cwd),
            });
            note(`${d.allowed ? "allowed" : "stopped"}: ${maskSecrets(d.match)} (${d.reason})`);
          },
        });
  if (guard) layers.push("guard");
  // With strace the shims only guard: strace already records every program.
  const shims = windows ? false : useStrace ? (guard ? "guard" : false) : "record";
  const hooks = await writeHooks(work, baseEnv, shims, guard?.url);
  if (!useStrace && !windows) layers.push("shim");
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...hooks.env, BODYCAM_SESSION: id };

  const ownProxy =
    baseEnv.HTTPS_PROXY || baseEnv.https_proxy
      ? undefined
      : await startProxy((host) => {
          emit({ kind: "network", target: host, source: "proxy" });
        });
  if (ownProxy) {
    layers.push("proxy");
    const noProxy = [baseEnv.NO_PROXY ?? baseEnv.no_proxy, "localhost,127.0.0.1,::1"]
      .filter(Boolean)
      .join(",");
    Object.assign(env, {
      HTTPS_PROXY: ownProxy.url,
      https_proxy: ownProxy.url,
      HTTP_PROXY: ownProxy.url,
      http_proxy: ownProxy.url,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      NODE_USE_ENV_PROXY: "1",
    });
  } else {
    note("HTTPS_PROXY is already set, so network hosts are not recorded by the proxy.");
  }
  if (useStrace) layers.push("strace");

  const header: SessionHeader = {
    schema: 1,
    id,
    command: options.command.map(maskSecrets),
    root,
    platform: `${process.platform} ${os.release()}`,
    startedAt: new Date(started).toISOString(),
    layers,
  };
  out.write(`${JSON.stringify(header)}\n`);

  // Snapshot the project so `bodycam undo` can put things back.
  let secretsRef: SecretWatch | undefined;
  const snapshots =
    options.snapshots === false
      ? undefined
      : await startSnapshots(root, dir, (file, read) =>
          secretsRef ? secretsRef.quiet(file, read) : read(),
        );
  if (snapshots && snapshots.baseline.ms > 3000) {
    note(
      `snapshot of ${snapshots.baseline.files} files took ${(snapshots.baseline.ms / 1000).toFixed(1)} s.`,
    );
  }
  if (snapshots && snapshots.baseline.skipped > 0) {
    note(
      `${snapshots.baseline.skipped} files over 50 MB are not snapshotted; undo cannot bring them back.`,
    );
  }

  const secrets = await watchSecrets(
    [...(await projectSecretFiles(root)), ...homeSecretFiles(home)],
    (file) => emit({ kind: "fs.read", target: show(file), source: "secrets" }),
  );
  secretsRef = secrets;
  const files = await watchFiles(
    root,
    options.watchOutside === false ? [] : outsideFolders(home),
    (change) => {
      if (isSecretName(change.file) && change.detail !== "deleted") secrets.add(change.file);
      emit({ kind: "fs.write", target: show(change.file), source: "files", detail: change.detail });
      if (snapshots && isInside(root, change.file))
        void snapshots.changed(change.file, Date.now() - started);
    },
  );

  // Read what the shell traps, shims and Python hook write.
  let offset = 0;
  let carry = "";
  const drain = async () => {
    const handle = await open(hooks.log, "r");
    try {
      const { size } = await handle.stat();
      if (size <= offset) return;
      const buf = Buffer.alloc(size - offset);
      await handle.read(buf, 0, buf.length, offset);
      offset = size;
      const { records, used } = parseShellLog(carry + buf.toString("utf8"));
      carry = (carry + buf.toString("utf8")).slice(used);
      for (const r of records) {
        const cwd = r.cwd && r.cwd !== root ? show(r.cwd) : undefined;
        const at = r.time ? Math.max(0, Math.round(r.time * 1000 - started)) : undefined;
        const extra = { ...(cwd ? { cwd } : {}), ...(at !== undefined ? { at } : {}) };
        if (r.source === "bash" || r.source === "zsh") {
          if (/^__bodycam|BODYCAM_/.test(r.text) || isWrapperCommand(r.text)) continue;
          emit({ kind: "command", target: r.text, source: r.source, ...extra });
        } else if (r.source === "shim") {
          if (isHarnessProcess(r.text)) continue;
          emit({ kind: "process", target: r.text.trimEnd(), source: "shim", ...extra });
        } else if (r.source === "python") {
          const [what = "", ...rest] = r.text.split(" ");
          const value = rest.join(" ");
          const at = extra.at !== undefined ? { at: extra.at } : {};
          if (what === "read")
            emit({ kind: "fs.read", target: show(value), source: "python", ...at });
          else if (what === "connect")
            emit({ kind: "network", target: value, source: "python", ...at });
          else if (what === "exec")
            emit({ kind: "process", target: value, source: "python", ...extra });
        }
      }
    } finally {
      await handle.close();
    }
  };
  const poll = setInterval(() => void drain().catch(() => {}), 200);

  // Run the agent.
  const straceOut = path.join(work, "strace.txt");
  const [exe, exeArgs] = useStrace
    ? [
        "strace",
        [
          "-f",
          "-qq",
          "-ttt",
          "-s",
          "512",
          "--seccomp-bpf",
          "-e",
          "signal=none",
          "-o",
          straceOut,
          "-e",
          "trace=execve,open,openat,unlink,unlinkat,rmdir,rename,renameat,renameat2,connect",
          "--",
          program,
          ...args,
        ],
      ]
    : [program, args];
  emit({
    kind: "process",
    target: maskSecrets(options.command.join(" ")),
    source: "recorder",
    detail: "agent started",
  });
  const ignore = () => {};
  process.on("SIGINT", ignore);
  const exitCode = await new Promise<number>((resolve) => {
    const child = spawn(exe as string, exeArgs as string[], {
      cwd: root,
      env,
      stdio: options.quiet ? "pipe" : "inherit",
      shell: windows,
    });
    const forward = () => child.kill("SIGTERM");
    process.once("SIGTERM", forward);
    child.on("error", (err) => {
      note(`could not start ${program}: ${err.message}`);
      resolve(127);
    });
    child.on("close", (code, signal) => {
      process.off("SIGTERM", forward);
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
    });
  });
  process.off("SIGINT", ignore);

  // Collect the rest and close.
  clearInterval(poll);
  await files.stop();
  await snapshots?.close(Date.now() - started);
  await secrets.stop();
  await drain().catch(() => {});
  await ownProxy?.close();
  await guard?.close();
  if (useStrace) {
    const text = await readFile(straceOut, "utf8").catch(() => "");
    for (const e of parseStrace(text)) {
      const at = Math.max(0, Math.round(e.time * 1000 - started));
      if (e.kind === "fs.write") {
        // The file watcher covers the project; strace adds deletes elsewhere.
        if (!path.isAbsolute(e.target) || isInside(root, e.target) || TEMP_PATHS.test(e.target))
          continue;
        if (isInside(home, e.target) && HOME_CACHE.test(path.relative(home, e.target))) continue;
        emit({
          at,
          kind: "fs.write",
          target: show(e.target),
          source: "strace",
          ...(e.detail ? { detail: e.detail } : {}),
        });
      } else if (e.kind === "fs.read") {
        emit({ at, kind: "fs.read", target: show(e.target), source: "strace" });
      } else if (!(e.kind === "process" && isHarnessProcess(e.target))) {
        emit({ at, kind: e.kind, target: e.target, source: "strace" });
      }
    }
  }
  await new Promise<void>((resolve) => out.end(resolve));

  // Rewrite in time order (strace events arrive at the end).
  const counts: Partial<Record<EventKind, number>> = {};
  for (const e of events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  // Sealed: each line carries a hash of the one before, and the session follows the last one.
  const prev = await readHead(root);
  const footer: SessionFooter = { endedAt: new Date().toISOString(), exitCode, counts, prev };
  const sorted = [...events].sort((a, b) => a.at - b.at);
  const sealed = seal([header, ...sorted, footer], prev);
  await writeFile(eventsFile, sealed.text);
  await writeHead(root, id, sealed.head);
  await rm(work, { recursive: true, force: true });
  return { id, dir, exitCode, counts };
}

/** True when strace is installed and may trace our own children (no root needed). */
function straceWorks(): boolean {
  try {
    return (
      spawnSync(
        "strace",
        ["-f", "-qq", "-o", "/dev/null", "--seccomp-bpf", "-e", "trace=execve", "true"],
        {
          stdio: "ignore",
          timeout: 5000,
        },
      ).status === 0
    );
  } catch {
    return false;
  }
}
