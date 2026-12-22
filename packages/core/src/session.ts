import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { SessionEvent, SessionFooter, SessionHeader } from "./index.js";

/** Where a project's recordings are kept. */
export const sessionsDir = (root: string) => path.join(root, ".bodycam", "sessions");

/** A new session id that sorts by time: `20261221-143005-a1b2`. */
export function newSessionId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${Math.random().toString(16).slice(2, 6)}`;
}

/** Session ids in a project, newest first. */
export async function listSessions(root: string): Promise<string[]> {
  const entries = await readdir(sessionsDir(root), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
}

export interface SessionFile {
  header: SessionHeader;
  events: SessionEvent[];
  /** Missing when the recorder was stopped before the agent exited. */
  footer?: SessionFooter;
}

/** Reads `events.ndjson` of a session. */
export async function readSession(root: string, id: string): Promise<SessionFile> {
  const text = await readFile(path.join(sessionsDir(root), id, "events.ndjson"), "utf8");
  const lines = text
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      // The seal (`h`) is for `bodycam verify`, not for readers.
      const { h: _seal, ...rest } = JSON.parse(l) as Record<string, unknown>;
      return rest;
    });
  const [header, ...rest] = lines;
  if (!header || header.schema === undefined) throw new Error(`Session ${id} has no header line.`);
  const last = rest.at(-1);
  const footer = last && "endedAt" in last ? (last as unknown as SessionFooter) : undefined;
  const events = (footer ? rest.slice(0, -1) : rest) as unknown as SessionEvent[];
  return footer
    ? { header: header as unknown as SessionHeader, events, footer }
    : { header: header as unknown as SessionHeader, events };
}
