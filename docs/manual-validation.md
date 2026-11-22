# Manual install and execution validation — 2026-11-22

## Installed client

- Installed link: `/Users/marvin/.pi/agent/extensions/missiond` → `/Users/marvin/pi-extentions/missiond/src/client`.
- Called the installer twice; both succeeded. SHA-256 snapshots of `settings.json` and every unrelated extension file/link were identical before/after. No unrelated extension or settings were edited.
- Pi 1.6.0's actual Node `loadExtensions` loaded the installed `index.ts` without errors, registered `mission`, executed help and cleaned up on session shutdown. This was headless API validation, not an interactive terminal rendering check.
- Keep this checkout and its dependencies available. Restart Pi or run `/reload` to discover the installed link. No launchd job or persistent recovery acknowledgment was installed.

## Commands and results

Run from `/Users/marvin/pi-extentions/missiond`:

- `just check`: passed typecheck, 52 tests / 564 assertions / 0 failures across 15 files, and Biome (39 files). Includes real Node daemon sockets, SIGKILL/reopen, role recovery, Pi loader/reconnect, installer collision/idempotency and orphan/background-shell safety regressions. No tests added for this operational-only task.
- `node /tmp/missiond-install-verify.mjs`: passed twice after correcting the manual harness UI mock to supply the real `setStatus`/`setWidget` methods. Uses `installClient("install")` twice and the actual supported Pi loader, with pre/post snapshots.
- `node /tmp/missiond-tsserver-verify.mjs`: TypeScript 5.9.3 language server (`tsserver`) returned zero syntactic/semantic diagnostics on all 12 changed/untracked source and installer TypeScript files. A separate LSP server/diagnostics tool was unavailable; these are direct tsserver diagnostics, not an LSP-client check.
- `node /tmp/missiond-live-verify.mjs`: passed against the production `node src/daemon/main.ts` entry point. The scratch harness uses plain newline-delimited socket JSON. Direct Node import of the Pi client is unsupported because its constructor uses TypeScript parameter properties; the real Pi loader transforms these successfully. This did not require a source change.
- `pi --version`: 1.6.0. `node --version`: v26.13.0.
- `git diff --cached --name-only`: empty; nothing staged.

Temporary verification harnesses and output are under `/tmp/missiond-*-verify.*`; these are local run artifacts, not committed tests. Full check output is `/tmp/missiond-worker-check.log`.

## Production daemon lifecycle and recovery

Data directory: `/var/folders/mq/rl8gv_2x7cv513p6v_0hrth00000gn/T/missiond-live-JaKJDD/data`.
Initial production daemon PID: `58960` (subsequent instances also stopped).

1. Fresh startup/list passed; directory mode 0700 and socket/lock/storage mode 0600 verified. Concurrent production daemon startup refused.
2. Idle SIGTERM wrote `clean-v2`; unattended restart succeeded.
3. SIGKILL of an idle daemon caused unattended reopen to fail closed. No mission or shell had executed; after that trivial scratch inspection, one explicit `--acknowledge-execution-safety` startup succeeded.
4. The live mission completed. SIGTERM then retained `execution-uncertain`; an ordinary restart refused. This barrier was **not** acknowledged again.
5. No production daemon remained running at the final process check. Socket was removed; SQLite and the persistent lock remain for inspection. No default-directory daemon was started.

The acknowledgment above applied only to shell-free idle scratch recovery, not a claim of general process containment. Never remove/truncate the lock to bypass inspection, and never configure automatic acknowledgment.

## Bounded live provider mission

Existing Codex OAuth was available in Pi auth storage. No credential values were printed or copied. Auth refresh, if needed, uses the existing locked credential store. The mission used configured default roles, not the current Pi model or an explicit override. Anthropic was not configured; optional reviewer fallback applies.

- Mission ID: `0975979d-9207-449e-9918-47a6d63a6788`.
- Scratch repo: `/var/folders/mq/rl8gv_2x7cv513p6v_0hrth00000gn/T/missiond-live-JaKJDD/repo`.
- Retained worktree: `/Users/marvin/.missiond/worktrees/0975979d-9207-449e-9918-47a6d63a6788`.
- Branch: `missiond/0975979d-9207-449e-9918-47a6d63a6788`; final commit: `8746554`.
- Polling bound: 120 seconds, with durable abort on expiry. Mission reached `done` within the bound and retained a report; abort was unnecessary.
- Worker wrote `SMOKE.txt` containing exactly `missiond live smoke passed` followed by a newline. Read-only review ran; the worktree was clean and committed. Persisted tool-call names were only `delegate_roles`, `write`, `read` (no bash calls).
- Original scratch repo HEAD remained `2103f51`, with empty porcelain status. No real user repository was used; no merge/push/cleanup was requested or performed.
- `MISSIOND_DATA_DIR` isolates daemon storage/socket, **not worktree placement**: the worktree above is under the normal `~/.missiond/worktrees` root. Retained deliberately for inspection; no unrelated worktrees were modified.

This proves one small authenticated run, not provider quota readiness, long-running resilience, automatic merge correctness or unrestricted-command containment. No live-provider crash was attempted. Crash/reopen and two-client reconnection coverage remain deterministic headless tests. Interactive Pi TUI rendering, Anthropic, Telegram, launchd and future roadmap features were not exercised.

## Usage and rollback

From the checkout, start `bun run daemon` in a separate terminal (Node runtime). Use the same `MISSIOND_DATA_DIR` in Pi if overriding it. In Pi, `/mission help`, `/mission list`, `/mission start PROMPT`, `/mission attach ID`, `/mission status ID`, `/mission steer ID TEXT`, `/mission abort ID` and `/mission follow-up ID TEXT` are available. Start uses Pi's cwd. Closing Pi only detaches; stop the daemon explicitly with Ctrl-C/SIGTERM. Before restarting after any executed mission or unclean shutdown, follow the README's operator execution-safety inspection, then acknowledge once; the flag is not cleanup.

To remove only this checkout's installed link:

```sh
cd /Users/marvin/pi-extentions/missiond
node scripts/client-install.ts uninstall
# restart Pi or /reload
```

Uninstall preserves settings, unrelated extensions, daemon data and missions. After inspecting the retained scratch worktree/data and confirming no surviving effects, optional scratch cleanup is `git -C <scratch-repo> worktree remove <retained-worktree>` followed by deleting only its mission branch and scratch directory. Do not delete the shared `~/.missiond` directory or any unrelated worktree. No cleanup was performed in this validation.
