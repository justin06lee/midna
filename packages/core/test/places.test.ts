import { describe, expect, test } from "bun:test";
import { MAX_PLACES, PLACE_FENCE_MIN, metresBetween } from "@midna/protocol";
import { ERRAND_AGAIN_MS, HOUR, Store, renderNow } from "../src/index.ts";

/**
 * The map's places (docs/location.md): watched places and bookmarks, which
 * one the user is at where they overlap, and the suggestions midna may make
 * from where they are, held to the user's mutes and the limits.
 */

const TZ = "Asia/Seoul";
const fresh = () => {
  const s = Store.open(":memory:");
  s.updateSettings({ timezone: TZ, quietHours: null });
  return s;
};
/** 관평동, Daejeon: home, the jiu-jitsu gym's geofence, and the PC bang inside it, ~450 m from home. */
const HOME = { lat: 36.42585, lon: 127.38755 };
const GYM = { lat: 36.42585, lon: 127.39215 };
const PC_BANG = { lat: 36.42615, lon: 127.39255 };
const fix = (where: { lat: number; lon: number }, at: number, source: "precise" | "arrive" | "leave" | "app" = "precise", place?: number) => ({ ...where, at, source, accuracy: 20, ...(place ? { place } : {}) });

describe("watched places and bookmarks", () => {
  test("at the PC bang, not the gym whose geofence covers it: the smallest place around the fix wins", () => {
    const s = fresh();
    const { device } = s.devices.create("iPhone", "mobile");
    s.location.savePlace({ name: "Home", ...HOME, category: "home" });
    const gym = s.location.savePlace({ name: "Gym (관평주짓수)", ...GYM, radius: 150 });
    expect(metresBetween(GYM, PC_BANG)).toBeLessThan(150);
    expect(metresBetween(HOME, PC_BANG)).toBeGreaterThan(400);
    // Before the PC bang is known, the gym's circle claims him.
    s.location.report(device.id, [fix(GYM, 1_000, "arrive", gym.id), fix(PC_BANG, 2_000)]);
    expect(s.location.state().place?.name).toBe("Gym (관평주짓수)");
    // midna bookmarks the PC bang: a room-sized place, so it wins inside the gym's circle.
    const pc = s.location.savePlace({ name: "PC방", ...PC_BANG, category: "pc_bang", notes: "where he plays", watched: false }, undefined, 3_000, "midna");
    expect(pc).toMatchObject({ radius: 30, watched: false, added_by: "midna", category: "pc_bang", notes: "where he plays" });
    s.location.report(device.id, [fix(PC_BANG, 4_000)]);
    // "Since" reads the fixes against the places as they are now: he has been here since the fix at 2 s.
    expect(s.location.state()).toMatchObject({ place: { name: "PC방" }, since: 2_000 });
    expect(s.location.history(3_500, 5_000)[0]!.place_name).toBe("PC방");
    // An arrival is marked with the place the fix is in, not the geofence it crossed.
    s.location.report(device.id, [fix(PC_BANG, 5_000, "arrive", gym.id)]);
    expect(s.location.history(4_500, 6_000)[0]!.place_name).toBe("PC방");
    // Shrinking the gym to its building: a fix 120 m off is no longer "at the gym".
    s.location.savePlace({ category: "gym", radius: 50 }, gym.id);
    const off = { lat: GYM.lat + 0.0011, lon: GYM.lon };
    s.location.report(device.id, [fix(off, 6_000)]);
    expect(s.location.state().place).toBeNull();
    // The Now line names the nearest place, bookmarks included.
    expect(renderNow(s, 7_000).split("\n")[2]).toMatch(/not at a saved place, \d+ m from (PC방|Gym)/);
    s.close();
  });

  test("bookmarks don't count toward the phone's 19, and the phone is only given watched places at their geofence size", () => {
    const s = fresh();
    for (let i = 0; i < MAX_PLACES; i++) s.location.savePlace({ name: `W${i}`, lat: 36 + i / 100, lon: 127, radius: i === 0 ? 40 : 150 });
    expect(() => s.location.savePlace({ name: "one more", lat: 35, lon: 127 })).toThrow(/at most 19/);
    const b = s.location.savePlace({ name: "Bookmark", lat: 35, lon: 127, watched: false });
    expect(b.watched).toBe(false);
    expect(s.location.places()).toHaveLength(MAX_PLACES);
    expect(s.location.allPlaces()).toHaveLength(MAX_PLACES + 1);
    expect(() => s.location.savePlace({ watched: true }, b.id)).toThrow(/at most 19/);
    // The small one is watched at the least geofence iOS keeps to; as saved, it keeps its size.
    expect(s.location.fenced().find((p) => p.name === "W0")!.radius).toBe(PLACE_FENCE_MIN);
    expect(s.location.named("w0")!.radius).toBe(40);
    expect(s.location.state().places.every((p) => p.radius >= PLACE_FENCE_MIN && p.watched)).toBe(true);
    // Unwatching one frees a slot; the bookmark can be watched then.
    s.location.savePlace({ watched: false }, s.location.named("W3")!.id);
    expect(s.location.savePlace({ watched: true }, b.id).watched).toBe(true);
    // Text fields: kept when left out, cleared with null.
    const e = s.location.savePlace({ name: "Daiso", lat: 35.1, lon: 127, watched: false, remind: "HDMI cable", hours: "10–22" });
    expect(s.location.savePlace({ notes: "big one" }, e.id)).toMatchObject({ remind: "HDMI cable", hours: "10–22", notes: "big one" });
    expect(s.location.savePlace({ remind: null }, e.id).remind).toBeNull();
    expect(() => s.location.savePlace({ radius: 5 }, e.id)).toThrow(/radius/);
    s.close();
  });
});

describe("suggestions from where the user is", () => {
  const NOON = Date.UTC(2026, 11, 7, 3); // 12:00 in Seoul
  const MIN = 60_000;

  test("a muted kind, quiet hours, a confirmed block, and the limits each refuse", () => {
    const s = fresh();
    expect(s.suggestions.refusal("errand", NOON)).toBeNull();
    s.suggestions.setMuted(["errand", "nonsense" as never]);
    expect(s.suggestions.muted()).toEqual(["errand"]);
    expect(s.suggestions.refusal("errand", NOON)).toMatch(/muted/);
    expect(s.suggestions.view().kinds.find((k) => k.kind === "errand")!.muted).toBe(true);
    s.suggestions.setMuted([]);

    s.updateSettings({ quietHours: { start: "11:00", end: "13:00" } });
    expect(s.suggestions.refusal("nearby", NOON)).toMatch(/quiet hours/);
    s.updateSettings({ quietHours: null });

    const block = s.planning.saveEvent({ title: "Deep work", starts_at: NOON - 30 * MIN, ends_at: NOON + 30 * MIN, status: "confirmed" });
    expect(s.suggestions.refusal("nearby", NOON)).toMatch(/Deep work/);
    // Time to leave for the next block still goes.
    expect(s.suggestions.refusal("leave_now", NOON)).toBeNull();
    s.planning.saveEvent({ status: "tentative" }, block.id);
    expect(s.suggestions.refusal("nearby", NOON)).toBeNull();

    s.suggestions.record({ kind: "nearby", text: "a", state: "sent" }, NOON - 3 * HOUR);
    expect(s.suggestions.refusal("nearby", NOON - 2 * HOUR)).toMatch(/at most one per 2 h/);
    expect(s.suggestions.refusal("errand", NOON - 2.9 * HOUR)).toMatch(/30 min apart/);
    s.suggestions.record({ kind: "errand", text: "b", state: "sent" }, NOON - 2 * HOUR);
    s.suggestions.record({ kind: "prayer", text: "c", state: "sent" }, NOON - HOUR);
    expect(s.suggestions.refusal("other", NOON)).toMatch(/already 3 suggestions today/);
    // Waking midna for an occasion doesn't count as one sent.
    expect(s.suggestions.view().recent.map((r) => r.text)).toEqual(["c", "b", "a"]);
    s.close();
  });

  test("an errand on a place the user is near is an occasion once, again only days later", () => {
    const s = fresh();
    const { device } = s.devices.create("iPhone", "mobile");
    const daiso = s.location.savePlace({ name: "Daiso", ...PC_BANG, watched: false, remind: "buy an HDMI cable" });
    s.location.report(device.id, [fix(HOME, NOON - 5 * MIN)]);
    expect(s.suggestions.candidates(NOON)).toEqual([]);
    s.location.report(device.id, [fix(GYM, NOON - MIN)]);
    const [c] = s.suggestions.candidates(NOON);
    expect(c).toMatchObject({ kind: "errand", ref: `errand:place:${daiso.id}` });
    expect(c!.why).toContain("buy an HDMI cable");
    s.suggestions.record({ kind: c!.kind, ref: c!.ref, state: "woke" }, NOON);
    expect(s.suggestions.candidates(NOON + 40 * MIN)).toEqual([]);
    s.location.report(device.id, [fix(GYM, NOON + ERRAND_AGAIN_MS)]);
    expect(s.suggestions.candidates(NOON + ERRAND_AGAIN_MS + MIN)).toHaveLength(1);
    // Muted, it's no occasion at all.
    s.suggestions.setMuted(["errand"]);
    expect(s.suggestions.candidates(NOON + ERRAND_AGAIN_MS + MIN)).toEqual([]);
    s.close();
  });

  test("a confirmed block at a saved place far away is an occasion to leave, once, when it's nearly time", () => {
    const s = fresh();
    const { device } = s.devices.create("iPhone", "mobile");
    // 5 km away: about 15 + 10 = 25 min to get there.
    const office = s.location.savePlace({ name: "Office", lat: HOME.lat + 0.045, lon: HOME.lon, watched: false });
    expect(metresBetween(office, HOME)).toBeGreaterThan(4900);
    s.location.report(device.id, [fix(HOME, NOON - 5 * MIN)]);
    const ev = s.planning.saveEvent({ title: "Standup", starts_at: NOON + 60 * MIN, ends_at: NOON + 90 * MIN, location: "Office, 3F", status: "confirmed" });
    expect(s.suggestions.candidates(NOON)).toEqual([]);
    const [c] = s.suggestions.candidates(NOON + 25 * MIN);
    expect(c).toMatchObject({ kind: "leave_now", ref: `leave:event:${ev.id}@${NOON + 60 * MIN}` });
    s.suggestions.record({ kind: c!.kind, ref: c!.ref, state: "woke" }, NOON + 25 * MIN);
    expect(s.suggestions.candidates(NOON + 56 * MIN)).toEqual([]);
    // Tentative blocks aren't nudged for.
    s.planning.saveEvent({ title: "Maybe", starts_at: NOON + 120 * MIN, location: "Office", status: "tentative" });
    expect(s.suggestions.candidates(NOON + 100 * MIN)).toEqual([]);
    s.close();
  });
});
