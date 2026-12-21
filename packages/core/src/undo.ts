import { lstatSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  rmdir,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { hashFile, ObjectStore } from "./objects.js";
import { sessionsDir } from "./session.js";
import { type FileState, readSnapshots } from "./snapshot.js";

export interface UndoOptions {
  /** Put things back as they were at this many ms into the session. Default: the start. */
  to?: number;
  /** Only these paths (files or folders, relative to the project). */
  only?: string[];
  /** Also overwrite files that were changed after the session ended. */
  force?: boolean;
}

export interface UndoStep {
  path: string;
  action: "restore" | "delete";
  /** What the agent did to the path. */
  was: "changed" | "deleted" | "created";
}

export interface UndoPlan {
  steps: UndoStep[];
  /** Changed again after the session (by you?): left alone unless `force`. */
  conflicts: string[];
  /** Too big to have been snapshotted: cannot be brought back. */
  cannot: string[];
  /** Folders to remove because the agent created them and they end up empty. */
  emptyDirs: string[];
  /** Folders that existed at the start and are gone (recreated when undoing to the start). */
  missingDirs: string[];
}

/** Works out what undo would do, without changing anything. */
export async function planUndo(
  root: string,
  id: string,
  options: UndoOptions = {},
): Promise<UndoPlan> {
  const dir = path.join(sessionsDir(root), id);
  const { base, versions } = await readSnapshots(dir);
  const to = options.to ?? -1;
  const wanted = (p: string) =>
    !options.only?.length ||
    options.only.some((o) => p === norm(o) || p.startsWith(`${norm(o)}${path.sep}`));

  const undone = await readUndone(dir);
  const plan: UndoPlan = { steps: [], conflicts: [], cannot: [], emptyDirs: [], missingDirs: [] };
  const byPath = groupByPath(versions);
  const paths = [...byPath.keys()].filter(wanted).sort();
  for (const p of paths) {
    const mine = byPath.get(p) ?? [];
    // As the session left it, or as an earlier undo left it.
    const final =
      p in undone ? (undone[p] ?? undefined) : stateAfter(base.files[p], mine, Infinity);
    const target = stateAfter(base.files[p], mine, to);
    if (same(final, target)) continue;
    if (!options.force && !(await matchesDisk(path.join(root, p), final))) {
      plan.conflicts.push(p);
      continue;
    }
    if (target?.skipped) {
      plan.cannot.push(p);
      continue;
    }
    const was = !final ? "deleted" : !target ? "created" : "changed";
    plan.steps.push({ path: p, action: target ? "restore" : "delete", was });
  }

  if (to < 0) {
    for (const d of base.dirs.filter(wanted)) {
      const exists = await lstat(path.join(root, d)).then(
        () => true,
        () => false,
      );
      if (!exists) plan.missingDirs.push(d);
    }
  }
  // Folders the agent created that only held files undo deletes.
  const baseDirs = new Set(base.dirs);
  const deleted = plan.steps.filter((s) => s.action === "delete").map((s) => s.path);
  const candidates = new Set<string>();
  for (const f of deleted) {
    for (let d = path.dirname(f); d !== "." && !baseDirs.has(d); d = path.dirname(d))
      candidates.add(d);
  }
  plan.emptyDirs = [...candidates].sort((a, b) => b.length - a.length);
  return plan;
}

/** Carries out a plan made by `planUndo`. */
export async function applyUndo(
  root: string,
  id: string,
  plan: UndoPlan,
  options: UndoOptions = {},
): Promise<void> {
  const dir = path.join(sessionsDir(root), id);
  const { base, versions } = await readSnapshots(dir);
  const states: Record<string, FileState | null> = {};
  const store = new ObjectStore(root);
  const byPath = groupByPath(versions);
  const to = options.to ?? -1;
  for (const d of plan.missingDirs) await mkdir(path.join(root, d), { recursive: true });
  // Deletes first, then restores (a restored file may sit where a created folder was).
  // Each phase runs several at a time: one by one is slow on a large undo.
  const deletes = plan.steps.filter((s) => s.action === "delete");
  const restores = plan.steps.filter((s) => s.action === "restore");
  await inParallel(deletes, async (step) => {
    await rm(path.join(root, step.path), { force: true });
    states[step.path] = null;
  });
  await inParallel(restores, async (step) => {
    const file = path.join(root, step.path);
    const target = stateAfter(base.files[step.path], byPath.get(step.path) ?? [], to) as FileState;
    await mkdir(path.dirname(file), { recursive: true });
    if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory())
      await rm(file, { recursive: true, force: true });
    if (target.link !== undefined) {
      await rm(file, { force: true });
      await symlink(target.link, file);
    } else if (target.hash) {
      // Written next to the file, then renamed: the file is never half written.
      await store.writeTo(target.hash, file, target.mode ?? 0o644);
    }
    states[step.path] = target;
  });
  await store.close();
  await appendFile(
    path.join(dir, "undo.ndjson"),
    `${JSON.stringify({ at: new Date().toISOString(), states })}\n`,
  );
  for (const d of plan.emptyDirs) {
    const full = path.join(root, d);
    if ((await readdir(full).catch(() => ["?"])).length === 0) await rmdir(full).catch(() => {});
  }
}

async function inParallel<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  workers = 16,
): Promise<void> {
  let next = 0;
  const run = async () => {
    while (next < items.length) await fn(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, run));
}

function groupByPath<T extends { path: string }>(versions: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const v of versions) {
    const list = map.get(v.path);
    if (list) list.push(v);
    else map.set(v.path, [v]);
  }
  return map;
}

/** What earlier undos left each path as (null = deleted). */
async function readUndone(dir: string): Promise<Record<string, FileState | null>> {
  const text = await readFile(path.join(dir, "undo.ndjson"), "utf8").catch(() => "");
  const out: Record<string, FileState | null> = {};
  for (const line of text.split("\n").filter(Boolean)) {
    Object.assign(out, (JSON.parse(line) as { states: Record<string, FileState | null> }).states);
  }
  return out;
}

function stateAfter(
  start: FileState | undefined,
  versions: { at: number; state?: FileState }[],
  to: number,
): FileState | undefined {
  let state = start;
  for (const v of versions) if (v.at <= to) state = v.state;
  return state;
}

function same(a: FileState | undefined, b: FileState | undefined): boolean {
  if (!a || !b) return a === b;
  return a.hash === b.hash && a.link === b.link && a.mode === b.mode && a.skipped === b.skipped;
}

/** True when the path on disk is still as the session left it. */
async function matchesDisk(file: string, expected: FileState | undefined): Promise<boolean> {
  const s = lstatSync(file, { throwIfNoEntry: false });
  if (!expected) return !s || s.isDirectory();
  if (!s) return false;
  if (expected.link !== undefined)
    return s.isSymbolicLink() && (await readlink(file)) === expected.link;
  if (!s.isFile()) return false;
  if (expected.skipped) return true;
  return (await hashFile(file)) === expected.hash;
}

const norm = (p: string) => path.normalize(p).replace(/[/\\]+$/, "");

/** Reads `1:31.2`, `91.2` or `91s` as milliseconds. */
export function parseTime(text: string): number | undefined {
  const m = text.trim().match(/^(?:(\d+):)?(\d+(?:\.\d+)?)s?$/);
  if (!m?.[2]) return undefined;
  return Math.round((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000);
}
