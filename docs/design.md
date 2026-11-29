# missiond design record

This file is the single source of truth for product decisions. It records the outcome of the design grilling on 2026-11-21 (questions Q1–Q36). Change a decision here first, then update code and the other documents. Other files point here instead of restating decisions.

Status: M1 conversations, M2 branch/report missions and bootstrap M4 owned role workflows are implemented. The independent Node Unix socket daemon is implemented; the bootstrap Pi extension client is implemented; broader surfaces below remain planned.

## Bootstrap scope

The initial client is a Pi extension connecting to an independent daemon; the standalone TUI is deferred. Its `/mission` command provides help/start/list/status/attach/steer/abort/follow-up. Start uses the Pi working directory without inheriting its selected model. Attach replaces a bounded transcript view on every update/reconnect. Client shutdown only closes sockets/timers; it never starts or stops the daemon. Mutations retain a stable request ID across transport retries, with an explicit retry ID option after uncertain outcomes. The opt-in installer links only its own extension directory under `~/.pi/agent/extensions`, refusing collisions and leaving settings untouched. Bootstrap missions end on a committed branch with a durable report, without automatic merge, push, or branch cleanup. At intake, `.missions.toml` is snapshotted from the persisted resolved base commit—not dirty checkout state—as explicit missing/valid/invalid informational metadata with sanitized diagnostics; invalid config does not block branch-and-report. This snapshot does not execute checks or enforce config prompts, budgets, models or MCP. Older v1 mission records without a snapshot retain behavior. Advanced operations remain deferred. The optional Telegram bridge is an early implementation of M7; full Q28 events and the M7 exit gate remain open. New missions use the configured role models by default; an explicit intake `model` intentionally overrides every role (including reviewer). The orchestrator has delegation/history tools only. Planner, reviewer and parallel inspection workers have only `read`; implementation workers have CodingTools and run one at a time in the shared worktree. Delegation batches are mutually exclusive, durably, including across restart. Background compaction is enabled, and history search scans retained entries rather than the compacted model context. Default reviewer selection is evaluated at review delegation start using the current catalog and authentication, then an optional host `reviewerAvailable` callback. Without that callback quota state is unknown/assumed available, not confirmed eligible. The chosen model is persisted atomically with child creation and reused on restart. Explicit intake or reviewer overrides fail rather than falling back. Automatic quota tracking and full quota-aware Q25 remain deferred to advanced operations. Bootstrap daemon mutations use stable request IDs. Mission abort durably cancels queued or running work; retries remain bound to that mission and never cancel later follow-ups. Follow-up creates a new FIFO mission linked to a completed source, using a persisted resolved commit from its clean worktree; active or dirty sources must be steered or repaired instead. Terminal missions cannot be steered into untracked work. The full product decisions below remain the target for later milestones.

## Mission-branch reconciliation

The implementation from mission commit `86256f2` was developed against the original documentation-only base, independently of the implementation saved in `cf2c633`. Preserve the latter's UUID protocol, Pi client, Rust TUI, role routing, storage format and execution-safety policy. Port compatible features incrementally; do not replace the running engine or open existing storage with the alternate engine. The initial port added standalone config and structured-review parsers, not runtime enforcement. M6 durable questions/socket answers and an early M7 Telegram bridge are now adapted incrementally; the questionnaire TUI, full Q28 lifecycle notifications and additional scheduler/budget behavior remain open. See [integration status](mission-integration.md).

## Purpose and host

| # | Decision |
| --- | --- |
| Q1 | **Workload:** long-running coding missions on git repositories (implement, test, review). Scheduled jobs, webhooks and non-code research are out of scope for v1. |
| Q2 | **Host:** the Mac laptop now, server-ready later. Laptop sleep pauses work; wake resumes it. Keep the execution environment pluggable so the daemon can move to a server without a rewrite. |
| Q5 | **Durability:** `@earendil-works/pi-durable`, pinned to an exact version and wrapped behind a thin engine API (`src/engine/`). Only the engine imports pi-durable. |
| Q9 | **Runtime:** Node (pi-durable's `node:sqlite` storage path). bun is the package manager, script runner and test runner. |
| Q16 | **Lifecycle:** a launchd user agent starts the daemon at login, restarts it on crash (`KeepAlive`) and the harness resumes unfinished work on start. |
| Q33 | **Location:** this repository, `~/pi-extentions/missiond`. Runtime data lives in `~/.missiond/` (SQLite storage, worktrees, logs). |

## Surfaces

| # | Decision |
| --- | --- |
| Q3 | **Clients:** a TUI that attaches to the daemon, plus phone notifications. Closing the TUI never stops a mission. |
| Q6 | **TUI stack:** `@earendil-works/pi-tui`, so the ask-user-question UI from `@juicesharp/rpiv-ask-user-question` is reused nearly verbatim (see [provenance](#provenance)). |
| Q7 | **Phone channel:** a Telegram bot using long polling (no inbound port). Question options and choices map to inline buttons; free text answers "Type something". |
| Q20 | **Intake:** missions start from the TUI (`/mission <repo> <prompt>`) or a Telegram message. Both create the same durable submission; a `requestId` makes retries exactly-once. |
| Q21 | **Telegram auth:** the bot processes only updates from one allowlisted Telegram user ID in a private chat, and ignores all others. The bot token is stored in the macOS Keychain. |
| Q28 | **Phone notifications:** questions, milestones (plan ready, worker done, review verdicts), finish reports (merged/stopped), crashes and quota sleeps. |
| Q32 | **TUI v1:** mission list with status, budget use and phase; attach to any conversation transcript with late join; steer, abort and queue follow-ups; answer questions. An answer in Telegram resolves the same question in the TUI. |
| Q34 | **Transport:** the daemon serves a Unix socket. Clients receive `viewState` plus `watch()` commit operations and send submissions and signals. The Telegram bridge runs inside the daemon process. |

## Native GUI (accepted architecture)

The additional GUI uses Tauri 2 on macOS and iOS. It does not replace the Node/pi-durable engine or the existing clients. The frontend uses React, TypeScript, Vite, TanStack Query, Tailwind CSS and shadcn/ui with Base UI primitives. React owns rendering and form state. TanStack Query is a presentation cache over Tauri commands/events, not a second network or retry controller.

The Rust client owns connections, subscriptions, retries, reconciliation and prepared mission views, using Tokio, Serde and reqwest. missiond remains the sole authority for durable mission state and execution. Local macOS connections use the existing Unix socket protocol. Remote and iOS connections use HTTP commands plus SSE through a headless Axum gateway on the daemon host; the gateway adapts the existing protocol and stable request IDs rather than importing engine internals. It runs independently of the desktop app.

The remote gateway is opt-in and loopback-only behind a private-overlay HTTPS proxy. Network reachability grants full mission control; no separate application login is planned. Do not expose it publicly. Reject unexpected browser origins and protect state-changing requests against cross-site requests. Native client requests need an explicit non-browser access policy. Closing or suspending a GUI never stops missions or acknowledges an execution-safety barrier.

The GUI controls one selected daemon at a time, with saved local/remote profiles. First-release scope is the daemon's existing mission list/status/transcript/start/steer/abort/follow-up/question-answering workflows. Mobile synchronization is foreground-only with resynchronization on resume; the existing Telegram bridge supplies its supported background notifications. Disconnected views are marked stale. Do not queue new offline commands; reconcile uncertain in-flight commands using their stable request IDs.

`gui/` is a separate `pi-factory-gui` Git submodule. Its Rust workspace owns the Tauri app, shared client core and headless gateway. Native apps are distributed separately; the gateway is intended to install alongside missiond. Verification includes Cargo tests, Vitest/React Testing Library, real-daemon integration tests and separate macOS/iOS native smoke gates. Browser-only tests do not prove native integration.

Initial scaffolding supplies dependencies and a simple Rust-backed screen only. Live daemon transports, gateway service, profile persistence, mission controls, native distribution and iOS builds remain subsequent work; scaffolding must not present simulated mission data as live.

## Agents

| # | Decision |
| --- | --- |
| Q11 | **Topology:** one orchestrator conversation per mission owns child conversations for roles: planner, workers, reviewer. Children are durable owned conversations; the orchestrator parks while they work. |
| Q10, Q23 | **Models:** Codex subscription through pi-ai's `openai-codex` OAuth is primary. Orchestrator and planner: `gpt-6.1-sol`. Workers: `gpt-6-luna` at maximum thinking (the subscription is small). Role-to-model mapping is configuration behind one seam so a decision router (for example Jev) can replace it later. Anthropic OAuth is an optional provider. |
| Q25 | **Reviewer model:** `claude-opus-5-5` when the Anthropic provider is configured and not quota-blocked at review start; otherwise `gpt-6.1-sol`. |
| Q22 | **Tools:** pi-durable `CodingTools` (read, write, edit, bash), durable codemode, web search and fetch, MCP servers. |
| Q26 | **Web and MCP:** web search through the `radius` MCP server (already authenticated). A small built-in tool does fetch. Other servers from `~/.pi/agent/mcp.json` load only when a repository's `.missions.toml` enables them, as deferred tools. |
| Q30 | **Context:** pi-durable background compaction on every conversation. Each worker task is a fresh conversation started from a handoff brief. History is never deleted; the orchestrator can search it. |
| Q31 | **Instructions:** repository `AGENTS.md` / `CLAUDE.md`, global skills from `~/.agents/skills` (listed, loaded on demand), global tool preferences (rg, fd, uv, bun, podman), and the `prompt` from `.missions.toml`. Each is a system prompt section. |

## Autonomy

| # | Decision |
| --- | --- |
| Q4, Q15, Q17 | **Unrestricted.** No approval gates and no hard denies. Agents may run any command the user account can. Q4 originally chose gated actions; Q15 replaced that with no gates. |
| Q18 | **Questions:** an agent that is unsure asks through an `ask_user` tool. The question goes to the TUI and Telegram; the asking conversation parks (no process held) while independent work continues. After a timeout it proceeds with the option it marked as recommended and records the assumption in the mission report. |
| Q27 | **Rate limits:** on a quota or rate-limit error the generation sleeps durably until the reported reset, notifies once, then continues. Quota sleep does not count against the wall-time budget. |
| Q24, Q35 | **Budgets:** default 2 h wall time and 2 rejected review rounds per mission, overridable per mission and in `.missions.toml`. Wall time excludes quota sleeps and dirty-main parking. On a breach the mission stops, keeps its branch unmerged and sends a report naming the blocker. |

## Missions and merging

| # | Decision |
| --- | --- |
| Q8 | **Isolation:** each mission works on its own branch in its own git worktree under `~/.missiond/worktrees/`. The user's checkout is never the working directory of a mission. |
| Q19 | **Concurrency:** one mission runs at a time. Further missions wait in a first-in, first-out queue. |
| Q12, Q13 | **Done:** a green mission auto-merges into the **local** `main`. It never pushes. |
| Q14 | **Green:** every check command declared in the repository's `.missions.toml` passes and the reviewer approves. A repository without `.missions.toml` never auto-merges: the mission ends with its branch and a report. Format: [`missions-toml.md`](missions-toml.md). |
| Q29 | **Merge procedure:** rebase the mission branch onto current `main`, rerun the checks, then fast-forward `main`. If the worktree that has `main` checked out has uncommitted changes, the merge parks, notifies the user and retries when that worktree is clean. Uncommitted user files are never touched. |
| Q36 | **Cleanup:** after a merge, remove the worktree and delete the branch. After a stop or failure, keep both; the TUI lists them with a cleanup action. |

## Accepted risks

1. **"Never push" is a prompt instruction, not an enforced rule** (Q13 with Q17). Git history is the only safety net.
2. **The Telegram allowlist is the only barrier** between the internet and unrestricted shell access on the Mac (Q21). Treat changes to the bridge's authentication path as security-critical.
3. **Anthropic subscription OAuth from a third-party harness can be rejected or disallowed** (Q10, Q25). The Opus reviewer is therefore optional, never required.
4. **pi-durable is experimental** (Q5). The exact pin and the engine wrapper contain API churn; upgrades are deliberate tasks.

## Provenance

- pi-durable baseline examined: `@earendil-works/pi-durable` 1.6.0, pi monorepo commit `780bf31fcaeb252fa9b68df3964c735eae75bde3` (2026-11-21). Sibling packages at the same version: `pi-ai`, `pi-tui`, `pi-codemode`, `pi-mcp`, `chord`.
- ask-user-question UI source: `@juicesharp/rpiv-ask-user-question` 2.15.0, MIT (copyright 2026 juicesharp). About 2.8k lines on pi-tui; its `pi-coding-agent` imports are the `Theme` type, `DynamicBorder` and `getMarkdownTheme`, which need a shim. Keep the MIT notice with any copied code.

## Bootstrap recovery review follow-up

Accepted steering is recorded atomically with admission. Finalization considers every accepted settlement: a later failed run fails the mission, and otherwise the last applicable answer supplies the report. Failed runs withdraw queued inputs rather than leaving mission finalization waiting indefinitely. Cancellation waits for any already-started git finalization effect before acknowledging terminal cancellation; an already-started commit may complete, but no finalization continues after acknowledgment.

**Bootstrap execution safety policy (Q16 exception):** retain unrestricted commands, but require operator inspection and explicit acknowledgment whenever quiescence cannot be proven, including clean shutdown and same-daemon later missions. Before mission isolation, finalization or model execution (including git hooks that may detach), the daemon syncs `execution-uncertain` in its singleton lock. Admission-only git metadata queries do not execute hooks (fsmonitor is explicitly disabled for status). That mission may finish; subsequent FIFO missions remain queued with actionable recovery instructions. No completion, abort, engine close, elapsed time, or process-group cleanup automatically clears this barrier. A shutdown without any mission execution can still mark `clean-v2`. Older `clean` markers cannot certify this policy and require one inspection.

After stopping the daemon, stop all previous commands and descendants and inspect external effects (including scheduled work). Then start once with `node src/daemon/main.ts --acknowledge-execution-safety`; the existing `--recover-after-unclean-shutdown` remains an equivalent legacy spelling. This is operator acknowledgment, not cleanup, and is never persisted as blanket permission or placed in a service definition. It authorizes recovery/current mission and at most one mission execution before another inspection. Unclean startup and legacy storage with an empty lock also require acknowledgment, before opening SQLite. Startup/open/close failures retain the barrier conservatively. A reboot plus inspection is the strongest local way to eliminate unknown surviving processes, but scheduled effects still require inspection.

The pinned execution environment tracks shell process groups only in memory and forgets settled roots. `node scripts/repro-orphan-shell.mjs` demonstrates SIGKILL overlap; `node scripts/probe-execution-supervisor.mjs` demonstrates descriptor escape. Neither descriptor inheritance nor process-group cleanup can contain unrestricted descendants on macOS. The clean-background-writer regression exercises real mission shell tools, clean close/reopen and same-daemon queued missions. Direct engine API consumers must supply an equivalent `beforeRun` safety gate; transcript/task crash tests alone do not establish execution containment. This policy is not sandboxing, rollback, or proof that an operator acknowledgment is correct.

## Durable questions and Telegram credentials

M6 questions are durable requests owned by the conversation that asks them. Each receives a stable request ID; answer resolution is first-wins and idempotent, so retries and competing socket/Telegram clients cannot deliver multiple answers. The question parks its requesting conversation until answer or deadline. At deadline the persisted recommended choice is delivered and recorded as an assumption in the mission report. Aborting the owning conversation makes outstanding questions stale; later answers are rejected. Questions are visible across child conversations of their mission through the socket API. The existing UUID-based protocol remains authoritative.

For M7 Telegram configuration, the allowlisted numeric Telegram user ID is read from `~/.missiond/telegram.json`, owned by the current user and mode `0600`; the bot token is not stored there. The token is retrieved from the macOS Keychain generic-password entry with service `missiond-telegram-token` and account equal to the current macOS username. No token is checked into the repository or placed in mission configuration. The bridge rejects non-allowlisted senders in private chats before reading update content. Telegram answers use the same stable question request IDs and first-wins resolution as socket answers. The bridge's current Telegram intake syntax is `/mission <absolute-repository-path>\n<prompt>`; its request ID derives from Telegram's update ID and feeds the existing mission admission API. Poll offsets and outbound-send reservations are stored in the existing durable engine session. Outbound sends are intentionally at-most-once attempted: reserve before calling Telegram, and never retry after restart. Telegram offers no remote idempotency key, so a crash or ambiguous network failure after reservation and before delivery can lose a notification. This reservation is an atomic durable engine document commit (not pi-durable `api.memo`, which is scoped to tool execution); either representation must reserve before the network side effect. Notifications are limited to mission phase/report states currently represented by the bootstrap engine and pending questions; detailed plan/worker/review events, crashes and quota sleeps remain unavailable until those events exist.
