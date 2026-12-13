import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MidnaClient } from "@midna/protocol";
import { loadConfig, midnaHome, paths } from "./config.ts";
import { processStart } from "./jobs.ts";
import { restartService, serviceActive, serviceState, stopService } from "./service.ts";
import { BUILD_TIME, GIT_SHA, VERSION } from "./version.ts";

/**
 * Atomic self-update and automatic rollback engine for midna hosts.
 *
 * Flow:
 *   1. Acquire exclusive PID-checked lockfile (`<home>/updates/.lock`).
 *   2. Preflight & build gate: verify clean git worktree, run `bun run check`
 *      and `bun run build`. Abort cleanly without touching live binary/service
 *      if anything fails.
 *   3. Wait until midna is idle (no user chat turn mid-flight), unless `--force`.
 *   4. Snapshot: WAL-safe SQLite backup via `VACUUM INTO`, copy live binary,
 *      record git SHA + schema `user_version` in `manifest.json`, prune old
 *      backups keeping the last 10.
 *   5. Atomically swap the binary (`.part` + rename) and restart `midna.service`.
 *   6. Verify post-restart health: service stays active, `/healthz` answers 200,
 *      `midna doctor` and DB `quick_check` pass, and service stays active across
 *      the stability window (catches crash-loops).
 *   7. On ANY failure: automatically restore previous binary (and DB backup if
 *      `user_version` changed or DB check failed), restart service, verify
 *      rollback health, and record `status: "rolled_back"`.
 */

export const DEFAULT_KEEP_BACKUPS = 10;
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_IDLE_POLL_MS = 1_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 25_000;
export const DEFAULT_HEALTH_POLL_MS = 500;
export const DEFAULT_STABILITY_MS = 3_000;

export class LockHeldError extends Error {
  constructor(
    message: string,
    readonly holder: { pid: number; startedAt?: number; kind?: string },
  ) {
    super(message);
    this.name = "LockHeldError";
  }
}

export interface LockHandle {
  path: string;
  release(): void;
}

interface LockInfo {
  pid: number;
  pidStarted: string | null;
  startedAt: number;
  kind: string;
}

/**
 * Acquire an exclusive POSIX lockfile (`O_CREAT | O_EXCL`).
 * Automatically clears stale locks left behind by dead processes (verified via
 * PID + process start time so reused PIDs aren't mistaken for live holders).
 */
export function acquireLock(lockPath: string, kind: string): LockHandle {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const mine: LockInfo = {
    pid: process.pid,
    pidStarted: processStart(process.pid),
    startedAt: Date.now(),
    kind,
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(mine, null, 2) + "\n");
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        path: lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            const cur = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockInfo>;
            if (cur.pid === mine.pid && cur.startedAt === mine.startedAt) rmSync(lockPath, { force: true });
          } catch {
            // already gone or unreadable
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let existing: Partial<LockInfo> | null = null;
      try {
        existing = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockInfo>;
      } catch {
        // Lockfile may be mid-write by another process; check its mtime before declaring stale.
        try {
          if (Date.now() - statSync(lockPath).mtimeMs < 2_000) {
            throw new LockHeldError(`another ${kind} is starting (lock: ${lockPath})`, { pid: -1, kind });
          }
        } catch (stErr) {
          if (stErr instanceof LockHeldError) throw stErr;
        }
      }
      if (existing && typeof existing.pid === "number" && existing.pid > 0) {
        const currentStart = processStart(existing.pid);
        const alive = currentStart !== null && (!existing.pidStarted || currentStart === existing.pidStarted);
        if (alive) {
          const since = existing.startedAt ? ` since ${new Date(existing.startedAt).toISOString()}` : "";
          throw new LockHeldError(
            `another ${existing.kind ?? kind} is already running (pid ${existing.pid}${since})`,
            { pid: existing.pid, startedAt: existing.startedAt, kind: existing.kind },
          );
        }
      }
      // Stale lock from a dead process: remove and retry.
      rmSync(lockPath, { force: true });
    }
  }
  throw new LockHeldError(`could not acquire lock ${lockPath}`, { pid: -1, kind });
}

export function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

export function atomicSwapBinary(srcPath: string, destPath: string): void {
  if (!existsSync(srcPath)) throw new Error(`built binary not found: ${srcPath}`);
  mkdirSync(dirname(destPath), { recursive: true });
  const part = `${destPath}.part.${process.pid}.${Date.now()}`;
  try {
    copyFileSync(srcPath, part);
    chmodSync(part, 0o755);
    renameSync(part, destPath);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
}

export function readUserVersion(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000;");
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

export function verifyDatabase(dbPath: string): { ok: boolean; userVersion: number | null; error?: string } {
  if (!existsSync(dbPath)) return { ok: false, userVersion: null, error: `database not found: ${dbPath}` };
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 10000;");
    const userVersion = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    const check = db.query("PRAGMA quick_check").get() as { quick_check: string } | null;
    if (!check || check.quick_check !== "ok") {
      return { ok: false, userVersion, error: `SQLite quick_check failed: ${check?.quick_check ?? "no result"}` };
    }
    return { ok: true, userVersion };
  } catch (err) {
    return { ok: false, userVersion: null, error: (err as Error).message };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * WAL-safe online SQLite backup using `VACUUM INTO`.
 * Opens the live DB read-only so writers are never blocked, produces a clean
 * self-contained snapshot without `-wal`/`-shm`, and verifies `quick_check`.
 */
export function backupDatabase(dbPath: string, destPath: string): { userVersion: number; bytes: number } {
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  rmSync(destPath, { force: true });
  const db = new Database(dbPath, { readonly: true });
  let userVersion: number;
  try {
    db.exec("PRAGMA busy_timeout = 15000;");
    userVersion = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    const escaped = destPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
  chmodSync(destPath, 0o600);
  const check = verifyDatabase(destPath);
  if (!check.ok) {
    rmSync(destPath, { force: true });
    throw new Error(`database backup verification failed: ${check.error}`);
  }
  if (check.userVersion !== userVersion) {
    rmSync(destPath, { force: true });
    throw new Error(`database backup user_version mismatch (${check.userVersion} !== ${userVersion})`);
  }
  return { userVersion, bytes: statSync(destPath).size };
}

/**
 * Restore a backed-up SQLite database into `liveDbPath`.
 * Call only while `midna.service` is stopped so WAL/SHM files can be cleared cleanly.
 */
export function restoreDatabase(backupPath: string, liveDbPath: string): void {
  const check = verifyDatabase(backupPath);
  if (!check.ok) throw new Error(`refusing to restore corrupt backup ${backupPath}: ${check.error}`);
  mkdirSync(dirname(liveDbPath), { recursive: true, mode: 0o700 });
  const tmp = `${liveDbPath}.restore.${process.pid}.${Date.now()}`;
  try {
    copyFileSync(backupPath, tmp);
    chmodSync(tmp, 0o600);
    rmSync(`${liveDbPath}-wal`, { force: true });
    rmSync(`${liveDbPath}-shm`, { force: true });
    renameSync(tmp, liveDbPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  const after = verifyDatabase(liveDbPath);
  if (!after.ok) throw new Error(`restored database failed verification: ${after.error}`);
}

export interface HealthCheckSummary {
  serviceActive: boolean;
  healthzOk: boolean;
  healthzVersion?: string;
  doctorOk: boolean;
  dbChecked: boolean;
  dbOk: boolean;
  stableOk: boolean;
  error?: string;
}

export interface UpdateManifest {
  id: string;
  kind: "apply" | "rollback";
  startedAt: number;
  endedAt: number | null;
  status: "in_progress" | "applied" | "rolled_back" | "failed";
  repoDir: string;
  branch: string | null;
  fromSha: string | null;
  toSha: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  fromBinarySha256: string | null;
  toBinarySha256: string | null;
  userVersionBefore: number | null;
  userVersionAfter: number | null;
  binaryPath: string;
  backupBinaryPath: string | null;
  backupDbPath: string | null;
  dbRestored?: boolean;
  rollbackHealthy?: boolean;
  rollbackError?: string | null;
  healthChecks?: HealthCheckSummary;
  error?: string | null;
  reason?: string;
  sourceBackupId?: string;
}

export function updatesDir(home = midnaHome()): string {
  return join(home, "updates");
}

export function defaultBinaryPath(): string {
  return join(homedir(), ".local", "bin", "midna");
}

export function resolveRepoDir(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.MIDNA_REPO_DIR) return process.env.MIDNA_REPO_DIR;
  const candidates = [process.cwd(), join(homedir(), "work", "midna")];
  for (const dir of candidates) {
    if (existsSync(join(dir, ".git")) && existsSync(join(dir, "packages", "daemon", "src", "self-update.ts"))) return dir;
    if (existsSync(join(dir, ".git")) && existsSync(join(dir, "scripts", "build.ts")) && existsSync(join(dir, "clients", "cli", "src", "main.ts"))) return dir;
  }
  return join(homedir(), "work", "midna");
}

function makeTimestampId(now: number, rootDir?: string): string {
  const d = new Date(now);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const base = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`;
  if (!rootDir || !existsSync(join(rootDir, base))) return base;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}-${pad(i, 2)}`;
    if (!existsSync(join(rootDir, candidate))) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function writeManifest(dir: string, manifest: UpdateManifest): void {
  const file = join(dir, "manifest.json");
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function listUpdateHistory(home = midnaHome(), limit?: number): UpdateManifest[] {
  const root = updatesDir(home);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
  const out: UpdateManifest[] = [];
  for (const name of entries) {
    const file = join(root, name, "manifest.json");
    if (!existsSync(file)) continue;
    try {
      out.push(JSON.parse(readFileSync(file, "utf8")) as UpdateManifest);
    } catch {
      // ignore corrupt/incomplete entry
    }
    if (limit && out.length >= limit) break;
  }
  return out;
}

/**
 * Keep the most recent `keep` backup directories under `<home>/updates/`.
 * Always preserves `protectIds` and the latest successfully applied backup.
 */
export function pruneUpdateBackups(home = midnaHome(), keep = DEFAULT_KEEP_BACKUPS, protectIds: ReadonlySet<string> = new Set()): string[] {
  const root = updatesDir(home);
  if (!existsSync(root)) return [];
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
  if (dirs.length <= keep) return [];

  const protectedSet = new Set<string>(protectIds);
  for (const name of dirs) {
    const file = join(root, name, "manifest.json");
    if (!existsSync(file)) continue;
    try {
      const m = JSON.parse(readFileSync(file, "utf8")) as UpdateManifest;
      if (m.status === "applied" && m.backupBinaryPath && existsSync(m.backupBinaryPath)) {
        protectedSet.add(name);
        break;
      }
    } catch {}
  }

  const kept = new Set<string>();
  for (const id of protectedSet) if (dirs.includes(id)) kept.add(id);
  for (const name of dirs) {
    if (kept.size >= keep) break;
    kept.add(name);
  }

  const removed: string[] = [];
  for (const name of dirs) {
    if (kept.has(name)) continue;
    rmSync(join(root, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export interface CommandResult {
  ok: boolean;
  code: number;
  out: string;
}

export interface SelfUpdateDeps {
  runCommand(cmd: string[], cwd: string): CommandResult;
  checkIdle(): Promise<{ reachable: boolean; busy: boolean }>;
  restartService(): Promise<boolean> | boolean;
  stopService(): Promise<boolean> | boolean;
  serviceActive(): Promise<boolean> | boolean;
  checkHealth(): Promise<{ ok: boolean; version?: string; error?: string }>;
  checkDoctor(binaryPath: string): Promise<{ ok: boolean; error?: string }>;
  probeBinaryVersion(binaryPath: string): { version: string | null; sha: string | null };
  sleep(ms: number): Promise<void>;
  now(): number;
}

export function defaultRunCommand(cmd: string[], cwd: string): CommandResult {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: process.env });
  const out = `${r.stdout.toString()}${r.stderr.toString()}`.trim();
  return { ok: r.exitCode === 0, code: r.exitCode ?? 1, out };
}

function localClient(home: string): { url: string; client: MidnaClient } {
  const c = loadConfig(home);
  const url = `http://${c.host.includes(":") ? `[${c.host}]` : c.host}:${c.port}`;
  const tokenFile = paths(home).hostToken;
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : undefined;
  return { url, client: new MidnaClient(url, token) };
}

function defaultDeps(home: string): SelfUpdateDeps {
  return {
    runCommand: defaultRunCommand,
    async checkIdle() {
      const { client } = localClient(home);
      try {
        const s = await client.status(AbortSignal.timeout(3_000), 3_000);
        return { reachable: true, busy: s.busy };
      } catch {
        return { reachable: false, busy: false };
      }
    },
    restartService: () => restartService(),
    stopService: () => stopService(),
    serviceActive: () => serviceActive(),
    async checkHealth() {
      const { client } = localClient(home);
      try {
        const h = await client.health(AbortSignal.timeout(3_000));
        return h.ok ? { ok: true, version: h.version } : { ok: false, error: "healthz returned ok=false" };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
    async checkDoctor(binaryPath: string) {
      const r = Bun.spawnSync([binaryPath, "doctor", "--json"], { stdout: "pipe", stderr: "pipe", timeout: 15_000, env: process.env });
      if (r.exitCode !== 0) {
        return { ok: false, error: `midna doctor exited ${r.exitCode}: ${(r.stderr.toString() || r.stdout.toString()).trim().slice(0, 300)}` };
      }
      try {
        const parsed = JSON.parse(r.stdout.toString()) as { version?: string; brains?: unknown };
        if (!parsed.version || !Array.isArray(parsed.brains)) return { ok: false, error: "midna doctor returned unexpected JSON" };
        return { ok: true };
      } catch (err) {
        return { ok: false, error: `midna doctor returned invalid JSON: ${(err as Error).message}` };
      }
    },
    probeBinaryVersion(binaryPath: string) {
      if (!existsSync(binaryPath)) return { version: null, sha: null };
      const r = Bun.spawnSync([binaryPath, "version", "--json"], { stdout: "pipe", stderr: "ignore", timeout: 5_000, env: process.env });
      if (r.exitCode !== 0) return { version: null, sha: null };
      try {
        const parsed = JSON.parse(r.stdout.toString()) as { version?: string; sha?: string };
        return { version: parsed.version ?? null, sha: parsed.sha ?? null };
      } catch {
        return { version: null, sha: null };
      }
    },
    sleep: (ms: number) => Bun.sleep(ms),
    now: () => Date.now(),
  };
}

export interface SelfUpdateApplyOptions {
  home?: string;
  repoDir?: string;
  binaryPath?: string;
  force?: boolean;
  allowDirty?: boolean;
  skipCheck?: boolean;
  noRestart?: boolean;
  keepBackups?: number;
  idleTimeoutMs?: number;
  idlePollMs?: number;
  healthTimeoutMs?: number;
  healthPollMs?: number;
  stabilityMs?: number;
  reason?: string;
  log?: (line: string) => void;
  deps?: Partial<SelfUpdateDeps>;
}

export interface SelfUpdateResult {
  ok: boolean;
  status: "applied" | "rolled_back" | "failed";
  manifest: UpdateManifest | null;
  error?: string;
}

async function waitForIdle(
  deps: SelfUpdateDeps,
  opts: { force?: boolean; timeoutMs: number; pollMs: number; log: (s: string) => void },
): Promise<{ ok: boolean; error?: string }> {
  if (opts.force) return { ok: true };
  const deadline = deps.now() + opts.timeoutMs;
  let waited = false;
  for (;;) {
    const state = await deps.checkIdle();
    if (!state.reachable || !state.busy) {
      if (waited) opts.log("midna is now idle");
      return { ok: true };
    }
    if (deps.now() >= deadline) {
      return { ok: false, error: `midna stayed busy with an active chat turn for ${Math.round(opts.timeoutMs / 1000)}s (pass --force to override)` };
    }
    if (!waited) {
      opts.log("waiting for active chat turn to finish before swapping binary…");
      waited = true;
    }
    await deps.sleep(opts.pollMs);
  }
}

async function verifyPostRestart(
  deps: SelfUpdateDeps,
  binaryPath: string,
  dbPath: string,
  opts: { healthTimeoutMs: number; healthPollMs: number; stabilityMs: number; log: (s: string) => void },
): Promise<{ ok: boolean; summary: HealthCheckSummary; userVersionAfter: number | null }> {
  const deadline = deps.now() + opts.healthTimeoutMs;
  let serviceOk = false;
  let healthzOk = false;
  let healthzVersion: string | undefined;
  let lastHealthError: string | undefined;

  while (deps.now() <= deadline) {
    serviceOk = await deps.serviceActive();
    const h = await deps.checkHealth();
    healthzOk = h.ok;
    if (h.version) healthzVersion = h.version;
    lastHealthError = h.error;
    if (serviceOk && healthzOk) break;
    await deps.sleep(opts.healthPollMs);
  }

  if (!serviceOk || !healthzOk) {
    const error = !serviceOk
      ? "midna.service is not active after restart"
      : `health endpoint did not return 200 OK within ${Math.round(opts.healthTimeoutMs / 1000)}s${lastHealthError ? `: ${lastHealthError}` : ""}`;
    return {
      ok: false,
      userVersionAfter: existsSync(dbPath) ? verifyDatabase(dbPath).userVersion : null,
      summary: { serviceActive: serviceOk, healthzOk, healthzVersion, doctorOk: false, dbChecked: false, dbOk: false, stableOk: false, error },
    };
  }

  const doc = await deps.checkDoctor(binaryPath);
  if (!doc.ok) {
    return {
      ok: false,
      userVersionAfter: existsSync(dbPath) ? verifyDatabase(dbPath).userVersion : null,
      summary: { serviceActive: true, healthzOk: true, healthzVersion, doctorOk: false, dbChecked: false, dbOk: false, stableOk: false, error: doc.error ?? "midna doctor failed" },
    };
  }

  const dbCheck = existsSync(dbPath) ? verifyDatabase(dbPath) : { ok: true, userVersion: null };
  if (!dbCheck.ok) {
    return {
      ok: false,
      userVersionAfter: dbCheck.userVersion,
      summary: { serviceActive: true, healthzOk: true, healthzVersion, doctorOk: true, dbChecked: true, dbOk: false, stableOk: false, error: dbCheck.error ?? "DB sanity check failed" },
    };
  }

  // Stability dwell: verify the service didn't crash-loop right after passing initial startup.
  if (opts.stabilityMs > 0) {
    opts.log(`verifying service stays healthy for ${Math.round(opts.stabilityMs / 1000)}s…`);
    await deps.sleep(opts.stabilityMs);
  }
  const stillActive = await deps.serviceActive();
  const stillHealthy = await deps.checkHealth();
  const stableOk = stillActive && stillHealthy.ok;
  if (!stableOk) {
    const error = !stillActive
      ? "midna.service exited during stability window (crash-loop)"
      : `health endpoint failed during stability window: ${stillHealthy.error ?? "unhealthy"}`;
    return {
      ok: false,
      userVersionAfter: dbCheck.userVersion,
      summary: { serviceActive: stillActive, healthzOk: stillHealthy.ok, healthzVersion, doctorOk: true, dbChecked: true, dbOk: true, stableOk: false, error },
    };
  }

  return {
    ok: true,
    userVersionAfter: dbCheck.userVersion,
    summary: { serviceActive: true, healthzOk: true, healthzVersion, doctorOk: true, dbChecked: true, dbOk: true, stableOk: true },
  };
}

/**
 * Execute an atomic self-update with preflight checks, WAL-safe backup,
 * idle-wait, atomic binary swap, post-restart health verification, and
 * automatic rollback on any failure.
 */
export async function selfUpdateApply(opts: SelfUpdateApplyOptions = {}): Promise<SelfUpdateResult> {
  const home = opts.home ?? midnaHome();
  const repoDir = resolveRepoDir(opts.repoDir);
  const binaryPath = opts.binaryPath ?? defaultBinaryPath();
  const dbPath = paths(home).db;
  const log = opts.log ?? (() => {});
  const deps: SelfUpdateDeps = { ...defaultDeps(home), ...opts.deps };

  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const idlePollMs = opts.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
  const healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const healthPollMs = opts.healthPollMs ?? DEFAULT_HEALTH_POLL_MS;
  const stabilityMs = opts.stabilityMs ?? DEFAULT_STABILITY_MS;
  const keepBackups = opts.keepBackups ?? DEFAULT_KEEP_BACKUPS;

  const lock = acquireLock(join(updatesDir(home), ".lock"), "self-update");
  try {
    // ── 1. Preflight & git state ───────────────────────────────────────
    if (!existsSync(repoDir)) {
      return { ok: false, status: "failed", manifest: null, error: `repo directory not found: ${repoDir}` };
    }
    const rev = deps.runCommand(["git", "rev-parse", "HEAD"], repoDir);
    if (!rev.ok) return { ok: false, status: "failed", manifest: null, error: `not a git repo: ${repoDir} (${rev.out})` };
    const toSha = rev.out.trim();
    const branchRes = deps.runCommand(["git", "rev-parse", "--abbrev-ref", "HEAD"], repoDir);
    const branch = branchRes.ok ? branchRes.out.trim() : null;

    if (!opts.allowDirty) {
      const dirty = deps.runCommand(["git", "status", "--porcelain"], repoDir);
      if (!dirty.ok) return { ok: false, status: "failed", manifest: null, error: `git status failed: ${dirty.out}` };
      if (dirty.out.trim()) {
        return {
          ok: false,
          status: "failed",
          manifest: null,
          error: `repo ${repoDir} has uncommitted or untracked changes — commit or clean first:\n${dirty.out.split("\n").slice(0, 10).join("\n")}`,
        };
      }
    }

    // ── 2. Check & Build Gate (touches nothing live on failure) ────────
    if (!opts.skipCheck) {
      log("running preflight gate: bun run check…");
      const check = deps.runCommand(["bun", "run", "check"], repoDir);
      if (!check.ok) {
        return { ok: false, status: "failed", manifest: null, error: `preflight check failed (exit ${check.code}):\n${check.out.slice(-2000)}` };
      }
    }
    log("building binary: bun run build…");
    const build = deps.runCommand(["bun", "run", "build"], repoDir);
    if (!build.ok) {
      return { ok: false, status: "failed", manifest: null, error: `build failed (exit ${build.code}):\n${build.out.slice(-2000)}` };
    }
    const builtBinary = join(repoDir, "dist", "midna");
    if (!existsSync(builtBinary)) {
      return { ok: false, status: "failed", manifest: null, error: `build succeeded but ${builtBinary} does not exist` };
    }
    const toBinarySha256 = sha256File(builtBinary);
    const builtProbe = deps.probeBinaryVersion(builtBinary);

    // ── 3. Initial Idle-Wait (before taking a large DB backup) ─────────
    const preIdle = await waitForIdle(deps, { force: opts.force, timeoutMs: idleTimeoutMs, pollMs: idlePollMs, log });
    if (!preIdle.ok) {
      return { ok: false, status: "failed", manifest: null, error: preIdle.error };
    }

    // ── 4. Backup live binary + WAL-safe SQLite snapshot ───────────────
    const startedAt = deps.now();
    const id = makeTimestampId(startedAt, updatesDir(home));
    const dir = join(updatesDir(home), id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const prevHistory = listUpdateHistory(home, 1)[0] ?? null;
    const prevProbe = deps.probeBinaryVersion(binaryPath);
    const fromSha = prevProbe.sha ?? (prevHistory?.status === "applied" ? prevHistory.toSha : null);
    const fromVersion = prevProbe.version ?? (prevHistory?.status === "applied" ? prevHistory.toVersion : null);

    let backupBinaryPath: string | null = null;
    let fromBinarySha256: string | null = null;
    if (existsSync(binaryPath)) {
      backupBinaryPath = join(dir, "midna.bin");
      copyFileSync(binaryPath, backupBinaryPath);
      chmodSync(backupBinaryPath, 0o755);
      fromBinarySha256 = sha256File(backupBinaryPath);
      log(`backed up previous binary to ${backupBinaryPath}`);
    }

    let backupDbPath: string | null = null;
    let userVersionBefore: number | null = null;
    if (existsSync(dbPath)) {
      backupDbPath = join(dir, "midna.db");
      log(`taking WAL-safe SQLite backup of ${dbPath}…`);
      const snap = backupDatabase(dbPath, backupDbPath);
      userVersionBefore = snap.userVersion;
      log(`backed up database (${(snap.bytes / (1024 * 1024)).toFixed(1)} MB, user_version=${snap.userVersion})`);
    }

    const manifest: UpdateManifest = {
      id,
      kind: "apply",
      startedAt,
      endedAt: null,
      status: "in_progress",
      repoDir,
      branch,
      fromSha,
      toSha,
      fromVersion,
      toVersion: builtProbe.version ?? VERSION,
      fromBinarySha256,
      toBinarySha256,
      userVersionBefore,
      userVersionAfter: null,
      binaryPath,
      backupBinaryPath,
      backupDbPath,
      ...(opts.reason ? { reason: opts.reason } : {}),
    };
    writeManifest(dir, manifest);
    pruneUpdateBackups(home, keepBackups, new Set([id]));

    // ── 5. Final Idle-Wait right before swap + Atomic Binary Swap ──────
    const swapIdle = await waitForIdle(deps, { force: opts.force, timeoutMs: Math.min(idleTimeoutMs, 60_000), pollMs: idlePollMs, log });
    if (!swapIdle.ok) {
      manifest.status = "failed";
      manifest.error = swapIdle.error ?? "midna became busy before swap";
      manifest.endedAt = deps.now();
      writeManifest(dir, manifest);
      return { ok: false, status: "failed", manifest, error: manifest.error };
    }

    log(`atomically swapping ${binaryPath}…`);
    atomicSwapBinary(builtBinary, binaryPath);

    if (opts.noRestart) {
      manifest.status = "applied";
      manifest.userVersionAfter = existsSync(dbPath) ? readUserVersion(dbPath) : null;
      manifest.endedAt = deps.now();
      writeManifest(dir, manifest);
      return { ok: true, status: "applied", manifest };
    }

    // ── 6. Restart Service & Verify Post-Restart Health ────────────────
    log("restarting midna.service…");
    const restarted = await deps.restartService();
    let health: { ok: boolean; summary: HealthCheckSummary; userVersionAfter: number | null };
    if (!restarted) {
      health = {
        ok: false,
        userVersionAfter: existsSync(dbPath) ? verifyDatabase(dbPath).userVersion : null,
        summary: {
          serviceActive: false,
          healthzOk: false,
          doctorOk: false,
          dbChecked: false,
          dbOk: false,
          stableOk: false,
          error: "failed to restart midna.service",
        },
      };
    } else {
      health = await verifyPostRestart(deps, binaryPath, dbPath, {
        healthTimeoutMs,
        healthPollMs,
        stabilityMs,
        log,
      });
    }

    manifest.healthChecks = health.summary;
    manifest.userVersionAfter = health.userVersionAfter;

    if (health.ok) {
      manifest.status = "applied";
      manifest.endedAt = deps.now();
      writeManifest(dir, manifest);
      log(`self-update applied cleanly (${toSha.slice(0, 12)})`);
      return { ok: true, status: "applied", manifest };
    }

    // ── 7. Automatic Rollback ──────────────────────────────────────────
    const failureReason = health.summary.error ?? "post-restart health check failed";
    log(`health verification failed (${failureReason}) — initiating automatic rollback…`);

    let dbRestored = false;
    let rollbackError: string | null = null;
    let rollbackHealthy = false;
    try {
      if (!backupBinaryPath || !existsSync(backupBinaryPath)) {
        throw new Error("no previous binary backup available to restore");
      }
      const schemaChanged =
        userVersionBefore !== null &&
        health.userVersionAfter !== null &&
        health.userVersionAfter !== userVersionBefore;
      const dbFailed = health.summary.dbChecked && !health.summary.dbOk;
      const shouldRestoreDb = Boolean(backupDbPath && existsSync(backupDbPath) && (schemaChanged || dbFailed));

      if (shouldRestoreDb && backupDbPath) {
        log(`stopping service to restore DB backup (user_version ${health.userVersionAfter} -> ${userVersionBefore})…`);
        const stopped = await deps.stopService();
        if (!stopped) throw new Error("refusing to restore DB backup because stopping midna.service failed");
        restoreDatabase(backupDbPath, dbPath);
        dbRestored = true;
      }

      atomicSwapBinary(backupBinaryPath, binaryPath);
      const rbRestart = await deps.restartService();
      if (!rbRestart) throw new Error("failed to restart midna.service during rollback");

      const rbDeadline = deps.now() + healthTimeoutMs;
      while (deps.now() <= rbDeadline) {
        const active = await deps.serviceActive();
        const h = await deps.checkHealth();
        if (active && h.ok) {
          rollbackHealthy = true;
          break;
        }
        await deps.sleep(healthPollMs);
      }
      if (!rollbackHealthy) rollbackError = "service did not become healthy after rollback";
    } catch (err) {
      rollbackError = (err as Error).message;
    }

    manifest.status = "rolled_back";
    manifest.error = failureReason;
    manifest.dbRestored = dbRestored;
    manifest.rollbackHealthy = rollbackHealthy;
    manifest.rollbackError = rollbackError;
    manifest.endedAt = deps.now();
    writeManifest(dir, manifest);

    log(rollbackHealthy ? "rollback succeeded and service is healthy" : `rollback completed with error: ${rollbackError}`);
    return {
      ok: false,
      status: "rolled_back",
      manifest,
      error: failureReason,
    };
  } finally {
    lock.release();
  }
}

export interface SelfUpdateRollbackOptions {
  home?: string;
  binaryPath?: string;
  backupId?: string;
  restoreDb?: boolean;
  force?: boolean;
  noRestart?: boolean;
  idleTimeoutMs?: number;
  idlePollMs?: number;
  healthTimeoutMs?: number;
  healthPollMs?: number;
  log?: (line: string) => void;
  deps?: Partial<SelfUpdateDeps>;
}

/**
 * Manually roll back to a recorded update backup (latest with a saved binary by default).
 */
export async function selfUpdateRollback(opts: SelfUpdateRollbackOptions = {}): Promise<SelfUpdateResult> {
  const home = opts.home ?? midnaHome();
  const binaryPath = opts.binaryPath ?? defaultBinaryPath();
  const dbPath = paths(home).db;
  const log = opts.log ?? (() => {});
  const deps: SelfUpdateDeps = { ...defaultDeps(home), ...opts.deps };

  const lock = acquireLock(join(updatesDir(home), ".lock"), "self-update-rollback");
  try {
    const history = listUpdateHistory(home);
    const target = opts.backupId
      ? history.find((m) => m.id === opts.backupId)
      : history.find((m) => m.backupBinaryPath && existsSync(m.backupBinaryPath));
    if (!target) {
      return {
        ok: false,
        status: "failed",
        manifest: null,
        error: opts.backupId ? `no update backup found with id "${opts.backupId}"` : "no rollback backup available",
      };
    }
    if (!target.backupBinaryPath || !existsSync(target.backupBinaryPath)) {
      return { ok: false, status: "failed", manifest: null, error: `backup ${target.id} has no saved binary` };
    }

    const idle = await waitForIdle(deps, {
      force: opts.force,
      timeoutMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      pollMs: opts.idlePollMs ?? DEFAULT_IDLE_POLL_MS,
      log,
    });
    if (!idle.ok) return { ok: false, status: "failed", manifest: null, error: idle.error };

    const startedAt = deps.now();
    const id = makeTimestampId(startedAt, updatesDir(home));
    const dir = join(updatesDir(home), id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const curProbe = deps.probeBinaryVersion(binaryPath);
    const curBinarySha = existsSync(binaryPath) ? sha256File(binaryPath) : null;
    const curUserVersion = existsSync(dbPath) ? readUserVersion(dbPath) : null;
    const schemaChanged =
      curUserVersion !== null && target.userVersionBefore !== null && curUserVersion !== target.userVersionBefore;
    const shouldRestoreDb = Boolean((opts.restoreDb || schemaChanged) && target.backupDbPath && existsSync(target.backupDbPath));

    let dbRestored = false;
    if (shouldRestoreDb && target.backupDbPath) {
      log(`stopping service to restore DB backup from ${target.id}…`);
      if (!opts.noRestart) {
        const stopped = await deps.stopService();
        if (!stopped) return { ok: false, status: "failed", manifest: null, error: "refusing to restore DB backup: failed to stop midna.service" };
      }
      restoreDatabase(target.backupDbPath, dbPath);
      dbRestored = true;
    }

    log(`restoring binary from backup ${target.id}…`);
    atomicSwapBinary(target.backupBinaryPath, binaryPath);

    let healthy = true;
    let error: string | null = null;
    if (!opts.noRestart) {
      const restarted = await deps.restartService();
      if (!restarted) {
        healthy = false;
        error = "failed to restart midna.service";
      } else {
        healthy = false;
        const deadline = deps.now() + (opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS);
        while (deps.now() <= deadline) {
          if ((await deps.serviceActive()) && (await deps.checkHealth()).ok) {
            healthy = true;
            break;
          }
          await deps.sleep(opts.healthPollMs ?? DEFAULT_HEALTH_POLL_MS);
        }
        if (!healthy) error = "midna.service did not become healthy after manual rollback";
      }
    }

    const manifest: UpdateManifest = {
      id,
      kind: "rollback",
      startedAt,
      endedAt: deps.now(),
      status: healthy ? "rolled_back" : "failed",
      repoDir: target.repoDir,
      branch: target.branch,
      fromSha: curProbe.sha ?? target.toSha,
      toSha: target.fromSha,
      fromVersion: curProbe.version,
      toVersion: target.fromVersion,
      fromBinarySha256: curBinarySha,
      toBinarySha256: sha256File(target.backupBinaryPath),
      userVersionBefore: curUserVersion,
      userVersionAfter: existsSync(dbPath) ? readUserVersion(dbPath) : null,
      binaryPath,
      backupBinaryPath: target.backupBinaryPath,
      backupDbPath: target.backupDbPath,
      dbRestored,
      rollbackHealthy: healthy,
      sourceBackupId: target.id,
      error,
    };
    writeManifest(dir, manifest);
    return { ok: healthy, status: manifest.status as "rolled_back" | "failed", manifest, ...(error ? { error } : {}) };
  } finally {
    lock.release();
  }
}

export interface SelfUpdateStatus {
  version: string;
  gitSha: string;
  buildTime: string | null;
  binaryPath: string;
  installedBinary: { exists: boolean; version: string | null; sha: string | null };
  service: { installed: boolean; active: boolean; state: string; pid: number | null };
  lastUpdate: UpdateManifest | null;
  rollbackAvailable: boolean;
  latestRollbackId: string | null;
  backupCount: number;
}

export function getSelfUpdateStatus(opts: {
  home?: string;
  binaryPath?: string;
  serviceStateFn?: () => { installed: boolean; active: boolean; state: string; pid: number | null };
  probeBinaryVersionFn?: (binaryPath: string) => { version: string | null; sha: string | null };
} = {}): SelfUpdateStatus {
  const home = opts.home ?? midnaHome();
  const binaryPath = opts.binaryPath ?? defaultBinaryPath();
  const deps = defaultDeps(home);
  const probe = (opts.probeBinaryVersionFn ?? deps.probeBinaryVersion)(binaryPath);
  const svc = (opts.serviceStateFn ?? serviceState)();
  const history = listUpdateHistory(home);
  const rollbackTarget = history.find((m) => m.backupBinaryPath && existsSync(m.backupBinaryPath)) ?? null;
  return {
    version: VERSION,
    gitSha: GIT_SHA,
    buildTime: BUILD_TIME,
    binaryPath,
    installedBinary: { exists: existsSync(binaryPath), version: probe.version, sha: probe.sha },
    service: svc,
    lastUpdate: history[0] ?? null,
    rollbackAvailable: rollbackTarget !== null,
    latestRollbackId: rollbackTarget?.id ?? null,
    backupCount: history.length,
  };
}
