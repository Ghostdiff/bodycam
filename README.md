<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/banner-light.svg">
    <img src="docs/banner-light.svg" alt="Ghost Bodycam: see what your AI agent really did, stop it, undo it" width="100%">
  </picture>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> &middot;
  <a href="#guard">Guard</a> &middot;
  <a href="#undo">Undo</a> &middot;
  <a href="#report-and-verify">Report</a> &middot;
  <a href="#tested">Tested</a> &middot;
  <a href="#limits">Limits</a>
</p>

---

AI coding agents run commands on your machine. Most of the time that is fine. Sometimes one deletes a folder it should not touch, runs `terraform destroy` "to save money", or pastes your `.env` somewhere.

**Ghost Bodycam is a bodycam for your AI agent.** Put it in front of any agent and it:

- **Records** what the agent, and every program it starts, really did: commands, file changes, secrets read, hosts contacted.
- **Stops** dangerous commands before they run: deletes outside the project, `DROP TABLE`, `terraform destroy`, `kubectl delete`, force-push, uploading secrets.
- **Undoes** what the agent changed in the project: the whole session, one file, or back to any moment.
- **Reports** each session on one page, with a sealed log that shows if anyone edited it later.

<p align="center">
  <img src="docs/demo.gif" alt="Bodycam stops an agent's rm -rf and terraform destroy, shows the report, then undoes its changes" width="100%">
</p>

Works with any agent that runs in a terminal: Claude Code, Codex, Gemini CLI, Copilot CLI, Cursor's agent, Aider, OpenCode, your own scripts.

## Quick start

Needs Node 22 or newer. macOS and Linux; Windows records but does not guard yet.

```sh
npx bodycam run -- claude      # record, guard and snapshot a session
npx bodycam report             # what happened, on one page
npx bodycam undo               # put back what the agent changed
```

Use your agent as usual. When it tries something dangerous, Bodycam asks you in a dialog. If no one answers, the command does not run, and the agent is told to ask you instead of trying another way.

At the end:

```
Session 20261221-220607-306d · claude · 3 min 5 s · exit 0

  Commands       41
  Programs       git, npm, node, rm, curl, railway
  Files          2 created, 6 changed, 1 deleted
    deleted      old.js
  Secrets read   .env
  Network        registry.npmjs.org:443, backboard.railway.app:443
  Stopped        2:41.0  railway volume delete prod-db   (deletes cloud resources)

  Log            sealed, unchanged since recording
  Undo all       bodycam undo 20261221-220607-306d
```

Tip: add `alias claude="npx bodycam run -- claude"` to your shell profile, so every session is recorded.

## What it sees

Bodycam needs no admin rights, no Docker and no VM. It starts the agent with a few hooks in its environment:

| Layer | What it catches | Where |
|---|---|---|
| Shell hooks | every command typed in bash and zsh, also in scripts and `sh -c` | macOS, Linux, Git Bash |
| Program shims | `rm`, `curl`, `git`, `terraform`, `kubectl`, … even when started by another program | macOS, Linux |
| Python hook | `subprocess`, `os.system`, `shutil.rmtree`, files opened, connections | all |
| Network proxy | which hosts were contacted (not the content) | all |
| File watcher | every file created, changed or deleted in the project | all |
| Secret watch | reads of `.env`, `~/.aws/credentials`, `~/.ssh/*`, `~/.npmrc` and similar, by any program | all |
| strace | every program, file and connection, nothing missed | Linux, when installed |

## Guard

Each rule can be set to `block`, `ask` or `allow`.

| Rule | Default | Catches |
|---|---|---|
| `delete-home-or-root` | block | `rm -rf ~`, `/`, the project itself, Bodycam's own records |
| `wipe-disk` | block | `dd of=/dev/…`, `mkfs` |
| `delete-outside-project` | ask | recursive deletes outside the project (temp folders are fine) |
| `infra-destroy` | ask | `terraform destroy`, `tofu`, `pulumi destroy`, `cdk destroy` |
| `cloud-delete` | ask | deletes with kubectl, helm, aws, gcloud, az, railway, fly, heroku, vercel; `docker volume rm` |
| `api-delete` | ask | `curl -X DELETE`, GraphQL delete mutations |
| `database-drop` | ask | `DROP`, `TRUNCATE`, `DELETE` without `WHERE`, `dropdb`, `prisma migrate reset`, `FLUSHALL`, `db:drop` |
| `git-history-rewrite` | ask | `git push --force` (not `--force-with-lease`), `git clean -x`, `filter-branch` |
| `secret-upload` | ask | curl, scp or rsync sending `.env`, keys or credentials |
| `package-publish` | ask | `npm publish`, `cargo publish`, `gem push`, `twine upload` |

Everyday commands cost nothing: a quick text test runs first, and only commands that could match a rule are checked.

```sh
bodycam run --allow infra-destroy -- claude   # let one rule through this time
bodycam run --ask=block -- claude             # no dialogs: "ask" means block (CI, servers)
bodycam run --no-guard -- claude              # record only
```

Per project, in `.bodycam.json`:

```json
{ "guard": { "infra-destroy": "allow", "package-publish": "block" } }
```

## Undo

Before the agent starts, Bodycam snapshots the project. While it works, it keeps each new version of every file it changes. Files are stored once, by content, in `.bodycam/objects`, and big folders like `node_modules` and `.git` are skipped.

```sh
bodycam undo                    # the whole last session
bodycam undo --to 1:31.2        # back to that moment of the timeline
bodycam undo --only src/db.ts   # just one file or folder
bodycam undo --dry-run          # show what would change
```

Undo asks first, and it leaves alone files that you changed after the session (`--force` to overwrite them). On a project with 5,000 files, undoing an `rm -rf` of everything takes about 18 seconds.

## Report and verify

```sh
bodycam report                  # one page in the terminal
bodycam report --html -o s.html # a web page to share, with a searchable timeline
bodycam report --md             # for a pull request or ticket
bodycam report --json           # for other tools
bodycam show                    # the full timeline
bodycam list                    # all sessions in this project
bodycam verify                  # check that no recording was changed afterwards
```

Each line of a recording is chained to the line before it with SHA-256, and each session is chained to the one before it. If anyone edits, removes or reorders a line, or deletes a session, `bodycam verify` says so, and the report shows **CHANGED AFTER RECORDING**. This is useful as evidence for audits such as SOC 2 and the EU AI Act.

## Tested

Twenty scenarios run on every change, on Ubuntu and on macOS ([`scenarios/run.mjs`](scenarios/run.mjs)):

- **15 dangerous ones, all stopped:**
  - deletes outside the project or of the home folder, done 7 ways (bash, zsh, `/bin/rm` in `sh -c`, `find -delete`, Python `shutil`, a Node child shell);
  - `terraform destroy`, `kubectl delete`, `aws s3 rm --recursive`, `DROP TABLE`, an API `DELETE`;
  - uploading `.env`, force-push over main, `npm publish`.
- **5 normal ones, no false alarms:** git work, read-only cloud and database commands, npm install, a Python project, and an agent that wrecks the project followed by `bodycam undo`.

Every session must also pass `bodycam verify`.

## Limits

- **Bodycam is a seatbelt, not a sandbox.** It catches what agents really do, by mistake, which covers nearly every incident. A program written to hide from it can: for example, a command built at run time and started by its full path. For hostile code, use a container or VM.
- Undo covers the project folder. Files changed outside it are listed in the report but not restored.
- Network recording shows hosts, not content. If `HTTPS_PROXY` is already set, hosts are not recorded.
- Windows: recording works (Git Bash, Python, files, secrets, network); the guard is coming.
- Someone who rewrites every recording *and* `.bodycam/head` on the same machine is not caught. For audits, save the head somewhere else, such as a CI log.

## Privacy

Everything stays on your machine, in `.bodycam/` in the project. Secret values (API keys, tokens, passwords in URLs) are masked before anything is written. Bodycam sends nothing anywhere. Add `.bodycam/` to your `.gitignore`.

---

Part of the [Ghostdiff](https://github.com/Ghostdiff/ghostdiff) family: Ghostdiff checks the code before merge; Ghost Bodycam watches the agent while it works.

## License

MIT
