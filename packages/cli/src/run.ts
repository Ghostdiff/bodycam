import { readFileSync } from "node:fs";
import {
  type EventKind,
  listSessions,
  readSession,
  record,
  type SessionEvent,
  type SessionFile,
} from "@ghostdiff/bodycam-core";

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const HELP = `bodycam — a bodycam for your AI agent

Usage:
  bodycam run -- <agent> [args]   Record an agent session (e.g. bodycam run -- claude)
  bodycam show [session]          What happened in a session (default: the last one)
  bodycam list                    Recorded sessions in this project
  bodycam undo                    Roll back what the agent changed (coming soon)
  bodycam --version               Print the version

Recordings stay on this machine, in .bodycam/ in the project. Secret values are masked.
`;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

/** Commands that answer at once. `main` handles the rest. */
export function run(args: string[]): RunResult {
  const [first] = args;
  if (first === "--version" || first === "-v") {
    return { stdout: `${version()}\n`, stderr: "", exitCode: 0 };
  }
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    return { stdout: HELP, stderr: "", exitCode: 0 };
  }
  return { stdout: "", stderr: `Unknown command "${first}".\n\n${HELP}`, exitCode: 1 };
}

export async function main(args: string[], cwd = process.cwd()): Promise<RunResult> {
  const [first, ...rest] = args;
  if (first === "run") {
    const command = rest[0] === "--" ? rest.slice(1) : rest;
    if (command.length === 0) {
      return {
        stdout: "",
        stderr: "Give the agent to record: bodycam run -- claude\n",
        exitCode: 1,
      };
    }
    const result = await record({ command, root: cwd });
    const c = result.counts;
    const summary =
      `bodycam: recorded ${c.command ?? 0} commands, ${c.process ?? 0} programs, ${c["fs.write"] ?? 0} file changes, ` +
      `${c["fs.read"] ?? 0} secret reads, ${c.network ?? 0} network contacts.\n` +
      `bodycam: see it with: bodycam show ${result.id}\n`;
    return { stdout: "", stderr: summary, exitCode: result.exitCode };
  }
  if (first === "list") {
    const ids = await listSessions(cwd);
    if (ids.length === 0)
      return { stdout: "No sessions recorded in this project yet.\n", stderr: "", exitCode: 0 };
    const lines = await Promise.all(
      ids.map(async (id) => {
        const s = await readSession(cwd, id).catch(() => undefined);
        return s ? `${id}  ${s.header.command.join(" ")}  ${countLine(s)}` : `${id}  (unreadable)`;
      }),
    );
    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }
  if (first === "show") {
    const id = rest[0] ?? (await listSessions(cwd))[0];
    if (!id)
      return { stdout: "", stderr: "No sessions recorded in this project yet.\n", exitCode: 1 };
    const session = await readSession(cwd, id).catch(() => undefined);
    if (!session) return { stdout: "", stderr: `No session "${id}" in ${cwd}.\n`, exitCode: 1 };
    return { stdout: formatSession(session), stderr: "", exitCode: 0 };
  }
  return run(args);
}

const LABEL: Record<EventKind, string> = {
  command: "ran",
  process: "started",
  "fs.write": "file",
  "fs.read": "SECRET",
  env: "SECRET",
  network: "net",
  guard: "GUARD",
};

export function formatSession({ header, events, footer }: SessionFile): string {
  const lines = [
    `Session ${header.id}: ${header.command.join(" ")}`,
    `Started ${header.startedAt} in ${header.root}`,
    `Watching: ${header.layers.join(", ")}`,
    "",
  ];
  for (const e of events) lines.push(formatEvent(e));
  lines.push("");
  lines.push(
    footer
      ? `Ended ${footer.endedAt}, exit code ${footer.exitCode}. ${countLine({ header, events, footer })}`
      : "The recording did not finish (the recorder was stopped).",
  );
  return `${lines.join("\n")}\n`;
}

function formatEvent(e: SessionEvent): string {
  const s = e.at / 1000;
  const time = `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
  const label = e.kind === "fs.write" && e.detail === "deleted" ? "DELETED" : LABEL[e.kind];
  const detail =
    e.kind === "fs.write" && e.detail !== "deleted"
      ? ` (${e.detail})`
      : e.detail && e.kind !== "fs.write"
        ? ` (${e.detail})`
        : "";
  const where = e.cwd ? `  [in ${e.cwd}]` : "";
  const text = e.target.length > 160 ? `${e.target.slice(0, 157)}...` : e.target;
  return `${time.padStart(7)}  ${label.padEnd(7)}  ${text.replace(/\n/g, " ⏎ ")}${detail}${where}`;
}

function countLine({ footer, events }: SessionFile): string {
  const c: Partial<Record<EventKind, number>> = footer?.counts ?? {};
  if (!footer) for (const e of events) c[e.kind] = (c[e.kind] ?? 0) + 1;
  return `${c.command ?? 0} commands, ${c["fs.write"] ?? 0} file changes, ${c["fs.read"] ?? 0} secret reads, ${c.network ?? 0} network contacts.`;
}
