import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKS_MAX, CHECK_REASON, Store, applyFriction, asksOf, deepPacket, failures, hardAsks, oneGo, oneGoLine, oneGoNews, parseAsks, parseFriction, priorAsk, reviewPacket, type Message } from "../src/index.ts";

/**
 * Every ask reviewed (docs/memory.md): the asks built from the messages,
 * work that failed with nobody saying so, the labels the triage gives, the
 * measure — the share done in one go — and when the morning brief hears of
 * it. The models are stood in for by the labels each test writes.
 */

const TZ = "Asia/Seoul";
const NOW = Date.UTC(2026, 11, 7, 17); // Dec 8 02:00 KST
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const fresh = () => {
  const s = Store.open(":memory:");
  s.updateSettings({ timezone: TZ });
  return s;
};
const talk = (s: Store) => {
  const say = (role: "user" | "midna", text: string, at: number, client = role === "user" ? "imsg" : "chat") => s.log.addMessage({ conversationId: "main", role, text, client, seen: true }, at);
  return say;
};

describe("asks", () => {
  test("a burst before midna answers is one ask; a reply that ends on a question, and a quick next message, are noticed", () => {
    const s = fresh();
    const say = talk(s);
    const t = NOW - 5 * HOUR;
    const m: Message[] = [
      say("midna", "Good morning — 3 things today.", t - 10 * MIN),
      say("user", "book the dentist", t),
      say("user", "for friday", t + 10_000),
      say("midna", "Which dentist — the one in Yuseong or Dunsan?", t + MIN),
      say("user", "yuseong, same as always", t + 3 * MIN),
      say("midna", "Booked Friday 10:00 at Yuseong.", t + 4 * MIN),
      say("user", "thanks", t + 2 * HOUR),
    ];
    const asks = asksOf(m);
    expect(asks.map((a) => [a.first, a.last, a.user.length, a.replies.length, a.askedBack])).toEqual([
      [m[1]!.id, m[3]!.id, 2, 1, true],
      [m[4]!.id, m[5]!.id, 1, 1, false],
      [m[6]!.id, m[6]!.id, 1, 0, false],
    ]);
    expect(asks[0]!.nextAfterMs).toBe(2 * MIN);
    expect(asks[2]!.nextAfterMs).toBeNull();
    const text = reviewPacket(s, m, [], NOW);
    expect(text).toContain("# Every ask since the last dream (3)");
    expect(text).toContain(`Before the first ask:\n[#${m[0]!.id}]`);
    expect(text).toContain(`## Ask #${m[1]!.id}\n`);
    expect(text).toContain("(noticed: midna's last word asks the user a question; the user wrote again 2 min later; 2 messages from the user before midna answered)");
    expect(text).toContain("(noticed: midna never replied)");
    expect(text).toContain("# Work that failed and nobody told the user (0)");
  });

  test("labels: well-formed only, one per ask, hard only for a miss; the hard ones go to the careful model, a few at most", () => {
    const labels = parseAsks([
      { ask: 10, label: "one_go", hard: true },
      { ask: 11, label: "redo", cause: "misread_question", what: "answered about Nova", hard: true },
      { ask: 11, label: "one_go" },
      { ask: 12, label: "maybe" },
      { ask: -1, label: "aside" },
      { ask: 13, label: "Clarified", cause: "needless_question" },
      "junk",
    ]);
    expect(labels).toEqual([
      { ask: 10, label: "one_go" },
      { ask: 11, label: "redo", cause: "misread_question", what: "answered about Nova", hard: true },
      { ask: 13, label: "clarified", cause: "needless_question" },
    ]);
    const s = fresh();
    const say = talk(s);
    const msgs = Array.from({ length: 12 }, (_, i) => say(i % 2 ? "midna" : "user", `m${i}`, NOW - HOUR + i * MIN));
    const asks = asksOf(msgs);
    const many = asks.map((a) => ({ ask: a.first, label: "redo" as const, hard: true }));
    expect(hardAsks(asks, many, 4).map((h) => h.ask.first)).toEqual(asks.slice(0, 4).map((a) => a.first));
    const deep = deepPacket(s, hardAsks(asks, [{ ask: asks[2]!.first, label: "redo", cause: "misread_question", what: "x", hard: true }]), [], NOW);
    expect(deep).toContain(`## Ask #${asks[2]!.first}: the triage says redo (misread_question): x`);
    expect(deep).toContain("Before:");
    expect(deep).toContain("After:");
    expect(deep).toContain("# midna's playbook now");
  });
});

describe("work that failed with nobody saying so", () => {
  test("a failed wakeup, a failed job, and a job that 'finished' signed out are found; one midna told the user about is not silent", () => {
    const s = fresh();
    const dir = mkdtempSync(join(tmpdir(), "midna-review-"));
    try {
      // A study round run as a job: exit 0, but its log says it never ran.
      const log1 = join(dir, "study.log");
      writeFileSync(log1, "starting study round\nError: Not logged in · Please run /login\n");
      const study = s.jobs.add({ label: "study round", command: "claude -p study", cwd: dir, dir, logPath: log1, timeoutMs: HOUR }, NOW - 6 * HOUR);
      s.db.query("UPDATE jobs SET status = 'done', exit_code = 0, ended_at = $at WHERE id = $id").run({ at: NOW - 5 * HOUR, id: study.id });
      // A clean job: not a failure.
      const log2 = join(dir, "ok.log");
      writeFileSync(log2, "all good\n");
      const ok = s.jobs.add({ label: "backup", command: "true", cwd: dir, dir, logPath: log2, timeoutMs: HOUR }, NOW - 6 * HOUR);
      s.db.query("UPDATE jobs SET status = 'done', exit_code = 0, ended_at = $at WHERE id = $id").run({ at: NOW - 5 * HOUR, id: ok.id });
      // A failed job midna told the user about.
      const told = s.jobs.add({ label: "deploy midna", command: "make update", cwd: dir, dir, logPath: join(dir, "gone.log"), timeoutMs: HOUR }, NOW - 4 * HOUR);
      s.db.query("UPDATE jobs SET status = 'failed', exit_code = 2, ended_at = $at WHERE id = $id").run({ at: NOW - 3 * HOUR, id: told.id });
      talk(s)("midna", "The deploy failed with exit code 2 — I'm looking at the log.", NOW - 3 * HOUR + 5 * MIN);
      // A one-off wakeup that failed.
      const w = s.schedule.add({ dueAt: NOW - 2 * HOUR, reason: "Send Justin the weekly numbers", tz: TZ }, NOW - DAY);
      s.db.query("UPDATE wakeups SET status = 'failed', fired_at = $at WHERE id = $id").run({ at: NOW - 2 * HOUR, id: w.id });
      const ep = s.log.startEpisode({ kind: "wakeup", wakeupId: w.id, model: "claude:opus" }, NOW - 2 * HOUR);
      s.log.endEpisode(ep, { error: "Not logged in" }, NOW - 2 * HOUR);
      // Before the window: not tonight's.
      const old = s.schedule.add({ dueAt: NOW - 3 * DAY, reason: "old", tz: TZ }, NOW - 4 * DAY);
      s.db.query("UPDATE wakeups SET status = 'failed', fired_at = $at WHERE id = $id").run({ at: NOW - 3 * DAY, id: old.id });

      const f = failures(s, NOW - DAY, NOW);
      expect(f.map((x) => [x.ref, x.told])).toEqual([
        [`job #${study.id}`, false],
        [`job #${told.id}`, true],
        [`wakeup #${w.id}`, false],
      ]);
      expect(f[0]!.error).toContain("finished, but its log says it didn't work: Error: Not logged in");
      expect(f[2]!.error).toBe("Not logged in");
      const text = reviewPacket(s, [], f, NOW);
      expect(text).toContain("# Work that failed and nobody told the user (2)");
      expect(text).toContain(`- job #${study.id}`);
      expect(text).not.toContain(`- job #${told.id}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fixes", () => {
  test("a check is a follow-up wakeup within the week, a few a night; a silent failure is friction with no message", () => {
    const s = fresh();
    const say = talk(s);
    const q = say("user", "did the study round run last night?", NOW - HOUR).id;
    const checks = Array.from({ length: CHECKS_MAX + 1 }, (_, i) => ({ messages: [q], what: `check ${i}`, cause: "not_proactive" as const, fix: { kind: "check" as const, content: `See the study round ${i} ran; if not, tell Justin why`, inHours: i === 0 ? 500 : 6 } }));
    const findings = parseFriction([
      ...checks,
      { failures: ["Job #7"], what: "the study round died signed out", cause: "silent_failure", fix: { kind: "feature", content: "Tell the user when a job's log shows it failed" } },
      { failures: ["job #8"], what: "not tonight's", cause: "silent_failure", fix: { kind: "none" } },
    ]);
    expect(findings[0]!.fix.inHours).toBe(500);
    expect(findings[CHECKS_MAX + 1]!.failures).toEqual(["job #7"]);
    const changes = applyFriction(s, findings, [q], null, NOW, { failures: ["job #7"] });
    const due = s.db.query("SELECT reason, due_at, created_by FROM wakeups WHERE reason LIKE $r ORDER BY id").all({ r: `${CHECK_REASON}%` }) as Array<{ reason: string; due_at: number; created_by: string }>;
    expect(due).toHaveLength(CHECKS_MAX);
    // At most a week ahead, whatever was asked.
    expect(due[0]).toMatchObject({ due_at: NOW + 7 * DAY, created_by: "dream" });
    expect(due[1]!.due_at).toBe(NOW + 6 * HOUR);
    expect(changes[CHECKS_MAX]!.applied).toContain(`tonight's cap of ${CHECKS_MAX} checks reached`);
    expect(changes[CHECKS_MAX + 1]).toMatchObject({ ok: true, applied: "filed for midna's developer" });
    expect(s.friction.get(changes[CHECKS_MAX + 1]!.id!)).toMatchObject({ message_ids: "[]", what: "the study round died signed out [job #7]", fix_kind: "feature", status: "filed" });
    expect(changes[CHECKS_MAX + 2]).toMatchObject({ ok: false, applied: "not about tonight's messages" });
    expect(s.friction.get(changes[0]!.id!)!.fix_kind).toBe("check");
  });
});

describe("the measure", () => {
  test("labels are kept once per ask and linked to their friction; the ask judged last is judged again; one go over 7 days", () => {
    const s = fresh();
    const say = talk(s);
    const a = say("user", "what's on today?", NOW - 3 * HOUR);
    const ar = say("midna", "Gym at 7, then the funding call.", NOW - 3 * HOUR + MIN);
    const b = say("user", "can caveira's traction help with Korean funding?", NOW - 2 * HOUR);
    const br = say("midna", "Nova is a good fit.", NOW - 2 * HOUR + MIN);
    const c = say("user", "thanks", NOW - HOUR);
    const asks = asksOf([a, ar, b, br, c]);
    const labels = parseAsks([
      { ask: a.id, label: "one_go" },
      { ask: b.id, label: "redo", cause: "misread_question" },
      { ask: c.id, label: "aside" },
    ]);
    const fr = s.friction.add({ dreamId: null, messages: [b.id, br.id], what: "answered about Nova", cause: "misread_question", fixKind: "playbook", fix: "x", applied: "playbook", status: "applied", recursOf: null }, NOW);
    const rec = s.asks.record(asks, labels, null, [{ id: fr.id, messages: [b.id, br.id] }]);
    expect(rec.map((r) => [r.label, r.friction_id])).toEqual([["one_go", null], ["redo", fr.id], ["aside", null]]);
    // An ask not in tonight's messages isn't recorded.
    expect(s.asks.record(asks, [{ ask: 424242, label: "one_go" }], null)).toEqual([]);
    expect(s.asks.count(NOW - 7 * DAY, NOW + 1)).toEqual({ asks: 2, oneGo: 1, missed: { redo: 1 } });

    // Next run: the ask judged last comes again with what followed, and its new label replaces the old.
    const prior = priorAsk(s, c.id)!;
    expect(prior.record.first_message).toBe(c.id);
    expect(prior.messages.map((m) => m.id)).toEqual([c.id]);
    const d = say("user", "and again: caveira's traction, not Nova", NOW - 30 * MIN);
    const asks2 = asksOf([...prior.messages, d]);
    expect(reviewPacket(s, [...prior.messages, d], [], NOW, prior.record)).toContain(`## Ask #${c.id} (judged last time: aside`);
    s.asks.record(asks2, [{ ask: c.id, label: "aside" }, { ask: d.id, label: "redo", cause: "misread_question" }], null);
    expect(s.asks.count(NOW - 7 * DAY, NOW + 1)).toEqual({ asks: 3, oneGo: 1, missed: { redo: 2 } });

    const o = oneGo(s, [{ ask: d.id, label: "redo" }], 1, NOW);
    expect(o).toMatchObject({ asks: 1, oneGo: 0, week: 1 / 3, weekBefore: null, weekAsks: 3, silent: 1 });
    expect(oneGoLine(o)).toBe("One go: 0 of 1 ask(s) done in one go (0%); 33% over the last 7 days (3 asks); 1 piece(s) of work failed with nobody telling the user.");
  });

  test("the morning brief hears of it only when it's worth saying", () => {
    const base = { asks: 8, oneGo: 7, week: 0.8, weekBefore: 0.78, weekAsks: 40, weekBeforeAsks: 38, silent: 0 };
    // Steady, a good night, nothing failed: nothing to say.
    expect(oneGoNews(base)).toBeNull();
    // A silent failure is always worth a line.
    expect(oneGoNews({ ...base, silent: 1 })).toBe("1 piece(s) of work failed overnight and nobody told the user");
    // The week moved ten points or more, on enough asks either side.
    expect(oneGoNews({ ...base, week: 0.9, weekBefore: 0.7 })).toBe("90% of the user's asks were done in one go this week, up from 70%");
    expect(oneGoNews({ ...base, week: 0.9, weekBefore: 0.7, weekBeforeAsks: 5 })).toBeNull();
    // A bad night on five asks or more.
    expect(oneGoNews({ ...base, asks: 6, oneGo: 3 })).toBe("only 3 of the user's 6 asks since the last dream were done in one go");
    expect(oneGoNews({ ...base, asks: 4, oneGo: 1 })).toBeNull();
  });
});

describe("the friction table, made again", () => {
  test("an old database keeps its friction, repeats and all, and takes a check", () => {
    const s = fresh();
    const one = s.friction.add({ dreamId: null, messages: [1], what: "a", cause: "other", fixKind: "memory", fix: "x", applied: "remembered", status: "applied", recursOf: null }, NOW);
    const two = s.friction.add({ dreamId: null, messages: [2], what: "b", cause: "other", fixKind: "check", fix: "y", applied: "check", status: "applied", recursOf: one.id }, NOW);
    expect(s.friction.get(two.id)).toMatchObject({ fix_kind: "check", recurs_of: one.id });
    expect((s.db.query("PRAGMA foreign_key_check").all() as unknown[]).length).toBe(0);
  });
});
