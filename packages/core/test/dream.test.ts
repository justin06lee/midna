import { describe, expect, test } from "bun:test";
import {
  DAY,
  Store,
  FRICTION_MAX,
  ageOf,
  applyDecisions,
  applyFriction,
  conversationSince,
  frictionHealth,
  frictionPacket,
  parseDream,
  parseFriction,
  archiveDuplicates,
  confidence,
  duplicates,
  measure,
  namesSource,
  notable,
  packet,
  parseDecisions,
  pickBatch,
  readsLikeStatus,
  renderReport,
} from "../src/index.ts";

/**
 * The nightly dream's deterministic half (docs/memory.md): provenance and
 * confidence, duplicates, tonight's batch, what the model reads, and the
 * guards its verdicts go through. The model itself is stood in for by the
 * decisions each test writes.
 */

const TZ = "Asia/Seoul";
const NOW = Date.UTC(2026, 11, 6, 17); // Dec 7 02:00 KST
const fresh = () => {
  const s = Store.open(":memory:");
  s.updateSettings({ timezone: TZ });
  return s;
};

describe("provenance", () => {
  test("a fact the user told is confirmed as it is remembered; recall says how old and how sure", () => {
    const s = fresh();
    const told = s.memory.remember({ content: "Allergic to penicillin", kind: "identity", importance: 9, evidence: "the user said so in chat", verifiedBy: "the user" }, NOW - 3 * DAY);
    const guessed = s.memory.remember({ content: "Probably prefers window seats on flights", kind: "preference", importance: 4, evidence: "inferred" }, NOW - 70 * DAY);
    expect(s.memory.get(told.id)).toMatchObject({ evidence: "the user said so in chat", verified_by: "the user", verified_at: NOW - 3 * DAY });
    expect(confidence(s.memory.get(told.id)!, NOW)).toBe("high");
    expect(confidence(s.memory.get(guessed.id)!, NOW)).toBe("low");
    // Young and unconfirmed is medium; pinned is the user's word.
    expect(confidence({ pinned: 0, verified_at: null, created_at: NOW - 2 * DAY }, NOW)).toBe("medium");
    expect(confidence({ pinned: 1, verified_at: null, created_at: NOW - 400 * DAY }, NOW)).toBe("high");
    expect(ageOf(NOW - 3 * DAY, NOW)).toBe("3 days ago");
    expect(ageOf(NOW - 21 * DAY, NOW)).toBe("3 weeks ago");
  });

  test("recall prefers the fresh, confirmed fact of two that match as well", () => {
    const s = fresh();
    const old = s.memory.remember({ content: "Runs on the Han river path in the morning", kind: "pattern", importance: 5 }, NOW - 80 * DAY);
    const checked = s.memory.remember({ content: "Runs on the Han river path in the evening", kind: "pattern", importance: 5, verifiedBy: "the user" }, NOW - 80 * DAY);
    s.memory.verify(checked.id, "the user", NOW - DAY);
    const hits = s.memory.recall("runs han river path", { now: NOW, reinforce: false });
    expect(hits.map((f) => f.id)).toEqual([checked.id, old.id]);
  });

  test("revise keeps the old fact as history, with the reason; verify answers a flag", () => {
    const s = fresh();
    const a = s.memory.remember({ content: "Lives in Seoul", kind: "identity", importance: 8, evidence: "the user said so" });
    const b = s.memory.revise(a.id, "Lives in San Francisco since November", NOW, { reason: "dream: moved, said Nov 30" });
    expect(s.memory.get(a.id)).toMatchObject({ superseded_by: b.id, archive_reason: "dream: moved, said Nov 30" });
    expect(s.memory.get(b.id)!.evidence).toBe("the user said so");
    s.memory.setFlag(b.id, "check the city");
    expect(s.memory.flagged().map((f) => f.id)).toEqual([b.id]);
    s.memory.verify(b.id, "the user, in chat", NOW);
    expect(s.memory.get(b.id)).toMatchObject({ flag: null, verified_by: "the user, in chat", reviewed_at: NOW });
  });

  test("an old database upgrades: the new columns are there and empty", () => {
    const s = fresh();
    const f = s.memory.remember({ content: "Name is Justin", kind: "identity", importance: 10 });
    expect(s.memory.get(f.id)).toMatchObject({ evidence: null, verified_at: null, verified_by: null, reviewed_at: null, flag: null });
    expect(s.dreams.latest()).toBeNull();
  });
});

describe("the dream: duplicates", () => {
  test("the same claim twice: the copy goes, pointing to the one kept; pins and different claims stay", () => {
    const s = fresh();
    const a = s.memory.remember({ content: "Prefers deep work before noon", kind: "preference", importance: 6 }, NOW - 10 * DAY);
    const b = s.memory.remember({ content: "prefers deep work before noon.", kind: "preference", importance: 6 }, NOW - 2 * DAY);
    const tea = s.memory.remember({ content: "Likes tea", kind: "preference", importance: 3 });
    const coffee = s.memory.remember({ content: "Likes coffee", kind: "preference", importance: 3 });
    const pin = s.memory.remember({ content: "Allergic to penicillin and amoxicillin", kind: "identity", importance: 9, pinned: true });
    const pin2 = s.memory.remember({ content: "Allergic to penicillin and amoxicillin", kind: "identity", importance: 9, pinned: true });
    expect(duplicates(s.memory.live()).map((d) => [d.keep.id, d.drop.id])).toEqual([[b.id, a.id]]);
    const changes = archiveDuplicates(s, NOW);
    expect(changes).toHaveLength(1);
    expect(s.memory.get(a.id)).toMatchObject({ archive_reason: `dream: duplicate of #${b.id}` });
    for (const f of [b, tea, coffee, pin, pin2]) expect(s.memory.get(f.id)!.archived_at).toBeNull();
  });

  test("a near-duplicate of a pinned fact is the one archived", () => {
    const s = fresh();
    const pinned = s.memory.remember({ content: "Wakes at 5:30 every weekday for the gym", kind: "pattern", importance: 5, pinned: true }, NOW - 30 * DAY);
    const copy = s.memory.remember({ content: "Wakes at 5:30 every weekday for gym", kind: "pattern", importance: 7 }, NOW - DAY);
    expect(duplicates(s.memory.live()).map((d) => [d.keep.id, d.drop.id])).toEqual([[pinned.id, copy.id]]);
  });
});

describe("the dream: tonight's batch", () => {
  test("facts tied to finished work come first, then status-like ones, then near ones in pairs, then the least looked at", () => {
    const s = fresh();
    const task = s.planning.saveTask({ title: "File the visa form" });
    s.planning.saveTask({ status: "done" }, task.id);
    const stale = s.memory.remember({ content: "Has to file the visa form", kind: "context", importance: 6, links: [{ entity: "task", id: task.id }] }, NOW - 9 * DAY);
    const status = s.memory.remember({ content: "Is going to Busan next weekend", kind: "context", importance: 4 }, NOW - 5 * DAY);
    const young = s.memory.remember({ content: "Is going to the dentist tomorrow", kind: "context", importance: 4 }, NOW - DAY);
    const x = s.memory.remember({ content: "Works at Caveira as founder and lead engineer", kind: "identity", importance: 8 }, NOW - 40 * DAY);
    const y = s.memory.remember({ content: "Works at Caveira as sole founder engineer", kind: "identity", importance: 8 }, NOW - 3 * DAY);
    const plain = s.memory.remember({ content: "Favourite colour is green", kind: "preference", importance: 3 }, NOW - 100 * DAY);
    const batch = pickBatch(s, NOW, 10);
    const why = new Map(batch.map((p) => [p.fact.id, p.why.join("; ")]));
    expect(batch[0]!.fact.id).toBe(stale.id);
    expect(why.get(stale.id)).toContain(`task #${task.id} is done`);
    expect(why.get(status.id)).toContain("reads like status");
    // Status-like, but only a day old: it comes in only as never looked at.
    expect(why.get(young.id)).toBe("never looked at");
    expect(why.get(x.id)).toContain(`close to #${y.id}`);
    expect(why.get(y.id)).toContain(`close to #${x.id}`);
    expect(why.get(plain.id)).toBe("never looked at");
  });

  test("capped; a fact looked at last night waits behind the rest", () => {
    const s = fresh();
    const topics = ["Drinks oat milk", "Sister lives in Busan", "Reads Dostoevsky", "Owns a grey cat", "Plays chess online", "Hates cilantro"];
    const ids = topics.map((t, i) => s.memory.remember({ content: t, kind: "world", importance: 5 }, NOW - (20 - i) * DAY).id);
    s.memory.reviewed([ids[0]!, ids[1]!], NOW - DAY);
    const batch = pickBatch(s, NOW, 3).map((p) => p.fact.id);
    expect(batch).toHaveLength(3);
    expect(batch).not.toContain(ids[0]);
    expect(batch).not.toContain(ids[1]);
  });

  test("readsLikeStatus", () => {
    for (const t of ["Still needs to send the invoice", "Flight on 2026-12-20", "Is going to move in March", "Meeting Dec 9", "Currently training for a marathon"]) expect(readsLikeStatus(t)).toBe(true);
    for (const t of ["Allergic to penicillin", "Prefers tea over coffee", "Brother is called Daniel"]) expect(readsLikeStatus(t)).toBe(false);
  });

  test("the packet carries provenance, links as they stand, messages since, and the records", () => {
    const s = fresh();
    const task = s.planning.saveTask({ title: "Renew passport" });
    s.planning.saveTask({ status: "done" }, task.id);
    s.planning.saveTask({ title: "Book dentist" });
    const f = s.memory.remember({ content: "Passport renewal is pending", kind: "context", importance: 6, evidence: "the user said so", links: [{ entity: "task", id: task.id }] }, NOW - 20 * DAY);
    s.log.addMessage({ conversationId: "main", role: "user", text: "got the new passport today finally", client: "imsg", seen: true });
    const text = packet(s, pickBatch(s, NOW + DAY), NOW + DAY);
    expect(text).toContain(`### #${f.id}: Passport renewal is pending`);
    expect(text).toContain("from: the user said so, never confirmed, confidence low");
    expect(text).toContain(`about task #${task.id} "Renew passport": done`);
    expect(text).toContain('by the user: "got the new passport today finally"');
    expect(text).toContain('"Book dentist": todo');
    expect(text).toMatch(/## Tasks closed in the last 30 days\n- task #\d+ "Renew passport": done/);
  });
});

describe("the dream: verdicts", () => {
  test("parsed from a fence or bare, with words around; junk is dropped; no array is null", () => {
    const text = 'Here is what I found.\n```json\n[{"id": 3, "action": "archive", "reason": "task #4 is done", "evidence": "task #4"}, {"id": "x", "action": "archive"}, {"id": 5, "action": "explode"}, {"id": 6, "action": "MERGE", "into": 2, "reason": "same"}]\n```';
    expect(parseDecisions(text)).toEqual([
      { id: 3, action: "archive", reason: "task #4 is done", evidence: "task #4" },
      { id: 6, action: "merge", into: 2, reason: "same" },
    ]);
    expect(parseDecisions('[{"id":1,"action":"keep","reason":""}]')).toEqual([{ id: 1, action: "keep", reason: "" }]);
    expect(parseDecisions("Nothing to change tonight.")).toBeNull();
    expect(parseDecisions("[not json")).toBeNull();
  });

  test("namesSource: a row, a message, the user — never another memory", () => {
    expect(namesSource("task #12 is done")).toBe(true);
    expect(namesSource("the user said on Dec 3 they moved")).toBe(true);
    expect(namesSource("calendar event #40")).toBe(true);
    expect(namesSource("fact #31")).toBe(false);
    expect(namesSource("seems right")).toBe(false);
    expect(namesSource(undefined)).toBe(false);
  });

  const setup = () => {
    const s = fresh();
    const task = s.planning.saveTask({ title: "Ship the memory dream" });
    const m = (content: string, o: { importance?: number; pinned?: boolean; links?: Array<{ entity: "task"; id: number }> } = {}) =>
      // Context is never pinned: a pinned one here is an identity fact.
      s.memory.remember({ content, kind: o.pinned ? "identity" : "context", importance: o.importance ?? 5, pinned: o.pinned, links: o.links }, NOW - 20 * DAY);
    return { s, task, m };
  };

  test("archive, revise, merge and verify, each kept as history with its reason", () => {
    const { s, task, m } = setup();
    const done = m("Still has to ship the memory dream", { links: [{ entity: "task", id: task.id }] });
    const moved = m("Lives in Seoul", { importance: 8 });
    const a = m("Trains jiu-jitsu on Tuesdays");
    const b = m("Does BJJ on Tuesday and Thursday evenings");
    const right = m("Brother is called Daniel");
    const changes = applyDecisions(
      s,
      [
        { id: done.id, action: "archive", reason: "the task is done: status lives in the task", evidence: `task #${task.id} is done` },
        { id: moved.id, action: "revise", content: "Lives in San Francisco", reason: "contradicted: moved", evidence: "the user said on Nov 30 they moved to SF" },
        { id: a.id, action: "merge", into: b.id, content: "Trains BJJ on Tuesday and Thursday evenings", reason: "same habit" },
        { id: right.id, action: "verify", reason: "said again", evidence: "the user said on Dec 2 'my brother Daniel'" },
      ],
      [done.id, moved.id, a.id, b.id, right.id],
      NOW,
    );
    expect(changes.every((c) => c.applied)).toBe(true);
    expect(s.memory.get(done.id)).toMatchObject({ archive_reason: "dream: the task is done: status lives in the task" });
    const revised = changes.find((c) => c.action === "revise")!;
    expect(s.memory.get(moved.id)).toMatchObject({ superseded_by: revised.to, archive_reason: "dream: contradicted: moved" });
    expect(s.memory.get(revised.to!)).toMatchObject({ content: "Lives in San Francisco", importance: 8, verified_by: "dream: the user said on Nov 30 they moved to SF" });
    const merged = changes.find((c) => c.action === "merge")!;
    expect(s.memory.get(a.id)!.archive_reason).toBe(`dream: merged into #${merged.to}: same habit`);
    expect(s.memory.get(b.id)!.superseded_by).toBe(merged.to!);
    expect(s.memory.get(merged.to!)!.content).toBe("Trains BJJ on Tuesday and Thursday evenings");
    expect(s.memory.get(right.id)).toMatchObject({ verified_at: NOW, verified_by: "dream: the user said on Dec 2 'my brother Daniel'" });
    // Nothing erased: every one of them is still there.
    expect(s.memory.count().live + s.memory.count().archived).toBe(5 + 2);
    // Every fact in the batch, and the new ones, were looked at tonight.
    for (const id of [right.id, revised.to!, merged.to!]) expect(s.memory.get(id)!.reviewed_at).toBe(NOW);
  });

  test("a pinned fact is only flagged, whatever the verdict", () => {
    const { s, m } = setup();
    const pin = m("Works at Caveira", { importance: 9, pinned: true });
    const other = m("Founder of Caveira");
    for (const d of [
      { id: pin.id, action: "archive" as const, reason: "seems old" },
      { id: pin.id, action: "revise" as const, content: "Left Caveira", reason: "contradicted" },
    ]) {
      const changes = applyDecisions(s, [d], [pin.id, other.id], NOW);
      expect(changes[0]).toMatchObject({ action: "flag", applied: true, pinned: true });
      const live = s.memory.get(pin.id)!;
      expect(live).toMatchObject({ archived_at: null, superseded_by: null, content: "Works at Caveira" });
      expect(live.flag).toContain(d.action === "revise" ? 'would revise to "Left Caveira"' : "would archive");
    }
    const merged = applyDecisions(s, [{ id: pin.id, action: "merge", into: other.id, reason: "same" }], [pin.id, other.id], NOW);
    expect(merged[0]!.refused).toBe("pinned: merge became a flag");
    expect(s.memory.get(pin.id)!.archived_at).toBeNull();
  });

  test("refused: facts outside tonight's batch, unknown or archived ones, a second verdict, verify without a source, the archive cap", () => {
    const { s, m } = setup();
    const a = m("Fact a about apples");
    const b = m("Fact b about bananas");
    const c = m("Fact c about cherries");
    const outside = m("Fact outside the batch");
    const gone = m("Fact already archived");
    s.memory.forget(gone.id, "old");
    const changes = applyDecisions(
      s,
      [
        { id: outside.id, action: "archive", reason: "x" },
        { id: 999, action: "archive", reason: "x" },
        { id: gone.id, action: "archive", reason: "x" },
        { id: a.id, action: "verify", reason: "looks right", evidence: "fact #3" },
        { id: a.id, action: "archive", reason: "second thoughts" },
        { id: b.id, action: "archive", reason: "stale" },
        { id: c.id, action: "archive", reason: "stale too" },
      ],
      [a.id, b.id, c.id, gone.id, 999],
      NOW,
      { maxArchives: 1 },
    );
    expect(changes.map((x) => x.refused ?? "applied")).toEqual([
      "not in tonight's batch",
      "not a live fact",
      "not a live fact",
      "no source named: counted as a look",
      "already decided tonight",
      "applied",
      "tonight's cap of 1 archives reached",
    ]);
    expect(s.memory.get(outside.id)!.archived_at).toBeNull();
    expect(s.memory.get(a.id)).toMatchObject({ archived_at: null, verified_at: null, reviewed_at: NOW });
    expect(s.memory.get(c.id)!.archived_at).toBeNull();
  });

  test("the report says what changed and why, and how memory is doing; notable only when it matters", () => {
    const { s, task, m } = setup();
    const small = m("Had ramen on Friday", { importance: 2 });
    const big = m("Still has to ship the memory dream", { importance: 8, links: [{ entity: "task", id: task.id }] });
    const quiet = applyDecisions(s, [{ id: small.id, action: "archive", reason: "trivia, a week old" }], [small.id], NOW);
    expect(notable(quiet)).toBe(false);
    const loud = applyDecisions(s, [{ id: big.id, action: "archive", reason: "the task is done", evidence: `task #${task.id}` }], [big.id], NOW);
    expect(notable(loud)).toBe(true);
    const stats = { ...measure(s, NOW), reviewed: 2, wrong: 2, faded: 0, duplicates: 0, batch: 2 };
    const report = renderReport({ at: NOW, tz: TZ, changes: [...quiet, ...loud], stats, model: "claude:sonnet", costUsd: 0.123 });
    expect(report).toContain("Memory dream, 2026-12-07 Mon 02:00: looked at 2 fact(s), changed 2, confirmed 0 against sources.");
    expect(report).toContain(`- archived #${big.id} "Still has to ship the memory dream": the task is done (task #${task.id})`);
    expect(report).toContain("tonight 2 of 2 looked at were wrong, stale or duplicated (100%)");
    expect(report).toContain("Model: claude:sonnet, $0.12.");
  });

  test("measure counts the user's corrections in chat this week", () => {
    const s = fresh();
    const chat = s.log.startEpisode({ kind: "chat", model: "claude:opus" });
    const wake = s.log.startEpisode({ kind: "wakeup", model: "claude:opus" });
    s.log.action(chat, "memory_revise", { id: 1 });
    s.log.action(chat, "memory_forget", { id: 2 });
    s.log.action(wake, "memory_forget", { id: 3 });
    s.log.action(chat, "recall", { query: "x" });
    expect(measure(s, Date.now()).corrections7d).toBe(2);
  });
});

describe("the dream: friction", () => {
  const conversation = (s: Store, lines: Array<["user" | "midna", string]>) => lines.map(([role, text]) => s.log.addMessage({ conversationId: "main", role, text, client: "imsg", seen: true }).id);

  test("parsed leniently: bad entries dropped, unknown causes become other", () => {
    expect(
      parseFriction([
        { messages: [3, "4"], what: "answered about Nova", cause: "misread_question", fix: { kind: "playbook", content: "When …", revise: 9 }, recurs: 2 },
        { messages: [], what: "no messages", cause: "other", fix: { kind: "memory" } },
        { messages: [5], what: "", fix: { kind: "memory" } },
        { messages: [6], what: "odd cause", cause: "vibes", fix: { kind: "teleport" } },
        { messages: [7], what: "fine", cause: "vibes", fix: { kind: "none" } },
      ]),
    ).toEqual([
      { messages: [3, 4], what: "answered about Nova", cause: "misread_question", fix: { kind: "playbook", content: "When …", revise: 9 }, recurs: 2 },
      { messages: [7], what: "fine", cause: "other", fix: { kind: "none" } },
    ]);
    expect(parseDream('{"facts":[{"id":1,"action":"keep","reason":""}],"friction":[{"x":1}]}')).toEqual({ facts: [{ id: 1, action: "keep", reason: "" }], asks: [], friction: [{ x: 1 }] });
    expect(parseDream('[{"id":1,"action":"keep","reason":""}]')).toEqual({ facts: [{ id: 1, action: "keep", reason: "" }], asks: [], friction: [] });
    expect(parseDream("no idea")).toBeNull();
  });

  test("memory and playbook fixes become facts confirmed by the user's message; a pinned target is flagged; prompt and feature are filed; a repeat counts", () => {
    const s = fresh();
    const [q, a, no] = conversation(s, [
      ["user", "can caveira's traction get us Korean funding?"],
      ["midna", "Nova fits, and you keep the IP."],
      ["user", "no, caveira's traction. not Nova"],
    ]);
    const pinned = s.memory.remember({ content: "Sends mail from the personal inbox", kind: "preference", importance: 6, pinned: true });
    const read = conversationSince(s, 0);
    expect(read.map((m) => m.id)).toEqual([q!, a!, no!]);
    const text = frictionPacket(s, read, NOW);
    expect(text).toContain(`[#${no}]`);
    expect(text).toContain("USER (via imsg): no, caveira's traction. not Nova");
    const first = applyFriction(s, [{ messages: [q!, no!], what: "answered about Nova", cause: "misread_question", fix: { kind: "playbook", content: "When Justin asks about caveira funding, answer from caveira's traction" } }], read.map((m) => m.id), null, NOW);
    const playbook = s.memory.live().find((f) => f.kind === "procedure")!;
    expect(first[0]).toMatchObject({ ok: true, applied: `playbook #${playbook.id}` });
    expect(playbook).toMatchObject({ importance: 8, verified_by: `the user (message #${no})`, reviewed_at: NOW });
    const changes = applyFriction(
      s,
      [
        { messages: [no!], what: "Nova again", cause: "misread_question", recurs: first[0]!.id, fix: { kind: "playbook", revise: playbook.id, content: "When Justin asks about caveira funding, answer only from caveira's traction" } },
        { messages: [no!], what: "inbox", cause: "wrong_tool_or_account", fix: { kind: "memory", revise: pinned.id, content: "Sends caveira mail from the caveira inbox" } },
        { messages: [no!], what: "restate the question", cause: "misread_question", fix: { kind: "prompt", content: "Restate the question first" } },
        { messages: [424242], what: "not tonight", cause: "other", fix: { kind: "memory", content: "x" } },
      ],
      read.map((m) => m.id),
      null,
      NOW,
    );
    expect(changes.map((c) => c.applied)).toEqual([expect.stringMatching(new RegExp(`^revised #${playbook.id} → #\\d+$`)), `flagged pinned #${pinned.id} for the user`, "filed for midna's developer", "not about tonight's messages"]);
    expect(s.memory.get(playbook.id)!.superseded_by).not.toBeNull();
    expect(s.memory.get(pinned.id)).toMatchObject({ archived_at: null, content: "Sends mail from the personal inbox" });
    expect(s.memory.get(pinned.id)!.flag).toContain('would revise to "Sends caveira mail from the caveira inbox"');
    expect(s.friction.get(first[0]!.id!)!.recurred).toBe(1);
    expect(s.friction.work().map((f) => f.fix)).toEqual(["Restate the question first"]);
    // The measure: friction per 100 of the user's messages this week, and its repeats.
    expect(frictionHealth(s, NOW)).toMatchObject({ repeats7d: 1, open: 1 });
  });

  test("capped at FRICTION_MAX a run", () => {
    const s = fresh();
    const [m] = conversation(s, [["user", "x"]]);
    const many = Array.from({ length: FRICTION_MAX + 2 }, (_, i) => ({ messages: [m!], what: `thing ${i}`, cause: "other" as const, fix: { kind: "none" as const } }));
    const changes = applyFriction(s, many, [m!], null, NOW);
    expect(changes.filter((c) => c.ok)).toHaveLength(FRICTION_MAX);
    expect(changes.at(-1)!.applied).toBe(`tonight's cap of ${FRICTION_MAX} reached`);
  });
});
