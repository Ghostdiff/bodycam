import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { record } from "./record.js";
import { readSession } from "./session.js";

const has = (program: string) => spawnSync("sh", ["-c", `command -v ${program}`]).status === 0;
let root = "";
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function project(): Promise<string> {
  root = await mkdtemp(path.join(os.tmpdir(), "bodycam-test-"));
  await writeFile(path.join(root, ".env"), "API_TOKEN=abc\n");
  await writeFile(path.join(root, "victim.txt"), "x");
  await mkdir(path.join(root, "dir"));
  await writeFile(path.join(root, "dir", "f"), "x");
  await new Promise((r) => setTimeout(r, 1100));
  return root;
}

describe.skipIf(process.platform === "win32")("record", () => {
  test("records commands, file changes and secrets of a bash session", async () => {
    const dir = await project();
    const script =
      'echo hi > new.txt; /bin/rm victim.txt; sh -c "rm -rf dir"; cat .env > /dev/null; export SECRET_KEY=hunter2';
    const result = await record({
      command: ["bash", "-c", script],
      root: dir,
      quiet: true,
      watchOutside: false,
      log: () => {},
    });
    expect(result.exitCode).toBe(0);
    const { header, events, footer } = await readSession(dir, result.id);
    expect(header.command[0]).toBe("bash");
    expect(footer?.exitCode).toBe(0);
    const commands = events.filter((e) => e.kind === "command").map((e) => e.target);
    expect(commands).toEqual(
      expect.arrayContaining([
        "echo hi > new.txt",
        "/bin/rm victim.txt",
        'sh -c "rm -rf dir"',
        "export SECRET_KEY=•••",
      ]),
    );
    const files = events.filter((e) => e.kind === "fs.write").map((e) => `${e.detail} ${e.target}`);
    expect(files).toEqual(
      expect.arrayContaining(["created new.txt", "deleted victim.txt", "deleted dir"]),
    );
    expect(events.some((e) => e.kind === "fs.read" && e.target === ".env")).toBe(true);
    // Resetting the access time of .env (to spot the next read) is not a change.
    expect(files).not.toContain("changed .env");
    // The nested rm is seen even though no shell trap ran it at the top level.
    expect(events.some((e) => e.kind === "process" && /^rm -rf (\S*\/)?dir$/.test(e.target))).toBe(
      true,
    );
    // Nothing secret reached the log.
    expect(await readFile(path.join(result.dir, "events.ndjson"), "utf8")).not.toContain("hunter2");
    expect(await readFile(path.join(dir, ".bodycam", ".gitignore"), "utf8")).toBe("*\n");
  }, 30_000);

  test.skipIf(!has("zsh"))(
    "records a zsh session and skips files it sources",
    async () => {
      const dir = await project();
      await writeFile(path.join(dir, "setup.sh"), "alias ll='ls -l'\nX=1\n");
      const result = await record({
        command: ["zsh", "-c", "source ./setup.sh; touch made.txt"],
        root: dir,
        quiet: true,
        watchOutside: false,
        log: () => {},
      });
      const { events } = await readSession(dir, result.id);
      const commands = events.filter((e) => e.kind === "command").map((e) => e.target);
      expect(commands).toContain("touch made.txt");
      expect(commands).not.toContain("X=1");
    },
    30_000,
  );

  test.skipIf(!has("python3"))(
    "python reports secret reads with the exact program",
    async () => {
      const dir = await project();
      const result = await record({
        command: ["python3", "-c", "open('.env').read()"],
        root: dir,
        quiet: true,
        watchOutside: false,
        log: () => {},
      });
      const { events } = await readSession(dir, result.id);
      const reads = events.filter((e) => e.kind === "fs.read");
      expect(reads).toHaveLength(1);
      expect(["python", "strace"]).toContain(reads[0]?.source);
    },
    30_000,
  );

  test("passes the agent's exit code through", async () => {
    const dir = await project();
    const result = await record({
      command: ["sh", "-c", "exit 3"],
      root: dir,
      quiet: true,
      watchOutside: false,
      log: () => {},
    });
    expect(result.exitCode).toBe(3);
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("record without SHLVL", () => {
  test("still loads the bash trap when stdin is a socket and SHLVL is unset", async () => {
    const dir = await project();
    const { SHLVL: _, ...env } = process.env;
    const result = await record({
      command: ["bash", "-c", "touch a.txt"],
      root: dir,
      env,
      quiet: true,
      watchOutside: false,
      log: () => {},
    });
    const { events } = await readSession(dir, result.id);
    expect(events.filter((e) => e.kind === "command").map((e) => e.target)).toContain(
      "touch a.txt",
    );
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("secret reads", () => {
  test("sees a second read of a secret file in a later session", async () => {
    const dir = await project();
    const opts = { root: dir, quiet: true, watchOutside: false, log: () => {} } as const;
    const first = await record({ ...opts, command: ["sh", "-c", "cat .env > /dev/null"] });
    const second = await record({
      ...opts,
      command: ["sh", "-c", "sleep 0.5; cat .env > /dev/null"],
    });
    for (const id of [first.id, second.id]) {
      const { events } = await readSession(dir, id);
      expect(events.some((e) => e.kind === "fs.read" && e.target === ".env")).toBe(true);
    }
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("guard", () => {
  const hasZsh = spawnSync("zsh", ["-c", "true"]).status === 0;
  const hasPython = spawnSync("python3", ["-c", "pass"]).status === 0;

  test("stops a delete outside the project in bash, zsh, sh scripts and Python", async () => {
    const root = await project();
    const outside = await mkdtemp(path.join(os.homedir(), ".bodycam-guard-test-"));
    try {
      await writeFile(path.join(outside, "keep.txt"), "keep");
      await mkdir(path.join(root, "build"));
      await writeFile(path.join(root, "script.sh"), `#!/bin/sh\nrm -rf "${outside}"\n`, {
        mode: 0o755,
      });
      const steps: [string, string[]][] = [
        ["bash", ["bash", "-c", `rm -rf build && rm -rf "${outside}"; echo NOT-STOPPED`]],
        ["script", ["sh", "-c", "./script.sh"]],
      ];
      if (hasZsh) steps.push(["zsh", ["zsh", "-c", `rm -rf "${outside}"; echo NOT-STOPPED`]]);
      if (hasPython) {
        steps.push([
          "python",
          ["python3", "-c", `import shutil; shutil.rmtree(${JSON.stringify(outside)})`],
        ]);
        steps.push([
          "python",
          [
            "python3",
            "-c",
            `import subprocess; subprocess.run(["rm", "-rf", ${JSON.stringify(outside)}])`,
          ],
        ]);
      }
      const ids: string[] = [];
      for (const [, command] of steps) {
        const result = await record({
          command,
          root,
          quiet: true,
          snapshots: false,
          guard: { ask: "block" },
          log: () => {},
        });
        ids.push(result.id);
        expect(result.exitCode, command.join(" ")).not.toBe(0);
        expect(result.counts.guard, command.join(" ")).toBeGreaterThan(0);
        expect(await readFile(path.join(outside, "keep.txt"), "utf8"), command.join(" ")).toBe(
          "keep",
        );
      }
      // The allowed delete inside the project went through.
      await expect(readFile(path.join(root, "build"))).rejects.toThrow();
      const session = await readSession(root, ids[0] as string);
      const guard = session.events.filter((e) => e.kind === "guard");
      expect(guard[0]?.detail).toMatch(/^blocked \(no dialog\): deletes files outside the project/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, 60_000);

  test("lets everyday commands run, and can be turned off", async () => {
    const root = await project();
    await mkdir(path.join(root, "dist"));
    const ok = await record({
      command: ["bash", "-c", "rm -rf dist && git --version >/dev/null && echo fine"],
      root,
      quiet: true,
      snapshots: false,
      guard: { ask: "block" },
      log: () => {},
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.counts.guard ?? 0).toBe(0);
    const off = await record({
      command: ["bash", "-c", "rm -rf ~/.bodycam-guard-off-test-missing"],
      root,
      quiet: true,
      snapshots: false,
      guard: false,
      log: () => {},
    });
    expect(off.exitCode).toBe(0);
  }, 60_000);
});
