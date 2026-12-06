import type { Database } from "bun:sqlite";
import { SUGGESTION_KINDS, SUGGESTION_LABEL, SUGGESTION_LIMITS, metresBetween, type Suggestion, type SuggestionKind, type SuggestionsState } from "@midna/protocol";
import type { Location } from "./location.ts";
import type { Planning } from "./planning.ts";
import { DAY, HOUR, MINUTE, afterQuietHours, startOfLocalDay } from "./time.ts";

/**
 * Suggestions midna makes from where the user is (docs/location.md), held to
 * rules in code so they stay relevant and never pile up: a kind the user
 * muted is refused, as is anything in quiet hours or during a confirmed
 * calendar block, and SUGGESTION_LIMITS caps how many and how close.
 *
 * Waking midna costs a model turn, so the scheduler wakes it only when a
 * plain check finds an occasion (candidates): an errand saved on a place
 * the user is near, or a confirmed block elsewhere they must leave for
 * soon. midna then decides whether it's worth saying.
 */

const MUTED_KEY = "state:suggestions.muted";
/** An errand's place counts as near within this, or its own radius if larger. */
export const ERRAND_NEAR_M = 300;
/** The same errand isn't raised again for this long. */
export const ERRAND_AGAIN_MS = 3 * DAY;
/** Door to door in town, a rough speed, and the slack added to it. */
const TRAVEL_KMH = 20;
const TRAVEL_SLACK_MS = 10 * MINUTE;
/** A block this near needs no nudge to leave. */
const LEAVE_NEAR_M = 500;
/** How far ahead the leave check looks, and how early before the time to leave it speaks. */
const LEAVE_LOOKAHEAD_MS = 3 * HOUR;
const LEAVE_EARLY_MS = 10 * MINUTE;
/** A fix older than this says nothing about passing by. */
const ERRAND_FIX_MAX_MS = 2 * HOUR;
/** Older than this, a fix isn't where the user is. */
const FIX_MAX_MS = 6 * HOUR;

/** An occasion for a suggestion the scheduler found: what kind, what it is about, and in words for midna. */
export interface Candidate {
  kind: SuggestionKind;
  ref: string;
  why: string;
}

type Row = { id: number; kind: SuggestionKind; ref: string | null; text: string | null; at: number; state: "woke" | "sent" };

export class Suggestions {
  constructor(
    private readonly db: Database,
    private readonly deps: { location: Location; planning: Planning; settings: () => { timezone: string; quietHours: { start: string; end: string } | null } },
  ) {}

  muted(): SuggestionKind[] {
    const row = this.db.query("SELECT value FROM settings WHERE key = $k").get({ k: MUTED_KEY }) as { value: string } | null;
    const kinds = row ? (JSON.parse(row.value) as string[]) : [];
    return SUGGESTION_KINDS.filter((k) => kinds.includes(k));
  }

  setMuted(kinds: SuggestionKind[]): SuggestionKind[] {
    const keep = SUGGESTION_KINDS.filter((k) => kinds.includes(k));
    this.db.query("INSERT INTO settings (key, value) VALUES ($k, $v) ON CONFLICT(key) DO UPDATE SET value = $v").run({ k: MUTED_KEY, v: JSON.stringify(keep) });
    return keep;
  }

  /** Why a suggestion of this kind can't go out now, or null when it can. */
  refusal(kind: SuggestionKind, now = Date.now()): string | null {
    if (this.muted().includes(kind)) return `the user muted ${SUGGESTION_LABEL[kind].title.toLowerCase()} suggestions in the app`;
    const s = this.deps.settings();
    if (afterQuietHours(now, s.timezone, s.quietHours) > now) return "it's quiet hours";
    // Leaving for a block is about the next one, so a block in progress doesn't hold it back.
    if (kind !== "leave_now") {
      const busy = this.deps.planning.events(now, now + 1).find((e) => e.status === "confirmed" && !e.all_day && e.starts_at <= now && (e.ends_at ?? e.starts_at) > now);
      if (busy) return `the user is in a confirmed block ("${busy.title}")`;
    }
    const sent = this.since(startOfLocalDay(now, s.timezone), "sent");
    if (sent.length >= SUGGESTION_LIMITS.perDay) return `already ${sent.length} suggestions today (at most ${SUGGESTION_LIMITS.perDay})`;
    const last = this.since(now - SUGGESTION_LIMITS.gapMinutes * MINUTE, "sent").find((r) => r.kind === kind);
    if (last) return `a ${kind} suggestion went out ${Math.round((now - last.at) / MINUTE)} min ago (at most one per ${SUGGESTION_LIMITS.gapMinutes / 60} h)`;
    const any = this.since(now - SUGGESTION_LIMITS.anyGapMinutes * MINUTE, "sent")[0];
    if (any) return `a suggestion went out ${Math.round((now - any.at) / MINUTE)} min ago (at least ${SUGGESTION_LIMITS.anyGapMinutes} min apart)`;
    return null;
  }

  record(s: { kind: SuggestionKind; ref?: string | null; text?: string | null; state: "woke" | "sent"; outboxId?: number | null }, now = Date.now()): Suggestion {
    const r = this.db
      .query("INSERT INTO suggestions (kind, ref, text, at, state, outbox_id) VALUES ($kind, $ref, $text, $at, $state, $outbox) RETURNING id, kind, ref, text, at, state")
      .get({ kind: s.kind, ref: s.ref ?? null, text: s.text ?? null, at: now, state: s.state, outbox: s.outboxId ?? null }) as Row;
    return r;
  }

  recent(limit = 20): Suggestion[] {
    return this.db.query("SELECT id, kind, ref, text, at, state FROM suggestions ORDER BY at DESC, id DESC LIMIT $limit").all({ limit }) as Row[];
  }

  view(): SuggestionsState {
    const muted = this.muted();
    return {
      kinds: SUGGESTION_KINDS.map((kind) => ({ kind, ...SUGGESTION_LABEL[kind], muted: muted.includes(kind) })),
      limits: SUGGESTION_LIMITS,
      recent: this.recent(10).filter((r) => r.state === "sent"),
    };
  }

  private since(from: number, state: "woke" | "sent"): Row[] {
    return this.db.query("SELECT id, kind, ref, text, at, state FROM suggestions WHERE at >= $from AND state = $state ORDER BY at DESC").all({ from, state }) as Row[];
  }

  private wokeFor(ref: string, since: number): boolean {
    return !!this.db.query("SELECT 1 FROM suggestions WHERE ref = $ref AND at >= $since LIMIT 1").get({ ref, since });
  }

  /**
   * Occasions worth waking midna for, now: plain checks, no model. Each is
   * found once (an errand again after ERRAND_AGAIN_MS), only while its kind
   * may go out, and none while midna was woken for one in the last
   * anyGapMinutes or twice the daily limit has been woken today.
   */
  candidates(now = Date.now()): Candidate[] {
    const { location, planning } = this.deps;
    const fix = location.latest();
    if (!fix || now - fix.at > FIX_MAX_MS) return [];
    const tz = this.deps.settings().timezone;
    const woke = this.since(startOfLocalDay(now, tz), "woke");
    if (woke.length >= 2 * SUGGESTION_LIMITS.perDay) return [];
    if (woke.some((r) => r.at > now - SUGGESTION_LIMITS.anyGapMinutes * MINUTE)) return [];
    const out: Candidate[] = [];
    const places = location.allPlaces();
    const m = (d: number) => (d < 1000 ? `${Math.round(d)} m` : `${(d / 1000).toFixed(1)} km`);

    if (now - fix.at <= ERRAND_FIX_MAX_MS) {
      for (const p of places) {
        if (!p.remind) continue;
        const d = metresBetween(p, fix);
        const ref = `errand:place:${p.id}`;
        if (d > Math.max(p.radius, ERRAND_NEAR_M) || this.wokeFor(ref, now - ERRAND_AGAIN_MS)) continue;
        out.push({ kind: "errand", ref, why: `the user is ${m(d)} from ${p.name} (place ${p.id}), where there's an errand: "${p.remind}"` });
      }
    }

    for (const e of planning.events(now, now + LEAVE_LOOKAHEAD_MS)) {
      if (e.status !== "confirmed" || e.all_day || e.starts_at <= now || !e.location) continue;
      const where = e.location.toLowerCase();
      const p = places.find((x) => where.includes(x.name.toLowerCase()) || (x.address && where.includes(x.address.toLowerCase())));
      if (!p) continue;
      const d = metresBetween(p, fix);
      if (d < LEAVE_NEAR_M) continue;
      const travel = (d / 1000 / TRAVEL_KMH) * HOUR + TRAVEL_SLACK_MS;
      const leaveAt = e.starts_at - travel;
      const ref = `leave:event:${e.id}@${e.starts_at}`;
      if (now < leaveAt - LEAVE_EARLY_MS || this.wokeFor(ref, 0)) continue;
      out.push({ kind: "leave_now", ref, why: `"${e.title}" (event ${e.id}) starts in ${Math.round((e.starts_at - now) / MINUTE)} min at ${p.name}, ${m(d)} from the user's last fix; about ${Math.round(travel / MINUTE)} min to get there` });
    }

    return out.filter((c) => this.refusal(c.kind, now) === null);
  }
}
