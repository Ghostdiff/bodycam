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
npx bodycam run -- claude
```

Part of the [Ghostdiff](https://github.com/Ghostdiff/ghostdiff) family: Ghostdiff checks the code before merge; Ghost Bodycam watches the agent while it works.

## License

MIT
