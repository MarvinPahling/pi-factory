# `.missions.toml` (draft format)

A repository opts into auto-merge by committing `.missions.toml` at its root. Without this file a mission still runs, but it ends with its branch and a report and never merges (design Q14).

Status: draft. Config and reviewer-verdict parsers are tested in `src/engine/checks.ts`. Mission intake snapshots the config from the persisted base commit for informational reporting only; it does not run checks or enforce budgets, prompts, models, MCP settings, or merge behavior. All valid config values, including prompts and check commands, are persisted verbatim in `missiond.mission` and returned in mission `list`, `status`, and `watch` views for compatibility. Parser diagnostic sanitation applies only to invalid-input diagnostics; it is not general secret redaction. Do not put credentials or other secrets in committed `.missions.toml`; credentials belong in macOS Keychain or pi-ai auth storage. Change the format here first; the parser must follow this document.

```toml
# Branch that green missions fast-forward. Default: "main".
target = "main"

# Root-level instructions must precede all table headers.
prompt = """
Prefer small commits. Never edit generated files in src/gen/.
"""

# Every command must exit 0 in the mission worktree, before the reviewer runs
# and again after the rebase onto the target branch.
[checks]
typecheck = "bun run typecheck"
test = "bun test"
lint = "bun run lint"

# Overrides of the defaults in docs/design.md (Q35).
[budgets]
wall_time = "2h"      # excludes quota sleeps and dirty-main parking
review_rounds = 2     # rejected reviews before the mission stops
worker_turns = 200    # per worker conversation

# MCP servers from ~/.pi/agent/mcp.json to bridge, besides radius.
[mcp]
enable = []

# Per-repository role model overrides (provider/model:thinking).
[models]
# worker = "openai-codex/gpt-6.1-terra:high"
```

## Rules

- `[checks]` must contain at least one command; an empty table is an error, not "always green".
- Commands run through the conversation's execution environment with the worktree as working directory. They inherit no extra environment variables.
- Check names appear in mission reports; keep them short.
- Invalid TOML or unknown keys make the mission report a configuration error and disable auto-merge for that mission. The mission continues as "branch + report".

## Open questions

- Should the file allow a setup command (dependency install) that runs once per worktree before checks?
- Alternate targets are not supported by the parser; Q29 currently defines only `main`.
