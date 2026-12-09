import { describe, expect, test } from "bun:test";
import { REPEAT_FAILS, Store } from "../src/index.ts";

/**
 * A recurring job that keeps failing (friction #8: the hourly caveira
 * watcher timed out 13 times in a row and nobody was told): after
 * REPEAT_FAILS failures in a row its wakeup is stopped, with one note.
 */

const TZ = "Asia/Seoul";
const NOW = Date.UTC(2026, 11, 9, 3);
const HOUR = 3_600_000;

function setup() {
  const s = Store.open(":memory:");
  s.updateSettings({ timezone: TZ });
  const hourly = s.schedule.add({ reason: "Run the caveira watcher as a job", cron: "0 * * * *", tz: TZ }, NOW - 10 * HOUR);
  const once = s.schedule.add({ dueAt: NOW, reason: "Render the deck once", tz: TZ }, NOW - 10 * HOUR);
  let n = 0;
  /** One firing of a wakeup that starts a job, which then ends so. */
  const run = (wakeupId: number, status: "done" | "failed" | "timeout" | "stopped") => {
    const at = NOW + n++ * HOUR;
    const ep = s.log.startEpisode({ kind: "wakeup", wakeupId, model: "claude:opus" }, at);
    const job = s.jobs.add({ label: "caveira watcher", command: "watch", cwd: "/tmp", dir: "/tmp/j", logPath: `/tmp/j/${n}.log`, timeoutMs: 10 * 60_000, episodeId: ep }, at);
    s.jobs.end(job.id, { status, ...(status === "failed" ? { exitCode: 1 } : {}), tz: TZ }, at + 10 * 60_000);
    return { job: job.id, paused: s.pauseFailingRepeat(job.id, at + 10 * 60_000) };
  };
  const notes = () => s.db.query("SELECT text FROM messages WHERE role = 'midna' AND client = 'system'").all() as Array<{ text: string }>;
  return { s, hourly, once, run, notes };
}

describe("a recurring job that keeps failing", () => {
  test(`is stopped after ${REPEAT_FAILS} failures in a row, with one note`, () => {
    const { s, hourly, run, notes } = setup();
    expect(run(hourly.id, "done").paused).toBeNull();
    const a = run(hourly.id, "timeout");
    // Stopped by hand: neither a failure nor a success.
    run(hourly.id, "stopped");
    const b = run(hourly.id, "failed");
    expect(b.paused).toBeNull();
    expect(s.schedule.get(hourly.id)!.status).toBe("pending");
    const c = run(hourly.id, "timeout");
    expect(c.paused!.id).toBe(hourly.id);
    expect(s.schedule.get(hourly.id)!.status).toBe("cancelled");
    expect(notes()).toHaveLength(1);
    expect(notes()[0]!.text).toBe(
      `I've paused "Run the caveira watcher as a job" (wakeup #${hourly.id}, 0 * * * *): its job failed 3 times in a row (jobs #${a.job}, #${b.job}, #${c.job}), the last one timed out. Log: /tmp/j/5.log. It stays off until it's fixed and started again.`,
    );
    // A job from a turn already under way fails too: no second note.
    expect(run(hourly.id, "failed").paused).toBeNull();
    expect(notes()).toHaveLength(1);
  });

  test("a success in between starts the count again; a one-off wakeup's jobs are never paused", () => {
    const { s, hourly, once, run, notes } = setup();
    run(hourly.id, "failed");
    run(hourly.id, "failed");
    run(hourly.id, "done");
    run(hourly.id, "failed");
    expect(run(hourly.id, "timeout").paused).toBeNull();
    expect(s.schedule.get(hourly.id)!.status).toBe("pending");
    for (let i = 0; i < 4; i++) expect(run(once.id, "failed").paused).toBeNull();
    expect(notes()).toHaveLength(0);
  });
});
