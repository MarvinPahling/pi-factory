# missiond roadmap

## Goal and current state

Build a durable daemon that runs long coding missions autonomously on the Mac: it takes a repository and a prompt, plans, implements, reviews, and fast-forwards local `main` when the mission is green. It survives crashes, reboots and quota windows, and you watch, steer and answer it from a TUI or Telegram.

Current state: M1 conversation engine, M2 durable mission engine and bootstrap M4 owned role topology implemented; independent Node socket daemon implemented; bootstrap Pi extension client implemented. Tests include real Node SIGKILL/SQLite reopen after a coding write, duplicate mission starts, isolated commits/reports and dirty-user-checkout preservation. Daemon unclean-shutdown recovery is fail-closed: operator inspection and explicit one-shot acknowledgment are required before engine open; clean restarts resume normally. Deterministic direct-engine crash tests do not prove containment of unrestricted shell descendants. Unchecked items are plans, not claims. Product decisions and bootstrap scope live in [`docs/design.md`](docs/design.md); this file only sequences them.

## Native GUI track (explicitly requested alongside the daemon milestones)

The [accepted Tauri architecture](docs/design.md#native-gui-accepted-architecture) adds a client, not a replacement engine.

- [x] Scaffold the separate `gui/` submodule with React/TypeScript/Vite/TanStack Query/Tailwind/shadcn Base UI, a Tauri Rust overview command and client/gateway workspace dependencies.
- [ ] Implement local Rust Unix socket transport and prepared mission views, preserving stable request IDs and reconnect semantics.
- [ ] Implement the opt-in, loopback-only Axum HTTP/SSE adapter with private-overlay HTTPS, browser protections and real-daemon integration tests.
- [ ] Add saved connection profiles, mission workflows, foreground synchronization and stale-state handling.
- [ ] Generate/sign/build iOS with full Xcode; pass macOS and iOS native smoke gates and arrange distribution.

**Scaffold exit gate (passed):** frontend typecheck/lint, 7 frontend tests, production build, 5 Rust tests, formatting/Clippy and an unsigned debug macOS application bundle pass. The native executable launches; browser preview/refresh and a 390px layout were checked. Native UI interaction is not verified. iOS initialization stopped at missing CocoaPods, and full Xcode is unavailable. iOS and live mission controls have separate gates; do not infer their readiness from a scaffold build.

## Milestone sequence

Finish each milestone's exit gate before calling it done. Each milestone ends with a crash test: kill the daemon at a chosen point, restart it, and show the work continues correctly.

| Milestone | Outcome | Depends on |
| --- | --- | --- |
| M0 | Project skeleton and pinned dependencies | — |
| M1 | Engine wrapper: harness, storage, one conversation | M0 |
| M2 | One mission end to end, single agent, branch + report | M1 |
| M3 | Daemon, socket protocol and minimal TUI attach | M2 |
| M4 | Role topology: orchestrator, planner, workers, reviewer | M2 |
| M5 | Green checks, rebase and fast-forward merge | M4 |
| M6 | Questions: `ask_user`, TUI questionnaire, timeout | M3 |
| M7 | Telegram bridge | M6 |
| M8 | Budgets, quota sleeps, queue, cleanup | M5 |
| M9 | launchd, instructions sections, MCP and web tools | M3 |
| M10 | Hardening and daily use | M0–M9 |

### M0 — Skeleton

- [ ] `package.json` (type module, Node runtime, bun scripts), `tsconfig.json`, `justfile`, test runner, lint/format.
- [ ] Pin `@earendil-works/pi-durable`, `pi-ai`, `pi-tui`, `pi-codemode`, `pi-mcp` and `chord` to the exact baseline in `docs/design.md#provenance`.
- [ ] `AGENTS.md` command section lists the real commands.

**Exit gate (historical wording; not met as written):** the original empty-engine gate predates the implementation now in this repository. Current `just check` validates the populated engine; it does not establish the historical empty-engine condition. Keep M0 open until its actual skeleton/dependency/command gate is reviewed and recorded; do not treat later checks as retroactive passage.

### M1 — Engine wrapper

- [x] `src/engine/` opens SQLite storage in `~/.missiond/` (path configurable for tests) and exposes a small API: open/close, start conversation, watch, submit, signal, abort.
- [x] Only `src/engine/` imports pi-durable; a lint rule or test enforces it.
- [x] Tests run on in-memory storage and a fake clock.

**Exit gate (passed):** `test/engine-crash.test.js` submits an input, SIGKILLs a Node subprocess mid-tool, reopens the same SQLite file in a new Node process and receives the answer. `just check` passes; no real providers or user repositories are involved.

### M2 — First mission, single agent

- [x] Create a worktree and branch per mission; run one conversation with `CodingTools` in it.
- [x] Mission document (`missiond.mission`) holds repo, prompt, branch, worktree, phase, report.
- [x] Mission ends with commits on its branch and a written report.

**Exit gate (passed):** `test/mission-crash.test.js` kills a Node subprocess after a real CodingTools write in a scratch worktree, reopens SQLite, and checks one committed branch/report, duplicate start IDs, and untouched dirty user checkout. Deterministic model only; provider integration is not live-tested.

### M3 — Daemon and client attach (bootstrap Pi extension; standalone TUI deferred)

- [ ] Full M3 daemon protocol gate: bootstrap Unix socket list/status/start/watch/steer, linked queued follow-up missions and durable queued/running abort are implemented and tested; signals/questions remain deferred.
- [x] Bootstrap Pi extension: help/start/list/status/attach/steer/abort/follow-up, transport reconnect and unload cleanup; opt-in collision-safe install/uninstall scripts.
- [ ] Standalone pi-tui client (deferred).

**Bootstrap client gate (passed):** two real Pi-loader extension instances attach to one Node daemon mission, see the same initial view, steer, reconnect after SIGKILL/reopen with explicit operator acknowledgment simulated in shell-free fixtures, follow up and abort. Unload leaves the daemon alive. Installer tests use temporary directories only. Full M3 signals/questions and standalone TUI remain deferred. Live providers are not validated.

### M4 — Role topology

- [x] Orchestrator spawns owned child conversations per role with their models and tools; it parks until each child settles.
- [x] Workers start fresh from a handoff brief; orchestrator can search full history.
- [x] Role-to-model mapping is configuration behind one function.

**Exit gate (passed for bootstrap engine):** `test/roles-crash.test.js` SIGKILLs Node while two owned read-only workers run, reopens SQLite, and verifies identical child IDs and released lock. A separate reviewer restart proves selection is stable. Tests also cover serialized writers, abort/failure lock reacquisition, fresh briefs and retained history search. `just check` passes with deterministic models; daemon-level and live-provider validation remain deferred. Background compaction is configured through pi-durable; automatic quota eligibility remains a host callback, not quota tracking.

### M5 — Green and merge

- [ ] Parse `.missions.toml` ([format](docs/missions-toml.md)); run checks; reviewer verdict. Parser and informational durable base-commit snapshot/report metadata are ported; execution and enforcement remain deferred.
- [ ] Merge task: rebase, rerun checks, park while main's checkout is dirty, fast-forward, clean up.

**Exit gate:** tests cover green merge, failed check, rejected review, dirty-main parking and a crash between rebase and fast-forward.

### M6 — Questions

- [x] `ask_user` parks durably on an answer signal or deadline; timeout uses and persists the recommended choice, included in the mission report. Socket questions/answers and Pi `/mission questions|answer` are supported; a SIGKILL/reopen test proves one first-wins answer reaches the parked agent.
- [ ] Port the ask-user-question questionnaire UI into the TUI with a `Theme`/`DynamicBorder`/`getMarkdownTheme` shim; keep the MIT notice. The standalone TUI remains deferred.

**Exit gate:** a question answered after a daemon restart reaches the parked agent exactly once.

### M7 — Telegram

- [x] Optional in-process long-poll bridge; strict current-user/mode-0600 numeric allowlist; token lookup from the macOS Keychain.
- [x] `/mission <repo>\\n<prompt>` uses deterministic UUID admission IDs; question option buttons and Type-something answers use the shared first-wins resolver.
- [x] Durable poll offsets and at-most-once send reservations; injected HTTP and SIGKILL/reopen tests.
- [ ] Complete Q28 lifecycle event coverage (plan/worker/review, crashes and quota sleeps are not exposed by this bootstrap engine); document the unavoidable lost-send crash window.

**Exit gate (open):** rejected-sender tests, crash/reopen bridge state and cross-surface race tests pass, but the full Q28 notifications gate and end-to-end daemon lifecycle/restart bridge test have not passed. Telegram acknowledgments do not clear the daemon's execution-uncertain safety barrier.

### M8 — Budgets, quota, queue

- [ ] Wall time, review rounds, worker turns; time spent in quota sleep or dirty-main parking is excluded.
- [ ] Rate-limit errors sleep until the reported reset (verify how pi-durable's retry exposes the reset time).
- [ ] FIFO queue; one mission at a time; cleanup per design Q36.

**Exit gate:** a fake-clock test runs a mission through a quota sleep and a budget breach with the correct report.

### M9 — Operations and tools

- [ ] launchd user agent plist and install script.
- [ ] Prompt sections: repository `AGENTS.md`/`CLAUDE.md`, global skills, tool preferences, `.missions.toml` prompt.
- [ ] radius MCP for search, opt-in MCP servers, fetch tool, durable codemode.

**Exit gate (target, not met):** after a reboot the daemon resumes a queued mission with no user action. Bootstrap instead requires explicit operator recovery after unclean shutdown (design Q16 exception).

### M10 — Hardening

- [ ] Use missiond for real work for two weeks; record failures as tests.
- [ ] Measure quota cost per mission; tune role models and budgets.
- [ ] Decide what moves to a server (design Q2).
