/** Version of the session log format. Bump when a field changes meaning. */
export const LOG_SCHEMA_VERSION = 1;

/**
 * - `command`: the agent ran a command
 * - `fs.write`: a file or folder was created, changed or deleted
 * - `fs.read`: a sensitive file was read (keys, tokens, `.env`)
 * - `env`: a secret environment variable was read
 * - `network`: a host was contacted
 * - `process`: a program was started
 * - `guard`: a dangerous action was asked about or blocked
 */
export type EventKind =
  "command" | "fs.write" | "fs.read" | "env" | "network" | "process" | "guard";

export interface SessionEvent {
  /** Milliseconds since the session started. */
  at: number;
  kind: EventKind;
  target: string;
}
