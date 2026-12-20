# Ghost Bodycam — build plan

**A bodycam for your AI agent: see what it really did, stop it before damage, undo it.**

Command: `npx bodycam`. Part of the Ghostdiff family: Ghostdiff checks the code before merge; Ghost Bodycam watches the agent while it works.

## Why

- At least 10 documented cases in 16 months of coding agents deleting production databases. PocketOS (Apr 2026): an agent found a powerful API token in an unrelated file and deleted the database and its backups in 9 seconds.
- About 15 small "flight recorder" projects exist. They read the agent's own logs, so they see what the agent *says* it did; most can't see network access, none stops damage before it happens, few can undo.
- Buyers: Snyk (prototyping agent guardrails), Socket, Aikido, Datadog, GitHub, agent makers, endpoint security companies.

Research: [../research/06-agent-flight-recorder.md](../research/06-agent-flight-recorder.md)

## What it does

```
$ npx bodycam run -- claude

● recording · guard on · undo ready
...
$ npx bodycam report

Session 14:02–14:31 (claude) · 212 commands
  Files changed      38 in project, 1 outside (~/.zshrc)
  Secrets read       .env, RAILWAY_TOKEN (from infra/old/notes.txt)
  Network            api.railway.app, registry.npmjs.org
  Programs           railway, npm, git, psql
  Stopped            railway volume delete prod-db   ← asked you, you said no
Undo everything:     npx bodycam undo
```

1. **Record what really happened.** Everything the agent starts, and everything those programs start: commands, file changes, secret reads, network hosts.
2. **Guard.** Before a dangerous action, ask or block: deleting files outside the project, `rm -rf`, `DROP`/`TRUNCATE`, `terraform destroy`, deleting cloud resources (`railway`, `aws`, `gcloud`, `kubectl`, `fly`), force-push, using a production credential.
3. **Undo.** Snapshot the project before each step; `bodycam undo` rolls back a step or a whole session.
4. **Report and audit.** Terminal timeline, Markdown summary, JSON export; tamper-evident log (each entry hashes the one before) for SOC 2 / EU AI Act evidence.
5. **Any agent.** Claude Code, Cursor, Codex, Gemini CLI, Copilot CLI, Aider — anything started with `bodycam run --`.

## How it sees (the hard part)

Three layers, best available first:

| Layer | What it gives | Where |
|---|---|---|
| Agent hooks (Claude Code, Cursor, Codex, Gemini) | The command before it runs, so it can be blocked; the agent's reason | Agents that have hooks |
| Program shims on `PATH` (`rm`, `terraform`, `psql`, `aws`, `railway`, `kubectl`, `git`, …) | Ask/block for dangerous programs, whatever the agent | Every agent |
| Watching processes | Node: the Ghostdiff watcher (network, secrets, files, processes). Linux: `strace -f` on the agent's own processes (no root). macOS: file watching (FSEvents) + process tree + proxy for network | Everything the agent starts |

The spike (step 1) finds out how much each layer really sees on macOS and Linux without admin rights.

## Packages

| Package | What it does |
|---|---|
| `@ghostdiff/bodycam-core` (our existing npm scope) | Recorder, guard rules, snapshots, log |
| `bodycam` (CLI) | `run`, `report`, `undo`, `guard`, `replay` |
| adapters | Hooks for Claude Code, Cursor, Codex, Gemini |

## Build order

| Step | Goal | Done when |
|---|---|---|
| 0. Setup | Monorepo like Ghostdiff (pnpm, Turborepo, TypeScript, Vitest, Biome, CI) | `pnpm build` and `pnpm test` pass |
| 1. Spike (riskiest first) | Measure what each layer sees on macOS and Linux, no root | A table: action × layer × OS |
| 2. Recorder | `bodycam run -- <agent>` records commands, files, secrets, network | A real Claude Code session is recorded fully |
| 3. Undo | Snapshots before each step; `bodycam undo` | Undo restores files the agent changed or deleted |
| 4. Guard | Rules + shims + hooks; ask or block | Re-created PocketOS-style delete is stopped |
| 5. Report | Timeline, Markdown, JSON, hash-chained log | One clear page per session |
| 6. Real-world test | 20 scenarios: deletes, secret leaks, `terraform destroy`, normal coding sessions | Dangerous ones stopped; < 1 false alarm per normal session |
| 7. Launch | README, demo GIF, posts | Published |

## Safety rule

Bodycam records and guards; it is not a sandbox. A determined program can get around shims and hooks. The README says so.

## Spike results (step 1, 2026-12-21)

Nine agent-style actions (`bash -c` / `zsh -c`), each layer on, no root. macOS 13 on this machine; Linux on a GitHub Actions Ubuntu runner (`spike/linux.sh`, `spike/macos.mjs`).

| Action | Shell trap | PATH shims | FSEvents (mac) | Proxy | Node watcher | Python audit hook | `strace -f` (Linux) |
|---|---|---|---|---|---|---|---|
| `/bin/rm` (absolute path) | ✅ seen | ❌ bypassed | ✅ delete | – | – | – | ✅ |
| shell writes a file | ✅ | – | ✅ | – | – | – | ✅ |
| `cat .env` | ✅ command | ✅ | ❌ (reads) | – | – | – | ✅ open of `.env` |
| `curl https://…` | ✅ | ✅ | – | ✅ host | – | – | ✅ connect |
| Node: fetch + secret env + write | ✅ | – | ✅ write | ✅ host | ✅ all three | – | ✅ |
| Python: https + read `.env` | ✅ | – | – | ✅ host | – | ✅ connect + open | ✅ |
| `terraform destroy` | ✅ **blocked** | ✅ | – | – | – | – | ✅ |
| `sh -c 'rm -rf dir'` (nested) | outer only | ✅ inner `rm` | ✅ deletes | – | – | – | ✅ |
| write outside project (`~/…`) | ✅ | – | ✅ (watched dirs) | – | – | – | ✅ |

Also measured:
- **Secret file reads on macOS:** the file's access time changes when any program reads it (`.env` atime changed after `cat`), so known secret files (`.env*`, `~/.aws/credentials`, `~/.ssh/*`, `~/.npmrc`, …) can be checked after each command, whatever read them.
- **Process polling (`ps`) and `lsof` polling: not usable.** They missed every short command and mix in other apps' traffic.
- **strace on Linux works without root** (Yama `ptrace_scope=1` allows tracing your own children) and sees every program, file open, delete and connection. Cost: about 10 ms extra per program started.
- macOS root-only tools (`eslogger`, `fs_usage`, DTrace) are out: Bodycam must not need admin rights.

**Decision — how Bodycam sees:**
- **Commands and blocking:** shell traps (`BASH_ENV` + `extdebug` DEBUG trap; zsh `ZDOTDIR` + `TRAPDEBUG`) for every command the agent runs, plus PATH shims for dangerous programs started by scripts, plus agent hooks where they exist (they also give the agent's reason).
- **Files:** FSEvents/inotify on the project and a short list of outside folders; snapshots for undo.
- **Secrets:** access-time check of known secret files after each command; who-read-it from the Node watcher, the Python audit hook, or strace.
- **Network:** a local proxy through `HTTPS_PROXY` (curl, Python, Node 22.21+ with `NODE_USE_ENV_PROXY`, most Go/Rust tools); exact per-call detail from the Node watcher and Python hook.
- **Linux:** `strace -f` when installed, which covers everything above for every program.
- **Known blind spots (said in the README):** on macOS, programs that ignore proxy settings or use raw sockets, and reads of secret files not on the list. A program can also get around shims by using absolute paths from a script.
- To check in step 4: Linux bash `-c` with a single command may `exec` it directly; confirm the trap still blocks there.

## Decisions

- License: MIT
- Name: Ghost Bodycam; CLI `bodycam` (npm name free on 2026-12-21). Not "AgentBodycam" (an existing small project uses it) and not "ABC"/"GABC".
- Recordings stay on the user's machine; secrets are masked before anything is written.
