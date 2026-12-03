/**
 * Publish the Mac app as a release the installed apps update themselves
 * from (docs/desktop-updates.md): `midna.app.zip` and the manifest
 * `latest.json` (the version, and the zip's SHA-256), on GitHub as release
 * v<version> of justin06lee/midna.
 *
 *   bun scripts/release.ts            publish what `bun run app:universal` built
 *   bun scripts/release.ts --build    build it first (sign, notarize, staple)
 *   bun scripts/release.ts --dry-run  make and check the files, publish nothing
 *
 * It refuses anything the apps would refuse, before they ever see it: the
 * app must be the version in package.json, hold both architectures, and be
 * signed with midna's Developer ID and notarized (the same requirement the
 * app checks a download against: src-tauri/src/update.rs). The zip is
 * unpacked again and checked, since it is the zip that ships. And the
 * version's tag must be on this commit and on GitHub, so a release is
 * always the code its tag names. A version already released is never
 * replaced: apps may have it.
 */
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const REPO = "justin06lee/midna";
export const ASSET = "midna.app.zip";
export const MANIFEST = "latest.json";
/** What a release must be: midna, signed with the team's Developer ID, and notarized. The app holds the same words. */
export const RELEASE_REQUIREMENT =
  'identifier "sh.midna.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "65UN46K6FA" and notarized';

/** The manifest an app reads: which version is the latest, and what its zip must hash to. */
export function manifest(version: string, sha256: string, size: number, now = new Date()): string {
  return `${JSON.stringify({ version, sha256, size, published: now.toISOString() }, null, 2)}\n`;
}

const here = join(import.meta.dir, "..");
const fail = (why: string): never => {
  console.error(`\n✗ ${why}\n`);
  process.exit(1);
};
const sh = (argv: string[], cwd = here) => {
  const r = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, out: (r.stdout.toString() + r.stderr.toString()).trim() };
};

function sha256(file: string): Promise<string> {
  return new Promise((done, bad) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", (d) => hash.update(d)).on("end", () => done(hash.digest("hex"))).on("error", bad);
  });
}

/** The app is midna's release build: this version, both architectures, Developer ID, notarized. */
function check(app: string, version: string): void {
  const plist = (key: string) => sh(["/usr/bin/plutil", "-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")]).out;
  if (plist("CFBundleShortVersionString") !== version) fail(`${app} is ${plist("CFBundleShortVersionString") || "no version"}, not ${version}: build it again (bun run app:universal)`);
  const macos = join(app, "Contents", "MacOS");
  for (const f of readdirSync(macos)) {
    const archs = sh(["lipo", "-archs", join(macos, f)]).out.split(" ");
    if (!archs.includes("arm64") || !archs.includes("x86_64")) fail(`${f} in the app is ${archs.join(" ") || "not Mach-O"}: a release holds arm64 and x86_64 (bun run app:universal)`);
  }
  const signed = sh(["/usr/bin/codesign", "--verify", "--deep", "--strict", `-R=${RELEASE_REQUIREMENT}`, app]);
  if (!signed.ok) fail(`${app} isn't signed with midna's Developer ID and notarized, so no app would install it:\n${signed.out}`);
}

async function main(): Promise<void> {
  if (process.platform !== "darwin") fail("the Mac app is released from a Mac");
  const dry = process.argv.includes("--dry-run");
  const version = (JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as { version: string }).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`"${version}" isn't a release version`);
  const tag = `v${version}`;

  // The tag names the code: on this commit, and on GitHub.
  const head = sh(["git", "rev-parse", "HEAD"]).out;
  const tagged = sh(["git", "rev-parse", "-q", "--verify", `${tag}^{commit}`]);
  if (!dry) {
    if (!tagged.ok) fail(`there is no tag ${tag}: cut the release first (bump the version, commit, git tag -a ${tag})`);
    if (tagged.out !== head) fail(`${tag} is another commit than the one checked out: the app would not be the code its tag names`);
    if (sh(["git", "status", "--porcelain", "--", ".", ":!.ruri"], join(here, "..", "..")).out) fail("there are uncommitted changes: a release is built from a commit");
    if (!sh(["git", "ls-remote", "--exit-code", "--tags", "origin", tag]).ok) fail(`${tag} isn't on GitHub yet: git push origin ${tag}`);
    if (sh(["gh", "release", "view", tag, "--repo", REPO]).ok) fail(`${tag} is already released, and apps may hold it: release a new version instead`);
  }

  if (process.argv.includes("--build")) {
    const built = Bun.spawnSync(["bun", "scripts/app.ts", "--universal", "--no-install"], { cwd: here, stdout: "inherit", stderr: "inherit" });
    if (built.exitCode !== 0) process.exit(built.exitCode ?? 1);
  }
  const app = join(here, "src-tauri", "target", "universal-apple-darwin", "release", "bundle", "macos", "midna.app");
  if (!existsSync(app)) fail(`there is no ${app}: bun run app:universal, or pass --build`);
  console.log(`[1/4] checking midna.app is the ${version} release build`);
  check(app, version);

  console.log("[2/4] zipping it, and checking what the zip unpacks to");
  const out = join(here, "src-tauri", "target", "release-assets", tag);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const zip = join(out, ASSET);
  if (!sh(["/usr/bin/ditto", "-c", "-k", "--keepParent", app, zip]).ok) fail("couldn't zip the app");
  const again = mkdtempSync(join(tmpdir(), "midna-release-"));
  try {
    const unzipped = sh(["/usr/bin/ditto", "-x", "-k", zip, again]);
    if (!unzipped.ok) fail(`the zip doesn't unpack: ${unzipped.out}`);
    check(join(again, "midna.app"), version);
  } finally {
    rmSync(again, { recursive: true, force: true });
  }

  console.log("[3/4] writing the manifest");
  const sum = await sha256(zip);
  const size = statSync(zip).size;
  writeFileSync(join(out, MANIFEST), manifest(version, sum, size));
  console.log(`      ${ASSET}  ${(size / 1e6).toFixed(1)} MB  sha256 ${sum}`);

  if (dry) return void console.log(`[4/4] dry run: nothing published. The files are in ${out}`);

  console.log(`[4/4] publishing ${tag} on github.com/${REPO}`);
  const notes = `The Mac app, for Apple silicon and Intel. Installed apps update themselves to it.\n\nTo install it by hand: \`curl -fsSL https://raw.githubusercontent.com/${REPO}/master/clients/desktop/scripts/install-release.sh | sh\``;
  const published = Bun.spawnSync(["gh", "release", "create", tag, zip, join(out, MANIFEST), "--repo", REPO, "--verify-tag", "--title", `midna ${version}`, "--notes", notes], { cwd: here, stdout: "inherit", stderr: "inherit" });
  if (published.exitCode !== 0) fail("gh couldn't publish the release; nothing is half out unless it says so above (gh release view)");

  // What the apps will now read.
  const live = await fetch(`https://github.com/${REPO}/releases/latest/download/${MANIFEST}`).then((r) => (r.ok ? (r.json() as Promise<{ version: string; sha256: string }>) : null), () => null);
  if (live?.version !== version || live.sha256 !== sum) fail(`published, but the latest release's manifest reads ${JSON.stringify(live)}: check github.com/${REPO}/releases`);
  console.log(`released midna ${version}: installed apps pick it up within six hours`);
}

if (import.meta.main) await main();
