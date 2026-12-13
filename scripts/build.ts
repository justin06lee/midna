/**
 * Single-file `midna` binaries — no runtime to install on the host.
 *
 *   bun run build          # this machine
 *   bun run build:all      # Linux and macOS, x64 and arm64, into dist/
 */
import { yagamiProblems } from "./yagami-check.ts";

// A stale ../yagami builds a midna whose brain fails at its first turn: stop here, before `make update` installs it.
const stale = await yagamiProblems();
if (stale.length) {
  console.error(`not building: yagami is too old for this midna:\n${stale.map((p) => `  - ${p}`).join("\n")}`);
  console.error("Update it, then reinstall: cd ../yagami && git pull --ff-only && bun install && bun run build; cd - && bun install --force");
  process.exit(1);
}
const gitSha = (() => {
  const r = Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"], { stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : "dev";
})();
const buildTime = new Date().toISOString();

const all = process.argv.includes("--all");
const targets = all ? ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"] : [null];
for (const target of targets) {
  const out = target ? `dist/midna-${target}` : "dist/midna";
  const r = Bun.spawnSync(
    [
      "bun",
      "build",
      "clients/cli/src/main.ts",
      "--compile",
      "--minify",
      "--define",
      `__MIDNA_GIT_SHA__=${JSON.stringify(gitSha)}`,
      "--define",
      `__MIDNA_BUILD_TIME__=${JSON.stringify(buildTime)}`,
      ...(target ? [`--target=bun-${target}`] : []),
      "--outfile",
      out,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
  console.log(`built ${out} (${gitSha})`);
}
