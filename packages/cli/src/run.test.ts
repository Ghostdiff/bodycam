import { describe, expect, test } from "vitest";
import { formatSession, run } from "./run.js";

describe("run", () => {
  test("prints help with no arguments", () => {
    const result = run([]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("bodycam run -- <agent>");
  });

  test("prints the version", () => {
    expect(run(["--version"]).stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  test("rejects an unknown command", () => {
    const result = run(["fly"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Unknown command "fly"');
  });
});

describe("formatSession", () => {
  test("prints a timeline with deletes and secrets called out", () => {
    const text = formatSession({
      header: {
        schema: 1,
        id: "s1",
        command: ["claude"],
        root: "/p",
        platform: "darwin",
        startedAt: "2026-12-21T10:00:00.000Z",
        layers: ["zsh", "files"],
      },
      events: [
        { at: 1500, kind: "command", target: "rm notes.txt", source: "zsh" },
        { at: 1600, kind: "fs.write", target: "notes.txt", source: "files", detail: "deleted" },
        { at: 2000, kind: "fs.read", target: ".env", source: "secrets" },
        { at: 61_000, kind: "fs.write", target: "calc.py", source: "files", detail: "changed" },
      ],
      footer: {
        endedAt: "2026-12-21T10:01:02.000Z",
        exitCode: 0,
        counts: { command: 1, "fs.write": 2, "fs.read": 1 },
      },
    });
    expect(text).toContain("0:01.5  ran      rm notes.txt");
    expect(text).toContain("0:01.6  DELETED  notes.txt");
    expect(text).toContain("0:02.0  SECRET   .env");
    expect(text).toContain("1:01.0  file     calc.py (changed)");
    expect(text).toContain("exit code 0");
  });
});

describe("undo command", () => {
  test("reports, verifies, asks first, and does nothing without an answer", async () => {
    const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const { record } = await import("@ghostdiff/bodycam-core");
    const { main } = await import("./run.js");
    const root = await mkdtemp(path.join(os.tmpdir(), "bodycam-cli-"));
    try {
      await writeFile(path.join(root, "a.txt"), "before\n");
      await new Promise((r) => setTimeout(r, 1100));
      await record({
        command: ["sh", "-c", "echo after > a.txt"],
        root,
        quiet: true,
        watchOutside: false,
        log: () => {},
      });
      const dry = await main(["undo", "--dry-run"], root);
      const report = await main(["report"], root);
      expect(report.stdout).toContain("0 created, 1 changed, 0 deleted");
      expect(report.stdout).toContain("sealed, unchanged since recording");
      expect((await main(["report", "--md"], root)).stdout).toContain(
        "| Files changed | `a.txt` |",
      );
      expect(
        JSON.parse((await main(["report", "--json"], root)).stdout).report.files.changed,
      ).toEqual(["a.txt"]);
      expect((await main(["report", "--html"], root)).stdout).toMatch(/^<!DOCTYPE html>/);
      expect((await main(["verify"], root)).stdout).toBe(
        "All 1 sessions are sealed and unchanged since recording.\n",
      );
      expect(dry.stdout).toContain("restore   a.txt");
      expect(dry.stdout).toContain("dry run");
      const noTerminal = await main(["undo"], root, async () => undefined);
      expect(noTerminal.exitCode).toBe(1);
      expect(noTerminal.stderr).toContain("--yes");
      const no = await main(["undo"], root, async () => false);
      expect(no.exitCode).toBe(1);
      expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("after\n");
      const yes = await main(["undo"], root, async () => true);
      expect(yes.stdout).toContain("Done: 1 change undone.");
      expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("before\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
