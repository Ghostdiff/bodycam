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
