import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Store, type FrictionRecord, type Settings } from "@midna/core";
import { claudeConfigDir, resolveModel, usableAccount } from "@midna/agent";
import type { Account } from "@midna/protocol";
import { midnaHome, paths } from "./config.ts";
import {
  acquireLock,
  defaultBinaryPath,
  defaultRunCommand,
  resolveRepoDir,
  selfUpdateApply,
  type CommandResult,
  type SelfUpdateApplyOptions,
  type SelfUpdateResult,
} from "./self-update.ts";

/**
 * Autonomous self-improvement loop (`midna self-improve`).
 *
 * Connects `friction.ts` (`status = 'filed'` prompt/feature findings) — or an
 * explicit `--goal "<description>"` — to an isolated git worktree fix, full
 * verification (`bun run check` + `bun run build`), clean merge, and atomic
 * `midna self-update apply` with auto-rollback.
 *
 * Safety rails:
 *   - Exclusive PID-checked lockfile (`<home>/self-improve/.lock`).
 *   - Circuit breaker: pauses autonomous runs after 3 consecutive failures
 *     until inspected and reset (`midna self-improve reset-breaker`).
 *   - Scope guard: only autonomous for prompt improvements, friction fixes,
 *     and contained bug/UX fixes; skips external architecture decisions,
 *     paid services, external messages, or public pushes. Never runs `git push`.
 *   - Isolated worktree (`<home>/self-update-wt/<run-id>`); leaves live midna
 *     completely untouched on failure.
 */

export const CIRCUIT_BREAKER_LIMIT = 3;

export interface CircuitBreakerState {
  consecutiveFailures: number;
  limit: number;
  tripped: boolean;
  trippedAt: number | null;
  lastRunId: string | null;
  lastStatus: "succeeded" | "failed" | "skipped" | null;
  lastError: string | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
}

export interface SelfImproveRunRecord {
  id: string;
  startedAt: number;
  endedAt: number;
  mode: "friction" | "goal";
  status: "succeeded" | "failed" | "skipped";
  goal?: string;
  frictionIds: number[];
  skippedFriction?: Array<{ id: number; reason: string }>;
  harness?: { provider: CodingProvider; model?: string; account?: Account };
  baseSha?: string;
  commitSha?: string;
  summary?: string;
  updateId?: string | null;
  updateStatus?: SelfUpdateResult["status"] | null;
  error?: string | null;
}

export type CodingProvider = "claude" | "codex" | "antigravity";

export interface ScopeVerdict {
  allowed: boolean;
  reason?: string;
}

const SCOPE_DENY_RULES: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(git\s+push|push\s+to\s+github|public\s+push|publish\s+to\s+(npm|github|app\s*store|testflight)|upload\s+to\s+testflight)\b/i,
    reason: "involves public git push or external release publishing",
  },
  {
    pattern: /\b(paid\s+(api|service|plan|tier|subscription)|credit\s+card|billing\s+account|subscribe\s+to|sign\s+up\s+for\s+a\s+paid|purchase\s+a\s+|buy\s+a\s+domain|create\s+a\s+stripe\s+account)\b/i,
    reason: "requires a paid service or billing action",
  },
  {
    pattern: /\b(send\s+(an?\s+)?(email|dm|tweet|post)\s+to\s+(?!the\s+user|justin)|post\s+(publicly|to\s+(x|twitter|linkedin|reddit|hacker\s*news|hn))|contact\s+(external|third[- ]party)\s+)/i,
    reason: "requires sending external messages to other people",
  },
  {
    pattern: /\b(migrate\s+(to|from)\s+(postgres|postgresql|mysql|mongodb|redis|kubernetes|k8s|aws|gcp)|replace\s+sqlite\s+with|rewrite\s+the\s+(entire|whole)\s+(codebase|architecture|daemon)|architectural\s+redesign|breaking\s+protocol\s+v2)\b/i,
    reason: "requires an external architecture decision rather than a contained fix",
  },
];

/**
 * Decide whether a friction item or goal is safe for autonomous self-improvement.
 */
export function evaluateScope(item: { kind?: string; what: string; fix?: string | null }): ScopeVerdict {
  const text = `${item.what ?? ""} ${item.fix ?? ""}`.trim();
  if (!text) return { allowed: false, reason: "empty description" };
  if (item.kind && item.kind !== "prompt" && item.kind !== "feature" && item.kind !== "goal") {
    return { allowed: false, reason: `fix_kind "${item.kind}" is not a code/prompt improvement` };
  }
  for (const rule of SCOPE_DENY_RULES) {
    if (rule.pattern.test(text)) return { allowed: false, reason: rule.reason };
  }
  return { allowed: true };
}

export function selfImproveDir(home = midnaHome()): string {
  return join(home, "self-improve");
}

export function worktreesRoot(home = midnaHome()): string {
  return join(home, "self-update-wt");
}

function breakerPath(home: string): string {
  return join(selfImproveDir(home), "state.json");
}

function runsDir(home: string): string {
  return join(selfImproveDir(home), "runs");
}

export function readBreakerState(home = midnaHome()): CircuitBreakerState {
  const defaults: CircuitBreakerState = {
    consecutiveFailures: 0,
    limit: CIRCUIT_BREAKER_LIMIT,
    tripped: false,
    trippedAt: null,
    lastRunId: null,
    lastStatus: null,
    lastError: null,
    lastSuccessAt: null,
    lastFailureAt: null,
  };
  const file = breakerPath(home);
  if (!existsSync(file)) return defaults;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CircuitBreakerState>;
    const consecutiveFailures = Number.isInteger(raw.consecutiveFailures) ? Math.max(0, raw.consecutiveFailures!) : 0;
    const limit = Number.isInteger(raw.limit) && raw.limit! > 0 ? raw.limit! : CIRCUIT_BREAKER_LIMIT;
    return {
      ...defaults,
      ...raw,
      consecutiveFailures,
      limit,
      tripped: consecutiveFailures >= limit,
    };
  } catch {
    return defaults;
  }
}

function writeBreakerState(home: string, state: CircuitBreakerState): void {
  const file = breakerPath(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function recordBreakerSuccess(home: string, runId: string, now = Date.now()): CircuitBreakerState {
  const prev = readBreakerState(home);
  const next: CircuitBreakerState = {
    ...prev,
    consecutiveFailures: 0,
    tripped: false,
    trippedAt: null,
    lastRunId: runId,
    lastStatus: "succeeded",
    lastError: null,
    lastSuccessAt: now,
  };
  writeBreakerState(home, next);
  return next;
}

export function recordBreakerFailure(home: string, runId: string, error: string, now = Date.now()): CircuitBreakerState {
  const prev = readBreakerState(home);
  const consecutiveFailures = prev.consecutiveFailures + 1;
  const tripped = consecutiveFailures >= prev.limit;
  const next: CircuitBreakerState = {
    ...prev,
    consecutiveFailures,
    tripped,
    trippedAt: tripped ? (prev.trippedAt ?? now) : null,
    lastRunId: runId,
    lastStatus: "failed",
    lastError: error.slice(0, 1000),
    lastFailureAt: now,
  };
  writeBreakerState(home, next);
  return next;
}

export function resetBreaker(home = midnaHome()): CircuitBreakerState {
  const prev = readBreakerState(home);
  const next: CircuitBreakerState = {
    ...prev,
    consecutiveFailures: 0,
    tripped: false,
    trippedAt: null,
    lastError: null,
  };
  writeBreakerState(home, next);
  return next;
}

function writeRunRecord(home: string, rec: SelfImproveRunRecord): void {
  const dir = runsDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${rec.id}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function listSelfImproveHistory(home = midnaHome(), limit = 20): SelfImproveRunRecord[] {
  const dir = runsDir(home);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .slice(0, limit);
  const out: SelfImproveRunRecord[] = [];
  for (const f of files) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as SelfImproveRunRecord);
    } catch {}
  }
  return out;
}

const PROVIDER_CLI: Record<CodingProvider, string> = {
  antigravity: "agy",
  claude: "claude",
  codex: "codex",
};

function isCodingProvider(p: string): p is CodingProvider {
  return p === "claude" || p === "codex" || p === "antigravity";
}

export interface HarnessSelection {
  provider: CodingProvider;
  cli: string;
  model?: string;
  account?: Account;
}

/**
 * Pick the coding agent CLI respecting midna's configured model, fallbacks,
 * Claude account, and active usage caps.
 */
export function selectCodingHarness(
  settings: Pick<Settings, "model" | "fallback" | "account" | "accountFallback">,
  opts: {
    explicitModel?: string;
    caps?: Record<string, number>;
    now?: number;
    which?: (bin: string) => string | null;
  } = {},
): HarnessSelection | { skip: string } {
  const now = opts.now ?? Date.now();
  const which = opts.which ?? ((b: string) => Bun.which(b));
  const activeCaps = Object.fromEntries(Object.entries(opts.caps ?? {}).filter(([, until]) => until > now));

  const tryCandidate = (ref: string): HarnessSelection | null => {
    const resolved = resolveModel(ref);
    if (!isCodingProvider(resolved.provider)) return null;
    const cli = which(PROVIDER_CLI[resolved.provider]);
    if (!cli) return null;
    if (resolved.provider === "claude") {
      const account = usableAccount(settings.account, activeCaps, settings.accountFallback);
      if (!account) return null;
      return { provider: "claude", cli, ...(resolved.model ? { model: resolved.model } : {}), account };
    }
    if (activeCaps[resolved.provider]) return null;
    return { provider: resolved.provider, cli, ...(resolved.model ? { model: resolved.model } : {}) };
  };

  if (opts.explicitModel) {
    const picked = tryCandidate(opts.explicitModel);
    if (picked) return picked;
    return { skip: `requested model "${opts.explicitModel}" is unavailable, unsupported, or currently capped` };
  }

  for (const ref of [settings.model, ...settings.fallback]) {
    const picked = tryCandidate(ref);
    if (picked) return picked;
  }
  // If configured model is non-coding (e.g. hermes or opencode), fall back to installed coding CLIs.
  for (const fallbackRef of ["antigravity", "claude", "codex"]) {
    const picked = tryCandidate(fallbackRef);
    if (picked) return picked;
  }
  return { skip: "no uncapped coding agent CLI (agy, claude, or codex) is available right now" };
}

export function buildSelfImprovePrompt(opts: {
  mode: "friction" | "goal";
  goal?: string;
  items?: FrictionRecord[];
  repoDir: string;
}): string {
  const taskBlock =
    opts.mode === "goal"
      ? `## Goal\n${opts.goal}`
      : `## Filed Friction Item(s) to Fix\n${(opts.items ?? [])
          .map(
            (f) =>
              `- **Friction #${f.id}** (kind: ${f.fix_kind}, cause: ${f.cause}, recurred: ${f.recurred}×)\n` +
              `  - What happened: ${f.what}\n` +
              `  - Suggested fix: ${f.fix ?? "(investigate root cause and fix cleanly)"}`,
          )
          .join("\n")}`;

  return `You are running inside an isolated git worktree of midna to implement a contained, high-quality self-improvement fix.

${taskBlock}

## Requirements & Safety Rules
1. Inspect the relevant source files and tests before editing.
2. Make a minimal, clean, idiomatic fix that addresses the root cause. Respect package boundaries (\`bun run boundaries\`).
3. Add or update unit/integration tests covering the fix.
4. Run \`bun run check\` and ensure all checks (yagami-check, typecheck, boundaries, tests) pass.
5. **NEVER** run \`git push\`, never modify anything outside this worktree (do NOT touch \`~/.local/bin/midna\`, \`~/.local/share/midna/midna.db\`, or systemd units), and never echo secrets.
6. Leave your changes cleanly committed (or ready to commit) in this worktree, with no untracked temporary/junk files.
7. End your reply with a single concise line starting with \`SUMMARY:\` describing what you changed and which tests cover it.`;
}

function extractSummary(agentOut: string, fallback: string): string {
  const match = /^SUMMARY:\s*(.+)$/im.exec(agentOut);
  if (match?.[1]?.trim()) return match[1].trim().slice(0, 240);
  const lastLine = agentOut
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  return (lastLine ?? fallback).slice(0, 240);
}

function makeRunId(now: number): string {
  const d = new Date(now);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `si-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`;
}

export interface SelfImproveDeps {
  runCommand(cmd: string[], cwd: string): CommandResult;
  runAgent(opts: { harness: HarnessSelection; prompt: string; cwd: string; homeDir: string }): CommandResult;
  applyUpdate(opts: SelfUpdateApplyOptions): Promise<SelfUpdateResult>;
  which(bin: string): string | null;
  now(): number;
}

function defaultRunAgent(opts: { harness: HarnessSelection; prompt: string; cwd: string; homeDir: string }): CommandResult {
  const { harness, prompt, cwd, homeDir } = opts;
  const env: Record<string, string | undefined> = { ...process.env };
  const modelArgs = harness.model ? ["--model", harness.model] : [];
  let argv: string[];
  let stdinText: string | undefined;

  if (harness.provider === "antigravity") {
    argv = [harness.cli, "--output-format", "text", ...modelArgs, "--dangerously-skip-permissions", "-p", prompt];
  } else if (harness.provider === "codex") {
    argv = [
      harness.cli,
      "exec",
      ...modelArgs,
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "--ephemeral",
      "--color",
      "never",
    ];
    stdinText = prompt;
  } else {
    const cfgDir = claudeConfigDir(harness.account ?? "work", homeDir);
    if (cfgDir) env.CLAUDE_CONFIG_DIR = cfgDir;
    else delete env.CLAUDE_CONFIG_DIR;
    argv = [harness.cli, "-p", "--output-format", "text", ...modelArgs, "--dangerously-skip-permissions"];
    stdinText = prompt;
  }

  const r = Bun.spawnSync(argv, {
    cwd,
    env,
    stdin: stdinText !== undefined ? Buffer.from(stdinText) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 45 * 60_000,
  });
  const out = `${r.stdout.toString()}\n${r.stderr.toString()}`.trim();
  return { ok: r.exitCode === 0, code: r.exitCode ?? 1, out };
}

export interface SelfImproveOptions {
  home?: string;
  repoDir?: string;
  binaryPath?: string;
  goal?: string;
  frictionId?: number;
  maxItems?: number;
  model?: string;
  dryRun?: boolean;
  noDeploy?: boolean;
  force?: boolean;
  ignoreBreaker?: boolean;
  ignoreCaps?: boolean;
  /** Skip `bun install` in worktree (useful in unit tests with tiny synthetic git repos). */
  skipWorktreeInstall?: boolean;
  log?: (line: string) => void;
  deps?: Partial<SelfImproveDeps>;
}

export interface SelfImproveResult {
  ok: boolean;
  status: "succeeded" | "failed" | "skipped";
  run: SelfImproveRunRecord | null;
  breaker: CircuitBreakerState;
  error?: string;
  reason?: string;
}

export async function runSelfImprove(opts: SelfImproveOptions = {}): Promise<SelfImproveResult> {
  const home = opts.home ?? midnaHome();
  const repoDir = resolveRepoDir(opts.repoDir);
  const binaryPath = opts.binaryPath ?? defaultBinaryPath();
  const log = opts.log ?? (() => {});
  const deps: SelfImproveDeps = {
    runCommand: defaultRunCommand,
    runAgent: defaultRunAgent,
    applyUpdate: selfUpdateApply,
    which: (b) => Bun.which(b),
    now: () => Date.now(),
    ...opts.deps,
  };

  const lock = acquireLock(join(selfImproveDir(home), ".lock"), "self-improve");
  const startedAt = deps.now();
  const runId = makeRunId(startedAt);
  let wtPath: string | null = null;
  let targetItems: FrictionRecord[] = [];
  const branchName = `self-improve/${runId}`;

  try {
    // ── 1. Circuit breaker check ───────────────────────────────────────
    const breaker = readBreakerState(home);
    if (breaker.tripped && !opts.ignoreBreaker) {
      const reason = `circuit breaker tripped after ${breaker.consecutiveFailures} consecutive failure(s) (last: ${breaker.lastError ?? "unknown"}). Inspect logs and run \`midna self-improve reset-breaker\`.`;
      const rec: SelfImproveRunRecord = {
        id: runId,
        startedAt,
        endedAt: deps.now(),
        mode: opts.goal ? "goal" : "friction",
        ...(opts.goal ? { goal: opts.goal } : {}),
        status: "skipped",
        frictionIds: [],
        error: reason,
      };
      writeRunRecord(home, rec);
      return { ok: false, status: "skipped", run: rec, breaker, reason, error: reason };
    }

    // ── 2. Load DB settings, caps, and pick work ───────────────────────
    const dbFile = paths(home).db;
    const store = Store.open(dbFile);
    let settings: Settings;
    let caps: Record<string, number>;
    targetItems = [];
    const skippedFriction: Array<{ id: number; reason: string }> = [];
    try {
      settings = store.settings();
      caps = opts.ignoreCaps ? {} : (store.state<Record<string, number>>("brainCaps") ?? {});

      if (opts.goal) {
        const verdict = evaluateScope({ kind: "goal", what: opts.goal });
        if (!verdict.allowed) {
          const reason = `goal rejected by scope guard: ${verdict.reason}`;
          const rec: SelfImproveRunRecord = {
            id: runId,
            startedAt,
            endedAt: deps.now(),
            mode: "goal",
            goal: opts.goal,
            status: "skipped",
            frictionIds: [],
            error: reason,
          };
          writeRunRecord(home, rec);
          return { ok: false, status: "skipped", run: rec, breaker, reason, error: reason };
        }
      } else {
        const open = opts.frictionId !== undefined
          ? (() => {
              const f = store.friction.get(opts.frictionId!);
              if (!f) throw new Error(`no friction record #${opts.frictionId}`);
              if (f.status !== "filed") throw new Error(`friction #${opts.frictionId} has status "${f.status}", not "filed"`);
              return [f];
            })()
          : store.friction.work();
        const maxItems = Math.max(1, opts.maxItems ?? 1);
        for (const item of open) {
          const verdict = evaluateScope({ kind: item.fix_kind, what: item.what, fix: item.fix });
          if (!verdict.allowed) {
            skippedFriction.push({ id: item.id, reason: verdict.reason ?? "out of scope" });
            continue;
          }
          if (targetItems.length < maxItems) targetItems.push(item);
        }
        if (!targetItems.length) {
          const reason = open.length
            ? `all ${open.length} filed friction item(s) were skipped by scope guard`
            : "no open filed friction items";
          const rec: SelfImproveRunRecord = {
            id: runId,
            startedAt,
            endedAt: deps.now(),
            mode: "friction",
            status: "skipped",
            frictionIds: [],
            ...(skippedFriction.length ? { skippedFriction } : {}),
          };
          writeRunRecord(home, rec);
          return { ok: true, status: "skipped", run: rec, breaker, reason };
        }
      }
    } finally {
      store.close();
    }

    // ── 3. Select coding harness (respects caps) ───────────────────────
    const harnessChoice = selectCodingHarness(settings, {
      explicitModel: opts.model,
      caps,
      now: deps.now(),
      which: deps.which,
    });
    if ("skip" in harnessChoice) {
      const rec: SelfImproveRunRecord = {
        id: runId,
        startedAt,
        endedAt: deps.now(),
        mode: opts.goal ? "goal" : "friction",
        ...(opts.goal ? { goal: opts.goal } : {}),
        status: "skipped",
        frictionIds: targetItems.map((f) => f.id),
        ...(skippedFriction.length ? { skippedFriction } : {}),
        error: harnessChoice.skip,
      };
      writeRunRecord(home, rec);
      return { ok: true, status: "skipped", run: rec, breaker, reason: harnessChoice.skip };
    }

    if (opts.dryRun) {
      const rec: SelfImproveRunRecord = {
        id: runId,
        startedAt,
        endedAt: deps.now(),
        mode: opts.goal ? "goal" : "friction",
        ...(opts.goal ? { goal: opts.goal } : {}),
        status: "skipped",
        frictionIds: targetItems.map((f) => f.id),
        ...(skippedFriction.length ? { skippedFriction } : {}),
        harness: { provider: harnessChoice.provider, ...(harnessChoice.model ? { model: harnessChoice.model } : {}), ...(harnessChoice.account ? { account: harnessChoice.account } : {}) },
        summary: "dry-run: eligible work found",
      };
      return { ok: true, status: "skipped", run: rec, breaker, reason: "dry-run" };
    }

    // ── 4. Verify host repo is clean ───────────────────────────────────
    const dirty = deps.runCommand(["git", "status", "--porcelain"], repoDir);
    if (!dirty.ok) throw new Error(`git status failed in ${repoDir}: ${dirty.out}`);
    if (dirty.out.trim()) throw new Error(`host repo ${repoDir} is dirty — commit or clean before running self-improve`);
    const baseRev = deps.runCommand(["git", "rev-parse", "HEAD"], repoDir);
    if (!baseRev.ok) throw new Error(`git rev-parse HEAD failed in ${repoDir}: ${baseRev.out}`);
    const baseSha = baseRev.out.trim();

    // ── 5. Create isolated git worktree ────────────────────────────────
    const wtRoot = worktreesRoot(home);
    mkdirSync(wtRoot, { recursive: true, mode: 0o700 });
    // Ensure sibling ../yagami resolves from the worktree just like from repoDir.
    const hostYagami = join(dirname(repoDir), "yagami");
    const wtYagami = join(wtRoot, "yagami");
    if (existsSync(hostYagami) && !existsSync(wtYagami)) {
      try {
        symlinkSync(hostYagami, wtYagami, "dir");
      } catch {}
    }

    wtPath = join(wtRoot, runId);
    log(`creating isolated worktree ${wtPath} on branch ${branchName}…`);
    const addWt = deps.runCommand(["git", "worktree", "add", "-b", branchName, wtPath, "HEAD"], repoDir);
    if (!addWt.ok) throw new Error(`git worktree add failed: ${addWt.out}`);

    if (!opts.skipWorktreeInstall && existsSync(join(wtPath, "package.json"))) {
      log("linking workspace dependencies in worktree…");
      const inst = deps.runCommand(["bun", "install", "--frozen-lockfile"], wtPath);
      if (!inst.ok) {
        const inst2 = deps.runCommand(["bun", "install"], wtPath);
        if (!inst2.ok) throw new Error(`bun install in worktree failed: ${inst2.out.slice(-1000)}`);
      }
    }

    // ── 6. Run coding agent in worktree ────────────────────────────────
    const prompt = buildSelfImprovePrompt({
      mode: opts.goal ? "goal" : "friction",
      goal: opts.goal,
      items: targetItems,
      repoDir: wtPath,
    });
    log(`running coding agent (${harnessChoice.provider}${harnessChoice.model ? `:${harnessChoice.model}` : ""}) in worktree…`);
    const agentRes = deps.runAgent({ harness: harnessChoice, prompt, cwd: wtPath, homeDir: homedir() });
    if (!agentRes.ok) {
      throw new Error(`coding agent exited ${agentRes.code}: ${agentRes.out.slice(-1500)}`);
    }

    // Stage and commit any uncommitted edits left by the agent.
    const wtStatus = deps.runCommand(["git", "status", "--porcelain"], wtPath);
    if (wtStatus.ok && wtStatus.out.trim()) {
      const addRes = deps.runCommand(["git", "add", "-A"], wtPath);
      if (!addRes.ok) throw new Error(`git add failed in worktree: ${addRes.out}`);
      const msg = opts.goal
        ? `fix(self-improve): ${opts.goal.slice(0, 72)}`
        : `fix(self-improve): address friction ${targetItems.map((f) => `#${f.id}`).join(", ")}`;
      const commitRes = deps.runCommand(["git", "commit", "-m", msg], wtPath);
      if (!commitRes.ok) throw new Error(`git commit failed in worktree: ${commitRes.out}`);
    }

    // ── 7. Verify non-empty diff + full check + build in worktree ──────
    const diffStat = deps.runCommand(["git", "diff", "--stat", `${baseSha}..HEAD`], wtPath);
    if (!diffStat.ok || !diffStat.out.trim()) {
      throw new Error("coding agent produced an empty diff — nothing to merge");
    }

    log("verifying worktree: bun run check…");
    const checkRes = deps.runCommand(["bun", "run", "check"], wtPath);
    if (!checkRes.ok) {
      throw new Error(`worktree bun run check failed (exit ${checkRes.code}): ${checkRes.out.slice(-1500)}`);
    }

    log("verifying worktree: bun run build…");
    const buildRes = deps.runCommand(["bun", "run", "build"], wtPath);
    if (!buildRes.ok) {
      throw new Error(`worktree bun run build failed (exit ${buildRes.code}): ${buildRes.out.slice(-1500)}`);
    }

    const patchRes = deps.runCommand(["git", "diff", `${baseSha}..HEAD`], wtPath);
    const patchText = patchRes.ok ? patchRes.out : "";

    // ── 8. Cleanly merge into host repo & remove worktree ──────────────
    log(`merging ${branchName} into ${repoDir}…`);
    let mergeRes = deps.runCommand(["git", "merge", "--ff-only", branchName], repoDir);
    if (!mergeRes.ok) {
      mergeRes = deps.runCommand(["git", "merge", "--no-edit", branchName], repoDir);
      if (!mergeRes.ok) {
        deps.runCommand(["git", "merge", "--abort"], repoDir);
        throw new Error(`clean merge into ${repoDir} failed: ${mergeRes.out}`);
      }
    }
    const mergedRev = deps.runCommand(["git", "rev-parse", "HEAD"], repoDir);
    const commitSha = mergedRev.ok ? mergedRev.out.trim() : "";

    // Clean up worktree before deploying.
    cleanupWorktree(deps, repoDir, wtPath, branchName);
    wtPath = null;

    // ── 9. Atomic self-update apply (backup + idle-wait + swap + healthcheck + auto-rollback)
    let updateResult: SelfUpdateResult | null = null;
    if (!opts.noDeploy) {
      log("deploying via atomic self-update apply…");
      updateResult = await deps.applyUpdate({
        home,
        repoDir,
        binaryPath,
        force: opts.force,
        reason: `self-improve ${runId}`,
        log,
      });
      if (!updateResult.ok) {
        // Save failed patch and restore host repo back to baseSha so repo matches the rolled-back live binary.
        if (patchText) {
          mkdirSync(runsDir(home), { recursive: true, mode: 0o700 });
          writeFileSync(join(runsDir(home), `${runId}.failed.patch`), patchText, { mode: 0o600 });
        }
        const curHead = deps.runCommand(["git", "rev-parse", "HEAD"], repoDir);
        if (curHead.ok && curHead.out.trim() === commitSha) {
          deps.runCommand(["git", "reset", "--hard", baseSha], repoDir);
        }
        throw new Error(`self-update ${updateResult.status}: ${updateResult.error ?? "deployment failed"}`);
      }
    }

    // ── 10. Mark addressed friction records done & reset circuit breaker ─
    const fallbackSummary = opts.goal
      ? opts.goal.slice(0, 120)
      : `addressed friction ${targetItems.map((f) => `#${f.id}`).join(", ")}`;
    const summary = extractSummary(agentRes.out, fallbackSummary);
    if (targetItems.length) {
      const doneStore = Store.open(dbFile);
      try {
        const appliedNote = `self-improve ${runId} (${commitSha.slice(0, 12)}): ${summary}`;
        for (const item of targetItems) {
          doneStore.friction.resolve(item.id, { status: "done", applied: appliedNote });
        }
      } finally {
        doneStore.close();
      }
    }

    const nextBreaker = recordBreakerSuccess(home, runId, deps.now());
    const rec: SelfImproveRunRecord = {
      id: runId,
      startedAt,
      endedAt: deps.now(),
      mode: opts.goal ? "goal" : "friction",
      ...(opts.goal ? { goal: opts.goal } : {}),
      status: "succeeded",
      frictionIds: targetItems.map((f) => f.id),
      ...(skippedFriction.length ? { skippedFriction } : {}),
      harness: { provider: harnessChoice.provider, ...(harnessChoice.model ? { model: harnessChoice.model } : {}), ...(harnessChoice.account ? { account: harnessChoice.account } : {}) },
      baseSha,
      commitSha,
      summary,
      updateId: updateResult?.manifest?.id ?? null,
      updateStatus: updateResult?.status ?? null,
    };
    writeRunRecord(home, rec);
    log(`self-improve succeeded (${commitSha.slice(0, 12)}): ${summary}`);
    return { ok: true, status: "succeeded", run: rec, breaker: nextBreaker };
  } catch (err) {
    const message = (err as Error).message;
    const nextBreaker = recordBreakerFailure(home, runId, message, deps.now());
    const rec: SelfImproveRunRecord = {
      id: runId,
      startedAt,
      endedAt: deps.now(),
      mode: opts.goal ? "goal" : "friction",
      ...(opts.goal ? { goal: opts.goal } : {}),
      status: "failed",
      frictionIds: targetItems.map((f) => f.id),
      error: message,
    };
    writeRunRecord(home, rec);
    log(`self-improve failed: ${message}`);
    return { ok: false, status: "failed", run: rec, breaker: nextBreaker, error: message };
  } finally {
    if (wtPath) cleanupWorktree(deps, repoDir, wtPath, branchName);
    lock.release();
  }
}

function cleanupWorktree(deps: SelfImproveDeps, repoDir: string, wtPath: string, branchName: string): void {
  try {
    deps.runCommand(["git", "worktree", "remove", "--force", wtPath], repoDir);
  } catch {}
  try {
    if (existsSync(wtPath)) rmSync(wtPath, { recursive: true, force: true });
  } catch {}
  try {
    deps.runCommand(["git", "worktree", "prune"], repoDir);
  } catch {}
  try {
    deps.runCommand(["git", "branch", "-D", branchName], repoDir);
  } catch {}
}

export interface SelfImproveStatus {
  breaker: CircuitBreakerState;
  openFriction: Array<{ id: number; kind: string; cause: string; recurred: number; what: string; eligible: boolean; skipReason?: string }>;
  recentRuns: SelfImproveRunRecord[];
}

export function getSelfImproveStatus(home = midnaHome()): SelfImproveStatus {
  const breaker = readBreakerState(home);
  const recentRuns = listSelfImproveHistory(home, 10);
  let openFriction: SelfImproveStatus["openFriction"] = [];
  const dbFile = paths(home).db;
  if (existsSync(dbFile)) {
    const store = Store.open(dbFile);
    try {
      openFriction = store.friction.work().map((f) => {
        const v = evaluateScope({ kind: f.fix_kind, what: f.what, fix: f.fix });
        return {
          id: f.id,
          kind: f.fix_kind,
          cause: f.cause,
          recurred: f.recurred,
          what: f.what,
          eligible: v.allowed,
          ...(v.reason ? { skipReason: v.reason } : {}),
        };
      });
    } finally {
      store.close();
    }
  }
  return { breaker, openFriction, recentRuns };
}
