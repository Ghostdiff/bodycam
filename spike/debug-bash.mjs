// Temporary: runs the recorder on Linux and prints the session.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { record } from "../packages/core/dist/index.js";
const root = mkdtempSync(path.join(os.tmpdir(), "dbg-"));
writeFileSync(path.join(root, ".env"), "A=1\n");
writeFileSync(path.join(root, "victim.txt"), "x");
const r = await record({ command: ["bash", "-c", "echo hi > new.txt; /bin/rm victim.txt; cat .env; export SECRET_KEY=hunter2"], root, quiet: true, watchOutside: false });
console.log(readFileSync(path.join(r.dir, "events.ndjson"), "utf8"));
