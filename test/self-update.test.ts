import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/core/src/index.ts";
import {
  LockHeldError,
  acquireLock,
  atomicSwapBinary,
  backupDatabase,
  getSelfUpdateStatus,
  listUpdateHistory,
  pruneUpdateBackups,
  readUserVersion,
  restoreDatabase,
  selfUpdateApply,
  selfUpdateRollback,
  sha256File,
  updatesDir,
  verifyDatabase,
  type SelfUpdateDeps,
} from "@midna/daemon";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Create a clean local git repo with one commit and a fake dist/midna generator. */
function makeRepo(root: string, builtContent = "#!/bin/sh\necho new-build\n"): string {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@midna.local"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(repo, ".gitignore"), "dist/\n");
  writeFileSync(join(repo, "README.md"), "midna test repo\n");
  writeFileSync(join(repo, "built-payload.bin"), builtContent);
  git(["add", "."]);
  git(["commit", "-m", "initial"]);
  return repo;
}

/** Build a fast fake SelfUpdateDeps that runs real git commands and simulates bun check/build & service lifecycle. */
function makeDeps(
  repoDir: string,
  opts: {
    checkOk?: boolean;
    buildOk?: boolean;
    builtBytes?: string;
    busySequence?: boolean[];
    restartOk?: boolean;
    serviceActiveSequence?: boolean[];
    healthSequence?: Array<{ ok: boolean; version?: string; error?: string }>;
    doctorOk?: boolean;
    onRestart?: () => void;
    onStop?: () => void;
  } = {},
): Partial<SelfUpdateDeps> {
  let busyIdx = 0;
  let activeIdx = 0;
  let healthIdx = 0;
  let clock = 1_796_000_000_000;
  return {
    runCommand(cmd, cwd) {
      if (cmd[0] === "bun" && cmd[1] === "run" && cmd[2] === "check") {
        return opts.checkOk === false
          ? { ok: false, code: 1, out: "simulated test failure" }
          : { ok: true, code: 0, out: "check ok" };
      }
      if (cmd[0] === "bun" && cmd[1] === "run" && cmd[2] === "build") {
        if (opts.buildOk === false) return { ok: false, code: 1, out: "simulated build failure" };
        mkdirSync(join(cwd, "dist"), { recursive: true });
        const payload = opts.builtBytes ?? readFileSync(join(repoDir, "built-payload.bin"), "utf8");
        writeFileSync(join(cwd, "dist", "midna"), payload);
        chmodSync(join(cwd, "dist", "midna"), 0o755);
        return { ok: true, code: 0, out: "built dist/midna" };
      }
      const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
      return { ok: r.exitCode === 0, code: r.exitCode ?? 1, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
    },
    async checkIdle() {
      const seq = opts.busySequence ?? [false];
      const busy = seq[Math.min(busyIdx++, seq.length - 1)]!;
      return { reachable: true, busy };
    },
    restartService() {
      opts.onRestart?.();
      return opts.restartOk ?? true;
    },
    stopService() {
      opts.onStop?.();
      return true;
    },
    serviceActive() {
      const seq = opts.serviceActiveSequence ?? [true];
      return seq[Math.min(activeIdx++, seq.length - 1)]!;
    },
    async checkHealth() {
      const seq = opts.healthSequence ?? [{ ok: true, version: "0.13.26" }];
      return seq[Math.min(healthIdx++, seq.length - 1)]!;
    },
    async checkDoctor() {
      return opts.doctorOk === false ? { ok: false, error: "simulated doctor failure" } : { ok: true };
    },
    probeBinaryVersion(bin) {
      if (!existsSync(bin)) return { version: null, sha: null };
      const text = readFileSync(bin, "utf8");
      const m = /version=([^\s]+)/.exec(text);
      const s = /sha=([^\s]+)/.exec(text);
      return { version: m?.[1] ?? "0.13.26", sha: s?.[1] ?? null };
    },
    async sleep(ms) {
      clock += Math.max(1, ms);
    },
    now() {
      clock += 10;
      return clock;
    },
  };
}

describe("self-update primitives", () => {
  test("WAL-safe SQLite backup via VACUUM INTO works while live DB is open with WAL writes, and restores cleanly", () => {
    const root = tempDir("midna-su-db-");
    const liveDb = join(root, "midna.db");
    const backupDb = join(root, "backup.db");

    const store = Store.open(liveDb);
    store.planning.saveTask({ title: "before update", owner: "user" });
    // Keep live DB open in WAL mode with active uncommitted-to-main-file WAL frames.
    const snap = backupDatabase(liveDb, backupDb);
    expect(snap.userVersion).toBeGreaterThan(0);
    expect(snap.bytes).toBeGreaterThan(0);
    expect(existsSync(`${backupDb}-wal`)).toBe(false);

    // Mutate live DB after backup
    store.planning.saveTask({ title: "after update", owner: "user" });
    store.db.exec(`PRAGMA user_version = ${snap.userVersion + 1}`);
    store.close();
    expect(readUserVersion(liveDb)).toBe(snap.userVersion + 1);

    // Restore backup and verify original state + schema version are back
    restoreDatabase(backupDb, liveDb);
    expect(readUserVersion(liveDb)).toBe(snap.userVersion);
    expect(verifyDatabase(liveDb).ok).toBe(true);
    const restored = Store.open(liveDb);
    const titles = restored.planning.tasks({}).map((t) => t.title);
    restored.close();
    expect(titles).toEqual(["before update"]);
  });

  test("atomicSwapBinary replaces executable atomically without leaving .part files", () => {
    const root = tempDir("midna-su-swap-");
    const src = join(root, "new-midna");
    const dst = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(dst, "old-binary");
    writeFileSync(src, "new-binary");

    atomicSwapBinary(src, dst);
    expect(readFileSync(dst, "utf8")).toBe("new-binary");
    expect(readdirSync(join(root, "bin"))).toEqual(["midna"]);
  });

  test("lockfile blocks concurrent holders and recovers stale locks from dead PIDs", () => {
    const root = tempDir("midna-su-lock-");
    const lockPath = join(root, "updates", ".lock");

    const lock1 = acquireLock(lockPath, "self-update");
    expect(() => acquireLock(lockPath, "self-update")).toThrow(LockHeldError);
    lock1.release();

    // Write a stale lock referencing a PID that cannot exist
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, pidStarted: "stale", startedAt: Date.now() - 60_000, kind: "self-update" }));
    const lock2 = acquireLock(lockPath, "self-update");
    expect(existsSync(lockPath)).toBe(true);
    lock2.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("pruneUpdateBackups keeps last N backups and protects the latest applied backup", () => {
    const home = tempDir("midna-su-prune-");
    const udir = updatesDir(home);
    mkdirSync(udir, { recursive: true });

    // Create 13 timestamped backup dirs: oldest one is the only 'applied' one
    for (let i = 1; i <= 13; i++) {
      const id = `20261213-0000${String(i).padStart(2, "0")}-000`;
      const d = join(udir, id);
      mkdirSync(d, { recursive: true });
      const bin = join(d, "midna.bin");
      writeFileSync(bin, `bin-${i}`);
      writeFileSync(
        join(d, "manifest.json"),
        JSON.stringify({
          id,
          kind: "apply",
          startedAt: i * 1000,
          endedAt: i * 1000 + 500,
          status: i === 1 ? "applied" : "failed",
          repoDir: "/tmp/repo",
          branch: "main",
          fromSha: null,
          toSha: `sha-${i}`,
          fromVersion: null,
          toVersion: "0.13.26",
          fromBinarySha256: null,
          toBinarySha256: "abc",
          userVersionBefore: 27,
          userVersionAfter: 27,
          binaryPath: "/tmp/bin/midna",
          backupBinaryPath: bin,
          backupDbPath: null,
        }),
      );
    }

    const removed = pruneUpdateBackups(home, 10);
    expect(removed).toHaveLength(3);
    const remaining = readdirSync(udir).sort();
    expect(remaining).toHaveLength(10);
    // The protected 'applied' backup (#1) was preserved even though it's the oldest!
    expect(remaining).toContain("20261213-000001-000");
    // Newest 9 are preserved too
    expect(remaining).toContain("20261213-000013-000");
  });
});

describe("selfUpdateApply & automatic rollback", () => {
  test("preflight gate aborts cleanly on dirty repo or failed check without touching live binary/service", async () => {
    const root = tempDir("midna-su-preflight-");
    const home = join(root, "home");
    const repo = makeRepo(root);
    const bin = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(bin, "live-v1");
    let restarted = false;

    // 1. Dirty repo aborts
    writeFileSync(join(repo, "untracked.txt"), "junk");
    const dirtyRes = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      deps: makeDeps(repo, { onRestart: () => (restarted = true) }),
    });
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.status).toBe("failed");
    expect(dirtyRes.error).toContain("uncommitted or untracked changes");
    expect(readFileSync(bin, "utf8")).toBe("live-v1");
    expect(restarted).toBe(false);
    rmSync(join(repo, "untracked.txt"));

    // 2. Failed bun run check aborts
    const checkRes = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      deps: makeDeps(repo, { checkOk: false, onRestart: () => (restarted = true) }),
    });
    expect(checkRes.ok).toBe(false);
    expect(checkRes.error).toContain("preflight check failed");
    expect(readFileSync(bin, "utf8")).toBe("live-v1");
    expect(restarted).toBe(false);
  });

  test("happy path: waits until idle, backs up DB + binary, swaps atomically, verifies health, records history", async () => {
    const root = tempDir("midna-su-ok-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const store = Store.open(join(home, "midna.db"));
    store.planning.saveTask({ title: "keep me", owner: "user" });
    store.close();

    const repo = makeRepo(root, "#!/bin/sh\n# version=0.13.27 sha=new1234\n");
    const bin = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\n# version=0.13.26 sha=old1234\n");
    const oldHash = sha256File(bin);

    const res = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      idleTimeoutMs: 5_000,
      idlePollMs: 10,
      healthTimeoutMs: 1_000,
      healthPollMs: 10,
      stabilityMs: 20,
      deps: makeDeps(repo, { busySequence: [true, true, false, false] }),
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("applied");
    expect(res.manifest).not.toBeNull();
    expect(res.manifest!.status).toBe("applied");
    expect(res.manifest!.fromBinarySha256).toBe(oldHash);
    expect(readFileSync(bin, "utf8")).toContain("version=0.13.27");
    expect(existsSync(res.manifest!.backupBinaryPath!)).toBe(true);
    expect(existsSync(res.manifest!.backupDbPath!)).toBe(true);
    expect(sha256File(res.manifest!.backupBinaryPath!)).toBe(oldHash);

    const status = getSelfUpdateStatus({
      home,
      binaryPath: bin,
      serviceStateFn: () => ({ installed: true, active: true, state: "active", pid: 4242 }),
      probeBinaryVersionFn: () => ({ version: "0.13.27", sha: "new1234" }),
    });
    expect(status.rollbackAvailable).toBe(true);
    expect(status.lastUpdate?.status).toBe("applied");
    expect(listUpdateHistory(home)).toHaveLength(1);
  });

  test("simulated failed healthcheck triggers automatic rollback and restores previous binary", async () => {
    const root = tempDir("midna-su-rollback-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const store = Store.open(join(home, "midna.db"));
    store.planning.saveTask({ title: "intact", owner: "user" });
    store.close();

    const repo = makeRepo(root, "#!/bin/sh\n# broken-build-v2\n");
    const bin = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    const prevPayload = "#!/bin/sh\n# healthy-build-v1 version=0.13.26 sha=prev111\n";
    writeFileSync(bin, prevPayload);
    const prevHash = sha256File(bin);

    let restarts = 0;
    const baseDeps = makeDeps(repo, {
      onRestart: () => {
        restarts++;
      },
    });
    const res = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      healthTimeoutMs: 60,
      healthPollMs: 10,
      stabilityMs: 20,
      deps: {
        ...baseDeps,
        // Simulate health endpoint reflecting whichever binary is currently installed:
        // broken-build-v2 fails healthz; healthy-build-v1 answers 200 OK!
        async checkHealth() {
          const content = readFileSync(bin, "utf8");
          if (content.includes("broken-build-v2")) return { ok: false, error: "connection refused (broken binary)" };
          return { ok: true, version: "0.13.26" };
        },
      },
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("rolled_back");
    expect(restarts).toBe(2);
    // Previous binary MUST be restored byte-for-byte
    expect(readFileSync(bin, "utf8")).toBe(prevPayload);
    expect(sha256File(bin)).toBe(prevHash);
    expect(res.manifest?.status).toBe("rolled_back");
    expect(res.manifest?.rollbackHealthy).toBe(true);
    expect(res.manifest?.dbRestored).toBe(false);
    expect(res.manifest?.error).toContain("health endpoint did not return 200 OK");
  });

  test("failed startup after schema user_version bump automatically restores BOTH binary AND DB backup", async () => {
    const root = tempDir("midna-su-rb-db-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const dbPath = join(home, "midna.db");
    const store = Store.open(dbPath);
    store.planning.saveTask({ title: "pre-migration task", owner: "user" });
    store.close();
    const versionBefore = readUserVersion(dbPath);

    const repo = makeRepo(root, "#!/bin/sh\n# bad-migration-build\n");
    const bin = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\n# good-v1\n");

    let restarts = 0;
    let stops = 0;
    const res = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      healthTimeoutMs: 40,
      healthPollMs: 10,
      stabilityMs: 20,
      deps: makeDeps(repo, {
        onRestart: () => {
          restarts++;
          if (restarts === 1) {
            // Simulate new binary partially migrating schema before crashing in doctor check
            const db = new Database(dbPath);
            db.exec(`PRAGMA user_version = ${versionBefore + 1}`);
            db.close();
          }
        },
        onStop: () => {
          stops++;
        },
        doctorOk: false,
      }),
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("rolled_back");
    expect(stops).toBe(1);
    expect(res.manifest?.dbRestored).toBe(true);
    expect(res.manifest?.rollbackHealthy).toBe(true);
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\n# good-v1\n");
    expect(readUserVersion(dbPath)).toBe(versionBefore);
  });

  test("crash-loop during stability window triggers automatic rollback", async () => {
    const root = tempDir("midna-su-crashloop-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const repo = makeRepo(root, "#!/bin/sh\n# crashy-build\n");
    const bin = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\n# stable-v1\n");

    const res = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      healthTimeoutMs: 50,
      healthPollMs: 10,
      stabilityMs: 20,
      deps: makeDeps(repo, {
        // Active during initial poll (call 1), then dead on stability check (call 2), then active after rollback (call 3)
        serviceActiveSequence: [true, false, true],
      }),
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("rolled_back");
    expect(res.manifest?.error).toContain("crash-loop");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\n# stable-v1\n");
  });

  test("manual selfUpdateRollback restores previous binary from latest backup", async () => {
    const root = tempDir("midna-su-manual-rb-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const repo = makeRepo(root, "#!/bin/sh\n# build-v2\n");
    const bin = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\n# build-v1\n");

    const applied = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      healthTimeoutMs: 50,
      healthPollMs: 10,
      stabilityMs: 10,
      deps: makeDeps(repo),
    });
    expect(applied.ok).toBe(true);
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\n# build-v2\n");

    const rb = await selfUpdateRollback({
      home,
      binaryPath: bin,
      healthTimeoutMs: 50,
      healthPollMs: 10,
      deps: makeDeps(repo),
    });
    expect(rb.ok).toBe(true);
    expect(rb.status).toBe("rolled_back");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\n# build-v1\n");
    expect(listUpdateHistory(home)).toHaveLength(2);
  });

  test("idle-wait aborts cleanly on timeout without touching binary, while --force overrides", async () => {
    const root = tempDir("midna-su-idle-");
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const repo = makeRepo(root, "#!/bin/sh\n# build-v2\n");
    const bin = join(root, "bin", "midna");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\n# build-v1\n");

    const timedOut = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      idleTimeoutMs: 40,
      idlePollMs: 10,
      deps: makeDeps(repo, { busySequence: [true] }),
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.status).toBe("failed");
    expect(timedOut.error).toContain("stayed busy");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\n# build-v1\n");

    const forced = await selfUpdateApply({
      home,
      repoDir: repo,
      binaryPath: bin,
      force: true,
      idleTimeoutMs: 40,
      idlePollMs: 10,
      healthTimeoutMs: 50,
      healthPollMs: 10,
      stabilityMs: 10,
      deps: makeDeps(repo, { busySequence: [true] }),
    });
    expect(forced.ok).toBe(true);
    expect(forced.status).toBe("applied");
    expect(readFileSync(bin, "utf8")).toBe("#!/bin/sh\n# build-v2\n");
  });
});
