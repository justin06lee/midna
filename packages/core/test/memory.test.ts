import { describe, expect, test } from "bun:test";
import {
  DAY,
  PIN_CAP,
  PIN_FLAG_GRACE_MS,
  Store,
  contextSections,
  demotePins,
  dreamLimits,
  duplicates,
  packet,
  pickBatch,
  pinnedFacts,
  strength,
  type Fact,
  type FactKind,
} from "../src/index.ts";

/**
 * Memory discipline (docs/memory.md): the write guard, decay by kind and the
 * TTL for unconfirmed facts, pins held to a cap, the dream's limits and
 * sources, and a profile of fewer, surer facts.
 */

const NOW = Date.parse("2026-12-13T03:00:00Z");
const fresh = () => {
  const s = Store.open(":memory:");
  s.updateSettings({ timezone: "Asia/Seoul" });
  return s;
};
const fact = (s: Store, content: string, kind: FactKind = "preference", o: { importance?: number; at?: number; pinned?: boolean; verifiedBy?: string } = {}) =>
  s.memory.remember({ content, kind, importance: o.importance ?? 5, pinned: o.pinned, verifiedBy: o.verifiedBy }, o.at ?? NOW);
/** A pin the way facts were before the cap and the context rule: written straight to the table. */
const legacyPin = (s: Store, content: string, kind: FactKind, o: { importance?: number; verifiedAt?: number | null } = {}) =>
  s.db
    .query("INSERT INTO facts (content, kind, importance, pinned, created_at, last_used_at, verified_at) VALUES ($c, $k, $i, 1, $t, $t, $v) RETURNING *")
    .get({ c: content, k: kind, i: o.importance ?? 5, t: NOW - 200 * DAY, v: o.verifiedAt ?? null }) as Fact;

describe("the write guard", () => {
  test("context that reads like status is caught; the same words elsewhere, or durable kinds, are not", () => {
    const s = fresh();
    expect(s.memory.screen("Justin still has to file the visa form this week", "context").status).toBe(true);
    expect(s.memory.screen("Studies Korean every morning", "context").status).toBeUndefined();
    // A birthday on a date is identity, not status.
    expect(s.memory.screen("Birthday is Mar 3", "identity").status).toBeUndefined();
  });

  test("a fact already there word for word is found; one nearly the same, of any kind, too", () => {
    const s = fresh();
    const tea = fact(s, "Drinks green tea every afternoon at work", "pattern");
    expect(s.memory.screen("drinks green tea, every afternoon at work!", "preference").same?.id).toBe(tea.id);
    const near = s.memory.screen("Drinks green tea every afternoon at the office work", "preference").near;
    expect(near?.fact.id).toBe(tea.id);
    expect(near!.similarity).toBeGreaterThanOrEqual(0.8);
    expect(s.memory.screen("Drinks coffee in the morning before work", "preference")).toEqual({});
  });
});

describe("decay by kind, and the TTL for unconfirmed facts", () => {
  test("importance 7 context fades within months; identity holds for years", () => {
    const at = (kind: FactKind, days: number) => strength({ importance: 7, pinned: 0, use_count: 0, last_used_at: NOW - days * DAY, kind }, NOW, false);
    expect(at("context", 100)).toBeLessThan(0.05);
    expect(at("identity", 100)).toBeGreaterThan(0.4);
    expect(at("preference", 100)).toBeGreaterThan(at("world", 100));
  });

  test("an unconfirmed fact unused past its kind's TTL is archived; confirmed, said, or recalled ones stay", () => {
    const s = fresh();
    const guess = fact(s, "Seems to be into bouldering lately", "context", { importance: 9, at: NOW - 31 * DAY });
    const checked = fact(s, "Rents a flat in Daejeon", "context", { importance: 9, at: NOW - 31 * DAY, verifiedBy: "the user" });
    const said = fact(s, "Prefers Korean replies in the evening", "context", { importance: 9, at: NOW - 31 * DAY });
    s.evidence.add(said.id, { quote: "evenings in Korean please" });
    const used = fact(s, "Is reading Justice by Sandel", "context", { importance: 9, at: NOW - 31 * DAY });
    s.memory.recall("Justice Sandel", { now: NOW - 2 * DAY });
    const young = fact(s, "Likes rainy days", "preference", { importance: 9, at: NOW - 31 * DAY });
    expect(s.memory.fade(NOW)).toBe(1);
    expect(s.memory.get(guess.id)!.archive_reason).toBe("unconfirmed and unused for 30 days");
    for (const f of [checked, said, used, young]) expect(s.memory.get(f.id)!.archived_at).toBeNull();
  });

  test("a life, years or year goal keeps only lasting kinds alive; a quarter goal keeps context alive too", () => {
    const s = fresh();
    const year = s.planning.saveGoal({ title: "Get fit", horizon: "year" });
    const quarter = s.planning.saveGoal({ title: "Ship midna", horizon: "quarter" });
    const ctx = s.memory.remember({ content: "Gym is the one by the station", kind: "context", importance: 6, links: [{ entity: "goal", id: year.id }] }, NOW);
    const pref = s.memory.remember({ content: "Hates running on treadmills", kind: "preference", importance: 6, links: [{ entity: "goal", id: year.id }] }, NOW);
    const ship = s.memory.remember({ content: "Demo build goes to Sam first", kind: "context", importance: 6, links: [{ entity: "goal", id: quarter.id }] }, NOW);
    expect(s.memory.alive(ctx.id, "context")).toBe(false);
    expect(s.memory.alive(pref.id, "preference")).toBe(true);
    expect(s.memory.alive(ship.id, "context")).toBe(true);
  });
});

describe("pins", () => {
  test("context is never pinned, and there are at most 20; a pinned fact revised keeps its pin at the cap", () => {
    const s = fresh();
    expect(() => fact(s, "Is in Seoul this week", "context", { pinned: true })).toThrow("context isn't pinned");
    const loose = fact(s, "Goes by Justin", "identity");
    const pins = Array.from({ length: PIN_CAP }, (_, i) => fact(s, `Lasting fact number ${i}`, "identity", { pinned: true }));
    expect(() => fact(s, "One more pinned thing", "identity", { pinned: true })).toThrow(`most there may be (${PIN_CAP})`);
    expect(() => s.memory.setPinned(loose.id, true)).toThrow("unpin one");
    s.memory.setPinned(pins[0]!.id, true); // already pinned: nothing to do
    const next = s.memory.revise(pins[1]!.id, "Lasting fact number one, reworded", NOW);
    expect(next.pinned).toBe(1);
    s.memory.setPinned(pins[2]!.id, false);
    s.memory.setPinned(loose.id, true);
    expect(s.memory.pinned()).toHaveLength(PIN_CAP);
  });

  test("the dream unpins pinned context, pins flagged and unanswered past the grace, and stale ones over the cap", () => {
    const s = fresh();
    const ctx = legacyPin(s, "Is between jobs", "context");
    const flagged = legacyPin(s, "Works at Caveira", "identity", { verifiedAt: NOW - 10 * DAY });
    s.memory.setFlag(flagged.id, "would archive: left in November", NOW - PIN_FLAG_GRACE_MS - DAY);
    const answeredSoon = legacyPin(s, "Lives in Daejeon", "identity", { verifiedAt: NOW - 10 * DAY });
    s.memory.setFlag(answeredSoon.id, "still Daejeon?", NOW - DAY);
    const fresh20 = Array.from({ length: PIN_CAP - 2 }, (_, i) => legacyPin(s, `Confirmed lasting fact ${i}`, "preference", { importance: 8, verifiedAt: NOW - 5 * DAY }));
    const stale = [legacyPin(s, "Old stale pin a", "preference", { importance: 3 }), legacyPin(s, "Old stale pin b", "preference", { importance: 6 })];
    const changes = demotePins(s, NOW);
    const ids = changes.map((c) => c.id);
    expect(ids).toContain(ctx.id);
    expect(ids).toContain(flagged.id);
    expect(ids).not.toContain(answeredSoon.id);
    // 21 left, one over the cap: the least important stale pin goes; the other stale one and the confirmed ones stay.
    expect(ids).toContain(stale[0]!.id);
    expect(ids).not.toContain(stale[1]!.id);
    for (const f of fresh20) expect(ids).not.toContain(f.id);
    expect(changes.every((c) => c.action === "unpin" && c.applied)).toBe(true);
    expect(s.memory.pinned()).toHaveLength(PIN_CAP);
    // Kept, not archived: memory_pin puts it back.
    expect(s.memory.get(ctx.id)).toMatchObject({ archived_at: null, pinned: 0 });
  });

  test("pins over the cap from before it are left out of the system prompt by count, not cut mid-way", () => {
    const s = fresh();
    for (let i = 0; i < PIN_CAP + 5; i++) legacyPin(s, `Pinned before the cap ${i}`, "identity");
    const text = pinnedFacts(s);
    expect(text.split("\n")).toHaveLength(PIN_CAP + 1);
    expect(text).toContain("5 more pinned over the cap");
  });
});

describe("the dream's limits and sources", () => {
  test("a backlog takes more a night; an expensive night shrinks the next in proportion, to half at most", () => {
    const s = fresh();
    expect(dreamLimits(s, null)).toEqual({ batch: 40, maxArchives: 15 });
    for (let i = 0; i < 210; i++) fact(s, `Backlog fact ${i} about something`, "world", { verifiedBy: "the user" });
    expect(dreamLimits(s, null)).toEqual({ batch: 60, maxArchives: 35 });
    expect(dreamLimits(s, 0.6).batch).toBe(50);
    expect(dreamLimits(s, 5).batch).toBe(30);
    for (let i = 0; i < 100; i++) fact(s, `More backlog ${i} here`, "world", { verifiedBy: "the user" });
    expect(dreamLimits(s, null).maxArchives).toBe(40);
  });

  test("stale pins come early in tonight's batch; a note on the same thing is in the packet", () => {
    const s = fresh();
    for (let i = 0; i < 5; i++) fact(s, `Filler fact ${i} for the batch`, "preference", { at: NOW - 3 * DAY });
    const pin = legacyPin(s, "Allergic to penicillin", "identity", { importance: 9 });
    const visa = fact(s, "Has a D-2 student visa for Korea", "identity", { at: NOW - 3 * DAY });
    s.planning.saveNote({ title: "Visa", body: "D-2 student visa, renewed at the Daejeon immigration office; expires 2027-08." });
    const batch = pickBatch(s, NOW, 3);
    expect(batch.find((p) => p.fact.id === pin.id)?.why).toContain("pinned, never confirmed: still true?");
    const text = packet(s, [{ fact: s.memory.get(visa.id)!, why: ["test"] }], NOW);
    expect(text).toContain('note #1 "Visa"');
  });

  test("near-duplicates across kinds need more overlap than within a kind", () => {
    const s = fresh();
    // 6 of 7 words shared: 86%, a duplicate within a kind, not across kinds.
    const a = fact(s, "Walks to the gym near the station every evening", "pattern", { at: NOW - DAY });
    const b = fact(s, "Walks to the gym near the station every evening now", "pattern");
    const c = fact(s, "Walks to the gym near the station every evening now", "context");
    const d = fact(s, "Walks to the gym near the station every evening", "preference");
    expect(duplicates([a, b]).map((x) => x.drop.id)).toEqual([a.id]);
    expect(duplicates([a, c])).toEqual([]);
    expect(duplicates([a, d])).toHaveLength(1);
  });
});

describe("the profile", () => {
  test("old unconfirmed context stays out of the profile; fresh confirmed facts lead; flagged ones have a section", () => {
    const s = fresh();
    const stale = fact(s, "Is busy with midterms", "context", { importance: 9, at: NOW - 20 * DAY });
    const sure = fact(s, "Prefers short replies", "preference", { importance: 6, verifiedBy: "the user" });
    const flagged = fact(s, "Works out at the station gym", "pattern");
    s.memory.setFlag(flagged.id, "moved gyms?", NOW);
    const sections = contextSections(s, NOW);
    const profile = sections.at(-1)!.body;
    expect(profile).toContain("Prefers short replies");
    expect(profile).not.toContain("midterms");
    expect(s.memory.strongest(5, NOW).map((f) => f.id).indexOf(sure.id)).toBeLessThan(s.memory.strongest(5, NOW).map((f) => f.id).indexOf(stale.id));
    expect(sections.at(-2)!.body).toContain(`#${flagged.id} Works out at the station gym — moved gyms?`);
  });
});
