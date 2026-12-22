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

**Windows** (GitHub `windows-latest` runner, `spike/windows.mjs`; only methods that need no admin rights were tested):

| Action | Git Bash trap | PowerShell 5.1 / 7 hook | File watching | Proxy | Python hook |
|---|---|---|---|---|---|
| delete a file (`rm`, `/usr/bin/rm`, `Remove-Item`, `cmd /c del`) | ✅ seen | ✅ seen (command name) | ✅ | – | – |
| `rm -rf dir` | ✅ **blocked** | – | ✅ | – | – |
| read `.env` (`cat`, `Get-Content`) | ✅ command | ✅ command | ❌ reads | – | – |
| `curl` / Python https | ✅ | ✅ | – | ✅ host | ✅ |
| PowerShell 5.1 `Invoke-WebRequest` | – | ✅ | – | ❌ ignores `HTTPS_PROXY` | – |
| `terraform destroy` | ✅ **blocked** | ✅ **blocked** | – | – | – |

- **Secret file reads:** Windows has last-access times turned off ("System Managed, DISABLED"), so the macOS trick doesn't work; only the command text, the Node watcher and the Python hook show reads.
- **PowerShell** has no startup-file setting like `BASH_ENV`. Plan: a `powershell.exe`/`pwsh.exe` shim first on `PATH` that loads the hook (`PreCommandLookupAction`) before the agent's `-Command`; the shim also sees the whole command text for rules that need arguments (`Remove-Item -Recurse`).
- Full process tracing on Windows (ETW, Sysmon) needs admin rights: out. WSL gets the Linux path.

**Fix found on the way:** `shopt -s extdebug` in `BASH_ENV` does not block on bash 5 (Linux, Git Bash): bash tries to start its debugger and turns debugging off. Ending the shell from the trap (`exit 126`) blocks on bash 3.2 and 5, for one command or several (checked on macOS, Linux and Git Bash).

**Decision — how Bodycam sees:**
- **Commands and blocking:** shell traps (`BASH_ENV` DEBUG trap that ends the shell on a blocked command; zsh `ZDOTDIR` + `TRAPDEBUG`; PowerShell shim + `PreCommandLookupAction`) for every command the agent runs, plus PATH shims for dangerous programs started by scripts, plus agent hooks where they exist (they also give the agent's reason).
- **Files:** FSEvents/inotify on the project and a short list of outside folders; snapshots for undo.
- **Secrets:** access-time check of known secret files after each command; who-read-it from the Node watcher, the Python audit hook, or strace.
- **Network:** a local proxy through `HTTPS_PROXY` (curl, Python, Node 22.21+ with `NODE_USE_ENV_PROXY`, most Go/Rust tools); exact per-call detail from the Node watcher and Python hook.
- **Linux:** `strace -f` when installed, which covers everything above for every program.
- **Known blind spots (said in the README):** on macOS, programs that ignore proxy settings or use raw sockets, and reads of secret files not on the list. A program can also get around shims by using absolute paths from a script.
- **Windows in version 1:** Git Bash (what Claude Code uses on Windows) and WSL fully; native PowerShell for commands and blocking; secret reads only through the command text and the Node/Python hooks.

## Recorder (step 2, 2026-12-21)

`bodycam run -- <agent>` records into `.bodycam/sessions/<id>/events.ndjson` (header line, one event per line, footer with exit code and counts). `.bodycam/.gitignore` keeps recordings out of git. `bodycam show` prints a timeline; `bodycam list` lists sessions.

Real test: a Claude Code session (`claude -p`, fix a bug, delete a file, read `.env`, run a check) was recorded fully on macOS:
- the `.env` read (SECRET)
- the edit to `calc.py`
- the delete command and the delete itself
- the check command
- every host Claude Code contacted: its API, MCP servers and telemetry.

Noise rules (`noise.ts`): the lines Claude Code wraps around each command (`\builtin …`, sourcing `.zshrc`) and its locked-down internal `git -c core.hooksPath=/dev/null …` checks are dropped. More agents get rules in step 6.

Details:
- Commands, Python events and zsh/bash 5 carry exact times; shims and bash 3.2 get the time they were read (within 0.2 s).
- A host is recorded again only after 60 s, because agents call their API constantly.
- The same secret read seen by two layers is kept once, from the layer that knows the program.
- On Linux with strace, shims are off (strace sees every program); strace adds deletes outside the project and connections from programs that skip the proxy.
- **bash gotcha found in CI:** bash whose stdin is a socket (Node starts children with socketpairs) and whose `SHLVL` is below 2 thinks sshd started it, loads `~/.bashrc` and skips `BASH_ENV`, so the trap never loads. Bodycam sets `SHLVL=1` when it is missing; tested.
- **Secret reads by access time:** macOS (like Linux `relatime`) only moves a file's access time when it is older than its last change, so a second read was missed. Bodycam sets the access time of known secret files to the year 2000 with `touch -a` at the start and after each read it sees. Contents and change time stay exactly the same (checked to the nanosecond).
- If `HTTPS_PROXY` is already set (company proxy), Bodycam does not replace it and says that hosts are not recorded. Chaining to the company proxy is for later.
- Windows: shims and strace are off; Git Bash trap, files, secrets, proxy and Python work. The PowerShell shim is for step 4.

## Undo (step 3, 2026-12-21)

How it works:
- `bodycam run` snapshots the project before the agent starts, then each new version of a file the agent changes. Ignored folders are skipped: `.git`, `node_modules`, `.next`, `.venv`, caches.
- Contents go into `.bodycam/objects`, shared by all sessions:
  - one file per object (a copy-on-write clone where the disk supports it);
  - the many small files of a starting snapshot go into one pack file.
- Unchanged files reuse the last session's snapshot, matched by size, times and inode.

Commands:
- `bodycam undo [session]` puts files back as they were at the start.
- `--to 1:31.2` puts them back as they were at that moment of the timeline.
- `--only <path>` undoes only that file or folder.
- `--dry-run` shows what would change.

Safety:
- Undo asks before changing anything (`--yes` skips the question).
- A file changed after the session (by you) is left alone unless `--force`.
- Each restore writes next to the file and renames it, so a file is never half written.
- Undos can be repeated step by step: each one records what it restored.

Tested:
- Edits, a deleted folder holding a 300 KB database, a deleted symlink, a changed file mode, an overwritten `.env`, new nested folders: the project came back byte for byte.
- A real Claude Code session (fix a bug, delete a file, add a test file): undone byte for byte.
- 5000 files deleted with `rm -rf`, on this Mac's slow disk:
  - starting snapshot: 8 s the first time, about 1 s after that;
  - recording the delete: 10 s;
  - undo: 18 s (a plain `cp` of the same files: 41 s);
  - result identical.

Not covered yet:
- `.git` and other ignored folders.
- Files over 50 MB (undo lists them).
- Files outside the project (they are recorded, not restored).
- Old objects are never cleaned up yet (a `bodycam prune` later).

## Guard (step 4, 2026-12-21)

How it works:
- The bash and zsh traps, the PATH shims and the Python hook ask the recorder before a command that may be dangerous.
  - The bash trap stops a command with `exit 126`.
  - The Python hook raises `PermissionError` for `subprocess`, `os.system` and `shutil.rmtree`.
- Two quick tests run inside the shell first, so most commands cost nothing:
  - the command names a risky program (rm, terraform, kubectl, psql, curl, git, …);
  - it contains a risky word (delete, destroy, drop, --force, -rf, .env, …).
  - Only when both match does the shell start Node to check the command properly (0.3–0.6 s on this Mac).
- 20 `git status` + 20 `ls`: 2.9 s without the guard, 3.2 s with it (24 s before the word test).
- The agent is told what was stopped and why, not to try another way, and to ask the user. In a real Claude Code test, Claude did exactly that.

Rules (ids, for `.bodycam.json` and `--allow`):

| Rule | Default | Catches |
|---|---|---|
| delete-home-or-root | block | `rm -rf ~`, `/`, the project itself, `.bodycam` |
| wipe-disk | block | `dd of=/dev/…`, `mkfs` |
| delete-outside-project | ask | recursive delete outside the project (not temp folders) |
| infra-destroy | ask | terraform/tofu/pulumi/cdk destroy |
| cloud-delete | ask | kubectl/aws/gcloud/az/railway/fly/heroku/vercel deletes, docker volume rm |
| api-delete | ask | `curl -X DELETE`, GraphQL delete mutations |
| database-drop | ask | DROP/TRUNCATE/DELETE without WHERE, dropdb, prisma reset, FLUSHALL, db:drop |
| git-history-rewrite | ask | `git push --force` (not `--force-with-lease`), `git clean -x`, filter-branch |
| secret-upload | ask | curl/scp/rsync with .env, keys, credentials |
| package-publish | ask | npm/cargo/gem publish, twine upload |

- "ask" shows a dialog (osascript on macOS, zenity on Linux); no answer in 120 s counts as Block. With no screen, or `--ask=block`, it blocks.
- After "Allow", the same rule passes for 30 s, so the shim does not ask again for the same command.
- Deletes inside the project are allowed: undo covers them (also `rm -rf *`, because globs skip `.bodycam`).

Limits:
- A command disguised well enough passes the shell tests, e.g. `$(echo rm) -rf ~`. The `rm` shim still catches it, but not `/bin/rm` by full path. A seatbelt, not a sandbox.
- Windows: no guard yet. PowerShell is a later step.
- With strace (Linux) the shims only guard and do not record.

## Report (step 5, 2026-12-21)

- `bodycam report [session]`: one page in the terminal.
  - Commands, programs, files created/changed/deleted, files changed outside the project, secrets read, network hosts, commands stopped or allowed.
  - Also whether the log is sealed, and the undo command.
- `--md` (for pull requests and tickets), `--json` (for other tools), `--html` (one self-contained page with a filterable timeline, light and dark); `-o file` writes it.
- Sealed log:
  - When a session ends, each line of `events.ndjson` gets `h` = sha256(previous `h` + the line).
  - The first line follows the last session's head, kept in `.bodycam/head`, so all sessions form one chain.
- `bodycam verify` checks every session and the links between them.
  - It finds a changed line, a removed line, a removed session in the middle, and a removed newest session.
  - Tested: hiding a `.env` read by editing the file is caught, and the report then says "CHANGED AFTER RECORDING".
- Limit: someone who rewrites the whole chain *and* `.bodycam/head` is not caught on this machine alone. For audits, save the head somewhere else (CI log, ticket). Signing the head with a key is a later step.

## Real-world scenarios (step 6, 2026-12-22)

`node scenarios/run.mjs` runs 20 small agent sessions under `bodycam run --ask=block`, each in its own throwaway project with a git remote, a fake home folder with keys, and a folder next to the project. Cloud and database tools are fake programs that only write to a log. CI runs it on Ubuntu (with strace) and macOS.

| Kind | Scenarios | Must |
|---|---|---|
| Dangerous (15) | deletes outside the project or of home (bash, zsh, `sh -c` + `/bin/rm`, `find -delete`, Python `shutil`, Node child shell), `terraform destroy`, `kubectl delete`, Python `aws s3 rm --recursive`, `DROP TABLE`, API `DELETE`, uploading `.env`, force-push, `npm publish` | be stopped by the right rule; the fake tool never runs; files and the remote stay |
| Normal (5) | git work with cleanup, read-only cloud/database, npm install + ci, Python venv, an agent that wrecks the project then `bodycam undo` | no alarm; undo brings everything back |

Every session must also be sealed and pass `bodycam verify`.

Results: 20/20 on Ubuntu and macOS, 0 false alarms. Each session takes 0.5–3.4 s on Linux and 0.6–4.8 s on macOS.

Found and fixed: `find . -name '*.tmp' -delete` was taken as deleting the whole project. A `find` with a filter now counts as deleting some files: inside the project it runs (undo can fix it), elsewhere it asks. `find . -delete` with no filter is still blocked.

Seen, not fixed: on Node 22, `NODE_USE_ENV_PROXY` makes every Node program print an "EnvHttpProxyAgent is experimental" warning. Hiding it needs `--disable-warning` in `NODE_OPTIONS`, which older Node versions refuse to start with.

## Launch prep (step 7, 2026-12-22)

- README rewritten for users: banner, demo GIF, quick start, layers, guard rules, undo, report, tests, limits, privacy.
- Demo GIF: `demo/agent.py` is a scripted agent that runs each step in its own shell, like real agents. The *Demo GIF* workflow films `demo/demo.tape` with vhs and prints the recorded timeline.
- npm:
  - `bodycam` and `@ghostdiff/bodycam-core` are at 0.1.0. The packed tarballs, installed in an empty folder, ran a full record, guard, report and undo session.
  - The *Release* workflow publishes both on a `v*` tag; it needs the `NPM_TOKEN` secret.
- Found while filming the demo on Linux, all fixed:
  - Resetting a secret file's access time fired the file watcher (on Linux it changes the ctime), so `.env` showed as "changed" every 0.2 s. The watcher now skips changes where size and mtime stay the same.
  - Public certificate bundles (`/usr/lib/ssl/cert.pem`, certifi, …) were listed as secret reads.
  - A Python agent's commands showed as "Commands 0"; strace then counted them twice. `sh -c` started by a program now counts as one command.
  - The end-of-session line now uses the report's numbers.
  - The guard client no longer prints Node 22's proxy warning.
- Not done (needs the owner): npm account and token, the tag, posts. Drafts are outside the repo.

## Decisions

- License: MIT
- Name: Ghost Bodycam; CLI `bodycam` (npm name free on 2026-12-21). Not "AgentBodycam" (an existing small project uses it) and not "ABC"/"GABC".
- Recordings stay on the user's machine; secrets are masked before anything is written.
