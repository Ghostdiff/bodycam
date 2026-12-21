import { describe, expect, test } from "vitest";
import { isHarnessProcess, isWrapperCommand } from "./noise.js";
import { FIELD, parseShellLog, RECORD } from "./shell-log.js";

const rec = (...fields: string[]) => fields.join(FIELD) + RECORD;

describe("parseShellLog", () => {
  test("reads complete records and keeps a partial one for later", () => {
    const raw =
      rec("bash", "12", "", "/p", "rm -rf dist") +
      rec("zsh", "13", "1700000000.25", "/p", "a\nb") +
      "shim\x1f14";
    const { records, used } = parseShellLog(raw);
    expect(records).toEqual([
      { source: "bash", pid: 12, cwd: "/p", text: "rm -rf dist" },
      { source: "zsh", pid: 13, time: 1700000000.25, cwd: "/p", text: "a\nb" },
    ]);
    expect(raw.slice(used)).toBe("shim\x1f14");
  });

  test("reads a time written with a comma (some locales)", () => {
    expect(parseShellLog(rec("bash", "1", "1700000000,5", "/", "ls")).records[0]?.time).toBe(
      1700000000.5,
    );
  });
});

describe("noise", () => {
  test("drops a harness's wrapper lines, keeps the agent's commands", () => {
    expect(isWrapperCommand("\\builtin unalias -- 'which'")).toBe(true);
    expect(isWrapperCommand('source "/Users/me/.zshrc" < /dev/null')).toBe(true);
    expect(isWrapperCommand("rm notes.txt")).toBe(false);
    expect(isWrapperCommand("source venv/bin/activate")).toBe(false);
    expect(isHarnessProcess("git -c core.hooksPath=/dev/null -c core.fsmonitor= ls-files")).toBe(
      true,
    );
    expect(isHarnessProcess("git push --force")).toBe(false);
  });
});
