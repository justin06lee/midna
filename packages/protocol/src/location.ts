import { z } from "zod";

/**
 * Where the user is, as their phone reports it: precise background fixes
 * every few tens of metres while it moves (iOS pauses them while it sits
 * still), iOS's significant location changes (about 500 m) as the net when
 * iOS has stopped the app, arriving at or leaving a saved place, a fix each
 * time the app is opened, and one when midna asks (a silent push). The
 * phone sends its points to midna's host and nowhere else; the host keeps
 * every one. After 0.13.2; "precise" and "requested" after 0.13.3.
 */

/**
 * What made the phone report: a precise background fix while moving, a
 * significant change, arriving at or leaving a saved place, the app being
 * opened, or midna asking.
 */
export const LocationSource = z.enum(["precise", "significant", "arrive", "leave", "app", "requested"]);
export type LocationSource = z.infer<typeof LocationSource>;

/** One fix, as the phone took it. */
export const LocationFix = z.object({
  /** When the phone took the fix, ms since the epoch (not when it was sent: a fix can wait for a connection). */
  at: z.number().int().positive(),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  /** Horizontal accuracy, metres. */
  accuracy: z.number().nonnegative().max(1e7).nullable().optional(),
  altitude: z.number().min(-1e5).max(1e5).nullable().optional(),
  /** Metres per second; null when the phone didn't know. */
  speed: z.number().nonnegative().max(1e4).nullable().optional(),
  source: LocationSource,
  /** For "arrive" and "leave": the saved place's id. */
  place: z.number().int().positive().optional(),
});
export type LocationFix = z.infer<typeof LocationFix>;

/** POST /v1/location: what the phone has gathered since it last got through, oldest first. The same fix twice is kept once. */
export const LocationReport = z.object({ fixes: z.array(LocationFix).min(1).max(1000) });
export type LocationReport = z.infer<typeof LocationReport>;

/**
 * What kind of place it is. It sets a new place's size (CATEGORY_RADIUS),
 * which is what "at" means there: a PC bang is a room, a park is a park.
 */
export const PLACE_CATEGORIES = ["home", "work", "school", "gym", "cafe", "restaurant", "shop", "pc_bang", "mosque", "park", "transit", "health", "other"] as const;
export const PlaceCategory = z.enum(PLACE_CATEGORIES);
export type PlaceCategory = z.infer<typeof PlaceCategory>;
/** A new place's radius by its kind, metres: roughly the building and its door, so a place next door isn't mistaken for it. */
export const CATEGORY_RADIUS: Record<PlaceCategory, number> = {
  home: 60, work: 100, school: 200, gym: 50, cafe: 30, restaurant: 30, shop: 40, pc_bang: 30, mosque: 50, park: 250, transit: 80, health: 60, other: 50,
};
export const CATEGORY_LABEL: Record<PlaceCategory, string> = {
  home: "Home", work: "Work", school: "School", gym: "Gym", cafe: "Café", restaurant: "Restaurant", shop: "Shop", pc_bang: "PC bang", mosque: "Mosque", park: "Park", transit: "Transit", health: "Health", other: "Other",
};

/**
 * A saved place. A watched one (home, the office, the gym: where the user
 * goes often) is a geofence on the phone, which says when they arrive or
 * leave; at most MAX_PLACES. A bookmark (watched false) is only a pin:
 * midna knows it, the map shows it, and "at" judges it, without limit.
 * After 0.13.18 a place carries its kind, notes, who saved it and the rest;
 * earlier hosts send only id, name, lat, lon, radius and the times.
 */
export interface Place {
  id: number;
  name: string;
  lat: number;
  lon: number;
  /** Metres: how near counts as being there. The phone's geofence is never smaller than PLACE_FENCE_MIN (see fence). */
  radius: number;
  created_at: number;
  updated_at: number;
  category?: PlaceCategory | null;
  /** Anything worth knowing about it; for midna's bookmarks, why midna saved it. */
  notes?: string | null;
  /** Who saved it. */
  added_by?: "user" | "midna";
  /** Opening hours, as written ("Mon–Fri 10:00–22:00"). */
  hours?: string | null;
  address?: string | null;
  /** Where it came from in a place search: "kakao:<id>". */
  ext_ref?: string | null;
  /** Something to do there, for when the user is near ("buy an HDMI cable"): an errand. midna mentions it when they pass by. */
  remind?: string | null;
  /** The phone watches it (arrive/leave). Hosts before 0.13.18 watch every place. */
  watched?: boolean;
}

/** A bookmark no smaller than this: a fix is rarely better. */
export const PLACE_RADIUS_MIN = 15;
/** iOS watches a region no smaller than this reliably: a watched place's geofence is at least this, however small the place. */
export const PLACE_FENCE_MIN = 100;
export const PLACE_RADIUS_MAX = 2_000;
export const PLACE_RADIUS_DEFAULT = 150;
/** iOS watches at most 20 regions per app, and the phone keeps one for itself: where it stopped, to wake the precise fixes when it moves on. */
export const MAX_PLACES = 19;

/** The radius the phone watches a place at. */
export const fence = (p: Pick<Place, "radius">): number => Math.max(p.radius, PLACE_FENCE_MIN);

/** POST /v1/places: a new place, or one already named so moved; PATCH /v1/places/:id changes any of it. */
export const PlaceSave = z.object({
  name: z.string().trim().min(1).max(80),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radius: z.number().min(PLACE_RADIUS_MIN).max(PLACE_RADIUS_MAX).optional(),
  category: PlaceCategory.nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  hours: z.string().trim().max(200).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  ext_ref: z.string().trim().max(200).nullable().optional(),
  remind: z.string().trim().max(300).nullable().optional(),
  /** Have the phone watch it. A new place from the API is watched unless this says not. */
  watched: z.boolean().optional(),
});
export type PlaceSave = z.input<typeof PlaceSave>;
export const PlacePatch = PlaceSave.partial().refine((p) => Object.values(p).some((v) => v !== undefined), "nothing to change");
export type PlacePatch = z.input<typeof PlacePatch>;

/** A fix as midna keeps it. */
export interface LocationPoint {
  id: number;
  at: number;
  lat: number;
  lon: number;
  accuracy: number | null;
  altitude: number | null;
  speed: number | null;
  source: LocationSource;
  /** The saved place it was in (or, for "leave", the one left), as the places were then. */
  place_id: number | null;
  place_name: string | null;
  received_at: number;
}

/** GET /v1/location: the latest fix, the saved place it is in (watched or a bookmark), since when, how many fixes midna keeps, and the watched places. */
export interface LocationState {
  latest: LocationPoint | null;
  /** The saved place the user is in now, judged from the latest fix. */
  place: Place | null;
  /** Since when they have been in it: the first of the latest run of fixes inside it. */
  since: number | null;
  points: number;
  /** The watched places, each radius its geofence (see fence), as the phone watches them. */
  places: Place[];
}

/** POST /v1/location's answer: how many fixes were new, and the places to watch (each radius its geofence), so the phone keeps its geofences current. */
export interface LocationReceipt {
  kept: number;
  places: Place[];
}

/**
 * POST /v1/location/token: a token that can only report this phone's
 * location (POST /v1/location), and nothing else. The phone keeps it where
 * it can be read while the phone is locked, which is when most fixes come;
 * the pairing's own token stays readable only while it is unlocked. A new
 * one retires the last; unpairing the phone retires it too.
 */
export interface LocationToken {
  deviceId: string;
  token: string;
}

const EARTH_M = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Metres between two points, on a sphere (haversine): plenty for places a few hundred metres across. */
/** A point the map draws a track through. */
export interface TrackPoint {
  at: number;
  lat: number;
  lon: number;
}

/** A while spent in one spot: the saved place's centre when it was in one. */
export interface TrackStay {
  lat: number;
  lon: number;
  from: number;
  to: number;
  placeId: number | null;
  placeName: string | null;
}

/** Where the user went in a span, cleaned for the map (core/track.ts); the raw fixes stay as they came. After 0.13.24. */
export interface LocationTrack {
  from: number;
  to: number;
  /** Lines to draw, each one unbroken; none crosses a long gap. */
  segments: TrackPoint[][];
  stays: TrackStay[];
  /** Raw fixes in the span, and how many were left out of the drawing, by why. */
  raw: number;
  dropped: { duplicates: number; inaccurate: number; jumps: number };
}

export function metresBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The saved place a point is in. Where places overlap, the smallest wins (the PC bang, not the gym next door, nor the neighbourhood around both), then the nearest centre. */
export function placeAt<P extends Pick<Place, "lat" | "lon" | "radius">>(places: P[], point: { lat: number; lon: number }): P | null {
  let best: { p: P; d: number } | null = null;
  for (const p of places) {
    const d = metresBetween(p, point);
    if (d > p.radius) continue;
    if (!best || p.radius < best.p.radius || (p.radius === best.p.radius && d < best.d)) best = { p, d };
  }
  return best?.p ?? null;
}

/** GET /v1/location/history?from=&to=&limit=: the fixes taken in a span, oldest first (the latest `limit`, at most 5000, when there are more). */
export interface LocationHistory {
  from: number;
  to: number;
  total: number;
  points: LocationPoint[];
}

/**
 * Suggestions midna makes from where the user is. Each kind can be muted
 * from the app; midna's suggest tool refuses a muted kind, refuses in quiet
 * hours and during a confirmed calendar block, and keeps to SUGGESTION_LIMITS.
 */
export const SUGGESTION_KINDS = ["prayer", "errand", "leave_now", "nearby", "other"] as const;
export const SuggestionKind = z.enum(SUGGESTION_KINDS);
export type SuggestionKind = z.infer<typeof SuggestionKind>;
export const SUGGESTION_LABEL: Record<SuggestionKind, { title: string; detail: string }> = {
  prayer: { title: "Prayer", detail: "When it's time to pray and you're out: the nearest masjid or a quiet spot" },
  errand: { title: "Errands", detail: "Passing a place with something to do there" },
  leave_now: { title: "Time to leave", detail: "When you need to set off for a calendar block" },
  nearby: { title: "Nearby", detail: "Something near you that ties to your plans" },
  other: { title: "Other", detail: "Anything else from where you are" },
};
/** At most this many a day, and per kind no closer than gapMinutes; any two at least anyGapMinutes apart. */
export const SUGGESTION_LIMITS = { perDay: 3, gapMinutes: 120, anyGapMinutes: 30 } as const;

/** A suggestion midna made, or an occasion it was woken for and let pass. */
export interface Suggestion {
  id: number;
  kind: SuggestionKind;
  /** What it was about: "place:12", "event:40". */
  ref: string | null;
  text: string | null;
  at: number;
  state: "woke" | "sent";
}

/** GET /v1/suggestions: each kind and whether it is muted, the limits, and the latest suggestions. PUT /v1/suggestions sets the mutes. */
export interface SuggestionsState {
  kinds: Array<{ kind: SuggestionKind; title: string; detail: string; muted: boolean }>;
  limits: typeof SUGGESTION_LIMITS;
  recent: Suggestion[];
}
export const SuggestionMutes = z.object({ muted: z.array(SuggestionKind) });
export type SuggestionMutes = z.infer<typeof SuggestionMutes>;
