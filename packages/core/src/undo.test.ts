import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { record } from "./record.js";
import { readSnapshots, startSnapshots } from "./snapshot.js";
import { applyUndo, parseTime, planUndo } from "./undo.js";

let root = "";
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

const exists = (p: string) =>
  lstat(path.join(root, p)).then(
    () => true,
    () => false,
  );
const read = (p: string) => readFile(path.join(root, p), "utf8");

async function project(): Promise<string> {
  root = await mkdtemp(path.join(os.tmpdir(), "bodycam-undo-"));
  await mkdir(path.join(root, "src", "db"), { recursive: true });
  await mkdir(path.join(root, "empty"));
  await writeFile(path.join(root, ".env"), "SECRET=1\n");
  await writeFile(path.join(root, "src", "app.js"), "v1\n");
  await writeFile(path.join(root, "src", "db", "data.sqlite"), Buffer.alloc(200_000, 7));
  await writeFile(path.join(root, "run.sh"), "echo hi\n", { mode: 0o755 });
  await symlink("src/app.js", path.join(root, "link.js"));
  await new Promise((r) => setTimeout(r, 1100));
  return root;
}

const run = (script: string) =>
  record({ command: ["sh", "-c", script], root, quiet: true, watchOutside: false, log: () => {} });

describe.skipIf(process.platform === "win32")("undo", () => {
  test("puts the whole project back as it was at the start", async () => {
    await project();
    const { id } = await run(
      "echo hacked > src/app.js; rm -rf src/db empty; echo SECRET=2 > .env; mkdir -p gen/deep && echo x > gen/deep/new.txt; rm link.js; chmod 600 run.sh",
    );
    const plan = await planUndo(root, id);
    expect(plan.conflicts).toEqual([]);
    expect(plan.steps.find((s) => s.path === "gen/deep/new.txt")).toMatchObject({
      action: "delete",
      was: "created",
    });
    expect(plan.steps.find((s) => s.path === path.join("src", "db", "data.sqlite"))).toMatchObject({
      action: "restore",
      was: "deleted",
    });
    await applyUndo(root, id, plan);
    expect(await read("src/app.js")).toBe("v1\n");
    expect(await read(".env")).toBe("SECRET=1\n");
    expect(
      (await readFile(path.join(root, "src/db/data.sqlite"))).equals(Buffer.alloc(200_000, 7)),
    ).toBe(true);
    expect(await readlink(path.join(root, "link.js"))).toBe("src/app.js");
    expect((await stat(path.join(root, "run.sh"))).mode & 0o777).toBe(0o755);
    expect(await exists("empty")).toBe(true);
    expect(await exists("gen")).toBe(false);
    expect((await planUndo(root, id)).steps).toEqual([]);
  }, 30_000);

  test("goes back to a moment of the session, then further", async () => {
    await project();
    const { id } = await run("echo v2 > src/app.js; sleep 1.5; echo v3 > src/app.js");
    const { versions } = await readSnapshots(path.join(root, ".bodycam", "sessions", id));
    const first = versions.find((v) => v.path === path.join("src", "app.js"));
    await applyUndo(root, id, await planUndo(root, id, { to: (first?.at ?? 0) + 500 }), {
      to: (first?.at ?? 0) + 500,
    });
    expect(await read("src/app.js")).toBe("v2\n");
    await applyUndo(root, id, await planUndo(root, id));
    expect(await read("src/app.js")).toBe("v1\n");
  }, 30_000);

  test("leaves alone files changed after the session, unless forced", async () => {
    await project();
    const { id } = await run("echo agent > src/app.js");
    await writeFile(path.join(root, "src", "app.js"), "my own edit\n");
    const plan = await planUndo(root, id);
    expect(plan.conflicts).toEqual([path.join("src", "app.js")]);
    expect(plan.steps).toEqual([]);
    const forced = await planUndo(root, id, { force: true });
    await applyUndo(root, id, forced, { force: true });
    expect(await read("src/app.js")).toBe("v1\n");
  }, 30_000);

  test("undoes only the paths asked for", async () => {
    await project();
    const { id } = await run("echo x > src/app.js; rm .env");
    await applyUndo(root, id, await planUndo(root, id, { only: [".env"] }));
    expect(await read(".env")).toBe("SECRET=1\n");
    expect(await read("src/app.js")).toBe("x\n");
  }, 30_000);

  test("its own copy of a secret file is not reported as a secret read", async () => {
    await project();
    const { id } = await run("sleep 0.3; echo SECRET=2 > .env; sleep 0.8");
    const text = await readFile(
      path.join(root, ".bodycam", "sessions", id, "events.ndjson"),
      "utf8",
    );
    expect(text).not.toContain('"fs.read"');
  }, 30_000);
});

describe("snapshots", () => {
  test("a change the watcher missed is found when the session ends", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bodycam-sweep-"));
    try {
      await mkdir(path.join(dir, ".bodycam", "sessions", "s"), { recursive: true });
      await writeFile(path.join(dir, "keep.txt"), "keep");
      await writeFile(path.join(dir, "gone.txt"), "gone");
      await writeFile(path.join(dir, "edit.txt"), "v1");
      const snaps = await startSnapshots(dir, path.join(dir, ".bodycam", "sessions", "s"));
      // Nobody calls snapshots.changed(): as if the watcher saw nothing.
      await rm(path.join(dir, "gone.txt"));
      await writeFile(path.join(dir, "edit.txt"), "version two");
      await writeFile(path.join(dir, "new.txt"), "new");
      await snaps.close(1234);
      const { versions } = await readSnapshots(path.join(dir, ".bodycam", "sessions", "s"));
      const byPath = Object.fromEntries(versions.map((v) => [v.path, v]));
      expect(Object.keys(byPath).sort()).toEqual(["edit.txt", "gone.txt", "new.txt"]);
      expect(byPath["gone.txt"]?.state).toBeUndefined();
      expect(byPath["edit.txt"]?.state?.hash).toBeDefined();
      expect(byPath["new.txt"]?.at).toBe(1234);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseTime", () => {
  test.each([
    ["1:31.2", 91_200],
    ["91.2", 91_200],
    ["5s", 5000],
    ["0:00.5", 500],
  ])("%s", (text, ms) => expect(parseTime(text)).toBe(ms));
  test("rejects other text", () => expect(parseTime("soon")).toBeUndefined());
});
