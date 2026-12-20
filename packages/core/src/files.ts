import { type FSWatcher, watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Folders inside the project whose changes are not interesting. */
const IGNORED =
  /(^|[/\\])(\.git|node_modules|\.bodycam|\.next|\.turbo|__pycache__|\.venv|\.cache)([/\\]|$)|\.DS_Store$/;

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
  const check = async (file: string) => {
    timers.delete(file);
    const exists = await stat(file).then(
      () => true,
      () => false,
    );
    const was = known.has(file);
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
  stop(): Promise<void>;
}

/**
 * Checks known secret files for a newer last-access time. Any program that reads the
 * file moves it forward (macOS; Linux on the first read after a change), so this sees
 * reads by programs no other hook covers.
 */
export async function watchSecrets(
  files: string[],
  onRead: (file: string) => void,
  every = 300,
): Promise<SecretWatch> {
  const last = new Map<string, number>();
  const look = async (file: string) => {
    const s = await stat(file).catch(() => undefined);
    if (!s?.isFile()) return;
    const before = last.get(file);
    last.set(file, s.atimeMs);
    if (before !== undefined && s.atimeMs > before && s.atimeMs > s.mtimeMs + 1) onRead(file);
  };
  for (const f of files) await look(f);
  const timer = setInterval(() => {
    for (const f of last.keys()) void look(f);
  }, every);
  return {
    add: (file) => {
      if (!last.has(file)) void look(file);
    },
    stop: async () => {
      clearInterval(timer);
      await Promise.all([...last.keys()].map(look));
    },
  };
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
