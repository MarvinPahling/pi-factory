# Mission integration status

## Source and strategy

Source: mission `3e5b67fb-f5ca-41c7-981b-4888284f7760`, commit `86256f2`.
Baseline: `cf2c633`, the user's saved main-checkout implementation.

The mission started from the documentation-only commit `b6cbb8a`. It independently implemented incompatible engine APIs, document schemas, daemon lifecycle and a numeric-ID socket protocol. Its 41-test report does not validate integration with the current UUID protocol, Pi extension, Rust TUI or execution-safety barrier.

The user selected preservation of main with incremental feature ports. The original mission branch and worktree remain intact. No full-branch merge or storage migration has been performed. Do not resolve the remaining architecture differences by selecting every incoming file.

## Initial port

- [x] Port standalone mission-config and structured-review parsers with unit tests.
- [x] Keep existing UUID protocol, Pi extension, Rust TUI and daemon safety policy unchanged.
- [x] Add informational durable base-commit config snapshot/report metadata without changing config execution behavior.
- [x] Correct the config example so the root prompt precedes table headers.
- [x] Configure Biome to respect gitignored artifacts, including Rust build output.

At admission, the engine snapshots `.missions.toml` from the mission's persisted resolved base commit (never the dirty checkout) into the compatible v1 mission document. The snapshot explicitly records `missing`, `valid`, or `invalid`; invalid/oversized input has a bounded sanitized diagnostic and does not stop branch-and-report execution. Follow-ups snapshot their own base. This is informational only: no checks run and no budgets, models, MCP servers, prompts or merging are applied. Legacy v1 records without a snapshot retain existing behavior. Snapshot diagnostics are separate from the model-authored report and survive finalization. The parser supports the documented subset, not all TOML syntax.

## Remaining integration

- [ ] Extend informational config snapshot/reporting with protocol-safe presentation and crash/reopen coverage for all classifications and follow-ups (initial engine port implemented; no execution/enforcement).
- [x] Port durable `ask_user`, answer/deadline handling, stable question IDs and first-wins signals into the existing engine; SIGKILL/reopen and fake-clock tests cover parked delivery and timeout assumptions.
- [x] Extend the UUID socket protocol and Pi extension with question listing and answers; stale/aborted answers are rejected. The questionnaire TUI and Telegram surfaces remain open.
- [ ] Adapt Telegram intake to the existing mutation IDs, authorization and lifecycle safety gate.
- [ ] Port Telegram send intents, offsets and notifications with rejected-sender and recovery tests.
- [ ] Evaluate scheduler changes against the existing FIFO, abort, follow-up and execution-safety tests; do not replace them wholesale.
- [ ] Adapt review-event accounting with replay-safe updates and recovery tests.
- [ ] Review all deferred mission limitations: automatic merge, check/revision enforcement, accurate budgets, quota recovery and operational tooling.

Never open the existing daemon database with the mission's alternate engine. Tests must use isolated storage and temporary repositories. Do not restart or acknowledge the production daemon merely to validate a port.
