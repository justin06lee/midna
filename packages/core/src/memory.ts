import type { Database } from "bun:sqlite";
import { ftsQuery } from "./planning.ts";
import { readsLikeStatus, similarity, words } from "./similar.ts";
import { DAY } from "./time.ts";

/**
 * Semantic memory. A fact is one small claim with an importance; its strength
 * decays with disuse at a rate set by that importance, is renewed every time
 * it is recalled, and holds while the fact is tied to something still alive
 * (an active goal, an open commitment, a person). Weak facts are archived —
 * out of recall, not deleted. Contradicted facts are superseded, keeping the
 * history ("lived in X until …").
 *
 * Provenance (docs/memory.md): `evidence` says where a fact came from in
 * words; `verified_at`/`verified_by`, when a source — the user, a row, a
 * message, never another memory — last confirmed it; `reviewed_at`, when the
 * nightly dream last looked; `flag`, why a pinned fact needs the user's eyes.
 */

export type FactKind = "identity" | "preference" | "relationship" | "pattern" | "context" | "procedure" | "world";
export const FACT_KINDS: FactKind[] = ["identity", "preference", "relationship", "pattern", "context", "procedure", "world"];
export type LinkEntity = "goal" | "person" | "task" | "commitment" | "decision";

export interface Fact {
  id: number;
  content: string;
  kind: FactKind;
  importance: number;
  pinned: number;
  source: string | null;
  superseded_by: number | null;
  created_at: number;
  last_used_at: number;
  use_count: number;
  archived_at: number | null;
  archive_reason: string | null;
  evidence: string | null;
  verified_at: number | null;
  verified_by: string | null;
  reviewed_at: number | null;
  flag: string | null;
  /** When the flag was raised: a pin flagged and left unanswered past PIN_FLAG_GRACE_MS is unpinned by the dream. */
  flagged_at: number | null;
}

export interface ScoredFact extends Fact {
  strength: number;
  links: Array<{ entity: LinkEntity; entity_id: number }>;
}

/** Days until an unused fact's strength halves, by importance 1–10. */
const HALF_LIFE_DAYS = [0, 3, 7, 10, 14, 30, 45, 90, 180, 365, 730];
/**
 * The half-life by kind: who the user is and what they like hold for years;
 * context (what is going on now) and the world go stale within weeks, and a
 * procedure sits between. Importance 7 context halves in about 3 weeks and is
 * gone in about 3 months unless used; importance 7 identity takes years.
 */
export const KIND_HALF_LIFE: Record<FactKind, number> = { identity: 2, relationship: 1.5, preference: 1.5, pattern: 1, procedure: 0.75, world: 0.5, context: 0.25 };
/**
 * An unconfirmed fact nobody recalls is archived after this long unused,
 * by kind, whatever its strength: a guess that never earned a check or a use
 * doesn't get to sit in memory for a year.
 */
export const UNCONFIRMED_TTL_DAYS: Record<FactKind, number> = { context: 30, world: 60, procedure: 90, pattern: 120, preference: 180, relationship: 180, identity: 365 };
/** Kinds a link to a long-horizon goal (life, years, year) can keep alive: what lasts as long as such a goal does. */
const DURABLE: FactKind[] = ["identity", "preference", "relationship", "pattern"];
/** At most this many pinned facts: every one is in every system prompt. */
export const PIN_CAP = 20;
/** A pin the dream flagged and nobody answered in this long is unpinned (not changed, not archived). */
export const PIN_FLAG_GRACE_MS = 14 * DAY;
/** At or above this overlap with a live fact, remember() won't add a second one. */
export const WRITE_DUPLICATE = 0.8;
/** Below this an unpinned, unlinked fact is archived by maintenance. */
export const ARCHIVE_BELOW = 0.05;

export type Confidence = "high" | "medium" | "low";
/** Verified this recently: high confidence. */
export const FRESH_MS = 30 * DAY;
/** Verified this recently, or this young and never verified: medium. */
const KNOWN_MS = 90 * DAY;
const YOUNG_MS = 14 * DAY;

/**
 * How far to trust a fact as current: high when a source confirmed it in the
 * last 30 days (or it is pinned: the user stands behind it), medium within 90
 * days or while it is young, low when it is older and nothing ever confirmed it.
 */
export function confidence(f: Pick<Fact, "pinned" | "verified_at" | "created_at">, now: number): Confidence {
  if (f.pinned) return "high";
  if (f.verified_at !== null && now - f.verified_at <= FRESH_MS) return "high";
  if (f.verified_at !== null && now - f.verified_at <= KNOWN_MS) return "medium";
  if (now - f.created_at <= YOUNG_MS) return "medium";
  return "low";
}

/** Recall's nudge: fresh, verified facts up a little, old unverified ones down. Text match still leads. */
export function freshness(f: Pick<Fact, "pinned" | "verified_at" | "created_at">, now: number): number {
  const c = confidence(f, now);
  return c === "high" ? 1.15 : c === "low" ? 0.85 : 1;
}

/** "today", "3 days ago", "5 weeks ago", "4 months ago". */
export function ageOf(ms: number, now: number): string {
  const days = Math.floor(Math.max(0, now - ms) / DAY);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  if (days < 730) return `${Math.round(days / 30)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

export function strength(f: Pick<Fact, "importance" | "pinned" | "last_used_at" | "use_count"> & { kind?: FactKind }, now: number, alive: boolean): number {
  if (f.pinned) return Number.POSITIVE_INFINITY;
  const days = Math.max(0, now - f.last_used_at) / DAY;
  const decay = Math.pow(0.5, days / (HALF_LIFE_DAYS[f.importance]! * (f.kind ? KIND_HALF_LIFE[f.kind] : 1)));
  const use = 1 + 0.25 * Math.log2(1 + f.use_count);
  return (f.importance / 10) * decay * use * (alive ? 1.5 : 1);
}

export class Memory {
  constructor(private db: Database) {}

  /**
   * Store a fact. `evidence` is where it came from, in words; `verifiedBy`
   * names the source that confirms it now (the user saying it, a row) — a
   * fact told by the user is verified as it is remembered.
   */
  remember(
    input: {
      content: string;
      kind: FactKind;
      importance: number;
      pinned?: boolean;
      source?: string;
      evidence?: string;
      verifiedBy?: string;
      links?: Array<{ entity: LinkEntity; id: number }>;
      /** The fact this one replaces (revise): its pin carries over, outside the cap. */
      replaces?: Fact;
    },
    now = Date.now(),
  ): Fact {
    if (input.pinned && !input.replaces?.pinned) this.assertPinnable(input.kind);
    const fact = this.db
      .query(
        `INSERT INTO facts (content, kind, importance, pinned, source, evidence, verified_at, verified_by, created_at, last_used_at)
         VALUES ($content, $kind, $importance, $pinned, $source, $evidence, $verifiedAt, $verifiedBy, $now, $now) RETURNING *`,
      )
      .get({
        content: input.content.trim(),
        kind: input.kind,
        importance: Math.min(10, Math.max(1, Math.round(input.importance))),
        pinned: input.pinned ? 1 : 0,
        source: input.source ?? null,
        evidence: input.evidence?.trim() || null,
        verifiedAt: input.verifiedBy ? now : null,
        verifiedBy: input.verifiedBy?.trim() || null,
        now,
      }) as Fact;
    for (const l of input.links ?? []) this.link(fact.id, l.entity, l.id);
    return fact;
  }

  link(factId: number, entity: LinkEntity, entityId: number): void {
    this.db.query("INSERT OR IGNORE INTO fact_links (fact_id, entity, entity_id) VALUES ($f, $e, $i)").run({ f: factId, e: entity, i: entityId });
  }

  get(id: number): Fact | null {
    return this.db.query("SELECT * FROM facts WHERE id = $id").get({ id }) as Fact | null;
  }

  /**
   * Replace a fact that is no longer true; the old one stays as history,
   * archived with `reason` ("superseded" when none is given). The new one
   * keeps the old one's source and evidence unless told otherwise.
   */
  revise(
    id: number,
    content: string,
    now = Date.now(),
    changes: { importance?: number; pinned?: boolean; evidence?: string; verifiedBy?: string; source?: string; reason?: string } = {},
  ): Fact {
    const old = this.get(id);
    if (!old) throw new Error(`no fact with id ${id}`);
    if (old.superseded_by) throw new Error(`fact ${id} was already superseded by ${old.superseded_by}`);
    const links = this.links(id);
    const next = this.remember(
      {
        content,
        kind: old.kind,
        importance: changes.importance ?? old.importance,
        pinned: changes.pinned ?? !!old.pinned,
        source: changes.source ?? old.source ?? undefined,
        evidence: changes.evidence ?? old.evidence ?? undefined,
        verifiedBy: changes.verifiedBy,
        links: links.map((l) => ({ entity: l.entity, id: l.entity_id })),
        replaces: old,
      },
      now,
    );
    this.db
      .query("UPDATE facts SET superseded_by = $n, archived_at = $now, archive_reason = $reason WHERE id = $id")
      .run({ n: next.id, now, id, reason: changes.reason?.trim() || "superseded" });
    return next;
  }

  /**
   * What stands in the way of remembering this, before anything is stored
   * (docs/memory.md, "The write guard"):
   * - `status`: a context fact that reads like the status of work or a date,
   *   which belongs in a task, commitment, the calendar or a note, and goes
   *   stale as a fact;
   * - `same`: a live fact that says it word for word, to confirm instead;
   * - `near`: a live fact of any kind that says nearly the same, to revise
   *   or confirm instead of piling a second one beside it.
   */
  screen(content: string, kind: FactKind): { status?: true; same?: Fact; near?: { fact: Fact; similarity: number } } {
    const out: { status?: true; same?: Fact; near?: { fact: Fact; similarity: number } } = {};
    if (kind === "context" && readsLikeStatus(content)) out.status = true;
    const mine = words(content);
    let best: { fact: Fact; similarity: number } | null = null;
    for (const f of this.live()) {
      const sim = similarity(content, f.content, mine, words(f.content));
      if (sim === 1) {
        out.same = f;
        return out;
      }
      if (sim >= WRITE_DUPLICATE && (!best || sim > best.similarity)) best = { fact: f, similarity: sim };
    }
    if (best) out.near = best;
    return out;
  }

  /** A fact of this kind may be pinned now, or why not: context is never pinned, and there's a cap. */
  assertPinnable(kind: FactKind, except?: number): void {
    if (kind === "context") throw new Error("context isn't pinned: it is what's going on now and goes stale; pin only lasting facts (identity, preferences, relationships, patterns, procedures)");
    const n = (this.db.query("SELECT COUNT(*) AS n FROM facts WHERE archived_at IS NULL AND pinned = 1 AND id != $id").get({ id: except ?? 0 }) as { n: number }).n;
    if (n >= PIN_CAP) throw new Error(`${n} facts are pinned, the most there may be (${PIN_CAP}): unpin one that matters less first (memory_pin with pinned=false)`);
  }

  /** A source confirmed the fact as it stands: the user, a row ("task #12"), a message. It is fresh again, and any flag is answered. */
  verify(id: number, by: string, now = Date.now()): void {
    const r = this.db
      .query("UPDATE facts SET verified_at = $now, verified_by = $by, reviewed_at = $now, flag = NULL, flagged_at = NULL WHERE id = $id AND archived_at IS NULL")
      .run({ now, by: by.trim(), id });
    if (r.changes === 0) throw new Error(`no live fact with id ${id}`);
  }

  /** The dream looked at these facts tonight, whatever it found. */
  reviewed(ids: number[], now = Date.now()): void {
    const stmt = this.db.query("UPDATE facts SET reviewed_at = $now WHERE id = $id");
    for (const id of ids) stmt.run({ now, id });
  }

  /** Ask the user to look at a fact (a pinned one the dream may not change): why, or null to clear. */
  setFlag(id: number, why: string | null, now = Date.now()): void {
    const flag = why?.trim() || null;
    // A flag raised again keeps the time it was first raised: the grace runs from the first ask.
    this.db.query("UPDATE facts SET flag = $flag, flagged_at = CASE WHEN $flag IS NULL THEN NULL ELSE COALESCE(flagged_at, $now) END WHERE id = $id").run({ flag, now, id });
  }

  /** Live facts the dream flagged for the user, the most important first. */
  flagged(): Fact[] {
    return this.db.query("SELECT * FROM facts WHERE archived_at IS NULL AND flag IS NOT NULL ORDER BY importance DESC, id").all() as Fact[];
  }

  /** Every live fact, oldest first. */
  live(): Fact[] {
    return this.db.query("SELECT * FROM facts WHERE archived_at IS NULL ORDER BY id").all() as Fact[];
  }

  /** Take a fact out of recall. It is archived with the reason, not erased. */
  forget(id: number, reason: string, now = Date.now()): void {
    const r = this.db.query("UPDATE facts SET archived_at = $now, archive_reason = $reason WHERE id = $id AND archived_at IS NULL").run({ now, reason, id });
    if (r.changes === 0) throw new Error(`no live fact with id ${id}`);
  }

  setPinned(id: number, pinned: boolean): void {
    if (pinned) {
      const f = this.get(id);
      if (!f || f.archived_at !== null) throw new Error(`no live fact with id ${id}`);
      if (f.pinned) return;
      this.assertPinnable(f.kind, id);
    }
    // Unpinned, it is the dream's to fix: the flag that asked the user is dropped.
    this.db.query(`UPDATE facts SET pinned = $p${pinned ? "" : ", flag = NULL, flagged_at = NULL"} WHERE id = $id`).run({ p: pinned ? 1 : 0, id });
  }

  links(factId: number): Array<{ entity: LinkEntity; entity_id: number }> {
    return this.db.query("SELECT entity, entity_id FROM fact_links WHERE fact_id = $f").all({ f: factId }) as never;
  }

  /**
   * Is anything this fact is about still alive? A life, years or year goal
   * keeps only lasting kinds alive: context tied to "get fit this year" would
   * otherwise never fade while the goal stands.
   */
  alive(factId: number, kind?: FactKind): boolean {
    const long = kind === undefined || DURABLE.includes(kind) ? "" : " AND g.horizon NOT IN ('life','years','year')";
    const row = this.db
      .query(
        `SELECT 1 FROM fact_links l WHERE l.fact_id = $f AND (
           l.entity = 'person'
           OR (l.entity = 'goal' AND EXISTS (SELECT 1 FROM goals g WHERE g.id = l.entity_id AND g.status IN ('active','paused')${long}))
           OR (l.entity = 'task' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = l.entity_id AND t.status IN ('todo','doing','waiting')))
           OR (l.entity = 'commitment' AND EXISTS (SELECT 1 FROM commitments c WHERE c.id = l.entity_id AND c.status = 'open'))
           OR (l.entity = 'decision' AND EXISTS (SELECT 1 FROM decisions d WHERE d.id = l.entity_id AND d.reviewed_at IS NULL))
         ) LIMIT 1`,
      )
      .get({ f: factId });
    return !!row;
  }

  private score(f: Fact, now: number): ScoredFact {
    return { ...f, strength: strength(f, now, this.alive(f.id, f.kind)), links: this.links(f.id) };
  }

  /**
   * Relevant live facts for a query, ranked by text match weighted by
   * strength. Recalling a fact renews it — memory that gets used stays.
   */
  recall(query: string, opts: { limit?: number; kind?: FactKind; now?: number; reinforce?: boolean } = {}): ScoredFact[] {
    const now = opts.now ?? Date.now();
    const limit = opts.limit ?? 10;
    const q = ftsQuery(query);
    if (!q) return [];
    const rows = this.db
      .query(
        `SELECT facts.*, bm25(facts_fts) AS rank FROM facts_fts JOIN facts ON facts.id = facts_fts.rowid
         WHERE facts_fts MATCH $q AND facts.archived_at IS NULL ${opts.kind ? "AND facts.kind = $kind" : ""}
         ORDER BY rank LIMIT 50`,
      )
      .all({ q, ...(opts.kind ? { kind: opts.kind } : {}) } as never) as Array<Fact & { rank: number }>;
    const scored = rows
      .map(({ rank, ...f }) => {
        const s = this.score(f, now);
        // bm25 is negative-is-better; strength (capped for pinned) scales it, and freshness nudges it.
        return { fact: s, score: -rank * (0.5 + Math.min(s.strength, 3)) * freshness(f, now) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.fact);
    if (opts.reinforce !== false) this.touch(scored.map((f) => f.id), now);
    return scored;
  }

  /**
   * The strongest live facts overall — the always-in-context profile;
   * `unpinned` leaves the pinned ones out. Ranked by strength times
   * freshness, as recall is, so old unconfirmed facts give way to fresh,
   * confirmed ones.
   */
  strongest(limit: number, now = Date.now(), opts: { unpinned?: boolean } = {}): ScoredFact[] {
    const rows = this.db.query(`SELECT * FROM facts WHERE archived_at IS NULL${opts.unpinned ? " AND pinned = 0" : ""}`).all() as Fact[];
    const rank = (f: ScoredFact) => f.strength * freshness(f, now);
    return rows
      .map((f) => this.score(f, now))
      .sort((a, b) => rank(b) - rank(a) || b.importance - a.importance)
      .slice(0, limit);
  }

  /** The live pinned facts, the most important first: they never fade, so their order holds. */
  pinned(): Fact[] {
    return this.db.query("SELECT * FROM facts WHERE archived_at IS NULL AND pinned = 1 ORDER BY importance DESC, id").all() as Fact[];
  }

  private touch(ids: number[], now: number): void {
    const stmt = this.db.query("UPDATE facts SET last_used_at = $now, use_count = use_count + 1 WHERE id = $id");
    for (const id of ids) stmt.run({ now, id });
  }

  /**
   * Nightly forgetting: archive every fact that has faded below the line,
   * and every unconfirmed one nobody has used within its kind's TTL
   * (UNCONFIRMED_TTL_DAYS). A fact the user said in their own words
   * (fact_evidence) counts as confirmed for this.
   */
  fade(now = Date.now()): number {
    const rows = this.db
      .query("SELECT f.*, EXISTS (SELECT 1 FROM fact_evidence e WHERE e.fact_id = f.id AND e.against = 0) AS said FROM facts f WHERE f.archived_at IS NULL AND f.pinned = 0")
      .all() as Array<Fact & { said: number }>;
    const archive = this.db.query("UPDATE facts SET archived_at = $now, archive_reason = $reason WHERE id = $id");
    let n = 0;
    for (const { said, ...f } of rows) {
      const ttl = UNCONFIRMED_TTL_DAYS[f.kind] * DAY;
      const reason =
        this.score(f, now).strength < ARCHIVE_BELOW
          ? "faded"
          : f.verified_at === null && !said && now - f.last_used_at >= ttl
            ? `unconfirmed and unused for ${UNCONFIRMED_TTL_DAYS[f.kind]} days`
            : null;
      if (!reason) continue;
      archive.run({ now, reason, id: f.id });
      n++;
    }
    return n;
  }

  count(): { live: number; archived: number } {
    return this.db
      .query("SELECT SUM(archived_at IS NULL) AS live, SUM(archived_at IS NOT NULL) AS archived FROM facts")
      .get() as { live: number; archived: number };
  }
}
