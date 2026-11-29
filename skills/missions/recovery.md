# Daemon recovery

Cause: the daemon cannot prove that earlier agent shell commands stopped. After an unclean shutdown, or after any mission ran, it refuses to start. Under launchd the service then stays down.

The user performs these steps. Ask before running any.

1. Stop the service: `brew services stop pi-factory-daemon`, or Ctrl-C the daemon.
2. Stop surviving commands and their descendants, including detached ones. Reboot when unsure.
3. Inspect worktrees (`~/.missiond/worktrees/`), git state and scheduled work.
4. Start once by hand: `node src/daemon/main.ts --acknowledge-execution-safety` from `~/pi-factory`. Same `MISSIOND_DATA_DIR`.
5. Stop it with Ctrl-C, then `brew services start pi-factory-daemon`.

One acknowledgment permits one mission execution. Each later mission needs a new inspection and restart. Put the flag in no launchd job, no loop and no config. Leave `daemon.lock` intact.
