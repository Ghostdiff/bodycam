import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { GENESIS, readHead, seal, verifyAll, verifySession, writeHead } from "./chain.js";
import type { SessionEvent, SessionFooter, SessionHeader } from "./index.js";
import { reportHtml, reportMarkdown, reportText, summarize } from "./report.js";
import { sessionsDir } from "./session.js";

const header = (id: string): SessionHeader => ({
  schema: 1,
  id,
  command: ["claude"],
  root: "/p",
  platform: "darwin",
  startedAt: "2026-12-21T10:00:00.000Z",
  layers: ["zsh", "files", "guard"],
});
const footer: SessionFooter = { endedAt: "2026-12-21T10:03:05.000Z", exitCode: 0, counts: {} };
const events: SessionEvent[] = [
  { at: 1000, kind: "command", target: "cd src && npm test | tee log", source: "zsh" },
  { at: 1100, kind: "process", target: "/usr/bin/git status", source: "strace" },
  { at: 2000, kind: "fs.write", target: "src/a.js", source: "files", detail: "changed" },
  { at: 2100, kind: "fs.write", target: "tmp.txt", source: "files", detail: "created" },
  { at: 2200, kind: "fs.write", target: "tmp.txt", source: "files", detail: "deleted" },
  { at: 2300, kind: "fs.write", target: "old.js", source: "files", detail: "deleted" },
  { at: 2400, kind: "fs.write", target: "~/.zshrc", source: "files", detail: "changed" },
  { at: 3000, kind: "fs.read", target: ".env", source: "secrets" },
  { at: 3100, kind: "network", target: "api.railway.app", source: "proxy" },
  {
    at: 4000,
    kind: "guard",
    target: "railway volume delete <script>x</script>",
    source: "zsh",
    detail: "blocked (denied): deletes cloud resources",
  },
  {
    at: 5000,
    kind: "guard",
    target: "git push --force",
    source: "zsh",
    detail: "allowed by you: overwrites shared git history",
  },
];

describe("summarize", () => {
  test("counts shell commands that a program starts", () => {
    const run: SessionEvent[] = [
      { kind: "process", target: "python3 agent.py", source: "recorder", at: 0 },
      { kind: "process", target: "/bin/sh -c 'rm -rf dist && npm test'", source: "python", at: 10 },
      { kind: "process", target: "/bin/sh -c rm -rf dist && npm test", source: "strace", at: 12 },
      { kind: "process", target: "node build.js", source: "python", at: 20 },
    ];
    const r = summarize({ header: header("s2"), events: run, footer }, true, { state: "sealed" });
    expect(r.commands).toBe(1);
    expect(r.programs).toEqual(["node", "npm", "python3", "rm"]);
  });

  test("turns a timeline into one page", () => {
    const r = summarize({ header: header("s1"), events, footer }, true, { state: "sealed" });
    expect(r.commands).toBe(1);
    expect(r.programs).toEqual(["git", "npm", "tee"]);
    expect(r.files).toEqual({ created: [], changed: ["src/a.js"], deleted: ["old.js"] });
    expect(r.outside).toEqual(["~/.zshrc"]);
    expect(r.secrets).toEqual([".env"]);
    expect(r.network).toEqual(["api.railway.app"]);
    expect(r.stopped).toEqual([
      {
        at: 4000,
        command: "railway volume delete <script>x</script>",
        why: "deletes cloud resources",
      },
    ]);
    expect(r.allowed.map((a) => a.command)).toEqual(["git push --force"]);
    expect(r.durationMs).toBe(185_000);

    const text = reportText(r);
    expect(text).toContain("3 min 5 s");
    expect(text).toContain("0 created, 1 changed, 1 deleted");
    expect(text).toContain("~/.zshrc   ← undo cannot bring these back");
    expect(text).toContain("Stopped        0:04.0  railway volume delete");
    expect(text).toContain("sealed, unchanged since recording");
    expect(text).toContain("bodycam undo s1");

    const md = reportMarkdown(r, { header: header("s1"), events, footer });
    expect(md).toContain("| Files deleted | `old.js` |");
    expect(md).toContain("## Dangerous commands");
    expect(md).toContain("| 0:01.0 | ran | `cd src && npm test \\| tee log` |");

    const html = reportHtml(r, { header: header("s1"), events, footer });
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html.match(/<script>/g)).toHaveLength(1);
  });
});

describe("seal", () => {
  let root = "";
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function writeSession(id: string, prev: string) {
    const dir = path.join(sessionsDir(root), id);
    await mkdir(dir, { recursive: true });
    const sealed = seal([header(id), ...events, { ...footer, prev }], prev);
    await writeFile(path.join(dir, "events.ndjson"), sealed.text);
    await writeHead(root, id, sealed.head);
    return { file: path.join(dir, "events.ndjson"), head: sealed.head };
  }

  test("finds any change to a recording, and removed sessions", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "bodycam-seal-"));
    const a = await writeSession("20261221-100000-aaaa", GENESIS);
    const b = await writeSession("20261221-110000-bbbb", a.head);
    expect(await readHead(root)).toBe(b.head);
    expect((await verifyAll(root)).problems).toEqual([]);
    expect(await verifySession(root, "20261221-100000-aaaa")).toMatchObject({ ok: true });

    // Each line still parses as the same event plus its seal.
    const first = JSON.parse((await readFile(a.file, "utf8")).split("\n")[1] as string);
    expect(first).toMatchObject({ ...events[0], h: expect.stringMatching(/^[0-9a-f]{64}$/) });

    // Hide the secret read.
    const original = await readFile(a.file, "utf8");
    await writeFile(a.file, original.replace('"target":".env"', '"target":"README.md"'));
    expect(await verifySession(root, "20261221-100000-aaaa")).toMatchObject({
      ok: false,
      problem: "line 9 was changed, or a line before it was",
    });
    // Remove the line instead.
    await writeFile(
      a.file,
      original
        .split("\n")
        .filter((l) => !l.includes('"target":".env"'))
        .join("\n"),
    );
    expect((await verifySession(root, "20261221-100000-aaaa")).ok).toBe(false);

    // Put it back, then delete the newest session.
    await writeFile(a.file, original);
    expect((await verifyAll(root)).problems).toEqual([]);
    await rm(path.dirname(b.file), { recursive: true });
    expect((await verifyAll(root)).problems).toEqual([
      "the newest sealed session is not the last one recorded: a later session was removed",
    ]);
  });
});
