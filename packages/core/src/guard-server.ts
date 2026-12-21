import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { checkCommand, type Decision, type GuardAction } from "./guard.js";

/** What happens to an "ask" rule: a dialog on screen, or block without asking. */
export type AskMode = "dialog" | "block";

export interface GuardOptions {
  root: string;
  /** Rule settings, from `.bodycam.json` and the command line. */
  overrides?: Record<string, GuardAction>;
  ask?: AskMode;
  /** Called for each command stopped or allowed after a question. */
  onDecision(d: Decision & { source: string; cwd: string; allowed: boolean; how: string }): void;
}

export interface GuardServer {
  url: string;
  close(): Promise<void>;
}

/** After "Allow", the same kind of action passes without a new question for this long. */
const GRACE_MS = 30_000;

/**
 * The shell traps, PATH shims and Python hook send commands that may be dangerous here.
 * The answer is "allow" or a message for the agent.
 */
export async function startGuard(options: GuardOptions): Promise<GuardServer> {
  const token = randomBytes(16).toString("hex");
  const allowedAt = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();

  const decide = async (text: string, cwd: string, source: string) => {
    const d = checkCommand(
      text,
      { cwd: cwd || options.root, root: options.root },
      options.overrides,
    );
    if (!d) return { allow: true };
    const report = (allowed: boolean, how: string) =>
      options.onDecision({ ...d, source, cwd, allowed, how });
    if (d.action === "ask") {
      const at = allowedAt.get(d.rule);
      if (at && Date.now() - at < GRACE_MS) return { allow: true };
      // One question at a time.
      const answer = queue.then(() => ask(d, options.ask ?? "dialog"));
      queue = answer;
      const { allowed, how } = await answer;
      report(allowed, how);
      if (allowed) {
        allowedAt.set(d.rule, Date.now());
        return { allow: true };
      }
      return { allow: false, message: message(d, how) };
    }
    report(false, "rule");
    return { allow: false, message: message(d, "rule") };
  };

  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== `/${token}`) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: { text?: string; cwd?: string; source?: string };
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400).end();
        return;
      }
      decide(String(body.text ?? ""), String(body.cwd ?? ""), String(body.source ?? "?")).then(
        (r) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(r)),
        () => res.writeHead(200).end(JSON.stringify({ allow: true })),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/${token}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Reads `guard` from `.bodycam.json` in the project: `{ "guard": { "infra-destroy": "allow" } }`. */
export async function readGuardConfig(root: string): Promise<Record<string, GuardAction>> {
  const text = await readFile(path.join(root, ".bodycam.json"), "utf8").catch(() => undefined);
  if (!text) return {};
  const parsed = JSON.parse(text) as { guard?: Record<string, string> };
  const out: Record<string, GuardAction> = {};
  for (const [rule, action] of Object.entries(parsed.guard ?? {})) {
    if (action === "block" || action === "ask" || action === "allow") out[rule] = action;
  }
  return out;
}

function message(d: Decision, how: string): string {
  const why =
    how === "rule"
      ? ""
      : how === "denied"
        ? " The user said no."
        : how === "no dialog"
          ? " There was no one to ask."
          : " Nobody answered the question.";
  return `bodycam stopped this command: it ${d.reason}.${why}\n  ${d.match}\nDo not try another way. If it is really needed, ask the user to run it themselves.`;
}

interface Answer {
  allowed: boolean;
  how: "allowed" | "denied" | "no answer" | "no dialog";
}

const ASK_TIMEOUT_S = 120;

async function ask(d: Decision, mode: AskMode): Promise<Answer> {
  if (mode !== "dialog") return { allowed: false, how: "no dialog" };
  const text = `Your AI agent wants to run a command that ${d.reason}:\n\n${d.match.slice(0, 400)}`;
  if (process.platform === "darwin") {
    const script = `display dialog ${appleString(text)} with title "Ghost Bodycam" buttons {"Block", "Allow"} default button "Block" cancel button "Block" with icon caution giving up after ${ASK_TIMEOUT_S}`;
    const out = await run("osascript", ["-e", script]);
    if (out === undefined) return { allowed: false, how: "denied" };
    if (/gave up:true/.test(out)) return { allowed: false, how: "no answer" };
    return /button returned:Allow/.test(out)
      ? { allowed: true, how: "allowed" }
      : { allowed: false, how: "denied" };
  }
  if (process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    const out = await run("zenity", [
      "--question",
      "--title=Ghost Bodycam",
      `--text=${text}`,
      "--ok-label=Allow",
      "--cancel-label=Block",
      `--timeout=${ASK_TIMEOUT_S}`,
    ]);
    if (out !== undefined) return { allowed: true, how: "allowed" };
    return { allowed: false, how: "denied" };
  }
  return { allowed: false, how: "no dialog" };
}

function appleString(s: string): string {
  return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** Output, or undefined when the program failed (or "Block"/cancel was chosen). */
function run(cmd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: (ASK_TIMEOUT_S + 10) * 1000 }, (err, stdout) =>
      resolve(err ? undefined : String(stdout)),
    );
  });
}
