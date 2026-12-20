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

## Decisions

- License: MIT
- Name: Ghost Bodycam; CLI `bodycam` (npm name free on 2026-12-21). Not "AgentBodycam" (an existing small project uses it) and not "ABC"/"GABC".
- Recordings stay on the user's machine; secrets are masked before anything is written.
