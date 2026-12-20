import { readFileSync } from "node:fs";

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const HELP = `bodycam — a bodycam for your AI agent

Usage:
  bodycam run -- <agent> [args]   Record an agent session (coming soon)
  bodycam report                  Summary of the last session (coming soon)
  bodycam undo                    Roll back what the agent changed (coming soon)
  bodycam --version               Print the version
`;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

export function run(args: string[]): RunResult {
  const [first] = args;
  if (first === "--version" || first === "-v") {
    return { stdout: `${version()}\n`, stderr: "", exitCode: 0 };
  }
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    return { stdout: HELP, stderr: "", exitCode: 0 };
  }
  return { stdout: "", stderr: `Unknown command "${first}".\n\n${HELP}`, exitCode: 1 };
}
