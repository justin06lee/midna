import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { older, yagamiProblems } from "../scripts/yagami-check.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

/** A checkout whose packages/agent links a stand-in yagami. */
function linked(version: string, code: string): string {
  const root = mkdtempSync(join(tmpdir(), "midna-yagami-"));
  roots.push(root);
  const pkg = join(root, "packages/agent/node_modules/@justin06lee/yagami");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@justin06lee/yagami", version, main: "dist/index.js" }));
  writeFileSync(join(pkg, "dist/index.js"), code);
  return root;
}

describe("the yagami a build links", () => {
  test("versions compare by number", () => {
    expect(older("0.17.9", "0.18.0")).toBe(true);
    expect(older("0.18.0", "0.18.0")).toBe(false);
    expect(older("0.18.1", "0.18.0")).toBe(false);
    expect(older("1.0.0", "0.18.0")).toBe(false);
    expect(older("0.9.0", "0.18.0")).toBe(true);
  });

  test("the yagami in this checkout passes", async () => {
    expect(await yagamiProblems()).toEqual([]);
  });

  test("a stale one fails the build: old version, no turn(), no Antigravity", async () => {
    const problems = await yagamiProblems(linked("0.16.0", "export class Yagami { messages = {} }\nexport const PROVIDER_PRESETS = [{ id: 'claude' }];\n"));
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("yagami 0.16.0 is linked; midna needs 0.18.0");
    expect(problems[1]).toContain("no Yagami.turn()");
    expect(problems[2]).toContain("no antigravity preset");
  });

  test("a current version that still lacks what midna uses fails too", async () => {
    const problems = await yagamiProblems(linked("0.18.0", "export class Yagami {}\nexport const PROVIDER_PRESETS = [{ id: 'antigravity' }];\n"));
    expect(problems).toEqual(["the linked yagami has no Yagami.turn() (the brain check and agent-only providers need it)", "the linked yagami serves Antigravity as a model API, which its terms forbid"]);
  });

  test("none linked says how to link it", async () => {
    const root = mkdtempSync(join(tmpdir(), "midna-yagami-none-"));
    roots.push(root);
    mkdirSync(join(root, "packages/agent"), { recursive: true });
    expect((await yagamiProblems(root))[0]).toContain("isn't installed");
  });
});
