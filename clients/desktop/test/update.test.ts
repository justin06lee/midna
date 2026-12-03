import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateView } from "../src/host.ts";
import { updateLine } from "../src/update.ts";
import { RELEASE_REQUIREMENT } from "../scripts/release.ts";

const view = (over: Partial<UpdateView>): UpdateView => ({ current: "0.13.15", supported: true, why: null, auto: true, phase: "idle", version: null, error: null, checked_at: null, ...over });

describe("what Settings says about updates", () => {
  const now = new Date(2026, 11, 3, 18, 0).getTime();

  test("a build that doesn't update itself says why", () => {
    expect(updateLine(view({ supported: false, why: "A development build doesn't update itself." }))).toBe("A development build doesn't update itself.");
  });

  test("each step of an update has its own line", () => {
    expect(updateLine(view({}))).toBe("Checks for a newer version as it opens and every few hours.");
    expect(updateLine(view({ auto: false }))).toBe("Not checked yet.");
    expect(updateLine(view({ phase: "checking" }))).toBe("Checking for a newer version…");
    expect(updateLine(view({ phase: "downloading", version: "0.13.16" }))).toBe("Downloading 0.13.16…");
    expect(updateLine(view({ phase: "ready", version: "0.13.16" }))).toBe("0.13.16 is ready. midna restarts into it by itself when this Mac is quiet.");
    expect(updateLine(view({ phase: "ready", version: "0.13.16", auto: false }))).toBe("0.13.16 is ready. Restart to use it.");
  });

  test("a failure says what failed, and that nothing changed", () => {
    expect(updateLine(view({ phase: "failed", error: "the download doesn't match the release's checksum, so it wasn't installed" }))).toBe(
      "Couldn't update: the download doesn't match the release's checksum, so it wasn't installed. This version keeps running.",
    );
  });

  test("up to date says when it last looked", () => {
    const line = updateLine(view({ checked_at: new Date(2026, 11, 3, 14, 5).getTime() }), now);
    expect(line.startsWith("Up to date, checked ")).toBe(true);
    expect(line).toContain("05");
    expect(updateLine(view({ checked_at: new Date(2026, 11, 1, 14, 5).getTime() }), now)).toContain("Dec 1");
  });
});

describe("the release script and the app", () => {
  test("hold a release to the same signature: midna's Developer ID, notarized", () => {
    const rust = readFileSync(join(import.meta.dir, "../src-tauri/src/update.rs"), "utf8");
    const inApp = /pub const RELEASE_REQUIREMENT: &str = r#"(.+)"#;/.exec(rust)?.[1];
    expect(inApp).toBe(RELEASE_REQUIREMENT);
    expect(RELEASE_REQUIREMENT.endsWith(" and notarized")).toBe(true);
  });
});
