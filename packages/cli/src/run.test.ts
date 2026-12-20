import { describe, expect, test } from "vitest";
import { run } from "./run.js";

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
