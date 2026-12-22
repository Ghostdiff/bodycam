import { execFile } from "node:child_process";
import { existsSync, type FSWatcher, lstatSync, watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Folders inside the project whose changes are not interesting. */
const IGNORED =
  /(^|[/\\])(\.git|node_modules|\.bodycam|\.next|\.turbo|__pycache__|\.venv|\.cache)([/\\]|$)|\.DS_Store$/;

/** True for paths (relative to the project) that are neither watched nor snapshotted. */
export const isIgnored = (rel: string) => IGNORED.test(rel);

/** Files in the home folder that programs write all the time. */
const HOME_NOISE =
  /^(\.zsh_history|\.bash_history|\.zcompdump.*|\.claude\.json.*|\.viminfo|\.lesshst|\.python_history|\.node_repl_history|\.DS_Store|\.CFUserTextEncoding|\.Xauthority)$/;

/** Folders outside the project that are watched (one level, not recursive). */
export function outsideFolders(home = os.homedir()): string[] {
  return [
    home,
    ...[".ssh", ".aws", ".kube", ".docker", ".gnupg", ".config/gh"].map((p) => path.join(home, p)),
  ];
}

/** Secret files whose read is detected by a change of their last-access time. */
export function homeSecretFiles(home = os.homedir()): string[] {
  return [
    ".aws/credentials",
    ".ssh/id_rsa",
    ".ssh/id_ed25519",
    ".ssh/id_ecdsa",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".git-credentials",
    ".docker/config.json",
    ".kube/config",
    ".config/gh/hosts.yml",
  ].map((p) => path.join(home, p));
}

export const isSecretName = (file: string) =>
  /^\.env(\..+)?$/.test(path.basename(file)) && !/\.(example|sample|template)$/.test(file);

export interface FileChange {
  file: string;
  detail: "created" | "changed" | "deleted";
}

export interface FileWatch {
  stop(): Promise<void>;
}

/**
 * Watches the project (recursively) and a few folders outside it. Reports each changed
 * path once per burst, as created, changed or deleted.
 */
export async function watchFiles(
  root: string,
  outside: string[],
  onChange: (change: FileChange) => void,
): Promise<FileWatch> {
  const known = new Set<string>();
  await index(root, known);
  for (const dir of outside) {
    for (const name of await readdir(dir).catch(() => [])) known.add(path.join(dir, name));
  }
  const timers = new Map<string, NodeJS.Timeout>();
  const started = Date.now();
  // Size and change time of each file seen changing, to skip changes of only its times or
  // rights (on Linux, resetting a secret file's access time fires the watcher).
  const keys = new Map<string, string>();
  const check = async (file: string) => {
    timers.delete(file);
    // existsSync makes no error object for a missing file (thousands after an rm -rf).
    const exists = existsSync(file);
    const was = known.has(file);
    if (exists && was) {
      const s = lstatSync(file, { throwIfNoEntry: false });
      if (s?.isFile()) {
        const key = `${s.size}:${s.mtimeMs}`;
        const before = keys.get(file);
        keys.set(file, key);
        if (before === undefined ? s.mtimeMs < started : before === key) return;
      }
    }
    if (exists) known.add(file);
    else known.delete(file);
    if (!exists && !was) return; // created and deleted again within the burst
    onChange({ file, detail: !exists ? "deleted" : was ? "changed" : "created" });
  };
  const queue = (file: string) => {
    clearTimeout(timers.get(file));
    timers.set(
      file,
      setTimeout(() => void check(file), 150),
    );
  };

  const watchers: FSWatcher[] = [];
  const add = (dir: string, recursive: boolean, skip: (name: string) => boolean) => {
    try {
      const w = watch(dir, { recursive }, (_event, name) => {
        if (!name) return;
        const rel = name.toString();
        if (skip(rel)) return;
        queue(path.join(dir, rel));
      });
      w.on("error", () => {});
      watchers.push(w);
    } catch {
      // Folder missing or not watchable: skip it.
    }
  };
  add(root, true, (rel) => IGNORED.test(rel));
  for (const dir of outside) {
    if (isInside(root, dir)) continue;
    add(dir, false, (rel) => HOME_NOISE.test(rel) || isInside(root, path.join(dir, rel)));
  }

  return {
    stop: async () => {
      // Let changes from the last moments arrive.
      await new Promise((r) => setTimeout(r, 400));
      for (const [file, timer] of timers) {
        clearTimeout(timer);
        await check(file);
      }
      for (const w of watchers) w.close();
    },
  };
}

/** Lists project files (skipping ignored folders), up to a limit. */
async function index(dir: string, into: Set<string>, limit = 100_000): Promise<void> {
  const stack = [dir];
  while (stack.length > 0 && into.size < limit) {
    const current = stack.pop() as string;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (IGNORED.test(entry.name)) continue;
      into.add(full);
      if (entry.isDirectory()) stack.push(full);
    }
  }
}

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export interface SecretWatch {
  /** Adds a file to check (e.g. a new `.env`). */
  add(file: string): void;
  /** Runs `read` (Bodycam's own read of the file) without reporting it as a secret read. */
  quiet<T>(file: string, read: () => Promise<T>): Promise<T>;
  stop(): Promise<void>;
}

/**
 * Checks known secret files for a newer last-access time. Systems only move it forward
 * when it is older than the last change (macOS, Linux `relatime`), so each file's access
 * time is set to the year 2000 with `touch -a` when watching starts and after each read
 * seen. Only that time is touched: not the contents, not the change time. Sees reads by
 * programs no hook covers.
 */
export async function watchSecrets(
  files: string[],
  onRead: (file: string) => void,
  every = 300,
): Promise<SecretWatch> {
  const armed = new Map<string, number>();
  const arm = async (file: string) => {
    const s = await stat(file).catch(() => undefined);
    if (!s?.isFile()) return;
    if (s.atimeMs >= s.mtimeMs) await oldAccessTime(file);
    const after = await stat(file).catch(() => undefined);
    if (after) armed.set(file, after.atimeMs);
  };
  const busy = new Set<string>();
  const look = async (file: string) => {
    if (busy.has(file)) return;
    const s = await stat(file).catch(() => undefined);
    const before = armed.get(file);
    if (!s?.isFile() || before === undefined) return;
    if (s.atimeMs > before && s.atimeMs > s.mtimeMs + 1) {
      onRead(file);
      await arm(file);
    } else {
      armed.set(file, s.atimeMs);
    }
  };
  for (const f of files) await arm(f);
  const timer = setInterval(() => {
    for (const f of armed.keys()) void look(f);
  }, every);
  return {
    add: (file) => {
      if (!armed.has(file)) void arm(file);
    },
    quiet: async (file, read) => {
      if (!armed.has(file)) return read();
      await look(file); // report a read that happened before ours
      busy.add(file);
      try {
        return await read();
      } finally {
        await arm(file);
        busy.delete(file);
      }
    },
    stop: async () => {
      clearInterval(timer);
      await Promise.all([...armed.keys()].map(look));
    },
  };
}

/** Sets only the access time (`touch -a` leaves the change time exactly as it was). */
function oldAccessTime(file: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === "win32") return resolve();
    execFile("touch", ["-a", "-t", "200001010000", file], () => resolve());
  });
}

/** `.env` files directly in the project and one level down. */
export async function projectSecretFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of [root, ...(await subfolders(root))]) {
    for (const name of await readdir(dir).catch(() => [])) {
      if (isSecretName(name)) found.push(path.join(dir, name));
    }
  }
  return found;
}

async function subfolders(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && !IGNORED.test(e.name))
    .map((e) => path.join(root, e.name));
}
