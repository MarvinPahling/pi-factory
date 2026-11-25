# Brief: configurable providers, roles and live quota (M11)

This brief records the decisions from the grilling session on 2026-11-25 and splits the work into phases. Read it completely before you start a phase. It does not replace [`docs/design.md`](../design.md). Step 0 moves its decisions into the design record. After step 0, design.md is the source of truth and this brief is the work plan.

## How to use this brief

1. Find the first phase in [Phases](#phases) that has an open item in the M11 section of `ROADMAP.md`.
2. Do that phase only. Do the phases in order. A phase uses the results of the phases before it.
3. Finish the phase when its exit gate passes. Tick its ROADMAP item. Record which checks ran, which failed and which you skipped.
4. Stop. Do not start the next phase in the same session.

Follow the workflow and durability rules in `AGENTS.md` for every phase. Each phase that changes engine behavior includes a test that kills the harness at the interesting point, reopens the same storage and checks the result.

## Goal

The operator can configure model providers and the four roles in one file. The operator can see the remaining 5-hour and weekly quota of each provider, live, in the TUI, the Pi extension and Telegram. Routing uses that quota. A role uses the first model in its chain whose provider has quota left. When no model in the chain has quota left, the role sleeps durably.

The first two providers are `openai-codex` and `claude-bridge`. A third provider must need only one new adapter file and one config entry.

## Terms

- **Provider**: a source of models that missiond registers with pi-ai `Models`. Each provider has an **adapter** in `src/engine/providers/`.
- **Chain**: the ordered list of models for one role. Each entry is `provider/model:thinking`, for example `openai-codex/gpt-6.1-sol:high`.
- **Window**: one quota period of a provider. The two windows are `5h` and `weekly`.
- **Reserve**: a percentage of a window that missiond leaves unused. A provider whose remaining quota in a window is at or below the reserve for that window is not **eligible**.
- **Eligible**: a provider is eligible when it is enabled, its authentication is available, and no window is at or below its reserve. Unknown quota counts as eligible.
- **Observation**: one quota reading for one provider: used percentage and reset time per window, plus the time of the reading (`observedAt`).

## Decisions

### Providers

- Every provider adapter implements one interface. The interface gives: the provider id, the pi-ai `Provider` to register, an authentication check, and an optional quota source. `createMissionModels` registers the adapters, and stops hardcoding the provider list.
- `openai-codex` uses the existing pi-ai provider and the OAuth credential in `~/.pi/agent/auth.json`.
- `claude-bridge` is a new provider that missiond owns. It implements the pi-ai `Provider` interface on top of `@anthropic-ai/claude-agent-sdk` and uses the Claude Code login (`claude auth login`), not pi's `/login`.
  - Each pi-ai stream call runs one stateless Agent SDK query. The query gets the full conversation history from pi-durable. A restart loses no state, because Claude Code session files hold no state that missiond needs. A lower prompt-cache hit rate is accepted.
  - The provider declares the pi-durable tools to Claude Code as in-process MCP tools. Claude Code does not execute them. The provider ends the query at the first tool call and returns the tool call to pi-durable as a normal pi-ai tool-call message. pi-durable executes the tool and sends the result in the next stream call.
  - The provider fully isolates the Claude Code child:
    - Disable all Claude Code built-in tools.
    - Set `strictMcpConfig`.
    - Load no user settings, no project settings and no hooks.
    - Disable auto-memory.
    - Use the missiond instructions as the whole system prompt (no `claude_code` preset).
  - The model catalog is the pi-ai `anthropic` catalog.
  - `pi-claude-bridge` 0.13.0 (`~/.pi/agent/npm/node_modules/pi-claude-bridge`, MIT, author Eli Dickinson) shows how to convert messages, usage and rate-limit events. You can copy files from it. Keep its MIT notice next to each copied file and record the source version, as `AGENTS.md` "Provenance" requires. Do not copy its session-sync or promise-blocking tool bridge: those keep state outside pi-durable.
- The pi-ai `anthropic` provider stays registered and is disabled in the default config.

### Configuration

- The global config file is `~/.missiond/config.toml`. Its format specification is a new document, `docs/config-toml.md`. Write that document before the parser. The parser follows the document.
- The file uses the same TOML subset as `.missions.toml`. Extend the subset only as far as this file needs: dotted table headers (`[providers.openai-codex]`), booleans and integers.
- Layers, from lowest to highest priority:
  1. Built-in defaults in the engine.
  2. `~/.missiond/config.toml`.
  3. `.missions.toml [models]` in the repository. A value is a string or an array of strings. The value replaces the whole chain of that role.
  4. The intake `model`. It replaces every chain with one model and fails rather than falls back. This is the current behavior. Keep it.
- A provider entry holds: `enabled`, `reserve_5h`, `reserve_weekly`, `poll_idle` and `poll_active`. The table key is the provider id.
- A role entry holds `models`, the chain. The four roles stay fixed: orchestrator, planner, worker, reviewer. Tools and read-only status per role stay in code (`src/engine/roles.ts`).
- The thinking level moves from code into the chain entry. `roles.ts` stops hardcoding `max` for workers and `high` for the others.
- At admission, the mission records its resolved chains, in the same place that holds `roleModels` today. Config edits apply to new missions only. `enabled` and reserves are read live at each delegation, so a disabled provider stops being used at once.
- The daemon reloads the file when it changes. If the new file is not valid, the daemon keeps the last valid config and reports the error in the `providers` view. A missing file means built-in defaults.

Default config:

```toml
version = 1

[providers.openai-codex]
enabled = true
reserve_5h = 10
reserve_weekly = 15
poll_idle = "5m"
poll_active = "1m"

[providers.claude-bridge]
enabled = true
reserve_5h = 10
reserve_weekly = 15
poll_idle = "5m"
poll_active = "1m"

[providers.anthropic]
enabled = false

[roles.orchestrator]
models = ["openai-codex/gpt-6.1-sol:high", "claude-bridge/claude-opus-5-5:high"]

[roles.planner]
models = ["openai-codex/gpt-6.1-sol:high", "claude-bridge/claude-opus-5-5:high"]

[roles.worker]
models = ["openai-codex/gpt-6-luna:max", "claude-bridge/claude-sonnet-5-5:high"]

[roles.reviewer]
models = ["claude-bridge/claude-opus-5-5:high", "openai-codex/gpt-6.1-sol:high"]
```

Use the field names and values above unless `docs/config-toml.md` records a reason to change them. Look up the valid thinking levels in pi-ai and list them in `docs/config-toml.md`.

### Routing

- `selectRoleModels` and `selectReviewerModel` become one chain resolver. It is the only routing seam (design Q10/Q23). It replaces the `reviewerAvailable` host callback.
- The resolver runs when the orchestrator creates a child conversation, as the reviewer choice does today. It picks the first chain entry whose provider is eligible and whose model is in the catalog. The choice is persisted atomically with the child creation and reused after a restart.
- A running conversation keeps its model. It does not switch models in the middle.
- When no chain entry is eligible, the delegation tool parks with `{ sleep: { until } }` until the earliest reset of the blocking windows. It then evaluates the chain again. A rate-limit error during a turn also sleeps until the reported reset (design Q27). Sleep time does not count against the wall-time budget.

### Quota

- A quota service in the engine holds the latest observation per provider in memory. It polls every enabled provider directly after the daemon starts, then every `poll_idle` while no mission runs and every `poll_active` while a mission runs.
- Provider traffic also updates observations: response headers, Claude `rate_limit_event` messages and reset times in 429 errors.
- Observations are not stored durably. Only decisions that use them are durable: the chosen model and the sleep deadline.
- Every value carries `observedAt`, so a client can show old data as stale.
- Quota sources:
  - `claude-bridge`: the Agent SDK usage request (`rate_limits.five_hour`, `rate_limits.seven_day`) for polls, and `rate_limit_event` during turns.
  - `openai-codex`: the ChatGPT usage endpoint and the `x-codex-*` response headers that Codex CLI reads.
- These sources are not documented APIs. Before you rely on a source, check its current shape against a real response or the current Codex CLI and Agent SDK source. Record what you checked in `docs/config-toml.md` or in the adapter file. Tests use recorded fixtures, never live endpoints.

### Surfaces

- New read-only socket op `providers` returns the providers view. A watch variant pushes the view when it changes. Per provider the view holds:
  - id, enabled and authentication state
  - catalog model ids
  - used percentage and reset time per window, and `observedAt`
  - eligible, and the reason when not eligible
- The `providers` view also holds the config load status (path, loaded at, last error).
- Change `src/protocol/index.ts` first, then copy it to `extention/src/protocol.ts`.
- Rust TUI (`tui/`):
  - A live quota panel that uses the `providers` watch.
  - A config editor for providers and role chains. The model picker uses the catalog from the `providers` view.
  - The editor writes `~/.missiond/config.toml` itself. It rewrites the whole file from its model, so comments in the file are lost. It writes a temporary file and renames it. The daemon reloads the file and stays the final validator. The editor shows the config load status after each save.
- Pi extension (`extention/`): `/mission quota` prints a table. A status-line widget shows a compact live summary, for example `codex 5h 42% · wk 71% | claude 5h 12% · wk 30%`.
- Telegram:
  - One alert when a provider crosses its reserve, and one alert when a delegation starts a quota sleep (design Q28).
  - A `/quota` command that returns the providers view as text.
  - Both go through the existing allowlist check. Add a test that a `/quota` update from a sender that is not allowlisted gets no reply.

## Phases

Each phase lists its steps and its exit gate. "`just check` passes" always means in this repository. Also run the submodule checks for a phase that changes `extention/` (`just check`) or `tui/` (`cargo test`).

### Step 0: design record and roadmap (do this first, in the same session as P1)

1. Update `docs/design.md`. Change rows Q10/Q23 (providers and role chains), Q25 (reviewer chain), Q27 (quota sleep) and Q3/Q32 (TUI writes config). Add a new decision row for configuration layers, reserves and the quota overview. Update the "Bootstrap scope" text where it names `reviewerAvailable`.
2. Update `AGENTS.md`: the TUI row in the repository table and "Clients" in "Architecture" say the TUI is read-only. Change them to say that the TUI reads the socket and writes `~/.missiond/config.toml`.
3. Add milestone `M11 — Providers, roles and quota` to `ROADMAP.md`. It depends on M3 and M4. Add one item per phase P1–P5 with its exit gate. Move the M8 item "Rate-limit errors sleep until the reported reset" to M11 and leave a pointer in M8.
4. Add a pointer to this brief in the M11 section.

Done when: design.md, AGENTS.md and ROADMAP.md agree with this brief, and `just check` passes.

### P1: config file, layers and provider registry

1. Write `docs/config-toml.md`.
2. Add the provider adapter interface and the `openai-codex` and `anthropic` adapters in `src/engine/providers/`. Make `createMissionModels` register adapters from the registry.
3. Add the config parser and the layer merge. Extend `.missions.toml [models]` to accept arrays, and update `docs/missions-toml.md`.
4. Replace `selectRoleModels` and `selectReviewerModel` with the chain resolver. In P1 every enabled provider with authentication is eligible. Quota comes in P3.
5. Persist resolved chains at admission. Keep old mission records readable: a record without chains uses its stored `roleModels`.
6. Load and reload `~/.missiond/config.toml` in the daemon. Make the path configurable for tests.

Exit gate:

- Tests cover the parser (valid, invalid, missing file) and each layer override.
- Tests cover chain fallback when the first provider is disabled or has no authentication.
- A test reads an old mission record without chains.
- A crash test kills the harness after the orchestrator creates a child conversation. It reopens storage and shows the same model for that child.
- `just check` passes.

### P2: claude-bridge provider

1. Add the `claude-agent-sdk` dependency with an exact version pin. Record the version in `docs/design.md#provenance`.
2. Implement the `claude-bridge` adapter as decided above.
3. Make the SDK call injectable so tests run without Claude Code.

Exit gate:

- Tests with a fake SDK cover a text answer and an error.
- Tests with a fake SDK cover a tool call returned to pi-durable and its result in the next call.
- A test checks the isolation options that the provider passes to the SDK.
- A crash test kills the harness while a `claude-bridge` conversation waits on a tool. It reopens storage and shows the conversation completes with the same tool call answered once.
- `docs/manual-validation.md` records a manual smoke run against the real Claude Code login, or records the run as skipped.
- `just check` passes.

### P3: quota service, routing and `providers` op

1. Add the quota service, the two quota sources and the update path from provider traffic. Inject `now` and `setTimer`.
2. Use eligibility in the chain resolver. Add the durable quota sleep to the delegation tool.
3. Add the `providers` op and its watch variant. Update the protocol copy.

Exit gate:

- Fake-clock tests cover a provider below its reserve. The resolver picks the next chain entry.
- Fake-clock tests cover a chain with no eligible entry. The delegation sleeps until the earliest reset.
- Tests cover a stale observation and a config reload with an invalid file.
- A crash test kills the harness during a quota sleep. It reopens storage, advances the fake clock past the reset, and shows the delegation continues once.
- Daemon tests cover the `providers` op and its watch.
- `just check` passes.

### P4: TUI quota panel and config editor

1. Add the quota panel.
2. Add the config editor and the atomic full rewrite.
3. Show the config load status after each save.

Exit gate:

- `cargo test` covers the view parsing and the atomic write in a temporary directory.
- `cargo test` covers the TOML writer. A shared fixture file shows that the daemon parser accepts the writer output.
- A cross-repository test writes a config through the TUI writer and shows the daemon reloads it.
- `cargo test` and `just check` pass.

### P5: extension and Telegram

1. Add `/mission quota` and the status-line widget to the extension.
2. Add the Telegram alerts and the `/quota` command.

Exit gate:

- Extension tests cover the table and the widget against a real daemon through the Pi loader.
- Telegram tests cover both alerts, `/quota` and the rejected sender.
- A crash test shows that the bridge sends a reserve alert at most once across a restart.
- `just check` passes in this repository and in `extention/`.
