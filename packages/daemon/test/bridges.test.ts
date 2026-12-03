import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Brain } from "@midna/agent";
import { MidnaClient } from "@midna/protocol";
import { loadConfig } from "../src/config.ts";
import { startDaemon, type RunningDaemon } from "../src/index.ts";

/**
 * A config.json from before the Telegram bridge was removed still names it:
 * it loads, that entry is left out (and never launched), and every other
 * bridge runs as before.
 */

async function until<T>(what: string, fn: () => T | undefined | null | false, ms = 5_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
    const v = fn();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

const touch = (file: string) => ["sh", "-c", `touch '${file}'; sleep 30`];

describe("a config that still has bridges.telegram", () => {
  const port = 17000 + Math.floor(Math.random() * 20000);
  const brain: Brain = async () => ({ text: "ok", sessionId: "s", sessionCostUsd: 0 });
  let home: string;
  let daemon: RunningDaemon;
  let warned: string[];
  let restore: () => void;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "midna-bridges-"));
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        bridges: {
          telegram: { command: touch(join(home, "telegram-ran")), enabled: true, mode: "alerts" },
          other: { command: touch(join(home, "other-ran")), enabled: true },
        },
      }),
    );
    warned = [];
    const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => void warned.push(a.join(" ")));
    restore = () => spy.mockRestore();
    daemon = await startDaemon({ home, port, brain, introDelayMs: -1 });
  });

  afterAll(async () => {
    restore();
    await daemon.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test("loads without the telegram entry, keeping the others, and says so once", () => {
    const config = loadConfig(home);
    expect(Object.keys(config.bridges)).toEqual(["other"]);
    expect(loadConfig(home).bridges.other?.enabled).toBe(true);
    expect(warned.filter((l) => l.includes("bridges.telegram is ignored"))).toHaveLength(1);
  });

  test("other bridges still run; telegram's command never does", async () => {
    await until("the other bridge to start", () => existsSync(join(home, "other-ran")));
    await Bun.sleep(200);
    expect(existsSync(join(home, "telegram-ran"))).toBe(false);
  });

  test("the bridges list doesn't show it", async () => {
    const host = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
    expect(await host.bridges()).toEqual([{ name: "other", enabled: true }]);
  });
});
