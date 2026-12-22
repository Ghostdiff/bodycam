import { access } from "node:fs/promises";
import path from "node:path";
import { verifySession } from "./chain.js";
import { segments } from "./guard.js";
import type { SessionEvent } from "./index.js";
import { readSession, type SessionFile, sessionsDir } from "./session.js";

/** One session on one page. */
export interface Report {
  id: string;
  agent: string;
  root: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
  /** Ways of watching that were on. */
  layers: string[];
  commands: number;
  /** Programs that ran, most used first. */
  programs: string[];
  files: { created: string[]; changed: string[]; deleted: string[] };
  /** Files changed outside the project (undo cannot bring these back). */
  outside: string[];
  secrets: string[];
  network: string[];
  stopped: { at: number; command: string; why: string }[];
  /** Asked, and the user said yes. */
  allowed: { at: number; command: string; why: string }[];
  undo: boolean;
  /** `sealed`: no line changed since recording. */
  integrity: { state: "sealed" | "broken" | "not sealed"; detail?: string };
}

/** Shell words that are not programs worth listing. */
const NOT_PROGRAMS = new Set([
  "cd",
  "echo",
  "printf",
  "export",
  "unset",
  "set",
  "local",
  "return",
  "exit",
  "true",
  "false",
  ":",
  "[",
  "[[",
  "test",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "while",
  "do",
  "done",
  "case",
  "esac",
  "in",
  "read",
  "shift",
  "source",
  ".",
  "eval",
  "exec",
  "builtin",
  "command",
  "type",
  "which",
  "trap",
  "wait",
  "sleep",
  "pwd",
  "alias",
  "declare",
  "typeset",
  "let",
  "function",
  "time",
  "!",
]);

export async function buildReport(root: string, id: string): Promise<Report> {
  const session = await readSession(root, id);
  const dir = path.join(sessionsDir(root), id);
  const undo = await access(path.join(dir, "base.json")).then(
    () => true,
    () => false,
  );
  const v = await verifySession(root, id);
  const integrity: Report["integrity"] = v.ok
    ? { state: "sealed" }
    : v.problem.startsWith("not sealed")
      ? { state: "not sealed", detail: v.problem }
      : { state: "broken", detail: v.problem };
  return summarize(session, undo, integrity);
}

export function summarize(
  { header, events, footer }: SessionFile,
  undo = false,
  integrity: Report["integrity"] = { state: "not sealed" },
): Report {
  const programs = new Map<string, number>();
  const count = (name: string | undefined) => {
    if (!name) return;
    const base = path.basename(name);
    if (
      !base ||
      NOT_PROGRAMS.has(base) ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(base) ||
      !/^[\w.+-]+$/.test(base)
    )
      return;
    programs.set(base, (programs.get(base) ?? 0) + 1);
  };
  // The last state of each path wins: created then deleted is not worth listing.
  const fileState = new Map<string, string>();
  const outside = new Set<string>();
  const secrets = new Set<string>();
  const network = new Set<string>();
  const stopped: Report["stopped"] = [];
  const allowed: Report["allowed"] = [];
  let commands = 0;
  // A shell start seen by two layers (Python and strace) within half a second counts once.
  const shellStarts = new Map<string, number>();
  for (const e of events) {
    switch (e.kind) {
      case "command":
        commands++;
        for (const seg of segments(e.target)) count(seg.argv[0]);
        break;
      case "process":
        // Shells already counted the commands they ran.
        if (e.source === "bash" || e.source === "zsh") break;
        // `sh -c '…'` started by a program (Python's subprocess, Node's exec) is a command.
        if (e.source !== "recorder" && /^(\S*\/)?(sh|bash|zsh|dash) -c /.test(e.target)) {
          const key = e.target
            .replace(/^\S*\//, "")
            .replace(/['"\\]/g, "")
            .replace(/\s+/g, " ");
          const seen = shellStarts.get(key);
          shellStarts.set(key, e.at);
          if (seen !== undefined && Math.abs(e.at - seen) < 500) break;
          commands++;
          for (const seg of segments(e.target)) count(seg.argv[0]);
        } else count(e.target.split(/\s+/)[0]);
        break;
      case "fs.write":
        if (isOutside(e.target)) outside.add(e.target);
        else fileState.set(e.target, merge(fileState.get(e.target), e.detail ?? "changed"));
        break;
      case "fs.read":
      case "env":
        secrets.add(e.target);
        break;
      case "network":
        network.add(e.target);
        break;
      case "guard":
        (e.detail?.startsWith("allowed") ? allowed : stopped).push({
          at: e.at,
          command: e.target,
          why: (e.detail ?? "").replace(/^[^:]*:\s*/, ""),
        });
        break;
    }
  }
  const files = { created: [] as string[], changed: [] as string[], deleted: [] as string[] };
  // A path with other paths under it is a folder: its files are listed.
  const all = [...fileState.keys()];
  const isFolder = (p: string) => all.some((o) => o.startsWith(`${p}/`));
  for (const [file, state] of [...fileState].sort(([a], [b]) => a.localeCompare(b))) {
    if (isFolder(file)) continue;
    if (state === "created") files.created.push(file);
    else if (state === "deleted") files.deleted.push(file);
    else if (state === "changed") files.changed.push(file);
  }
  const report: Report = {
    id: header.id,
    agent: header.command.join(" "),
    root: header.root,
    startedAt: header.startedAt,
    layers: header.layers,
    commands,
    programs: [...programs].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p),
    files,
    outside: [...outside].sort(),
    secrets: [...secrets].sort(),
    network: [...network].sort(),
    stopped,
    allowed,
    undo,
    integrity,
  };
  if (footer) {
    report.endedAt = footer.endedAt;
    report.durationMs = Date.parse(footer.endedAt) - Date.parse(header.startedAt);
    report.exitCode = footer.exitCode;
  }
  return report;
}

/** created → deleted is nothing; deleted → created is a change. */
function merge(before: string | undefined, now: string): string {
  if (!before) return now;
  if (before === "created") return now === "deleted" ? "gone" : "created";
  if (before === "gone") return now === "deleted" ? "gone" : "created";
  if (before === "deleted") return now === "deleted" ? "deleted" : "changed";
  return now === "deleted" ? "deleted" : "changed";
}

const isOutside = (target: string) => target.startsWith("~") || path.isAbsolute(target);

export function duration(ms: number | undefined): string {
  if (ms === undefined) return "unfinished";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function clock(at: number): string {
  const s = at / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
}

const list = (items: string[], max = 6) =>
  items.length === 0
    ? "none"
    : items.length <= max
      ? items.join(", ")
      : `${items.slice(0, max).join(", ")} and ${items.length - max} more`;

/** The short summary for the terminal. */
export function reportText(r: Report): string {
  const f = r.files;
  const changes = f.created.length + f.changed.length + f.deleted.length;
  const lines = [
    `Session ${r.id} · ${r.agent} · ${duration(r.durationMs)}${r.exitCode !== undefined ? ` · exit ${r.exitCode}` : ""}`,
    "",
    `  Commands       ${r.commands}`,
    `  Programs       ${list(r.programs, 10)}`,
    `  Files          ${changes === 0 ? "none changed" : `${f.created.length} created, ${f.changed.length} changed, ${f.deleted.length} deleted`}`,
  ];
  if (f.deleted.length > 0) lines.push(`    deleted      ${list(f.deleted)}`);
  if (r.outside.length > 0)
    lines.push(`  Outside        ${list(r.outside)}   ← undo cannot bring these back`);
  lines.push(`  Secrets read   ${list(r.secrets)}`);
  lines.push(`  Network        ${list(r.network)}`);
  if (r.stopped.length === 0) lines.push("  Stopped        nothing");
  for (const s of r.stopped)
    lines.push(`  Stopped        ${clock(s.at)}  ${short(s.command)}   (${s.why})`);
  for (const s of r.allowed) lines.push(`  Allowed by you ${clock(s.at)}  ${short(s.command)}`);
  lines.push("");
  lines.push(
    r.integrity.state === "sealed"
      ? "  Log            sealed, unchanged since recording"
      : r.integrity.state === "broken"
        ? `  Log            CHANGED AFTER RECORDING: ${r.integrity.detail}`
        : "  Log            not sealed",
  );
  if (r.undo && changes > 0) lines.push(`  Undo all       bodycam undo ${r.id}`);
  lines.push(`  Full timeline  bodycam show ${r.id}`);
  return `${lines.join("\n")}\n`;
}

const short = (s: string, max = 100) => {
  const one = s.replace(/\s*\n\s*/g, " ⏎ ");
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const KIND: Record<SessionEvent["kind"], string> = {
  command: "ran",
  process: "started",
  "fs.write": "file",
  "fs.read": "secret read",
  env: "secret",
  network: "network",
  guard: "stopped",
};

function kindOf(e: SessionEvent): string {
  if (e.kind === "fs.write")
    return e.detail === "deleted" ? "deleted" : e.detail === "created" ? "created" : "changed";
  if (e.kind === "guard" && e.detail?.startsWith("allowed")) return "allowed";
  return KIND[e.kind];
}

/** A Markdown page: summary, then the timeline. For pull requests, tickets and audits. */
export function reportMarkdown(r: Report, session: SessionFile): string {
  const md = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ⏎ ").replace(/`/g, "ˋ");
  const code = (items: string[]) =>
    items.length ? items.map((i) => `\`${md(i)}\``).join(", ") : "none";
  const f = r.files;
  const out = [
    `# Agent session ${r.id}`,
    "",
    `**Agent:** \`${md(r.agent)}\`  `,
    `**Started:** ${r.startedAt} · **Length:** ${duration(r.durationMs)}${r.exitCode !== undefined ? ` · **Exit code:** ${r.exitCode}` : ""}  `,
    `**Log:** ${r.integrity.state === "sealed" ? "sealed, unchanged since recording" : r.integrity.state === "broken" ? `**changed after recording** (${r.integrity.detail})` : "not sealed"}`,
    "",
    "## Summary",
    "",
    "| | |",
    "|---|---|",
    `| Commands | ${r.commands} |`,
    `| Programs | ${code(r.programs)} |`,
    `| Files created | ${code(f.created)} |`,
    `| Files changed | ${code(f.changed)} |`,
    `| Files deleted | ${code(f.deleted)} |`,
    `| Changed outside the project | ${code(r.outside)} |`,
    `| Secrets read | ${code(r.secrets)} |`,
    `| Network | ${code(r.network)} |`,
    "",
  ];
  if (r.stopped.length + r.allowed.length > 0) {
    out.push("## Dangerous commands", "", "| Time | Command | What happened |", "|---|---|---|");
    for (const s of r.stopped)
      out.push(`| ${clock(s.at)} | \`${md(short(s.command, 200))}\` | stopped: ${md(s.why)} |`);
    for (const s of r.allowed)
      out.push(
        `| ${clock(s.at)} | \`${md(short(s.command, 200))}\` | allowed by the user: ${md(s.why)} |`,
      );
    out.push("");
  }
  out.push("## Timeline", "", "| Time | What | Detail |", "|---|---|---|");
  for (const e of session.events) {
    out.push(
      `| ${clock(e.at)} | ${kindOf(e)} | \`${md(short(e.target, 200))}\`${e.cwd && e.cwd !== "." ? ` in \`${md(e.cwd)}\`` : ""} |`,
    );
  }
  out.push(
    "",
    `_Recorded by Ghost Bodycam. Watching: ${r.layers.join(", ")}. Secret values are masked._`,
    "",
  );
  return out.join("\n");
}

/** The report and every event, for other tools. */
export function reportJson(r: Report, session: SessionFile): string {
  return `${JSON.stringify({ report: r, events: session.events }, null, 2)}\n`;
}

/** One self-contained HTML page (no outside files, works offline). */
export function reportHtml(r: Report, session: SessionFile): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const chips = (items: string[], cls = "") =>
    items.length
      ? items.map((i) => `<code class="${cls}">${esc(i)}</code>`).join(" ")
      : `<span class="muted">none</span>`;
  const f = r.files;
  const seal =
    r.integrity.state === "sealed"
      ? `<span class="ok">Sealed: unchanged since recording</span>`
      : r.integrity.state === "broken"
        ? `<span class="bad">Changed after recording: ${esc(r.integrity.detail ?? "")}</span>`
        : `<span class="muted">Not sealed</span>`;
  const stat = (n: number, label: string, cls = "") =>
    `<div class="stat ${cls}"><b>${n}</b><span>${label}</span></div>`;
  const danger = [
    ...r.stopped.map(
      (s) =>
        `<tr><td>${clock(s.at)}</td><td><code>${esc(short(s.command, 300))}</code></td><td class="bad">Stopped: ${esc(s.why)}</td></tr>`,
    ),
    ...r.allowed.map(
      (s) =>
        `<tr><td>${clock(s.at)}</td><td><code>${esc(short(s.command, 300))}</code></td><td class="warn">Allowed by the user: ${esc(s.why)}</td></tr>`,
    ),
  ].join("");
  const rows = session.events
    .map((e) => {
      const k = kindOf(e);
      return `<tr class="k-${k.replace(/\s/g, "-")}"><td>${clock(e.at)}</td><td><span class="tag">${esc(k)}</span></td><td><code>${esc(short(e.target, 300))}</code>${e.cwd && e.cwd !== "." ? ` <span class="muted">in ${esc(e.cwd)}</span>` : ""}</td></tr>`;
    })
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent session ${esc(r.id)}</title>
<style>
:root { color-scheme: light dark; --bg: #fff; --fg: #1d1d1f; --muted: #6e6e73; --line: #e5e5ea; --card: #f5f5f7; --bad: #c62828; --warn: #a15c00; --ok: #1b7f3b; }
@media (prefers-color-scheme: dark) { :root { --bg: #111113; --fg: #ececf0; --muted: #9a9aa2; --line: #2c2c31; --card: #1b1b1f; --bad: #ff6b6b; --warn: #f0b35a; --ok: #5fd48a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 1000px; margin: 0 auto; padding: 32px 20px 64px; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 32px 0 10px; }
.muted { color: var(--muted); }
.ok { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin-top: 20px; }
.stat { background: var(--card); border-radius: 10px; padding: 12px 14px; }
.stat b { display: block; font-size: 22px; font-variant-numeric: tabular-nums; }
.stat span { color: var(--muted); font-size: 13px; }
.stat.alert b { color: var(--bad); }
dl { display: grid; grid-template-columns: 210px 1fr; gap: 8px 16px; margin: 0; }
dt { color: var(--muted); } dd { margin: 0; }
code { font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--card); padding: 1px 5px; border-radius: 4px; word-break: break-all; }
code.del { color: var(--bad); }
table { width: 100%; border-collapse: collapse; }
td { border-top: 1px solid var(--line); padding: 6px 8px; vertical-align: top; }
td:first-child { white-space: nowrap; color: var(--muted); font-variant-numeric: tabular-nums; width: 70px; }
.tag { font-size: 12px; padding: 1px 7px; border-radius: 99px; background: var(--card); white-space: nowrap; }
.k-deleted .tag, .k-stopped .tag, .k-secret-read .tag, .k-secret .tag { color: var(--bad); }
.k-allowed .tag { color: var(--warn); }
input { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); font: inherit; margin-bottom: 8px; }
footer { margin-top: 40px; font-size: 13px; }
@media (max-width: 640px) { dl { grid-template-columns: 1fr; } dt { margin-top: 8px; } }
</style>
</head>
<body>
<main>
<h1>Agent session ${esc(r.id)}</h1>
<div class="muted"><code>${esc(r.agent)}</code> · started ${esc(r.startedAt)} · ${esc(duration(r.durationMs))}${r.exitCode !== undefined ? ` · exit code ${r.exitCode}` : ""}</div>
<div style="margin-top:6px">${seal}</div>
<div class="stats">
${stat(r.commands, "commands")}
${stat(f.created.length + f.changed.length + f.deleted.length, "files changed")}
${stat(f.deleted.length, "files deleted", f.deleted.length ? "alert" : "")}
${stat(r.secrets.length, "secrets read", r.secrets.length ? "alert" : "")}
${stat(r.network.length, "network hosts")}
${stat(r.stopped.length, "commands stopped", r.stopped.length ? "alert" : "")}
</div>
${danger ? `<h2>Dangerous commands</h2><table>${danger}</table>` : ""}
<h2>Summary</h2>
<dl>
<dt>Programs</dt><dd>${chips(r.programs)}</dd>
<dt>Files created</dt><dd>${chips(f.created)}</dd>
<dt>Files changed</dt><dd>${chips(f.changed)}</dd>
<dt>Files deleted</dt><dd>${chips(f.deleted, "del")}</dd>
<dt>Changed outside the project</dt><dd>${chips(r.outside, "del")}${r.outside.length ? ` <span class="muted">(undo cannot bring these back)</span>` : ""}</dd>
<dt>Secrets read</dt><dd>${chips(r.secrets, "del")}</dd>
<dt>Network</dt><dd>${chips(r.network)}</dd>
<dt>Undo</dt><dd>${r.undo ? `<code>bodycam undo ${esc(r.id)}</code>` : `<span class="muted">not available (recorded without snapshots)</span>`}</dd>
</dl>
<h2>Timeline <span class="muted">(${session.events.length} events)</span></h2>
<input id="q" type="search" placeholder="Filter the timeline…" aria-label="Filter the timeline">
<table id="t">
${rows}
</table>
<footer class="muted">Recorded by Ghost Bodycam on ${esc(r.root)}. Watching: ${esc(r.layers.join(", "))}. Secret values are masked.</footer>
</main>
<script>
document.getElementById("q").addEventListener("input", (e) => {
  const q = e.target.value.toLowerCase();
  for (const tr of document.querySelectorAll("#t tr")) tr.hidden = q !== "" && !tr.textContent.toLowerCase().includes(q);
});
</script>
</body>
</html>
`;
}
