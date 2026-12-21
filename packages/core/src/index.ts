export { type Verdict, verifyAll, verifySession } from "./chain.js";
export { checkCommand, type Decision, type GuardAction, RULES } from "./guard.js";
export type { AskMode } from "./guard-server.js";
export { maskSecrets } from "./mask.js";
export { type RecordOptions, type RecordResult, record } from "./record.js";
export {
  buildReport,
  type Report,
  reportHtml,
  reportJson,
  reportMarkdown,
  reportText,
  summarize,
} from "./report.js";
export { listSessions, readSession, type SessionFile, sessionsDir } from "./session.js";
export { parseShellLog } from "./shell-log.js";
export { readSnapshots } from "./snapshot.js";
export { parseStrace } from "./strace.js";
export {
  applyUndo,
  parseTime,
  planUndo,
  type UndoOptions,
  type UndoPlan,
  type UndoStep,
} from "./undo.js";

/** Version of the session log format. Bump when a field changes meaning. */
export const LOG_SCHEMA_VERSION = 1;

/**
 * - `command`: the agent ran a command in a shell (what it typed)
 * - `process`: a program was started (also ones started by scripts)
 * - `fs.write`: a file was created, changed or deleted
 * - `fs.read`: a secret file was read (keys, tokens, `.env`)
 * - `env`: a secret environment variable was read
 * - `network`: a host was contacted
 * - `guard`: a dangerous action was asked about or blocked
 */
export type EventKind =
  "command" | "process" | "fs.write" | "fs.read" | "env" | "network" | "guard";

/** Which way of watching saw the event. */
export type EventSource =
  | "bash"
  | "zsh"
  | "shim"
  | "python"
  | "strace"
  | "files"
  | "secrets"
  | "proxy"
  | "recorder"
  | "guard";

export interface SessionEvent {
  /** Milliseconds since the session started. */
  at: number;
  kind: EventKind;
  /** The command, file path (relative to the project when inside it) or host. */
  target: string;
  source: EventSource;
  /** Extra detail, e.g. `created` / `changed` / `deleted` for `fs.write`. */
  detail?: string;
  /** Working folder of a command, when it differs from the project root. */
  cwd?: string;
}

/** First line of `events.ndjson`. */
export interface SessionHeader {
  schema: number;
  id: string;
  command: string[];
  root: string;
  platform: string;
  startedAt: string;
  /** Ways of watching that were on for this session. */
  layers: EventSource[];
}

/** Last line of `events.ndjson`, written when the agent exits. */
export interface SessionFooter {
  endedAt: string;
  exitCode: number;
  counts: Partial<Record<EventKind, number>>;
  /** Head of the session sealed before this one (see chain.ts). */
  prev?: string;
}
