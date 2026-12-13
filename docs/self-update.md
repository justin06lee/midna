# Self-Update & Autonomous Self-Improvement

midna can safely build, verify, deploy, and roll back its own host binary (`midna self-update`), and autonomously turn filed friction findings from the nightly memory dream into tested code/prompt fixes (`midna self-improve`).

## 1. Atomic Self-Update & Auto-Rollback (`midna self-update`)

```bash
midna self-update status                       # current build SHA, service state, last update, rollback info
midna self-update history [--limit 20]         # recorded update/rollback manifests
midna self-update apply [--dir <repo>]         # full preflight + backup + idle-wait + swap + verify/rollback
midna self-update rollback [<id>] [--restore-db]
```

Every `midna self-update apply` runs six gates in order:

1. **Exclusive lockfile** (`~/.local/share/midna/updates/.lock`): uses `O_CREAT | O_EXCL` with PID + process start time verification so concurrent updates cannot collide, while stale locks from crashed processes recover cleanly.
2. **Preflight & Build Gate**: verifies the repo worktree is clean (`git status --porcelain`), runs `bun run check` (yagami check, TypeScript typecheck, package boundaries, full test suite), and runs `bun run build` (embedding git SHA + build timestamp into the compiled binary). If any step fails, nothing live is touched.
3. **Idle-Wait**: polls `GET /v1/status` on the local daemon and waits while `busy === true` (a user chat turn is actively mid-flight), up to `--idle-timeout` (default 120s). Pass `--force` to override.
4. **WAL-Safe Backup**: creates `~/.local/share/midna/updates/<timestamp>/`:
   - `midna.db`: online SQLite snapshot via `VACUUM INTO` on a read-only handle (never raw `cp` while live, never blocks live writers), verified with `PRAGMA quick_check`.
   - `midna.bin`: copy of the current `/home/midna/.local/bin/midna` binary + SHA-256 checksum.
   - `manifest.json`: `fromSha`, `toSha`, versions, `user_version` before/after, health check results, and outcome.
   - Old backups are pruned automatically, keeping the latest 10 (always preserving the most recent applied backup).
5. **Atomic Binary Swap & Restart**: copies `dist/midna` to `midna.part.<pid>.<ts>` in the same directory, sets mode `0755`, atomically renames over `/home/midna/.local/bin/midna`, and restarts `midna.service`.
6. **Post-Restart Health Verification & Automatic Rollback**:
   - Waits for `midna.service` to be `active` and `GET /healthz` to return 200 OK.
   - Runs `midna doctor --json` and verifies live `midna.db` passes `PRAGMA quick_check`.
   - Holds a stability window (default 3s) and re-checks both `midna.service` and `/healthz` to catch crash-loops.
   - **If ANY check fails**: automatically swaps `midna.bin` back, restores `midna.db` if schema `user_version` changed or DB verification failed (stopping the service cleanly first so `-wal`/`-shm` are cleared), restarts `midna.service`, verifies rollback health, and records `status: "rolled_back"` with the exact failure reason.

## 2. Autonomous Self-Improvement Loop (`midna self-improve`)

The nightly memory dream (`packages/core/src/friction.ts`) files `prompt` and `feature` friction records with `status = "filed"`. `midna self-improve` picks them up safely:

```bash
midna self-improve status                      # breaker state, timer status, open filed friction & eligibility
midna self-improve run [--dry-run]             # pick top eligible filed friction item, fix, test, merge, deploy
midna self-improve run --friction <id>         # target a specific filed friction record
midna self-improve run --goal "<description>"  # ad-hoc self-fix in an isolated worktree
midna self-improve history                     # recent self-improve runs
midna self-improve reset-breaker               # reset circuit breaker after inspecting failures
midna self-improve timer [install|uninstall|status]
```

### How a run works
1. Checks the exclusive lockfile (`~/.local/share/midna/self-improve/.lock`) and the **circuit breaker** (`~/.local/share/midna/self-improve/state.json`, pauses after **3 consecutive failures** until reset).
2. Queries open `status = "filed"` friction items (highest recurrence first) or validates `--goal` through the **scope guard**:
   - Allowed autonomously: prompt improvements, friction fixes, and contained bug/UX fixes.
   - Skipped automatically: anything requiring external architecture decisions, paid services/billing, external messages to other people, or public pushes/releases.
   - **Never runs `git push`.**
3. Respects midna's configured model/harness (`agy -p`, `claude -p`, or `codex exec`) and active usage caps (`brainCaps`); if all coding harnesses are capped, skips cleanly without tripping the breaker.
4. Creates an isolated git worktree at `~/.local/share/midna/self-update-wt/<run-id>` branched from current HEAD, links dependencies, and runs the coding agent with instructions to implement a minimal fix and add/update tests.
5. Verifies a non-empty diff, `bun run check`, and `bun run build` inside the worktree.
6. Cleanly merges the worktree branch into the host repo, removes the worktree, and invokes `midna self-update apply`.
7. On verified live health: marks addressed friction records `status = "done"` with the commit hash and summary, and resets the circuit breaker. On failure or rollback: saves `failed.patch`, restores host repo to `baseSha`, cleans up the worktree, leaves live midna untouched, and increments the circuit breaker.

### Triggering from midna itself
midna has two MCP tools when running on the host:
- `self_update_status`: inspect build SHA, last update, rollback availability, circuit breaker, open friction, and timer status.
- `self_improve_start { goal?, friction_id?, dry_run?, when_done? }`: launches `midna self-improve run` via `job_start` in a detached transient systemd unit (`systemd-run --user`), so the job survives `midna.service` restarting and wakes midna with the verified result.

You can also invoke `midna self-update apply` or `midna self-improve run` directly through `job_start` if you want custom flags.

### Quiet Overnight Schedule
Install the systemd user timer with:

```bash
midna self-improve timer install
```

This installs `midna-self-improve.service` and `midna-self-improve.timer` for **03:00 Asia/Seoul** (`OnCalendar=*-*-* 03:00:00 Asia/Seoul`, `Persistent=false`, `RandomizedDelaySec=5min`), one hour after the 02:00 KST memory dream finishes filing any new friction items. When nothing is filed, or the circuit breaker is tripped, or coding harnesses are at their usage cap, the timer exits immediately at zero token cost.
