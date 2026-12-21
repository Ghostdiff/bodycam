import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { SHIMMED, writeHooks } from "./hooks.js";

const has = (program: string) => spawnSync("sh", ["-c", `command -v ${program}`]).status === 0;

describe.skipIf(process.platform === "win32")("writeHooks", () => {
  test("writes shell files without syntax errors", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bodycam-hooks-"));
    try {
      await writeHooks(dir, process.env, "record", "http://127.0.0.1:1/x");
      const shims = await readdir(path.join(dir, "shims"));
      expect(shims.sort()).toEqual([...new Set(SHIMMED)].sort());
      for (const name of shims) {
        const r = spawnSync("sh", ["-n", path.join(dir, "shims", name)], { encoding: "utf8" });
        expect(r.stderr, name).toBe("");
      }
      expect(
        spawnSync("bash", ["-n", path.join(dir, "bashenv.sh")], { encoding: "utf8" }).stderr,
      ).toBe("");
      if (has("zsh")) {
        expect(
          spawnSync("zsh", ["-n", path.join(dir, "zsh", ".zshenv")], { encoding: "utf8" }).stderr,
        ).toBe("");
      }
      if (has("python3")) {
        const r = spawnSync(
          "python3",
          ["-m", "py_compile", path.join(dir, "python", "sitecustomize.py")],
          { encoding: "utf8" },
        );
        expect(r.stderr).toBe("");
      }
      expect(
        spawnSync(process.execPath, ["--check", path.join(dir, "guard.cjs")], { encoding: "utf8" })
          .stderr,
      ).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
