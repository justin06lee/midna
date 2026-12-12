/**
 * midna takes yagami from the sibling checkout (`file:../../../yagami`), and
 * `bun install` copies that checkout as it is, built. A `file:` dependency
 * can't carry a version range, so a stale checkout used to build a midna
 * whose brain failed at its first turn ("yagami.turn is not a function",
 * 0.13.26 on the Jetson). This fails the build instead, before `make update`
 * installs anything, so the running binary stays as it was.
 *
 *   bun scripts/yagami-check.ts      # run by `bun run build` and `bun run check`
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** The oldest yagami midna builds against, and what it needs from it. Raise it with what midna starts using. */
export const YAGAMI_MIN = "0.18.0";

export function older(version: string, min: string): boolean {
  const a = version.split(/[.+-]/).map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < b.length; i++) {
    const x = Number.isFinite(a[i]) ? a[i]! : 0;
    if (x !== b[i]) return x < b[i]!;
  }
  return false;
}

/** What is wrong with the yagami linked into packages/agent, or nothing. */
export async function yagamiProblems(root = join(import.meta.dir, "..")): Promise<string[]> {
  const agent = join(root, "packages/agent");
  let entry: string;
  try {
    entry = Bun.resolveSync("@justin06lee/yagami", agent);
  } catch {
    return ["@justin06lee/yagami isn't installed for packages/agent: build ../yagami (bun install && bun run build), then bun install here"];
  }
  // The package's folder: the entry is <pkg>/dist/…; walk up to its package.json.
  let dir = dirname(realpathSync(entry));
  let pkg: { name?: string; version?: string } = {};
  for (let i = 0; i < 4; i++, dir = dirname(dir)) {
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg.name === "@justin06lee/yagami") break;
    } catch {}
  }
  const problems: string[] = [];
  if (!pkg.version) problems.push(`can't read the linked yagami's version (from ${entry})`);
  else if (older(pkg.version, YAGAMI_MIN)) problems.push(`yagami ${pkg.version} is linked; midna needs ${YAGAMI_MIN} or later`);
  const y = (await import(entry)) as { Yagami?: { prototype?: Record<string, unknown> }; PROVIDER_PRESETS?: Array<{ id: string; agentOnly?: boolean }> };
  if (typeof y.Yagami?.prototype?.turn !== "function") problems.push("the linked yagami has no Yagami.turn() (the brain check and agent-only providers need it)");
  const antigravity = y.PROVIDER_PRESETS?.find((p) => p.id === "antigravity");
  if (!antigravity) problems.push("the linked yagami has no antigravity preset (Gemini through Google Antigravity)");
  else if (!antigravity.agentOnly) problems.push("the linked yagami serves Antigravity as a model API, which its terms forbid");
  return problems;
}

if (import.meta.main) {
  const problems = await yagamiProblems();
  if (problems.length) {
    console.error(`yagami is too old for this midna:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    console.error("Update it, then reinstall: cd ../yagami && git pull --ff-only && bun install && bun run build; cd - && bun install --force");
    process.exit(1);
  }
  console.log(`yagami ok (${YAGAMI_MIN} or later, with turn() and Antigravity)`);
}
