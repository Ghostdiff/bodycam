import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { listSessions, sessionsDir } from "./session.js";

/** Start of the chain, before the first session of a project. */
export const GENESIS = "0".repeat(64);

/**
 * Seals the lines of a session: each line gets `h`, the sha256 of the previous line's `h`
 * and the line itself. Changing, removing or reordering any line breaks every `h` after it.
 * The first line follows `prev`, the last `h` of the session before, so sessions form one
 * chain too. Returns the text to write and the last `h` (the head).
 */
export function seal(lines: object[], prev: string): { text: string; head: string } {
  let h = prev;
  const out: string[] = [];
  for (const line of lines) {
    const json = JSON.stringify(line);
    h = createHash("sha256").update(h).update(json).digest("hex");
    // `h` goes last, so the line without it is exactly what was hashed.
    out.push(`${json.slice(0, -1)}${json.length > 2 ? "," : ""}"h":"${h}"}`);
  }
  return { text: `${out.join("\n")}\n`, head: h };
}

const headFile = (root: string) => path.join(root, ".bodycam", "head");

/** The head of the last sealed session in the project. */
export async function readHead(root: string): Promise<string> {
  const text = await readFile(headFile(root), "utf8").catch(() => "");
  return /^[0-9a-f]{64}/.exec(text.trim().split(/\s+/).at(-1) ?? "")?.[0] ?? GENESIS;
}

export async function writeHead(root: string, id: string, head: string): Promise<void> {
  await writeFile(headFile(root), `${id} ${head}\n`);
}

export type Verdict =
  { ok: true; id: string; head: string; prev: string } | { ok: false; id: string; problem: string };

/** Checks one session's seal. */
export async function verifySession(root: string, id: string): Promise<Verdict> {
  const text = await readFile(path.join(sessionsDir(root), id, "events.ndjson"), "utf8").catch(
    () => undefined,
  );
  if (text === undefined) return { ok: false, id, problem: "events.ndjson is missing" };
  const lines = text.split("\n").filter(Boolean);
  const last = parse(lines.at(-1));
  if (!last || typeof last.prev !== "string" || typeof last.h !== "string") {
    return {
      ok: false,
      id,
      problem: "not sealed (the recording did not finish, or an older version made it)",
    };
  }
  const prev = last.prev;
  let h = prev;
  for (const [i, line] of lines.entries()) {
    const m = /,?"h":"([0-9a-f]{64})"\}$/.exec(line);
    if (!m) return { ok: false, id, problem: `line ${i + 1} has no seal` };
    const json = `${line.slice(0, m.index)}}`;
    h = createHash("sha256").update(h).update(json).digest("hex");
    if (h !== m[1])
      return { ok: false, id, problem: `line ${i + 1} was changed, or a line before it was` };
  }
  return { ok: true, id, head: h, prev };
}

/** Checks every session of the project, oldest first, and the links between them. */
export async function verifyAll(
  root: string,
): Promise<{ verdicts: Verdict[]; problems: string[] }> {
  const ids = (await listSessions(root)).reverse();
  const verdicts: Verdict[] = [];
  const problems: string[] = [];
  let before: string | undefined;
  for (const id of ids) {
    const v = await verifySession(root, id);
    verdicts.push(v);
    if (!v.ok) {
      problems.push(`${id}: ${v.problem}`);
      continue;
    }
    if (before !== undefined && v.prev !== before) {
      problems.push(`${id}: the session before it is missing or was changed`);
    }
    before = v.head;
  }
  const head = await readHead(root);
  if (before !== undefined && head !== before) {
    problems.push(
      "the newest sealed session is not the last one recorded: a later session was removed",
    );
  }
  return { verdicts, problems };
}

function parse(line: string | undefined): Record<string, unknown> | undefined {
  try {
    return line ? (JSON.parse(line) as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
