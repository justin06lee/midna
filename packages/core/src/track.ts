import { metresBetween, placeAt, type LocationPoint, type LocationTrack, type Place, type TrackPoint, type TrackStay } from "@midna/protocol";

/**
 * Where the user went, drawn from the phone's raw fixes (docs/location.md):
 * the fixes are kept as they came; this only decides what the map draws.
 *
 * 1. One fix a moment: fixes at the same instant (a geofence's arrive or
 *    leave beside the fix that caused it) keep the most accurate.
 * 2. Poor fixes out: worse than MAX_ACCURACY_M (a "significant change" fix
 *    can be off by a kilometre), or reached faster than MAX_SPEED_MPS.
 * 3. Spikes out: a fix far from both its neighbours while they are close
 *    to each other, within minutes: the line out and straight back.
 * 4. Stays: a watched place from the phone's arrive to its leave (indoors
 *    it sends few fixes), STAY_MIN_MS or more inside a saved place's circle, or within
 *    STAY_RADIUS_M of one spot elsewhere, becomes one point: the place's
 *    centre, or the spot's.
 * 5. Gaps: no line across GAP_MS without fixes, unless it ends where it
 *    began.
 * 6. Jitter: what moves is smoothed over its neighbours, weighted by
 *    accuracy, and points closer than MIN_STEP_M to the last are left out.
 */

export const MAX_ACCURACY_M = 50;
/** About 160 km/h: faster is a bad fix, not a trip. */
export const MAX_SPEED_MPS = 45;
/** Out and back by more than this, with its neighbours close: a spike, at walking scale too. */
const SPIKE_M = 30;
const SPIKE_MS = 10 * 60_000;
export const STAY_RADIUS_M = 40;
export const STAY_MIN_MS = 5 * 60_000;
export const GAP_MS = 15 * 60_000;
const GAP_M = 100;
const MIN_STEP_M = 8;

type Fix = Pick<LocationPoint, "at" | "lat" | "lon" | "accuracy" | "id">;

const acc = (f: Fix) => f.accuracy ?? 30;

/** Steps 1 to 3: the fixes worth drawing, oldest first, and how many of each kind were left out. */
export function goodFixes<F extends Fix>(raw: F[]): { fixes: F[]; dropped: LocationTrack["dropped"] } {
  const dropped = { duplicates: 0, inaccurate: 0, jumps: 0 };
  const sorted = [...raw].sort((a, b) => a.at - b.at || a.id - b.id);
  const once: F[] = [];
  for (const f of sorted) {
    const last = once.at(-1);
    if (last && last.at === f.at) {
      dropped.duplicates++;
      if (acc(f) < acc(last)) once[once.length - 1] = f;
      continue;
    }
    once.push(f);
  }
  const fine = once.filter((f) => acc(f) <= MAX_ACCURACY_M);
  dropped.inaccurate = once.length - fine.length;
  const tooFast = (a: Fix, b: Fix) => metresBetween(a, b) / Math.max(1, (b.at - a.at) / 1000) > MAX_SPEED_MPS;
  let kept: F[] = [];
  for (let i = 0; i < fine.length; i++) {
    const f = fine[i]!;
    // Too fast from the last one kept, but in step with the next: the last one kept was the wrong one (it can claim to be accurate).
    while (kept.length && tooFast(kept.at(-1)!, f)) {
      const next = fine[i + 1];
      if (next && !tooFast(f, next) && tooFast(kept.at(-1)!, next)) {
        kept.pop();
        dropped.jumps++;
        continue;
      }
      break;
    }
    const last = kept.at(-1);
    if (last && tooFast(last, f)) {
      dropped.jumps++;
      continue;
    }
    kept.push(f);
  }
  // Out and straight back: drop the far one, and look again, since its neighbours are now each other's.
  for (let changed = true; changed; ) {
    changed = false;
    const next: F[] = [];
    for (let i = 0; i < kept.length; i++) {
      const a = next.at(-1);
      const b = kept[i]!;
      const c = kept[i + 1];
      if (a && c && c.at - a.at <= SPIKE_MS) {
        const ab = metresBetween(a, b);
        const bc = metresBetween(b, c);
        if (ab > SPIKE_M && bc > SPIKE_M && metresBetween(a, c) < 0.5 * Math.min(ab, bc)) {
          dropped.jumps++;
          changed = true;
          continue;
        }
      }
      next.push(b);
    }
    kept = next;
  }
  return { fixes: kept, dropped };
}

const mean = (fs: Fix[]) => ({ lat: fs.reduce((s, f) => s + f.lat, 0) / fs.length, lon: fs.reduce((s, f) => s + f.lon, 0) / fs.length });

/** A run of fixes: a stay at one spot, or a single fix on the way. */
type Run = { stay: TrackStay } | { fix: Fix };

/** Step 4: stays found greedily, each run of fixes within STAY_RADIUS_M of its running centre for STAY_MIN_MS or more. */
function runs(fixes: Fix[], places: Place[]): Run[] {
  const out: Run[] = [];
  let i = 0;
  while (i < fixes.length) {
    let j = i + 1;
    let centre = { lat: fixes[i]!.lat, lon: fixes[i]!.lon };
    // In a saved place: everything until it leaves the place's circle is the place (pottering about at home is home).
    const inside = placeAt(places, fixes[i]!);
    if (inside) {
      while (j < fixes.length && metresBetween(inside, fixes[j]!) <= inside.radius) j++;
      centre = inside;
    } else {
      while (j < fixes.length && metresBetween(centre, fixes[j]!) <= STAY_RADIUS_M) {
        centre = mean(fixes.slice(i, j + 1));
        j++;
      }
    }
    const group = fixes.slice(i, j);
    if (group.at(-1)!.at - group[0]!.at >= STAY_MIN_MS) {
      const place = placeAt(places, centre);
      const at = place ?? centre;
      const last = out.at(-1);
      // Back at the same place after a blip: one stay.
      if (place && last && "stay" in last && last.stay.placeId === place.id) last.stay.to = group.at(-1)!.at;
      else out.push({ stay: { lat: at.lat, lon: at.lon, from: group[0]!.at, to: group.at(-1)!.at, placeId: place?.id ?? null, placeName: place?.name ?? null } });
      i = j;
    } else {
      out.push({ fix: fixes[i]! });
      i++;
    }
  }
  return out;
}

/** Step 6: a moving fix averaged with its neighbours, the more accurate counting more. */
function smooth(fs: Fix[]): TrackPoint[] {
  return fs.map((f, k) => {
    const near = [fs[k - 2], fs[k - 1], f, f, fs[k + 1], fs[k + 2]].filter((x): x is Fix => !!x);
    const w = near.map((x) => 1 / Math.max(5, acc(x)) ** 2);
    const sum = w.reduce((s, x) => s + x, 0);
    return { at: f.at, lat: near.reduce((s, x, n) => s + x.lat * w[n]!, 0) / sum, lon: near.reduce((s, x, n) => s + x.lon * w[n]!, 0) / sum };
  });
}

/** The track for the map: lines to draw (none across a gap) and the stays along them. */
/** How far outside a watched place's circle a fix during its visit still counts as there: indoors, fixes stray. */
const VISIT_SLACK_M = 100;

/**
 * The phone's own word on watched places: from an arrive to the leave that
 * follows it, it was there, even when it sent no fix in between (indoors it
 * hardly does: on Dec 8 two fixes in an hour and a half at the gym).
 */
export function visitsOf(raw: LocationPoint[], places: Place[]): TrackStay[] {
  const byId = new Map(places.map((p) => [p.id, p]));
  const events = raw.filter((p) => (p.source === "arrive" || p.source === "leave") && p.place_id !== null && byId.has(p.place_id)).sort((a, b) => a.at - b.at);
  const out: TrackStay[] = [];
  const open = new Map<number, number>();
  for (const e of events) {
    if (e.source === "arrive") {
      if (!open.has(e.place_id!)) open.set(e.place_id!, e.at);
      continue;
    }
    const from = open.get(e.place_id!);
    if (from === undefined) continue;
    open.delete(e.place_id!);
    const p = byId.get(e.place_id!)!;
    if (e.at - from >= STAY_MIN_MS) out.push({ lat: p.lat, lon: p.lon, from, to: e.at, placeId: p.id, placeName: p.name });
  }
  return out;
}

export function trackOf(raw: LocationPoint[], places: Place[], span: { from: number; to: number }): LocationTrack {
  const { fixes: good, dropped } = goodFixes(raw);
  // A visit takes in its own fixes (near the place, during it); the rest are read for stays and the way between.
  const visits = visitsOf(raw, places);
  const byId = new Map(places.map((p) => [p.id, p]));
  const fixes = good.filter((f) => !visits.some((v) => f.at >= v.from && f.at <= v.to && metresBetween(v, f) <= byId.get(v.placeId!)!.radius + VISIT_SLACK_M));
  const parts: Run[] = [...runs(fixes, places), ...visits.map((stay) => ({ stay }))].sort((a, b) => ("stay" in a ? a.stay.from : a.fix.at) - ("stay" in b ? b.stay.from : b.fix.at));
  // The same place twice in a row (a visit and the fixes beside it): one stay.
  for (let k = parts.length - 1; k > 0; k--) {
    const a = parts[k - 1]!;
    const b = parts[k]!;
    if ("stay" in a && "stay" in b && a.stay.placeId !== null && a.stay.placeId === b.stay.placeId) {
      a.stay.from = Math.min(a.stay.from, b.stay.from);
      a.stay.to = Math.max(a.stay.to, b.stay.to);
      parts.splice(k, 1);
    }
  }
  const stays = parts.flatMap((r) => ("stay" in r ? [r.stay] : []));
  // The vertices in order: a stay is where its line arrives and where it leaves; moving fixes are smoothed in their stretch.
  const vertices: TrackPoint[] = [];
  let moving: Fix[] = [];
  const flush = () => {
    vertices.push(...smooth(moving));
    moving = [];
  };
  for (const r of parts) {
    if ("fix" in r) {
      moving.push(r.fix);
      continue;
    }
    flush();
    vertices.push({ at: r.stay.from, lat: r.stay.lat, lon: r.stay.lon }, { at: r.stay.to, lat: r.stay.lat, lon: r.stay.lon });
  }
  flush();
  const segments: TrackPoint[][] = [];
  let seg: TrackPoint[] = [];
  for (const v of vertices) {
    const last = seg.at(-1);
    if (last && v.at - last.at > GAP_MS && metresBetween(last, v) > GAP_M) {
      segments.push(seg);
      seg = [];
    }
    const kept = seg.at(-1);
    // Too close to draw: the point kept stands for this one too, so a gap is measured from the latest time here (a long stay is not a gap).
    if (kept && metresBetween(kept, v) < MIN_STEP_M) {
      kept.at = v.at;
      continue;
    }
    seg.push({ ...v });
  }
  segments.push(seg);
  return { from: span.from, to: span.to, segments: segments.filter((s) => s.length > 1), stays, raw: raw.length, dropped };
}
