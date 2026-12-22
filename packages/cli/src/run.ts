import { readFileSync } from "node:fs";
import {
  type AskMode,
  applyUndo,
  buildReport,
  type EventKind,
  type GuardAction,
  listSessions,
  parseTime,
  planUndo,
  RULES,
  readSession,
  record,
  reportHtml,
  reportJson,
  reportMarkdown,
  reportText,
  type SessionEvent,
  type SessionFile,
  type UndoOptions,
  type UndoPlan,
  verifyAll,
} from "@ghostdiff/bodycam-core";

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const HELP = `bodycam — a bodycam for your AI agent

Usage:
  bodycam run -- <agent> [args]   Record an agent session (e.g. bodycam run -- claude)
      --no-guard                    Do not stop dangerous commands, only record them
      --no-undo                     Do not snapshot files (undo will not work)
      --ask=block                   Block "ask" commands without showing a dialog
      --allow <rule>                Let a guard rule through (repeatable)
  bodycam report [session]        One-page summary of a session (default: the last one)
      --md | --json | --html        ...as Markdown, JSON or a web page
      -o <file>                     ...written to a file
  bodycam show [session]          Full timeline of a session
  bodycam verify                  Check that no recording was changed afterwards
  bodycam list                    Recorded sessions in this project
  bodycam undo [session]          Put back files the agent changed, created or deleted
      --to <m:ss>                   ...as they were at that moment of the timeline
      --only <path>                 ...only this file or folder (repeatable)
      --dry-run                     Show what would change, change nothing
      --yes                         Do not ask first
      --force                       Also overwrite files changed after the session
  bodycam --version               Print the version

Guard rules can also be set per project in .bodycam.json:
  { "guard": { "infra-destroy": "allow", "package-publish": "block" } }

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

/** Asks a yes/no question; undefined when no one can answer (not a terminal). */
export type Ask = (question: string) => Promise<boolean | undefined>;

const askTerminal: Ask = async (question) => {
  if (!process.stdin.isTTY) return undefined;
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(question);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
};

export async function main(
  args: string[],
  cwd = process.cwd(),
  ask: Ask = askTerminal,
): Promise<RunResult> {
  const [first, ...rest] = args;
  if (first === "undo") return undo(rest, cwd, ask);
  if (first === "run") {
    const overrides: Record<string, GuardAction> = {};
    let guard = true;
    let snapshots = true;
    let askMode: AskMode = "dialog";
    let i = 0;
    for (; i < rest.length; i++) {
      const a = rest[i] as string;
      if (a === "--") {
        i++;
        break;
      }
      if (a === "--no-guard") guard = false;
      else if (a === "--no-undo") snapshots = false;
      else if (a === "--ask=block") askMode = "block";
      else if (a === "--ask=dialog") askMode = "dialog";
      else if (a === "--allow" && rest[i + 1]) {
        const id = rest[++i] as string;
        if (!RULES.some((r) => r.id === id)) {
          return fail(`Unknown guard rule "${id}". Rules: ${RULES.map((r) => r.id).join(", ")}`);
        }
        overrides[id] = "allow";
      } else if (a.startsWith("-")) return fail(`Unknown option "${a}" for run.`);
      else break;
    }
    const command = rest.slice(i);
    if (command.length === 0) {
      return {
        stdout: "",
        stderr: "Give the agent to record: bodycam run -- claude\n",
        exitCode: 1,
      };
    }
    const result = await record({
      command,
      root: cwd,
      snapshots,
      guard: guard ? { overrides, ask: askMode } : false,
    });
    const r = await buildReport(cwd, result.id);
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const changed = r.files.created.length + r.files.changed.length + r.files.deleted.length;
    const summary =
      `bodycam: ${plural(r.commands, "command")}, ${plural(changed, "file")} changed, ` +
      `${plural(r.secrets.length, "secret")} read, ${plural(r.network.length, "host")} contacted` +
      `${r.stopped.length ? `, ${plural(r.stopped.length, "dangerous command")} stopped` : ""}.\n` +
      `bodycam: see it with: bodycam report ${result.id}\n`;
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
  if (first === "report") return report(rest, cwd);
  if (first === "verify") {
    const { verdicts, problems } = await verifyAll(cwd);
    if (verdicts.length === 0)
      return { stdout: "", stderr: "No sessions recorded in this project yet.\n", exitCode: 1 };
    const sealed = verdicts.filter((v) => v.ok).length;
    if (problems.length === 0) {
      return {
        stdout: `All ${sealed} sessions are sealed and unchanged since recording.\n`,
        stderr: "",
        exitCode: 0,
      };
    }
    const broken = problems.filter((p) => !p.includes("not sealed"));
    const text = `${sealed} of ${verdicts.length} sessions sealed and unchanged.\n${problems.map((p) => `  ${p}`).join("\n")}\n`;
    return broken.length > 0
      ? { stdout: "", stderr: `PROBLEM: ${text}`, exitCode: 2 }
      : { stdout: text, stderr: "", exitCode: 0 };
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

async function report(args: string[], cwd: string): Promise<RunResult> {
  let format: "text" | "md" | "json" | "html" = "text";
  let outFile: string | undefined;
  let id: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--md" || a === "--markdown") format = "md";
    else if (a === "--json") format = "json";
    else if (a === "--html") format = "html";
    else if ((a === "-o" || a === "--out") && args[i + 1]) outFile = args[++i];
    else if (a.startsWith("-")) return fail(`Unknown option "${a}" for report.`);
    else id = a;
  }
  id ??= (await listSessions(cwd))[0];
  if (!id) return fail("No sessions recorded in this project yet.");
  const session = await readSession(cwd, id).catch(() => undefined);
  if (!session) return fail(`No session "${id}" in ${cwd}.`);
  const r = await buildReport(cwd, id);
  const text =
    format === "md"
      ? reportMarkdown(r, session)
      : format === "json"
        ? reportJson(r, session)
        : format === "html"
          ? reportHtml(r, session)
          : reportText(r);
  if (outFile) {
    const { writeFile } = await import("node:fs/promises");
    const { resolve } = await import("node:path");
    await writeFile(resolve(cwd, outFile), text);
    return { stdout: `Wrote ${outFile}\n`, stderr: "", exitCode: 0 };
  }
  return { stdout: text, stderr: "", exitCode: 0 };
}

async function undo(args: string[], cwd: string, ask: Ask): Promise<RunResult> {
  const options: UndoOptions = {};
  const only: string[] = [];
  let id: string | undefined;
  let dryRun = false;
  let yes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--dry-run") dryRun = true;
    else if (a === "--yes" || a === "-y") yes = true;
    else if (a === "--force") options.force = true;
    else if (a === "--to") {
      const ms = parseTime(args[++i] ?? "");
      if (ms === undefined) return fail("--to needs a time from the timeline, like 1:31.2");
      options.to = ms;
    } else if (a === "--only") {
      const p = args[++i];
      if (!p) return fail("--only needs a path");
      only.push(p);
    } else if (a.startsWith("-")) return fail(`Unknown option ${a}`);
    else id = a;
  }
  if (only.length > 0) options.only = only;
  id ??= (await listSessions(cwd))[0];
  if (!id) return fail("No sessions recorded in this project yet.");
  let plan: UndoPlan;
  try {
    plan = await planUndo(cwd, id, options);
  } catch {
    return fail(`Session "${id}" has no snapshots (recorded without undo, or not found).`);
  }
  const lines = [
    `Undo session ${id}${options.to !== undefined ? ` back to ${args[args.indexOf("--to") + 1]}` : " back to its start"}:`,
  ];
  for (const s of plan.steps) {
    const verb =
      s.action === "delete" ? "delete  " : s.was === "deleted" ? "bring back" : "restore ";
    lines.push(`  ${verb}  ${s.path}${s.action === "delete" ? "  (the agent created it)" : ""}`);
  }
  for (const d of plan.missingDirs) lines.push(`  bring back  ${d}/`);
  for (const c of plan.conflicts)
    lines.push(`  skip      ${c}  (changed after the session; --force to overwrite)`);
  for (const c of plan.cannot) lines.push(`  cannot    ${c}  (over 50 MB, not snapshotted)`);
  const work = plan.steps.length + plan.missingDirs.length;
  if (work === 0) {
    lines.push("  nothing to undo.");
    return {
      stdout: `${lines.join("\n")}\n`,
      stderr: "",
      exitCode: plan.conflicts.length > 0 ? 1 : 0,
    };
  }
  const text = `${lines.join("\n")}\n`;
  if (dryRun) return { stdout: `${text}(dry run: nothing changed)\n`, stderr: "", exitCode: 0 };
  if (!yes) {
    const ok = await ask(`${text}Undo these ${work} changes? [y/N] `);
    if (ok === undefined)
      return { stdout: text, stderr: "Add --yes to undo without a question.\n", exitCode: 1 };
    if (!ok) return { stdout: "", stderr: "Nothing changed.\n", exitCode: 1 };
  }
  await applyUndo(cwd, id, plan, options);
  return {
    stdout: `${yes ? text : ""}Done: ${work} ${work === 1 ? "change" : "changes"} undone.\n`,
    stderr: "",
    exitCode: 0,
  };
}

const fail = (message: string): RunResult => ({ stdout: "", stderr: `${message}\n`, exitCode: 1 });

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
