# pi-factory (missiond)

## Goal and scope

missiond is a durable daemon that runs long coding missions autonomously on the Mac, built on `@earendil-works/pi-durable`. Product decisions are fixed in [`docs/design.md`](docs/design.md): read it before any change that touches mission behavior, models, tools, merging, budgets or the Telegram bridge, and change it first when a decision changes. [`ROADMAP.md`](ROADMAP.md) sequences the work; pick the next unchecked item of the earliest open milestone unless told otherwise.

Missions: load the `missions` skill before you start, brief, steer, follow up, abort or review a mission, answer a mission question, or restart a daemon that refuses to start.

## Current repository

pi-factory is a mother repository with git submodules. Clone with `git clone --recurse-submodules`, or run `git submodule update --init` after cloning.

| Path | Repository | Contents |
| --- | --- | --- |
| `.` | `pi-factory` | Daemon (`src/engine/`, `src/protocol/`, `src/daemon/`), project docs, cross-repo integration tests |
| `extention/` | `pi-factory-extention` | Bootstrap Pi extension client (`/mission` commands) |
| `tui/` | `pi-factory-tui` | Read-only Rust overview TUI (`pi-factory-tui`) |
| `brew-formular-deamon/` | `pi-factory-daemon-brew-formular` | Homebrew tap for the daemon |
| `brew-formular-tui/` | `pi-factory-tui-brew-formular` | Homebrew tap for the TUI |

The engine has M1 conversations, M2 durable missions and bootstrap M4 owned role workflows in `src/engine/`; the independent Node daemon is implemented. Install with `bun install`; run typechecking, tests and lint with `just check`. Each submodule has its own checks (`just check` in `extention/`, `cargo test` in `tui/`) and is committed and pushed in its own repository before the mother repository records the new submodule commit.

`extention/src/protocol.ts` is a copy of `src/protocol/index.ts`. Change the protocol here first, then update the copy; `test/protocol-copy.test.js` fails when they drift. `test/fixtures/pi-loader.mjs` loads the extension from `extention/src` against a real daemon, so it needs the submodule checked out.

## Reference map

| Work | Read first |
| --- | --- |
| Any engine code | pi-durable `README.md`: Concepts, Persist and Resume, Tools, Hooks, Abort and Subagents |
| Parking tools, questions, timeouts | README "Tools that park", "Signals"; examples `39-ask-a-person`, `40`–`43` |
| Role subagents | README "Abort and Subagents"; examples `21`, `22`, `42`, `43` |
| Compaction and handoff | README "Compaction", "Reset and Handoff"; example `24` |
| Coding tools, codemode, MCP | examples `16`, `25`; README "Code Mode", "Who may call a tool" |
| Crash and restart behavior | README "Failures and Recovery"; examples `12`, `30` |
| TUI questionnaire | `@juicesharp/rpiv-ask-user-question` 2.15.0 (`view/`, `state/`, `tool/`) |

Read pi-durable from the installed package matching the pinned version (`node_modules/@earendil-works/pi-durable/`), or from a pi checkout at the commit in `docs/design.md#provenance`. Examples live in `packages/durable/test/examples/` of that checkout. Recheck the README when the pin changes; its API is experimental.

## Architecture

Dependency direction, top to bottom:

1. **`src/engine/`**: the only module that imports pi-durable. Missions, roles, tools, extensions, merge task, budgets. Exposes a small API to the rest.
2. **`src/protocol/`**: socket message types shared by daemon and clients. No pi-durable types cross it.
3. **`src/daemon/`**: process entry, storage path, Unix socket server, Telegram bridge (in process).
4. **Clients** (`extention/`, `tui/` submodules): talk to the daemon only through the socket protocol.

The daemon stays one package with these folders; split it into packages only when a boundary needs it.

## Durability rules

Every piece of state that matters lives in pi-durable storage (transcripts, documents, task checkpoints, memos). A daemon restart at any instruction must lose nothing and repeat no external effect.

- **Tools:** declare `replay: "safe"` only when a rerun after a crash is harmless. A tool with an external effect (git merge, branch delete, a Telegram send) stores an idempotency key with `api.memo` before the effect, and checks for it on rerun.
- **Tasks:** a phase reruns from its top after a restart. Put the result of each step in the checkpoint, and start each external effect in its own phase.
- **Waiting:** wait on a person, a quota reset or a clean checkout by parking or sleeping (signals, `until`). Waiting holds no process and no in-memory promise.
- **Ownership:** create child conversations and tasks owned by the task that needs them, so an abort cleans them up bottom-up.
- **Clocks:** inject `now`/`setTimer` so tests run on a fake clock.

Every change to engine behavior includes a test that kills the harness at the interesting point, reopens the same storage and checks the result.

## Git and merge guardrails

Missions run in worktrees under `~/.missiond/worktrees/`. The merge path follows design Q29 exactly: rebase, rerun checks, park while the checkout holding `main` is dirty, fast-forward only. Code in missiond itself never pushes, never force-updates `main` and never touches uncommitted files in a user checkout. Test the merge task against temporary repositories, never against real ones.

## Security guardrails

Agents in missions are unrestricted by design (Q17), so the daemon's own entry points carry the safety:

- The Telegram bridge drops every update whose sender is not the allowlisted user ID in a private chat, before reading its content. Changes to this path need a test for the rejected case.
- Secrets (Telegram token, OAuth credentials) come from the macOS Keychain or pi-ai's auth storage. Never put credentials in committed `.missions.toml`: valid prompt/check values are persisted verbatim and can be returned by mission list/status/watch. Parser diagnostic sanitation only handles invalid-input diagnostics; it is not general secret redaction.
- The Unix socket is created with user-only permissions.

## Workflow

1. Find the roadmap item and the design decisions it implements.
2. Write the headless test first (in-memory storage, fake clock), including the crash-and-reopen case.
3. Implement in `src/engine/`, then expose it through the protocol, daemon and clients (`extention/`, `tui/`).
4. Run the checks and report which ran, which failed and which were skipped. Tick roadmap items only when their exit gate passes.

Tooling: bun for install, scripts and tests; Node as the daemon runtime. Use `rg`, `fd`, `uv` (Python), `podman` per the user's global preferences.

## Provenance

Copy code from `@juicesharp/rpiv-ask-user-question` only with its MIT notice kept next to the copied files, and record the source version. Prefer reading pi-durable over copying it; it is a dependency, not vendored code.
