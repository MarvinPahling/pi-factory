# pi-factory

A durable daemon for long-running, autonomous coding missions, built on [Pi Durable](https://earendil.com/posts/pi-durable/) (`@earendil-works/pi-durable`).

Target product: give it a repository and a prompt. An orchestrator agent plans the work, worker agents implement it in an isolated git worktree, a reviewer checks it, and when the repository's declared checks pass and the review approves, the mission fast-forwards your local `main`. Missions survive crashes, reboots, laptop sleep and subscription quota windows. You watch, steer and answer questions from a terminal UI or from Telegram.

**Status: bootstrap M4 role engine implemented; M7 Telegram bridge is an early, gated implementation.** Durable FIFO missions delegate planning, implementation and review to owned conversations in isolated worktrees, finish with commits and reports. Uncertain execution (including clean shutdown after a mission) requires operator inspection before later missions or restart. The independent Node daemon exposes the engine over a private Unix socket; the Pi extension provides command intake and attach. Telegram long polling, private-chat allowlisting, question answers and basic mission-phase notifications are implemented, but the M7 exit gate is not complete; detailed role milestones, crash/quota notifications and live-provider validation are unavailable. Auto-merge and standalone TUI remain deferred. Run `bun install` and `just check`. See [`ROADMAP.md`](ROADMAP.md) and [`docs/design.md`](docs/design.md).

## Repository layout

pi-factory is a mother repository with git submodules. Clone with `git clone --recurse-submodules git@github.com:MarvinPahling/pi-factory.git`.

| Path | Repository | Contents |
| --- | --- | --- |
| `.` | pi-factory | Daemon (`missiond`), docs, cross-repo integration tests |
| `extention/` | [pi-factory-extention](https://github.com/MarvinPahling/pi-factory-extention) | Pi extension client |
| `tui/` | [pi-factory-tui](https://github.com/MarvinPahling/pi-factory-tui) | Read-only overview TUI (Rust) |
| `gui/` | [pi-factory-gui](https://github.com/MarvinPahling/pi-factory-gui) | Tauri native GUI scaffold (React + Rust; macOS/iOS targets) |
| `brew-formular-deamon/` | [pi-factory-daemon-brew-formular](https://github.com/MarvinPahling/pi-factory-daemon-brew-formular) | Homebrew tap for the daemon |
| `brew-formular-tui/` | [pi-factory-tui-brew-formular](https://github.com/MarvinPahling/pi-factory-tui-brew-formular) | Homebrew tap for the TUI |

## Native GUI scaffold

Run `cd gui && bun install --frozen-lockfile && bun run tauri dev` for the Rust-backed overview screen. `bun run check` in `gui/` checks the independent frontend and Rust workspace. No daemon connection or mission controls are implemented yet; iOS generation/build requires full Xcode and CocoaPods. See [`gui/README.md`](gui/README.md) and the [accepted architecture](docs/design.md#native-gui-accepted-architecture).

## How it will work

```text
TUI (pi-tui) ──┐
               ├── Unix socket ── missiond (launchd) ── pi-durable harness ── SQLite (~/.missiond)
Telegram bot ──┘   (in daemon)                          │
                                                        └─ mission: orchestrator
                                                             ├─ planner   (gpt-6.1-sol)
                                                             ├─ workers   (gpt-6-luna, max thinking)
                                                             └─ reviewer  (claude-opus-5-5 or gpt-6.1-sol)
```

- **One mission at a time**, queued first in, first out, each on its own branch and worktree.
- **Autonomous:** agents run unrestricted and never wait for approval. When unsure they ask; if you don't answer before a timeout, they go with their recommended option and log the assumption.
- **Green means** every check in the repository's [`.missions.toml`](docs/missions-toml.md) passes and the reviewer approves. Without that file a mission ends with a branch and a report instead of merging.
- **Never pushes.** Merging is local only: rebase, rerun checks, fast-forward. If your `main` checkout has uncommitted work, the merge waits.
- **Budgets** (default 2 h wall time, 2 review rounds) stop a stuck mission with a report.

## Planned usage

```sh
# in the TUI
/mission ~/code/my-repo "Fix the flaky login test and add a regression test"
```

Or send the same as a Telegram message to your bot. Only your Telegram user ID is accepted.

## Requirements (planned)

macOS, Node 26+, bun, git, a ChatGPT/Codex subscription (pi-ai `openai-codex` OAuth). Optional: Claude subscription for the Opus reviewer, a Telegram bot token, the `radius` MCP server for web search.

## Agent skill

The [`missions`](skills/missions/SKILL.md) skill teaches coding agents to brief, run, steer and review missions. Install it with [`skills`](https://github.com/vercel-labs/skills):

```sh
npx skills add MarvinPahling/pi-factory --skill missions        # current project
npx skills add MarvinPahling/pi-factory --skill missions -g     # all projects
```

## Engine API (M1)

`src/engine/index.ts` exports `openEngine({ models, storage?, clock?, tools? })`.
The injected pi-ai `Models` collection owns provider setup; the engine does not read or log credentials.
The returned API is `start({ model })`, `submit(conversationId, { content, requestId?, whenBusy? })`,
`wait(submissionId)`, `watch(conversationId)`, `signal(taskId, key, value)`, `abort(conversationId)` and `close()`.
IDs and returned views are plain data, with no durable types crossing this boundary.

SQLite defaults to `~/.missiond/engine.sqlite`; use `{ kind: "sqlite", path }` for another file
or `{ kind: "memory" }` for isolated tests. Run SQLite under Node (validated on Node 26.13.0);
bun runs the checks and launches the Node crash-test subprocesses. One process must own a file
at a time: the wrapper does not implement cross-process writer locking. Opening resumes unfinished work.
Closing stops the harness without aborting its durable work; reopening resumes it. Direct engine consumers must supply an equivalent mission `beforeRun` ownership/inspection gate: the daemon policy below is not built into this low-level API.

A watch exposes its initial `value`, `start((value, ops) => ...)`, `stop()` and `closed`.
Views are bounded transcript windows, not full history. Tools have JSON-schema parameters, text output,
and optional signal/deadline parking; replay-safe tools must make their own external effects idempotent.

## Mission API (M2 + bootstrap M4)

```ts
import { openEngine, createMissionModels } from "./src/engine/index.ts";
const engine = await openEngine({ models: createMissionModels() });
const id = await engine.missions.start({
  requestId: "client-generated-stable-id",
  repo: "/absolute/path/to/repo",
  prompt: "Implement and test the requested change",
  // Optional model overrides ALL roles; omit to use design defaults.
  // model: { provider: "openai-codex", modelId: "installed-catalog-id" },
});
const mission = await engine.missions.wait(id);
console.log(mission.phase, mission.branch, mission.report);
await engine.close();
```

Run source TypeScript with Node's type stripping. `createMissionModels(authPath?)` registers Codex and Anthropic with a Pi-compatible credential store (default `~/.pi/agent/auth.json`). Authenticate using Pi first. Unknown catalog models and unavailable authentication fail before admission with actionable errors; there is no silent model substitution. OAuth refreshes are persisted with a file lock and atomic private writes, never in transcripts. Tests use deterministic providers, not real credentials or paid requests.

`missions.list()` returns plain persisted mission documents. Duplicate start IDs return the original mission even after completion/reopen; changed retry payloads do not replace it. One FIFO runner advances persisted prepare/run/commit phases; reopening resumes it. Worktree/branch intent is saved before git runs and reconciled against git's worktree list; commits reconcile against branch status/HEAD. Conflicting paths or git failures retain the isolated worktree and a failure report rather than deleting files or resetting branches. A partially failed `git worktree add` may require manual repair. Failed missions are retained, not automatically retried.

Repository `AGENTS.md` and `CLAUDE.md` from the committed checkout and tool preferences are included in agent instructions. The report is the model's answer stored in `missiond.mission`; checks are agent-run and reported, not independently certified. Finalization commits remaining changes with a mission-local git identity, or an empty commit if no commit was made. No merge, push, cleanup, global skills/MCP loading or budget policy is implemented. Implementation workers have unrestricted coding tools; the no-push/no-user-checkout policy is a prompt instruction, not a sandbox. The daemon enforces single-process storage ownership; direct engine consumers must still enforce it themselves.

### Role configuration and recovery

`openEngine({ models, missions: { roleModels?, reviewerAvailable? } })` selects orchestrator/planner `openai-codex/gpt-6.1-sol`, worker `openai-codex/gpt-6-luna` with maximum thinking, and eligible `anthropic/claude-opus-5-5` reviewer (otherwise sol). Installed catalog IDs and auth must exist; tests do not prove live provider availability. Intake `model` intentionally overrides every role, and explicit role overrides never silently fall back.

At review start automatic selection checks catalog/auth and optional async `reviewerAvailable()`; omission means quota state unknown/assumed available. The selected child model survives restart. Automatic quota tracking/full quota-aware Q25 is deferred.

The orchestrator has only `delegate_roles` and `search_history`. Planner/reviewer and parallel inspection workers have only `read`; one implementation worker at a time gets read/write/edit/bash. All child tools use the mission worktree. A durable batch lock rejects overlapping delegations and can be reacquired after terminal abort/failure. Owned child IDs and submission keys prevent duplicates on reopen. Fresh worker inputs contain explicit briefs, not inherited transcript history. Background compaction is enabled; search scans full retained mission/child entries (bounded output). Role sequencing and review interpretation are agent instructions, not a certified green/merge gate. Deterministic tests cover role tools, safe parallel inspection, lock contention/release and Node SIGKILL recovery; no paid model requests are made.

## Bootstrap daemon

Install with `bun install` (including the trusted `fs-ext` native build), then run
`bun run daemon` in a dedicated terminal. Runtime is **Node 26+**, not Bun.
`fs-ext` **2.1.1** provides kernel-released advisory `flock` on macOS/Unix;
installation needs Python and Xcode command-line build tools (`node-gyp`). It is
pinned because a heartbeat lock cannot safely recover a suspended/crashed writer.
Stop with Ctrl-C or SIGTERM to the daemon PID; SIGKILL requires operator recovery,
not automatic resume. Closing a client never closes the engine.

### Run as a Homebrew service

The [daemon tap](https://github.com/MarvinPahling/pi-factory-daemon-brew-formular)
installs `missiond` with a launchd user agent:

```sh
brew tap marvinpahling/pi-factory-daemon-brew-formular https://github.com/MarvinPahling/pi-factory-daemon-brew-formular
brew install --HEAD pi-factory-daemon
brew services start pi-factory-daemon    # start now and at every login
brew services info pi-factory-daemon     # check that it is running
brew services stop pi-factory-daemon     # stop (SIGTERM, clean close)
```

Logs go to `$(brew --prefix)/var/log/missiond.log`. The service uses the default
`~/.missiond` data directory. launchd restarts the daemon only after a crash
(exit on a signal). When startup requires an execution-safety inspection (after an
unclean shutdown, or after any mission ran), the daemon exits and the service stays
down. Run `brew services stop pi-factory-daemon`, do the inspection below, start
`missiond --acknowledge-execution-safety` once by hand, stop it with Ctrl-C, then
run `brew services start pi-factory-daemon` again.

`MISSIOND_DATA_DIR` selects the managed directory (default `~/.missiond`). The
socket is always `daemon.sock` inside it: arbitrary socket paths are unsupported.
Directory permissions are 0700, socket/storage/lock 0600, and the process uses a
private umask. Existing final-directory symlinks, foreign ownership, unsafe lock
files, storage symlinks and non-socket collisions are refused. A persistent lock
inode is held for the engine lifetime and stores the synced lifecycle marker:
**never delete or truncate `daemon.lock` to bypass recovery**. The marker is set
to `running` before engine open. Before the first mission begins isolation/model work
(including git hooks), it syncs `execution-uncertain`. That mission can finish,
but FIFO successors remain queued with inspection instructions. Neither completion,
abort nor clean shutdown clears the barrier. A shutdown with no mission execution
writes `clean-v2`; only this marker permits unattended restart. Older `clean`
markers, empty legacy locks with storage, malformed markers and unclean shutdowns
require inspection before SQLite opens. Active sockets are never removed; only
refused owned private sockets can be reclaimed. Do not open this daemon's SQLite
file through a separate engine process.

### Telegram bridge (optional)

Set `allowedUserId` to the numeric Telegram account ID in `~/.missiond/telegram.json`:

```json
{"allowedUserId": 123456789}
```

The file must be a regular file owned by the current user with exact mode `0600`; the bridge refuses unsafe or malformed configuration but does not prevent the daemon/socket from running. Store the bot token in the macOS Keychain for the current username (never in this file):

```sh
security add-generic-password -U -s missiond-telegram-token -a "$(whoami)" -w
chmod 600 ~/.missiond/telegram.json
```

The bot uses outbound long polling only. In a private chat, send `/mission /absolute/repo/path` followed by a newline and the prompt. Question option buttons and “Type something” use the same first-wins question resolver as socket clients. Each outbound notification is reserved durably before sending and is not retried after a crash; Telegram provides no remote idempotency key, so delivery may be lost in the reserve/send crash window. Basic available mission phases and questions are notified; role milestones, crash and quota notifications are not yet implemented. To explicitly send a test notification to the configured allowlisted account, run `node src/daemon/telegram-test.ts --send`. That command uses real credentials/network; automated tests inject HTTP and never contact Telegram.

### Operator execution-safety inspection

1. Stop the daemon. Locate and stop all surviving commands and descendants,
   including detached processes. PID/process-group checks alone are not proof;
   reboot when their lifetime is uncertain, then inspect effects and scheduled work.
2. Inspect retained worktrees, git state and external effects. Recovery does not
   roll back or deduplicate arbitrary shell effects.
3. Start once with the same data directory:
   `node src/daemon/main.ts --acknowledge-execution-safety`.
   The legacy `--recover-after-unclean-shutdown` is equivalent. This acknowledges
   inspection, not automated cleanup. **Never put either flag in launchd, a restart
   loop or persistent configuration.** It permits recovery/one mission, not blanket
   permission: subsequent missions require another inspection and daemon restart.

Unrestricted commands can close inherited descriptors, detach into another
session, or schedule future effects. A surviving external supervisor holding an
inherited flock cannot prove their termination. The scratch-only
`node scripts/probe-execution-supervisor.mjs` demonstrates lock retention after
owner SIGKILL, detached inherited-fd retention, then escape by dropping the fd.
`node scripts/repro-orphan-shell.mjs` still exits 1 to demonstrate the underlying
orphan-write hazard; the barrier does not fix process containment. Even ordinary background commands can survive clean shutdown; the barrier therefore
also covers clean close and same-daemon successors. This is
not a sandbox, and automatic shell crash recovery is not claimed.

Authenticate through Pi first (`~/.pi/agent/auth.json`); role defaults are described
above. No tokens are accepted in the protocol or printed in daemon errors.

### Socket protocol v1 (bootstrap)

Connect to the Unix socket and exchange newline-delimited UTF-8 JSON. Every request
has a nonempty string `id` (correlation only, max 128 characters) and `op`. Replies
are `{id, ok:true, result}` or `{id, ok:false, error}`. Unknown fields/operations
are rejected. Examples:

```json
{"id":"1","op":"list"}
{"id":"2","op":"start","requestId":"stable-uuid","repo":"/absolute/repo","prompt":"Implement tests"}
{"id":"3","op":"status","missionId":"mission-uuid"}
{"id":"4","op":"watch","missionId":"mission-uuid"}
{"id":"5","op":"steer","missionId":"mission-uuid","requestId":"another-stable-uuid","content":"Include regression tests"}
{"id":"6","op":"followUp","missionId":"mission-uuid","requestId":"followup-uuid","content":"Explain the result"}
{"id":"7","op":"abort","missionId":"mission-uuid","requestId":"abort-uuid"}
{"id":"8","op":"unwatch"}
```

`start` optionally accepts `model:{provider,modelId}`, overriding every role.
`list` returns mission documents; `status` one document. `watch` replies with
`{mission,viewState}` for late join, then sends
`{event:"viewState",id,missionId,viewState,ops}` committed updates. Clients can
replace the view outright or apply the Chord operation arrays. Reconnection obtains
a fresh bounded transcript, not an event replay. Each connection has one watch;
watch replaces it, unwatch/disconnect releases it, never the mission.

Steers return durable submission IDs; follow-ups return **new mission IDs**. Start
and follow-up request IDs are global and durable; steer IDs are scoped to the
mission conversation. Keep IDs stable across retries (the first payload wins),
and distinct across actions. Correlation IDs alone do not deduplicate.

Abort requires a stable request ID, cancels queued or active mission work and
owned roles, and retains the branch/worktree. Intent is committed before stopping
tasks and recovered before resuming other work on restart. Retries stay bound to
the original mission; they cannot abort a new follow-up. Terminal abort is a no-op.
Already-started external commands may finish during cancellation; no rollback or
branch deletion is attempted.

Watch and steer require a prepared conversation; retry status while queued.
A new steer is refused when idle (including after completion), while duplicate
steers still resolve to their original submission. Follow-up requires a completed
source with a clean worktree; otherwise steer active work or repair the checkout.
It creates a fresh FIFO mission with `parentMissionId`, its own worktree, roles,
commit and report. Its `base` stores the source worktree's resolved HEAD at admission,
not the user's checkout HEAD or a branch name that could move after restart.
No post-report coding is silently run in a terminal mission conversation.

Requests are limited to 64 KiB per line, text to 32768 characters, 32 pending
requests/connection, 64 connections, and 8 MiB per outbound frame/queued output.
Malformed UTF-8/JSON, oversized frames and slow/overloaded clients disconnect;
semantic validation returns an error. Idle non-watching connections expire after
120 seconds. No socket shutdown command exists. Generic operation failures avoid
leaking provider errors/credentials; inspect durable mission state for progress.

Validation uses deterministic providers, temporary repos and real Node processes,
including simultaneous clients, deduplication, disconnect and SIGKILL/reopen with explicit recovery acknowledgment in shell-free fixtures. Separate recovery tests verify that unacknowledged startup cannot open the engine while an actual orphan shell survives.
A bounded manual Codex scratch mission and production daemon lifecycle checks passed on 2026-11-22; see [`docs/manual-validation.md`](docs/manual-validation.md) for evidence and limitations. The Pi client is tested against the supported Pi 1.6.0 Node extension loader and real daemon sockets with deterministic models, including two attachments and SIGKILL/reconnect.


## Clients

- **Pi extension** ([`extention/`](https://github.com/MarvinPahling/pi-factory-extention)): `/mission` commands and attach inside Pi. Install and usage are in its README.
- **Overview TUI** ([`tui/`](https://github.com/MarvinPahling/pi-factory-tui)): read-only Rust terminal overview, `pi-factory-tui`.

Both connect to the daemon socket; neither spawns the daemon. Start the daemon first with `brew services start pi-factory-daemon` or `bun run daemon` in a separate terminal.

### Building the remaining roadmap with this harness

Use a clean committed scratch/working repository with a configured git identity.
Start one narrowly scoped mission from that repository, naming its roadmap item,
design constraints, expected checks and crash/reopen gate. Attach and steer while
it runs; inspect the final status/report and isolated branch manually. Run checks
and independent review before manually integrating anything. Use follow-up only
for completed clean missions. Keep deferred merge, the questionnaire TUI, standalone overview TUI and advanced
operations out of bootstrap tasks until explicitly selected. Telegram is an early
M7 bridge with incomplete lifecycle-event coverage.
This is unrestricted coding execution, not a sandbox or an independently certified
review/merge gate. Deterministic tests do not establish live provider readiness; the
bounded manual smoke test is not a quota, long-running reliability or containment guarantee.
