# Writing a mission brief

The mission agent starts with the repo's `AGENTS.md`/`CLAUDE.md`, the `prompt` from `.missions.toml` and your brief. It has no memory of your conversation. Write the brief as a self-contained ticket.

Include each item. The brief is ready when an agent with no other context could start.

1. **Goal**: one outcome, in one sentence.
2. **Scope**: the files, modules or roadmap item the work covers. Name what is out of scope as a positive boundary ("only `src/engine/`").
3. **Constraints**: design decisions to honor, with paths ("follow `docs/design.md` Q29").
4. **Checks**: the exact commands that must exit 0 (`just check`). Merge gating is not enforced, so the agent runs them and reports.
5. **Exit gate**: the observable condition that ends the work ("a test kills the harness, reopens storage and passes").
6. **Report**: ask for what you will review: files changed, checks run with results, assumptions made, anything skipped.

Size: one narrow item per mission. Split larger work into a chain of follow-ups, each from a completed clean mission.

Example:

```text
Implement ROADMAP M5 item 2 (budget accounting).
Scope: src/engine/ only. Follow docs/design.md Q24 and Q35.
Write the failing test first, including a crash-and-reopen case on a fake clock.
Run `just check`. Done when it passes.
Report: files changed, check results, assumptions, skipped work.
```
