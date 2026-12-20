// Temporary: shows what the bash hook writes on Linux.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
const { writeHooks } = await import(path.resolve("packages/core/src/hooks.ts"));
const dir = mkdtempSync(path.join(os.tmpdir(), "dbg-"));
const hooks = await writeHooks(dir, process.env, true);
const env = { ...process.env, ...hooks.env };
console.log("bash:", execFileSync("bash", ["--version"]).toString().split("\n")[0]);
try {
  console.log(execFileSync("bash", ["-c", "echo hi > /tmp/x.txt; /bin/rm /tmp/x.txt; echo done"], { env, stdio: ["ignore", "pipe", "pipe"] }).toString());
} catch (e) { console.log("err", e.stderr?.toString()); }
console.log("raw:", JSON.stringify(readFileSync(hooks.log, "utf8")));
console.log(readFileSync(path.join(dir, "bashenv.sh"), "utf8"));
