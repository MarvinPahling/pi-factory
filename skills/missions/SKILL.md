---
name: missions
description: Operate missiond missions, the daemon's autonomous coding runs. Use when starting, briefing, watching, steering, aborting, following up on or reviewing a mission, answering a mission question, or when the daemon refuses to start.
---

A **mission** is one autonomous coding run in `~/.missiond/worktrees/`, on its own branch. It ends with a committed branch and a report. It never merges, pushes or cleans up. Missions run one at a time, first in, first out. Agents inside are unrestricted. The mission has no human until you steer.

Authority: `docs/design.md` in the pi-factory repo (`~/pi-factory`). Read it before judging mission behavior.

## Run a mission

1. **Ready the repo.** The mission works from the committed HEAD, so commit what it needs. Work in a clean checkout with a git identity.
2. **Write the brief** (see [brief.md](brief.md)). A mission is as good as its brief. Done when the brief names scope, checks and the exit gate.
3. **Start** in the repo: `/mission start <brief>` in Pi, or the `start` socket op. Done when you hold the mission ID.
4. **Watch** with `/mission attach ID` or `status`. A queued mission has no conversation yet; retry `status` until it is ready.
5. **Answer questions** when asked. An unanswered question times out and the agent takes its recommended option, logged as an assumption in the report.
6. **Review the branch yourself**: read the report, then the diff, then run the checks. The report is the model's claim, not a certified result. Done when every claim in the report is confirmed or refuted.
7. **Integrate by hand** (merge or cherry-pick the branch). Done when the branch is merged or discarded on purpose.

## Operations

| Goal | Pi command | Socket `op` |
| --- | --- | --- |
| Begin | `/mission start TEXT` | `start` (`requestId`, `repo`, `prompt`) |
| Inspect | `list`, `status ID` | `list`, `status` |
| Follow | `attach ID` | `watch`, `unwatch` |
| Redirect a running mission | `steer ID TEXT` | `steer` |
| Continue a finished mission | `follow-up ID TEXT` | `followUp` (returns a **new** mission ID) |
| Stop | `abort ID` | `abort` |
| Questions | n/a | `questions`, `answer` |

Agents have no Pi session: drive the socket directly with newline-delimited JSON.

```sh
echo '{"id":"1","op":"list"}' | nc -U ~/.missiond/daemon.sock
```

## Rules that bite

- **Request IDs.** Every mutation carries a stable `requestId` (UUID). Reuse it to retry the same action. The first payload wins. Use a fresh one for a new action. Pi: after an unknown outcome, repeat the same command as `/mission start --request-id ID ...`.
- **Steer** only a busy mission. Steering an idle or finished one is refused.
- **Follow-up** needs a completed mission whose worktree is clean. It starts a new queued mission from that worktree's HEAD.
- **Abort** keeps the branch and worktree. It cannot undo commands already running.
- **Mission config.** `.missions.toml` is read at admission and reported only. Checks, budgets, models and merge are not enforced yet, so name the checks in the brief. Never put secrets in it.
- **Model override** (`model` on `start`) replaces every role, reviewer included. Omit it for the defaults.
- **Never open `~/.missiond/engine.sqlite`** with another process, and never delete `daemon.lock`.

## Daemon refuses to start

The execution-safety barrier is on: the daemon exits after an unclean shutdown, and after any mission ran. Read [recovery.md](recovery.md) before you touch it. Acknowledging is the user's decision.
