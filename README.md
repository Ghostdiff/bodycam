# Ghost Bodycam

**A bodycam for your AI agent: see what it really did, stop it before damage, undo it.**

> Work in progress. See [PLAN.md](PLAN.md).

AI coding agents run commands on your machine. Sometimes they delete a production database in nine seconds. Ghost Bodycam watches every agent session:

- **Record** what the agent and every program it starts really did: commands, file changes, secrets read, hosts contacted.
- **Guard** dangerous actions before they happen: `rm -rf`, `DROP TABLE`, `terraform destroy`, deleting cloud resources, using production credentials.
- **Undo** what the agent changed, one step or a whole session.
- **Report** each session on one page, with a tamper-evident log for audits.

Works with any agent: Claude Code, Cursor, Codex, Gemini CLI, Copilot CLI, Aider.

```sh
npx bodycam run -- claude      # record, guard and snapshot a session
npx bodycam report             # what happened, on one page (--md, --json, --html)
npx bodycam undo               # put back what the agent changed
npx bodycam verify             # check that no recording was changed afterwards
```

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

Recordings stay on your machine, in `.bodycam/` in the project. Secret values are masked.

Part of the [Ghostdiff](https://github.com/Ghostdiff/ghostdiff) family: Ghostdiff checks the code before merge; Ghost Bodycam watches the agent while it works.

## License

MIT
