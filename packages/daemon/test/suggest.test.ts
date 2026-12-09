import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@midna/core";
import type { Brain, BrainRun } from "@midna/agent";
import { startDaemon, type RunningDaemon } from "../src/index.ts";

/**
 * An occasion from where the user is (an errand saved on a place he is
 * near) wakes midna: the daemon's tick sets a follow-up due now. Before
 * 0.13.24 it set one with no time, which threw out of the tick and took
 * the daemon down, a minute after every start while the occasion held.
 */

const home = mkdtempSync(join(tmpdir(), "midna-suggest-"));
let daemon: RunningDaemon | null = null;
afterAll(async () => {
  await daemon?.stop();
  rmSync(home, { recursive: true, force: true });
});

test("an errand nearby wakes midna, and the daemon keeps running", async () => {
  // The user is next to a place with an errand on it before midna starts: its first tick finds the occasion.
  const s = Store.open(join(home, "midna.db"));
  s.updateSettings({ timezone: "Asia/Seoul", quietHours: null });
  const { device } = s.devices.create("iPhone", "mobile");
  const here = { lat: 36.42585, lon: 127.39215 };
  s.location.savePlace({ name: "Daiso", lat: here.lat + 0.0005, lon: here.lon, watched: false, remind: "buy an HDMI cable" });
  s.location.report(device.id, [{ ...here, at: Date.now() - 60_000, source: "precise", accuracy: 20 }]);
  expect(s.suggestions.candidates(Date.now())).toHaveLength(1);
  s.close();

  const runs: BrainRun[] = [];
  const brain: Brain = async (run) => {
    runs.push(run);
    return { text: "ok", sessionId: `s-${runs.length}`, sessionCostUsd: 0 };
  };
  daemon = await startDaemon({ home, port: 17000 + Math.floor(Math.random() * 20000), brain, tickMs: 50, introDelayMs: -1 });
  for (const end = Date.now() + 5_000; Date.now() < end && !runs.some((r) => r.prompt.includes("HDMI")); ) await Bun.sleep(20);
  expect(runs.some((r) => r.prompt.includes("buy an HDMI cable"))).toBe(true);
  expect(daemon.store.db.query("SELECT created_by FROM wakeups WHERE created_by = 'location'").all()).toHaveLength(1);
  expect((await fetch(`${daemon.url}/healthz`)).ok).toBe(true);
});
