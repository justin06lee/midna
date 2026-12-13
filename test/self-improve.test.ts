import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/core/src/index.ts";
import { createToolServer } from "@midna/agent";
import {
  CIRCUIT_BREAKER_LIMIT,
  LockHeldError,
  acquireLock,
  evaluateScope,
  getSelfImproveStatus,
  listSelfImproveHistory,
  readBreakerState,
  recordBreakerFailure,
  resetBreaker,
  runSelfImprove,
  selectCodingHarness,
  selfImproveDir,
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

function makeGitRepo(root: string): string {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  git(["init", "-b", "feat/self-update"]);
  git(["config", "user.email", "test@midna.local"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(repo, "app.ts"), "export const greeting = 'hello';\n");
  git(["add", "."]);
  git(["commit", "-m", "initial"]);
  return repo;
}

function seedHomeWithFriction(
  root: string,
  items: Array<{ fixKind: "prompt" | "feature"; what: string; fix: string; recurred?: number }>,
): { home: string; ids: number[] } {
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const store = Store.open(join(home, "midna.db"));
  const ids: number[] = [];
  try {
    for (const it of items) {
      const rec = store.friction.add({
        dreamId: null,
        messages: [1],
        what: it.what,
        cause: "incomplete",
        fixKind: it.fixKind,
        fix: it.fix,
        applied: "filed for midna's developer",
        status: "filed",
        recursOf: null,
      });
      for (let i = 0; i < (it.recurred ?? 0); i++) store.friction.recurred(rec.id);
      ids.push(rec.id);
    }
  } finally {
    store.close();
  }
  return { home, ids };
}

describe("self-improve safety rails", () => {
  test("scope guard allows contained prompt/feature fixes and rejects unsafe scopes", () => {
    expect(evaluateScope({ kind: "prompt", what: "midna scheduled a wakeup instead of acting now", fix: "update systemPrompt guidance" }).allowed).toBe(true);
    expect(evaluateScope({ kind: "feature", what: "recurring job timed out silently", fix: "pause recurring wakeup after 3 failures and notify user" }).allowed).toBe(true);

    // Unsafe scopes rejected
    expect(evaluateScope({ kind: "feature", what: "publish release", fix: "run git push to GitHub and upload to TestFlight" }).allowed).toBe(false);
    expect(evaluateScope({ kind: "feature", what: "add search", fix: "sign up for a paid API plan with credit card" }).allowed).toBe(false);
    expect(evaluateScope({ kind: "feature", what: "follow up", fix: "send an email to the team automatically" }).allowed).toBe(false);
    expect(evaluateScope({ kind: "feature", what: "scale DB", fix: "migrate to Postgres and replace SQLite with Postgres" }).allowed).toBe(false);
    expect(evaluateScope({ kind: "memory", what: "remember tea", fix: "prefers tea" }).allowed).toBe(false);
  });

  test("circuit breaker trips after 3 consecutive failures and blocks autonomous runs until reset", async () => {
    const root = tempDir("midna-si-breaker-");
    const { home } = seedHomeWithFriction(root, [
      { fixKind: "prompt", what: "too verbose", fix: "shorten prompt instruction" },
    ]);

    expect(readBreakerState(home).tripped).toBe(false);
    recordBreakerFailure(home, "r1", "err 1");
    recordBreakerFailure(home, "r2", "err 2");
    expect(readBreakerState(home).tripped).toBe(false);
    const tripped = recordBreakerFailure(home, "r3", "err 3");
    expect(tripped.consecutiveFailures).toBe(CIRCUIT_BREAKER_LIMIT);
    expect(tripped.tripped).toBe(true);

    const blocked = await runSelfImprove({ home, repoDir: join(root, "repo") });
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe("skipped");
    expect(blocked.reason).toContain("circuit breaker tripped");

    const reset = resetBreaker(home);
    expect(reset.tripped).toBe(false);
    expect(reset.consecutiveFailures).toBe(0);
  });

  test("lockfile prevents concurrent self-improve runs", async () => {
    const root = tempDir("midna-si-lock-");
    const { home } = seedHomeWithFriction(root, []);
    const lock = acquireLock(join(selfImproveDir(home), ".lock"), "self-improve");
    try {
      await expect(runSelfImprove({ home, repoDir: join(root, "repo") })).rejects.toThrow(LockHeldError);
    } finally {
      lock.release();
    }
  });

  test("selectCodingHarness respects configured model, fallbacks, and active usage caps", () => {
    const which = (bin: string) => `/usr/local/bin/${bin}`;
    const now = 1_000_000;
    // Configured antigravity selected when uncapped
    const agy = selectCodingHarness(
      { model: "antigravity:gemini-4-neon", fallback: ["claude:sonnet"], account: "personal", accountFallback: false },
      { which, now },
    );
    expect("provider" in agy && agy.provider).toBe("antigravity");

    // When antigravity is capped, falls back to claude on configured account
    const fb = selectCodingHarness(
      { model: "antigravity:gemini-4-neon", fallback: ["claude:sonnet"], account: "personal", accountFallback: false },
      { which, now, caps: { antigravity: now + 60_000 } },
    );
    expect("provider" in fb && fb.provider).toBe("claude");
    expect("account" in fb && fb.account).toBe("personal");

    // When all harnesses are capped, skips cleanly
    const skipped = selectCodingHarness(
      { model: "antigravity:gemini-4-neon", fallback: ["claude:sonnet"], account: "personal", accountFallback: false },
      {
        which,
        now,
        caps: { antigravity: now + 60_000, "claude@personal": now + 60_000, codex: now + 60_000 },
      },
    );
    expect("skip" in skipped).toBe(true);
  });
});

describe("self-improve end-to-end worktree loop", () => {
  test("picks highest-recurrence eligible friction, fixes in worktree, merges, deploys, and marks friction done", async () => {
    const root = tempDir("midna-si-e2e-");
    const repo = makeGitRepo(root);
    const { home, ids } = seedHomeWithFriction(root, [
      { fixKind: "feature", what: "unsafe request", fix: "run git push to GitHub and buy a domain", recurred: 5 },
      { fixKind: "prompt", what: "greeting was wrong", fix: "change greeting to hi and add a test", recurred: 2 },
      { fixKind: "prompt", what: "lower priority item", fix: "tweak wording", recurred: 0 },
    ]);

    let agentSawPrompt = "";
    let agentCwd = "";
    let deployCalled = false;

    const res = await runSelfImprove({
      home,
      repoDir: repo,
      binaryPath: join(root, "bin", "midna"),
      skipWorktreeInstall: true,
      deps: {
        which: (b) => (b === "agy" ? "/usr/local/bin/agy" : null),
        runCommand(cmd, cwd) {
          if (cmd[0] === "bun" && cmd[1] === "run" && (cmd[2] === "check" || cmd[2] === "build")) {
            return { ok: true, code: 0, out: `${cmd[2]} ok` };
          }
          const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
          return { ok: r.exitCode === 0, code: r.exitCode ?? 1, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
        },
        runAgent({ prompt, cwd }) {
          agentSawPrompt = prompt;
          agentCwd = cwd;
          // Modify code in the isolated worktree (not host repo)
          writeFileSync(join(cwd, "app.ts"), "export const greeting = 'hi';\n");
          return { ok: true, code: 0, out: "Done!\nSUMMARY: updated greeting to hi in app.ts" };
        },
        async applyUpdate(applyOpts) {
          deployCalled = true;
          expect(applyOpts.repoDir).toBe(repo);
          return {
            ok: true,
            status: "applied",
            manifest: {
              id: "20261213-030000-000",
              kind: "apply",
              startedAt: Date.now(),
              endedAt: Date.now(),
              status: "applied",
              repoDir: repo,
              branch: "feat/self-update",
              fromSha: "old",
              toSha: "new",
              fromVersion: "0.13.26",
              toVersion: "0.13.26",
              fromBinarySha256: null,
              toBinarySha256: "abc",
              userVersionBefore: 27,
              userVersionAfter: 27,
              binaryPath: join(root, "bin", "midna"),
              backupBinaryPath: null,
              backupDbPath: null,
            },
          };
        },
      },
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("succeeded");
    expect(deployCalled).toBe(true);
    // Skipped #1 (unsafe), picked #2 (highest recurrence among eligible)
    expect(agentSawPrompt).toContain(`Friction #${ids[1]}`);
    expect(agentSawPrompt).not.toContain(`Friction #${ids[0]}`);
    // Worktree was isolated and cleaned up afterwards
    expect(agentCwd).not.toBe(repo);
    expect(existsSync(agentCwd)).toBe(false);
    // Host repo now has the merged change
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("export const greeting = 'hi';\n");

    // Friction #2 marked done with commit SHA and summary; #1 and #3 remain filed
    const store = Store.open(join(home, "midna.db"));
    try {
      const f1 = store.friction.get(ids[0]!)!;
      const f2 = store.friction.get(ids[1]!)!;
      const f3 = store.friction.get(ids[2]!)!;
      expect(f1.status).toBe("filed");
      expect(f2.status).toBe("done");
      expect(f2.applied).toContain(res.run!.commitSha!.slice(0, 12));
      expect(f2.applied).toContain("updated greeting to hi in app.ts");
      expect(f3.status).toBe("filed");
    } finally {
      store.close();
    }
    expect(listSelfImproveHistory(home)).toHaveLength(1);
    expect(getSelfImproveStatus(home).openFriction.map((f) => f.id)).toEqual([ids[0]!, ids[2]!]);
  });

  test("failed deploy rolls back host repo to baseSha, cleans up worktree, leaves friction filed, and increments breaker", async () => {
    const root = tempDir("midna-si-fail-");
    const repo = makeGitRepo(root);
    const baseSha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo, stdout: "pipe" }).stdout.toString().trim();
    const { home, ids } = seedHomeWithFriction(root, [
      { fixKind: "prompt", what: "fix something", fix: "update app.ts" },
    ]);

    let agentCwd = "";
    const res = await runSelfImprove({
      home,
      repoDir: repo,
      binaryPath: join(root, "bin", "midna"),
      skipWorktreeInstall: true,
      deps: {
        which: () => "/usr/local/bin/agy",
        runCommand(cmd, cwd) {
          if (cmd[0] === "bun" && cmd[1] === "run" && (cmd[2] === "check" || cmd[2] === "build")) {
            return { ok: true, code: 0, out: "ok" };
          }
          const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
          return { ok: r.exitCode === 0, code: r.exitCode ?? 1, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
        },
        runAgent({ cwd }) {
          agentCwd = cwd;
          writeFileSync(join(cwd, "app.ts"), "export const greeting = 'broken';\n");
          return { ok: true, code: 0, out: "SUMMARY: broken change" };
        },
        async applyUpdate() {
          return { ok: false, status: "rolled_back", manifest: null, error: "healthz failed -> auto-rolled back" };
        },
      },
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.breaker.consecutiveFailures).toBe(1);
    expect(existsSync(agentCwd)).toBe(false);
    // Host repo reset cleanly to baseSha!
    const headNow = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo, stdout: "pipe" }).stdout.toString().trim();
    expect(headNow).toBe(baseSha);
    expect(readFileSync(join(repo, "app.ts"), "utf8")).toBe("export const greeting = 'hello';\n");
    // Friction item stays 'filed'
    const store = Store.open(join(home, "midna.db"));
    expect(store.friction.get(ids[0]!)?.status).toBe("filed");
    store.close();
  });
});

describe("MCP tool guidance & self-update tools", () => {
  test("schedule_wakeup tool description warns against over-scheduling and self-update tools register cleanly", () => {
    const root = tempDir("midna-tools-");
    const store = Store.open(join(root, "midna.db"));
    try {
      const server = createToolServer({
        store,
        episodeId: null,
        episodeKind: "chat",
        conversationId: "main",
        selfUpdate: {
          binaryPath: "/home/midna/.local/bin/midna",
          repoDir: "/home/midna/work/midna",
          status: () => ({ ok: true }),
        },
        jobs: {
          async start() {
            throw new Error("not called");
          },
          list: () => [],
          stop() {
            throw new Error("not called");
          },
        },
      });
      // Inspect registered tools from MCP server
      const tools = (server as unknown as { _registeredTools: Record<string, { description?: string }> })._registeredTools;
      expect(tools.schedule_wakeup?.description).toContain("Act immediately by default");
      expect(tools.schedule_wakeup?.description).toContain("ONLY when the work genuinely cannot happen right now");
      expect(tools.schedule_wakeup?.description).toContain("never defer an actionable task");
      expect(tools.self_update_status).toBeDefined();
      expect(tools.self_improve_start).toBeDefined();
    } finally {
      store.close();
    }
  });
});
