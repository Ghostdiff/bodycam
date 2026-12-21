import { createWriteStream, lstatSync } from "node:fs";
import { readdir, readFile, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isIgnored, isInside } from "./files.js";
import { ObjectStore } from "./objects.js";

/** Files larger than this are not snapshotted (undo says so). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** One version of one path: its contents (by hash), a link, or gone. */
export interface FileState {
  /** sha256 of the contents, in `.bodycam/objects`. */
  hash?: string;
  /** Target, for a symbolic link. */
  link?: string;
  mode?: number;
  /** Too big to snapshot: undo cannot bring this version back. */
  skipped?: true;
}

/** `base.json`: the project as it was when the session started. Paths are relative. */
export interface Baseline {
  files: Record<string, FileState>;
  dirs: string[];
}

/** A line of `files.ndjson`: a path changed at `at` ms; `state` missing = deleted. */
export interface FileVersion {
  at: number;
  path: string;
  state?: FileState;
}

/** Reads one path's current state, storing its contents. Undefined when it is gone. */
/** Hashes of unchanged files from earlier sessions: path → [size, mtime, ctime, inode, hash]. */
type StatCache = Record<string, [number, number, number, number, string]>;

async function capture(
  store: ObjectStore,
  file: string,
  read: (file: string, fn: () => Promise<string>) => Promise<string>,
  cache?: { old: StatCache; next: StatCache; rel: string },
): Promise<FileState | "dir" | undefined> {
  // No error object for a missing file (thousands after an rm -rf).
  const s = lstatSync(file, { throwIfNoEntry: false });
  if (!s) return undefined;
  if (s.isDirectory()) return "dir";
  if (s.isSymbolicLink()) return { link: await readlink(file) };
  if (!s.isFile()) return undefined;
  const mode = s.mode & 0o777;
  if (s.size > MAX_FILE_BYTES) return { skipped: true, mode };
  const key: [number, number, number, number] = [s.size, s.mtimeMs, s.ctimeMs, s.ino];
  const hit = cache?.old[cache.rel];
  if (hit && key.every((v, i) => hit[i] === v) && (await store.has(hit[4]))) {
    if (cache) cache.next[cache.rel] = hit;
    return { hash: hit[4], mode };
  }
  try {
    const hash = await read(file, () => store.storeFile(file, s.size));
    if (cache) cache.next[cache.rel] = [...key, hash];
    return { hash, mode };
  } catch {
    return undefined; // gone while copying
  }
}

export interface SessionSnapshots {
  /** Records a change to a path inside the project (call after a change is seen). */
  changed(file: string, at: number): Promise<void>;
  /** Waits for snapshots in progress and closes the log. */
  close(): Promise<void>;
  /** Number of files in the starting snapshot, and how long it took. */
  baseline: { files: number; skipped: number; ms: number };
}

/**
 * Snapshots the whole project (except ignored folders) when a session starts, then each
 * new version of a file as the agent changes it. Enough to put any path back as it was
 * at any moment of the session.
 */
export async function startSnapshots(
  root: string,
  sessionDir: string,
  read: (file: string, fn: () => Promise<string>) => Promise<string> = (_f, fn) => fn(),
): Promise<SessionSnapshots> {
  const t0 = Date.now();
  const store = new ObjectStore(root);
  const base: Baseline = { files: {}, dirs: [] };
  const stack = [root];
  const found: [string, string][] = [];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (isIgnored(rel)) continue;
      if (entry.isDirectory()) {
        base.dirs.push(rel);
        stack.push(full);
      } else {
        found.push([rel, full]);
      }
    }
  }
  // Copy several files at a time; a large project would be slow one by one. Files whose
  // size, times and inode match the last session reuse its hash without being read.
  const cacheFile = path.join(root, ".bodycam", "stat-cache.json");
  const old = JSON.parse(await readFile(cacheFile, "utf8").catch(() => "{}")) as StatCache;
  const fresh: StatCache = {};
  let skipped = 0;
  let next = 0;
  const worker = async () => {
    while (next < found.length) {
      const [rel, full] = found[next++] as [string, string];
      const state = await capture(store, full, (_f, fn) => fn(), { old, next: fresh, rel });
      if (state && state !== "dir") {
        base.files[rel] = state;
        if (state.skipped) skipped++;
      }
    }
  };
  await store.startPack(path.basename(sessionDir));
  await Promise.all(Array.from({ length: 16 }, worker));
  await store.endPack();
  await writeFile(cacheFile, JSON.stringify(fresh));
  await writeFile(path.join(sessionDir, "base.json"), JSON.stringify(base));

  // Current known state, to find files under a deleted folder.
  const current = new Map(Object.entries(base.files));
  const dirs = new Set(base.dirs);
  const log = createWriteStream(path.join(sessionDir, "files.ndjson"), { flags: "w" });
  let chain = Promise.resolve();
  const write = (version: FileVersion) => {
    if (version.state) current.set(version.path, version.state);
    else current.delete(version.path);
    log.write(`${JSON.stringify(version)}\n`);
  };
  const handle = async (file: string, at: number) => {
    const rel = path.relative(root, file);
    if (!isInside(root, file) || rel === "" || isIgnored(rel)) return;
    const state = await capture(store, file, read);
    if (state === undefined) {
      if (current.has(rel)) write({ at, path: rel });
      if (dirs.delete(rel)) {
        // A folder went: so did every file under it, reported or not.
        const prefix = `${rel}${path.sep}`;
        for (const known of [...current.keys()])
          if (known.startsWith(prefix)) write({ at, path: known });
        for (const d of [...dirs]) if (d.startsWith(prefix)) dirs.delete(d);
      }
    } else if (state === "dir") {
      dirs.add(rel);
      // A new or moved folder: pick up files the watcher may not report one by one.
      for (const entry of await readdir(file, { withFileTypes: true }).catch(() => [])) {
        await handle(path.join(file, entry.name), at);
      }
    } else if (!sameState(current.get(rel), state)) {
      write({ at, path: rel, state });
    }
  };
  return {
    changed: (file, at) => {
      chain = chain.then(() => handle(file, at)).catch(() => {});
      return chain;
    },
    close: async () => {
      await chain;
      await new Promise<void>((resolve) => log.end(resolve));
    },
    baseline: { files: Object.keys(base.files).length, skipped, ms: Date.now() - t0 },
  };
}

function sameState(a: FileState | undefined, b: FileState): boolean {
  return (
    !!a && a.hash === b.hash && a.link === b.link && a.mode === b.mode && a.skipped === b.skipped
  );
}

/** Reads a session's starting snapshot and file versions. */
export async function readSnapshots(
  sessionDir: string,
): Promise<{ base: Baseline; versions: FileVersion[] }> {
  const base = JSON.parse(await readFile(path.join(sessionDir, "base.json"), "utf8")) as Baseline;
  const text = await readFile(path.join(sessionDir, "files.ndjson"), "utf8").catch(() => "");
  const versions = text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as FileVersion);
  return { base, versions };
}
