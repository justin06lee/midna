import { describe, expect, test } from "bun:test";
import { metresBetween, type LocationPoint, type Place } from "@midna/protocol";
import { GAP_MS, STAY_MIN_MS, goodFixes, trackOf } from "../src/index.ts";

/**
 * The map's track (core/track.ts), on fixes shaped like the ones Justin's
 * phone sent on Dec 12: a "significant change" fix a kilometre out that drew
 * a spike north of home and back, two fixes at one instant, a night and an
 * afternoon at home, two hours at the PC bang, and the walks between.
 */

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 11, 15); // Dec 12 00:00 KST
const HOME = { lat: 36.42934, lon: 127.38873 };
const PC_BANG = { lat: 36.42565, lon: 127.39135 };
/** Metres north and east of home. */
const off = (n: number, e: number, from = HOME) => ({ lat: from.lat + n / 111_000, lon: from.lon + e / 89_500 });

let id = 0;
const fix = (at: number, where: { lat: number; lon: number }, accuracy = 10, source: LocationPoint["source"] = "precise"): LocationPoint =>
  ({ id: ++id, at, ...where, accuracy, altitude: null, speed: null, source, place_id: null, place_name: null, received_at: at }) as LocationPoint;
const places = [
  { id: 1, name: "Home", ...HOME, radius: 100 },
  { id: 2, name: "PC방", ...PC_BANG, radius: 30 },
] as Place[];
const span = { from: T0, to: T0 + 24 * 60 * MIN };

describe("the fixes worth drawing", () => {
  test("a fix a kilometre off, two at one instant, and one reached at 300 km/h are left out", () => {
    const raw = [
      fix(T0 + 10 * MIN, off(5, 0)),
      fix(T0 + 227 * MIN, off(800, -200), 1414, "significant"),
      fix(T0 + 228 * MIN, off(3, 2)),
      fix(T0 + 228 * MIN, off(90, 40), 38, "leave"),
      fix(T0 + 228 * MIN + 2_000, off(600, 0)),
      fix(T0 + 230 * MIN, off(4, 1)),
    ];
    const { fixes, dropped } = goodFixes(raw);
    expect(dropped).toEqual({ duplicates: 1, inaccurate: 1, jumps: 1 });
    expect(fixes.map((f) => f.id)).toEqual([raw[0]!.id, raw[2]!.id, raw[5]!.id]);
  });

  test("a wrong fix that claims to be accurate doesn't make the good ones after it look like jumps", () => {
    // Two kilometres off at 10 m accuracy, then home every 10 seconds for five minutes.
    const wrong = fix(T0, off(2_000, 0), 10);
    const good = Array.from({ length: 30 }, (_, k) => fix(T0 + (k + 1) * 10_000, off(k % 2 ? 3 : -3, 0), 10));
    const { fixes, dropped } = goodFixes([wrong, ...good]);
    expect(fixes.map((f) => f.id)).toEqual(good.map((f) => f.id));
    expect(dropped.jumps).toBe(1);
  });

  test("out and straight back is a spike, even at walking scale; a real walk away is kept", () => {
    const out = [fix(T0, off(0, 0)), fix(T0 + MIN, off(60, 0)), fix(T0 + 2 * MIN, off(2, 0))];
    expect(goodFixes(out).fixes.map((f) => f.id)).toEqual([out[0]!.id, out[2]!.id]);
    const walk = [fix(T0, off(0, 0)), fix(T0 + MIN, off(60, 0)), fix(T0 + 2 * MIN, off(120, 0))];
    expect(goodFixes(walk).fixes).toHaveLength(3);
  });
});

describe("the track", () => {
  // Night at home (a wander inside its circle, and the spike), a walk to the PC bang, two hours there, a walk back, the evening at home.
  const walk = (from: { lat: number; lon: number }, to: { lat: number; lon: number }, start: number, steps: number) =>
    Array.from({ length: steps }, (_, k) => {
      const f = (k + 1) / (steps + 1);
      // Jitter of up to 15 m either side of the straight way.
      const j = (k % 2 ? 1 : -1) * 15;
      return fix(start + (k + 1) * MIN, off(j, j, { lat: from.lat + (to.lat - from.lat) * f, lon: from.lon + (to.lon - from.lon) * f }), 15);
    });
  const day = [
    fix(T0 + 15 * MIN, off(10, 5)),
    fix(T0 + 227 * MIN, off(800, -200), 1414, "significant"),
    fix(T0 + 228 * MIN, off(-20, 30)),
    fix(T0 + 500 * MIN, off(40, -50)),
    fix(T0 + 730 * MIN, off(5, 5)),
    ...walk(HOME, PC_BANG, T0 + 735 * MIN, 12),
    ...Array.from({ length: 12 }, (_, k) => fix(T0 + 750 * MIN + k * 10 * MIN, off(k % 2 ? 8 : -8, 5, PC_BANG), 12)),
    ...walk(PC_BANG, HOME, T0 + 870 * MIN, 12),
    ...Array.from({ length: 10 }, (_, k) => fix(T0 + 885 * MIN + k * 30 * MIN, off(k % 3 ? 30 : -25, 20), 15)),
  ];
  const tr = trackOf(day, places, span);

  test("time in a place is the place: home all night, the PC bang, home again", () => {
    // Home's circle is 100 m: the first and last minutes of each walk are still home.
    expect(tr.stays.map((s) => [s.placeName, Math.round((s.to - s.from) / MIN)])).toEqual([
      ["Home", 722],
      ["PC방", 110],
      ["Home", 274],
    ]);
    expect(tr.stays[0]).toMatchObject({ lat: HOME.lat, lon: HOME.lon, placeId: 1 });
  });

  test("nothing is drawn far from where the user went, and the walks are calmer than the fixes", () => {
    const far = Math.max(...tr.segments.flat().map((v) => metresBetween(HOME, v)));
    expect(far).toBeLessThan(metresBetween(HOME, PC_BANG) + 20);
    const len = (ps: Array<{ lat: number; lon: number }>) => ps.reduce((n, p, i) => (i ? n + metresBetween(ps[i - 1]!, p) : 0), 0);
    const kept = goodFixes(day).fixes;
    expect(tr.segments.reduce((n, s) => n + len(s), 0)).toBeLessThan(0.8 * len(kept));
    // One line all day: no gap is long and far at once.
    expect(tr.segments).toHaveLength(1);
    expect(tr).toMatchObject({ raw: day.length, dropped: { inaccurate: 1 } });
  });

  test("a long time without fixes, ending somewhere else, is not drawn across", () => {
    const apart = [fix(T0, off(0, 0, PC_BANG)), fix(T0 + MIN, off(20, 0, PC_BANG)), fix(T0 + GAP_MS + 30 * MIN, off(600, 300, PC_BANG)), fix(T0 + GAP_MS + 31 * MIN, off(620, 300, PC_BANG))];
    expect(trackOf(apart, [], span).segments).toHaveLength(2);
    // The same silence ending where it began is one stay, not a gap.
    const still = [fix(T0, off(0, 0)), fix(T0 + 3 * 60 * MIN, off(5, 0)), fix(T0 + 3 * 60 * MIN + STAY_MIN_MS, off(300, 0)), fix(T0 + 3 * 60 * MIN + STAY_MIN_MS + MIN, off(320, 0))];
    const t = trackOf(still, places, span);
    expect(t.stays.map((s) => s.placeName)).toEqual(["Home"]);
    expect(t.segments).toHaveLength(1);
  });

  test("a watched place is a stay from the phone's arrive to its leave, though indoors it sends almost nothing", () => {
    const GYM = off(-330, 50);
    const gym = { id: 3, name: "Gym", ...GYM, radius: 50 } as Place;
    const at = (where: { lat: number; lon: number }, t: number, source: LocationPoint["source"] = "precise") => ({ ...fix(t, where, 8, source), place_id: source === "precise" ? null : 3 }) as LocationPoint;
    // As on Dec 8: the arrive fires 69 m out, one fix inside, then nothing until the leave 154 m off, an hour and a half later.
    const day = [
      at(off(-150, 40), T0),
      at(off(-260, 50), T0 + 3 * MIN),
      at(off(69, 0, GYM), T0 + 5 * MIN, "arrive"),
      at(off(30, 0, GYM), T0 + 5 * MIN + 5_000),
      at(off(154, 0, GYM), T0 + 91 * MIN, "leave"),
      at(off(200, 0, GYM), T0 + 92 * MIN),
    ];
    const tr = trackOf(day, [...places, gym], span);
    expect(tr.stays.map((x) => [x.placeName, (x.to - x.from) / MIN])).toEqual([["Gym", 86]]);
    expect(tr.stays[0]).toMatchObject({ lat: GYM.lat, lon: GYM.lon });
    // Under five minutes between arrive and leave is passing by.
    const passing = [at(GYM, T0, "arrive"), at(GYM, T0 + 3 * MIN, "leave")];
    expect(trackOf(passing, [gym], span).stays).toEqual([]);
  });

  test("a stay away from any place is its own spot", () => {
    const cafe = off(-300, 400);
    const sat = [fix(T0, off(0, 0, cafe)), fix(T0 + 10 * MIN, off(8, -6, cafe)), fix(T0 + 20 * MIN, off(-5, 4, cafe))];
    const [s] = trackOf(sat, places, span).stays;
    expect(s).toMatchObject({ placeId: null, placeName: null, from: T0, to: T0 + 20 * MIN });
    expect(metresBetween(s!, cafe)).toBeLessThan(10);
  });
});
