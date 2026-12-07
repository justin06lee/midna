import type { Database } from "bun:sqlite";

/**
 * How strongly a fact holds, counted from what the user said (docs/memory.md;
 * the idea is gusteau's): each time they say it in their own words is one
 * for it, each time they say otherwise is one against. Support is for minus
 * against; strength follows from it — "lean" once, "strong" twice or said
 * with an always/never, "hard" four times. A hard one is a rule: it is shown
 * every turn with the playbook. Said otherwise until nothing supports it, a
 * fact is flagged for revising; never removed by this.
 *
 * And what midna offered that the user turned down: what was tried, what
 * they said, what they went with instead. Shown every turn, so it isn't
 * offered again; retired with a reason when they change their mind.
 */

export type Strength = "lean" | "strong" | "hard";
export interface EvidenceRow { id: number; fact_id: number; quote: string; against: number; at: number }
export interface FactSupport { support: number; for: number; against: number; strength: Strength; said: string | null; saidAt: number | null }
export interface TurnedDown { id: number; tried: string; said: string; instead: string | null; at: number; retired_at: number | null; retired_why: string | null }

/** Words that make a single saying a strong one. */
const STRONG = /\b(always|never|hate|love|every time|from now on|don'?t ever|stop)\b|항상|절대|매번/i;
export const HARD_AT = 4;

export function strengthOf(support: number, quotes: string[]): Strength {
  if (support >= HARD_AT) return "hard";
  if (support >= 2 || (support >= 1 && quotes.some((q) => STRONG.test(q)))) return "strong";
  return "lean";
}

export class Evidence {
  constructor(private readonly db: Database) {}

  /** One more saying of a fact (or of its opposite, `against`). What it now stands at. */
  add(factId: number, e: { quote: string; against?: boolean }, now = Date.now()): FactSupport {
    const quote = e.quote.trim();
    if (!quote) throw new Error("evidence needs the user's words");
    const fact = this.db.query("SELECT id, pinned, flag FROM facts WHERE id = $id").get({ id: factId }) as { id: number; pinned: number; flag: string | null } | null;
    if (!fact) throw new Error(`no fact #${factId}`);
    this.db.query("INSERT INTO fact_evidence (fact_id, quote, against, at) VALUES ($f, $q, $a, $at)").run({ f: factId, q: quote, a: e.against ? 1 : 0, at: now });
    const s = this.of(factId);
    // Said otherwise until nothing holds it up: flag it to be revised (the user's own words, not a guess). Pinned or not, nothing is removed here.
    if (e.against && s.support <= 0 && !fact.flag) this.db.query("UPDATE facts SET flag = $flag WHERE id = $id").run({ id: factId, flag: `the user said otherwise: "${quote.slice(0, 200)}"` });
    return s;
  }

  of(factId: number): FactSupport {
    return this.many([factId]).get(factId) ?? { support: 0, for: 0, against: 0, strength: "lean", said: null, saidAt: null };
  }

  /** Support for each of these facts; one without evidence isn't in the map. */
  many(factIds: number[]): Map<number, FactSupport> {
    const out = new Map<number, FactSupport>();
    if (!factIds.length) return out;
    const rows = this.db
      .query(`SELECT * FROM fact_evidence WHERE fact_id IN (${factIds.map((_, i) => `$i${i}`).join(",")}) ORDER BY at`)
      .all(Object.fromEntries(factIds.map((id, i) => [`i${i}`, id])) as never) as EvidenceRow[];
    const by = new Map<number, EvidenceRow[]>();
    for (const r of rows) by.set(r.fact_id, [...(by.get(r.fact_id) ?? []), r]);
    for (const [id, list] of by) {
      const pro = list.filter((r) => !r.against);
      const con = list.length - pro.length;
      const support = pro.length - con;
      const last = list[list.length - 1]!;
      out.set(id, { support, for: pro.length, against: con, strength: strengthOf(support, pro.map((r) => r.quote)), said: last.quote, saidAt: last.at });
    }
    return out;
  }

  /** The facts that hold hard: rules the user has said again and again. */
  hard(): number[] {
    const ids = (this.db.query("SELECT DISTINCT e.fact_id AS id FROM fact_evidence e JOIN facts f ON f.id = e.fact_id WHERE f.archived_at IS NULL AND f.superseded_by IS NULL").all() as Array<{ id: number }>).map((r) => r.id);
    return [...this.many(ids)].filter(([, s]) => s.strength === "hard").map(([id]) => id);
  }

  // ── what the user turned down ─────────────────────────────────────────
  turnDown(t: { tried: string; said: string; instead?: string | null }, now = Date.now()): TurnedDown {
    if (!t.tried.trim() || !t.said.trim()) throw new Error("say what was tried and what the user said");
    return this.db
      .query("INSERT INTO turned_down (tried, said, instead, at) VALUES ($tried, $said, $instead, $at) RETURNING *")
      .get({ tried: t.tried.trim(), said: t.said.trim(), instead: t.instead?.trim() || null, at: now }) as TurnedDown;
  }

  /** The turn-downs still standing, newest first. */
  turnedDown(limit = 50): TurnedDown[] {
    return this.db.query("SELECT * FROM turned_down WHERE retired_at IS NULL ORDER BY at DESC, id DESC LIMIT $limit").all({ limit }) as TurnedDown[];
  }

  /** The user changed their mind: it may be offered again. Kept, with why. */
  retire(id: number, why: string, now = Date.now()): boolean {
    return this.db.query("UPDATE turned_down SET retired_at = $now, retired_why = $why WHERE id = $id AND retired_at IS NULL").run({ id, why, now }).changes > 0;
  }
}
