import type { Database } from "bun:sqlite";
import { ageOf, confidence, FRESH_MS, PIN_CAP, PIN_FLAG_GRACE_MS, type Fact } from "./memory.ts";
import type { Store } from "./store.ts";
import { overlap, readsLikeStatus, similarity, words } from "./similar.ts";
import { DAY, fmt } from "./time.ts";

/**
 * The nightly dream (docs/memory.md): memory put right while the user
 * sleeps. Everything here is deterministic. The assistant runs one bounded
 * model turn between pickBatch and applyDecisions.
 *
 * - duplicates(): the same claim twice — the copies are archived, free.
 * - pickBatch(): tonight's few dozen facts most likely to be wrong: tied to
 *   something now finished, reading like status or a date, close to another
 *   fact, or simply not looked at for longest.
 * - packet(): those facts with what the records say now — their links' rows,
 *   the open and lately closed work, the calendar, the messages since.
 * - applyDecisions(): the model's verdicts, under guards: a pinned fact is
 *   only flagged, nothing is erased, a cap on archives, `verify` only on a
 *   named source.
 * - measure() and renderReport(): what changed and why, and how healthy
 *   memory is, for the morning brief.
 */

export const DREAM_REASON = "memory dream";
/** 02:00 in the user's timezone. */
export const DREAM_CRON = "0 2 * * *";
/** Facts the model looks at in one night. */
export const DREAM_BATCH = 40;
/** At most this many facts archived (or merged away) by the model in one night. */
export const DREAM_MAX_ARCHIVES = 15;
/** A dream that cost more than this shrinks the next night's batch, in proportion (dreamLimits). */
export const DREAM_MAX_USD = 0.5;
/** With a backlog (more live facts than this, or most of them never confirmed), a night takes more. */
const BACKLOG = 200;
/** A pin not confirmed in this long is stale: looked at early, and the first to go when pins are over the cap. */
const PIN_STALE_MS = 90 * 24 * 60 * 60_000;
/** Pins looked at in one night, at most, ahead of the rest. */
const PINS_A_NIGHT = 8;
/** Pins unpinned in one night, at most. */
const UNPINS_A_NIGHT = 15;
/** All dreams in 24 hours, nightly and asked for, cost at most this: past it, only the free part runs. */
export const DREAM_DAILY_USD = 1.5;
/** Token overlap at or above which two facts of a kind say the same thing. */
export const NEAR_DUPLICATE = 0.85;
/** Across kinds the bar is higher: "context" and "preference" may share words and still say different things. */
export const CROSS_KIND_DUPLICATE = 0.9;
/** Token overlap at which two facts are worth reading side by side: one may contradict the other. */
const SIMILAR = 0.4;
/** A fact that reads like status is looked at once it is this old. */
const STATUS_AFTER_MS = 2 * DAY;
/** A fact the dream looked at is left alone this long, so a dream run again the same day reads only what's new. */
export const REVIEW_EVERY_MS = 20 * 60 * 60_000;
/** The packet stays under this many characters. */
const PACKET_MAX = 40_000;

// ── similarity (similar.ts, shared with remember()'s guard) ─────────────

export { overlap, readsLikeStatus, words } from "./similar.ts";

/**
 * Facts that say the same thing as another: word for word, or nearly
 * (overlap ≥ NEAR_DUPLICATE within a kind, ≥ CROSS_KIND_DUPLICATE across
 * kinds, with at least three words each, so "Likes tea" and "Likes coffee"
 * stay apart). Of each pair the pinned one, else the more important, else the
 * newer is kept. A pinned fact is never the one dropped.
 */
export function duplicates(facts: Fact[]): Array<{ keep: Fact; drop: Fact; similarity: number }> {
  const out: Array<{ keep: Fact; drop: Fact; similarity: number }> = [];
  const gone = new Set<number>();
  const w = new Map(facts.map((f) => [f.id, words(f.content)]));
  for (let i = 0; i < facts.length; i++) {
    for (let j = i + 1; j < facts.length; j++) {
      const a = facts[i]!;
      const b = facts[j]!;
      if (gone.has(a.id) || gone.has(b.id)) continue;
      const sim = similarity(a.content, b.content, w.get(a.id)!, w.get(b.id)!);
      if (sim < (a.kind === b.kind ? NEAR_DUPLICATE : CROSS_KIND_DUPLICATE)) continue;
      const [keep, drop] = rank(a, b);
      if (drop.pinned) continue;
      gone.add(drop.id);
      out.push({ keep, drop, similarity: sim });
    }
  }
  return out;
}

/** Which of two copies stays: the pinned one, the more important, the newer. */
function rank(a: Fact, b: Fact): [Fact, Fact] {
  if (a.pinned !== b.pinned) return a.pinned ? [a, b] : [b, a];
  if (a.importance !== b.importance) return a.importance > b.importance ? [a, b] : [b, a];
  return a.created_at >= b.created_at ? [a, b] : [b, a];
}

// ── tonight's batch ──────────────────────────────────────────────────────

export interface DreamPick {
  fact: Fact;
  /** Why tonight: "task #12 is done", "reads like status", "close to #31", "not looked at since …". */
  why: string[];
}

/** What each link points to now, in words, and whether it is over. */
export function linkStates(db: Database, factId: number): Array<{ entity: string; id: number; title: string; state: string; over: boolean }> {
  const rows = db
    .query(
      `SELECT l.entity, l.entity_id AS id,
         CASE l.entity
           WHEN 'task' THEN (SELECT title || '|' || status FROM tasks WHERE id = l.entity_id)
           WHEN 'commitment' THEN (SELECT what || '|' || status FROM commitments WHERE id = l.entity_id)
           WHEN 'goal' THEN (SELECT title || '|' || status FROM goals WHERE id = l.entity_id)
           WHEN 'decision' THEN (SELECT title || '|' || CASE WHEN reviewed_at IS NULL THEN 'open' ELSE 'reviewed' END FROM decisions WHERE id = l.entity_id)
           WHEN 'person' THEN (SELECT name || '|person' FROM people WHERE id = l.entity_id)
         END AS row
       FROM fact_links l WHERE l.fact_id = $f`,
    )
    .all({ f: factId }) as Array<{ entity: string; id: number; row: string | null }>;
  return rows.map((r) => {
    if (r.row === null) return { entity: r.entity, id: r.id, title: "(gone)", state: "gone", over: true };
    const at = r.row.lastIndexOf("|");
    const title = r.row.slice(0, at);
    const state = r.row.slice(at + 1);
    return { entity: r.entity, id: r.id, title, state, over: ["done", "dropped", "abandoned", "reviewed"].includes(state) };
  });
}

/**
 * Tonight's facts, the likeliest to be wrong first: tied to something now
 * over; reading like status or a date (and older than two days); close to
 * another fact (both come, side by side); then the ones looked at least
 * lately, so the whole store comes round in time. Pinned facts come too:
 * the model may flag them, never change them.
 */
/**
 * How much a night takes on: the batch, and the archives it may make. With a
 * backlog — more than 200 live facts, or more than 60% never confirmed — up
 * to 60 facts and 35–40 archives; otherwise 40 and 15. A dream that cost
 * more than DREAM_MAX_USD shrinks the next batch in proportion (to half at
 * most), not by half whatever the overrun.
 */
export function dreamLimits(store: Store, previousCostUsd: number | null): { batch: number; maxArchives: number } {
  const live = store.memory.live().filter((f) => !f.pinned);
  const unconfirmed = live.length ? live.filter((f) => f.verified_at === null).length / live.length : 0;
  const backlog = live.length > BACKLOG || (live.length >= 50 && unconfirmed > 0.6);
  let batch = backlog ? 60 : DREAM_BATCH;
  const maxArchives = live.length > 300 ? 40 : backlog ? 35 : DREAM_MAX_ARCHIVES;
  if (previousCostUsd != null && previousCostUsd > DREAM_MAX_USD) batch = Math.max(Math.floor(batch / 2), Math.floor((batch * DREAM_MAX_USD) / previousCostUsd));
  return { batch, maxArchives };
}

export function pickBatch(store: Store, now: number, max = DREAM_BATCH): DreamPick[] {
  // Incremental: what a dream looked at within the day waits, so running it again costs nothing new.
  const facts = store.memory.live().filter((f) => f.reviewed_at === null || now - f.reviewed_at >= REVIEW_EVERY_MS);
  const picked = new Map<number, DreamPick>();
  const add = (f: Fact, why: string) => {
    const p = picked.get(f.id);
    if (p) {
      if (!p.why.includes(why)) p.why.push(why);
      return true;
    }
    if (picked.size >= max) return false;
    picked.set(f.id, { fact: f, why: [why] });
    return true;
  };
  for (const f of facts) {
    for (const l of linkStates(store.db, f.id)) if (l.over) add(f, `${l.entity} #${l.id} is ${l.state}`);
  }
  for (const f of facts) if (now - f.created_at >= STATUS_AFTER_MS && readsLikeStatus(f.content)) add(f, "reads like status or a date");
  // Pins are in every prompt and change only by the user's word: the stale ones are looked at early, and flagged.
  const stalePins = facts
    .filter((f) => f.pinned && (f.reviewed_at === null || now - f.reviewed_at >= 30 * DAY))
    .sort((a, b) => (a.verified_at ?? 0) - (b.verified_at ?? 0) || (a.reviewed_at ?? 0) - (b.reviewed_at ?? 0))
    .slice(0, PINS_A_NIGHT);
  for (const f of stalePins) add(f, f.verified_at ? `pinned, confirmed ${ageOf(f.verified_at, now)}: still true?` : "pinned, never confirmed: still true?");
  const w = new Map(facts.map((f) => [f.id, words(f.content)]));
  const pairs: Array<[Fact, Fact, number]> = [];
  for (let i = 0; i < facts.length; i++) {
    for (let j = i + 1; j < facts.length; j++) {
      const sim = overlap(w.get(facts[i]!.id)!, w.get(facts[j]!.id)!);
      if (sim >= SIMILAR) pairs.push([facts[i]!, facts[j]!, sim]);
    }
  }
  pairs.sort((x, y) => y[2] - x[2]);
  for (const [a, b] of pairs) {
    // Both or neither: one alone can't be read against the other.
    if (picked.size + (picked.has(a.id) ? 0 : 1) + (picked.has(b.id) ? 0 : 1) > max) continue;
    add(a, `close to #${b.id}`);
    add(b, `close to #${a.id}`);
  }
  const due = [...facts].sort((a, b) => (a.reviewed_at ?? 0) - (b.reviewed_at ?? 0) || a.created_at - b.created_at);
  for (const f of due) {
    if (picked.size >= max) break;
    if (!picked.has(f.id)) add(f, f.reviewed_at ? `not looked at since ${ageOf(f.reviewed_at, now)}` : "never looked at");
  }
  return [...picked.values()];
}

// ── what the model reads ─────────────────────────────────────────────────

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** A fact's provenance in a line: when, from where, confirmed by what. */
export function provenanceLine(f: Fact, now: number, tz: string): string {
  const parts = [`kind ${f.kind}`, `importance ${f.importance}`];
  if (f.pinned) parts.push("PINNED");
  parts.push(`remembered ${fmt(f.created_at, tz).slice(0, 10)} (${ageOf(f.created_at, now)})`);
  if (f.source) parts.push(`during ${f.source}`);
  if (f.evidence) parts.push(`from: ${clip(oneLine(f.evidence), 120)}`);
  parts.push(f.verified_at ? `confirmed ${fmt(f.verified_at, tz).slice(0, 10)} by ${f.verified_by ?? "?"}` : "never confirmed");
  parts.push(`confidence ${confidence(f, now)}`);
  return parts.join(", ");
}

/** The longest few words of a claim: what to look for in the messages. */
function keywords(text: string): string {
  return [...words(text)]
    .sort((a, b) => b.length - a.length)
    .slice(0, 4)
    .join(" ");
}

/**
 * What the model reads tonight: each fact with its provenance and why it was
 * picked, its links as they stand, and the messages since it was remembered
 * that mention it; then the records now — open and lately closed work, active
 * goals, the next two weeks.
 */
export function packet(store: Store, batch: DreamPick[], now: number): string {
  const tz = store.settings().timezone;
  const p = store.planning;
  const day = (ms: number | null) => (ms ? fmt(ms, tz).slice(0, 10) : "no date");
  const facts = batch.map(({ fact: f, why }) => {
    const lines = [`### #${f.id}: ${oneLine(f.content)}`, `- ${provenanceLine(f, now, tz)}`, `- picked: ${why.join("; ")}`];
    if (f.flag) lines.push(`- flagged before: ${oneLine(f.flag)}`);
    for (const l of linkStates(store.db, f.id)) lines.push(`- about ${l.entity} #${l.id} "${clip(oneLine(l.title), 80)}": ${l.state}`);
    const said = store.log
      .search(keywords(f.content), 6)
      .filter((m) => m.created_at > f.created_at)
      .slice(0, 2);
    for (const m of said) lines.push(`- said since, ${fmt(m.created_at, tz)} by ${m.role === "user" ? "the user" : "you"}: "${clip(oneLine(m.text), 200)}"`);
    // A note on the same thing is a source too: the fact may copy it, or be older than it.
    const mine = words(f.content);
    const shared = (n: { title: string; body: string }) => [...words(`${n.title} ${n.body}`)].filter((x) => mine.has(x)).length;
    const asked = keywords(f.content);
    const notes = (asked ? p.searchNotes(asked, 4) : [])
      .filter((n) => shared(n) >= Math.min(2, mine.size) || f.content.includes(`note #${n.id}`))
      .slice(0, 2);
    for (const n of notes) lines.push(`- note #${n.id} "${clip(oneLine(n.title), 60)}" (updated ${day(n.updated_at)}): ${clip(oneLine(n.body), 200)}`);
    return lines.join("\n");
  });
  const open = p.tasks({ status: ["todo", "doing", "waiting"] }).slice(0, 40);
  const closed = (store.db
    .query("SELECT id, title, status, updated_at FROM tasks WHERE status IN ('done','dropped') AND updated_at > $since ORDER BY updated_at DESC LIMIT 30")
    .all({ since: now - 30 * DAY }) as Array<{ id: number; title: string; status: string; updated_at: number }>);
  const promises = p.commitments(["open"]).slice(0, 25);
  const kept = store.db
    .query("SELECT id, what, status, closed_at FROM commitments WHERE status IN ('done','dropped') AND closed_at > $since ORDER BY closed_at DESC LIMIT 20")
    .all({ since: now - 30 * DAY }) as Array<{ id: number; what: string; status: string; closed_at: number }>;
  const goals = p.goals(["active", "paused"]).slice(0, 20);
  const events = p.events(now, now + 14 * DAY).slice(0, 30);
  const list = <T>(title: string, xs: T[], line: (x: T) => string) => `## ${title}\n${xs.length ? xs.map((x) => `- ${line(x)}`).join("\n") : "- (none)"}`;
  const records = [
    list("Open tasks", open, (t) => `task #${t.id} "${clip(oneLine(t.title), 100)}": ${t.status}${t.due_at ? `, due ${day(t.due_at)}` : ""}`),
    list("Tasks closed in the last 30 days", closed, (t) => `task #${t.id} "${clip(oneLine(t.title), 100)}": ${t.status} ${day(t.updated_at)}`),
    list("Open commitments", promises, (c) => `commitment #${c.id} (${c.direction}) "${clip(oneLine(c.what), 100)}"${c.due_at ? `, due ${day(c.due_at)}` : ""}`),
    list("Commitments closed in the last 30 days", kept, (c) => `commitment #${c.id} "${clip(oneLine(c.what), 100)}": ${c.status} ${day(c.closed_at)}`),
    list("Active goals", goals, (g) => `goal #${g.id} "${clip(oneLine(g.title), 100)}": ${g.status}`),
    list("Calendar, the next 14 days", events, (e) => `event #${e.id} ${fmt(e.starts_at, tz)} "${clip(oneLine(e.title), 80)}"${e.status !== "confirmed" ? ` (${e.status})` : ""}`),
  ].join("\n\n");
  const head = `Today is ${fmt(now, tz)} (${tz}).\n\n# Facts to look at tonight (${batch.length})\n\n`;
  let body = facts.join("\n\n");
  const room = PACKET_MAX - head.length - records.length - 40;
  if (body.length > room) body = `${body.slice(0, Math.max(0, room))}\n… (cut)`;
  return `${head}${body}\n\n# The records now\n\n${records}`;
}

// ── the model's verdicts ─────────────────────────────────────────────────

export type DreamAction = "keep" | "verify" | "revise" | "merge" | "archive" | "flag";
const ACTIONS: DreamAction[] = ["keep", "verify", "revise", "merge", "archive", "flag"];

export interface DreamDecision {
  id: number;
  action: DreamAction;
  /** revise: the new wording; merge: the merged wording for `into` (optional). */
  content?: string;
  /** merge: the fact this one folds into. */
  into?: number;
  reason: string;
  /** The source that shows it: "task #12 is done", "the user said on Dec 3 …". */
  evidence?: string;
}

/**
 * The model's answer: a JSON array of decisions, bare or in a ```json fence,
 * possibly with words around it. Entries that aren't decisions are dropped;
 * an answer with no array at all is null (and changes nothing).
 */
export function parseDecisions(text: string): DreamDecision[] | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const src = fenced ?? text;
  const start = src.indexOf("[");
  const end = src.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(src.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const out: DreamDecision[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || typeof r !== "object") continue;
    const id = Number(r.id);
    const action = String(r.action ?? "").toLowerCase() as DreamAction;
    if (!Number.isInteger(id) || id <= 0 || !ACTIONS.includes(action)) continue;
    const d: DreamDecision = { id, action, reason: typeof r.reason === "string" ? r.reason.trim() : "" };
    if (typeof r.content === "string" && r.content.trim()) d.content = r.content.trim();
    if (r.into !== undefined && Number.isInteger(Number(r.into))) d.into = Number(r.into);
    if (typeof r.evidence === "string" && r.evidence.trim()) d.evidence = r.evidence.trim();
    out.push(d);
  }
  return out;
}

/**
 * The whole answer: `{"facts": [...], "asks": [...], "friction": [...]}`, in a fence or
 * bare; a bare array is the facts alone. Null when there is no JSON to read,
 * and nothing changes.
 */
export function parseDream(text: string): { facts: DreamDecision[]; asks: unknown[]; friction: unknown[] } | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1] ?? text;
  const start = fenced.indexOf("{");
  const bracket = fenced.indexOf("[");
  if (start >= 0 && (bracket < 0 || start < bracket)) {
    try {
      const o = JSON.parse(fenced.slice(start, fenced.lastIndexOf("}") + 1)) as { facts?: unknown; asks?: unknown; friction?: unknown };
      const facts = parseDecisions(JSON.stringify(Array.isArray(o.facts) ? o.facts : [])) ?? [];
      return { facts, asks: Array.isArray(o.asks) ? o.asks : [], friction: Array.isArray(o.friction) ? o.friction : [] };
    } catch {
      return null;
    }
  }
  const facts = parseDecisions(text);
  return facts ? { facts, asks: [], friction: [] } : null;
}

/** Evidence that names a source — a row, the calendar, a note, a message, the user — rather than another memory. */
export function namesSource(evidence: string | undefined): boolean {
  if (!evidence) return false;
  if (/^\s*(?:fact|memory)\s*#?\d+\s*$/i.test(evidence)) return false;
  return /\b(task|commitment|goal|event|calendar|decision|note|person|people|message|said|told|wrote|user|chat|history|ledger|location|alarm)\b/i.test(evidence);
}

export interface DreamChange {
  id: number;
  action: DreamAction | "duplicate" | "faded" | "unpin";
  /** The fact as it read before. */
  before: string;
  importance: number;
  pinned: boolean;
  reason: string;
  evidence?: string;
  /** revise and merge: the fact that holds it now. */
  to?: number;
  after?: string;
  applied: boolean;
  /** Why a decision wasn't applied as asked. */
  refused?: string;
}

/**
 * Apply the model's verdicts to the facts it was shown, under the guards:
 * only tonight's facts; one decision a fact; a pinned fact is flagged, never
 * revised, merged away or archived; nothing is erased (revise and merge keep
 * the old fact as history, archive keeps it with the reason); at most
 * `maxArchives` facts leave recall; `verify` needs evidence that names a
 * source, or it counts as a look and nothing more.
 */
export function applyDecisions(store: Store, decisions: DreamDecision[], batch: number[], now: number, opts: { maxArchives?: number } = {}): DreamChange[] {
  const m = store.memory;
  const allowed = new Set(batch);
  const done = new Set<number>();
  const maxArchives = opts.maxArchives ?? DREAM_MAX_ARCHIVES;
  let archives = 0;
  const changes: DreamChange[] = [];
  const why = (d: DreamDecision) => `dream: ${d.reason || "no reason given"}`;
  for (const d of decisions) {
    const f = m.get(d.id);
    const base = { id: d.id, before: f?.content ?? "", importance: f?.importance ?? 0, pinned: !!f?.pinned, reason: d.reason, ...(d.evidence ? { evidence: d.evidence } : {}) };
    const refuse = (refused: string) => changes.push({ ...base, action: d.action, applied: false, refused });
    if (!allowed.has(d.id)) {
      refuse("not in tonight's batch");
      continue;
    }
    if (!f || f.archived_at !== null) {
      refuse("not a live fact");
      continue;
    }
    if (done.has(d.id)) {
      refuse("already decided tonight");
      continue;
    }
    done.add(d.id);
    if (d.action === "keep") continue;
    if (d.action === "verify") {
      if (!namesSource(d.evidence)) {
        refuse("no source named: counted as a look");
        continue;
      }
      m.verify(d.id, `dream: ${d.evidence}`, now);
      changes.push({ ...base, action: "verify", applied: true });
      continue;
    }
    if (d.action === "flag") {
      m.setFlag(d.id, d.reason || "the dream asks you to look");
      changes.push({ ...base, action: "flag", applied: true });
      continue;
    }
    // revise, merge and archive change a fact: a pinned one is the user's, so it is only flagged.
    if (f.pinned) {
      const asked = d.action === "revise" && d.content ? `would revise to "${d.content}": ${d.reason}` : d.action === "merge" ? `would merge into #${d.into}: ${d.reason}` : `would archive: ${d.reason}`;
      m.setFlag(d.id, asked);
      changes.push({ ...base, action: "flag", applied: true, refused: `pinned: ${d.action} became a flag` });
      continue;
    }
    if (d.action === "revise") {
      if (!d.content || d.content === f.content) {
        refuse("no new wording");
        continue;
      }
      const next = m.revise(d.id, d.content, now, { reason: why(d), ...(d.evidence ? { evidence: d.evidence } : {}), ...(namesSource(d.evidence) ? { verifiedBy: `dream: ${d.evidence}` } : {}) });
      m.reviewed([next.id], now);
      changes.push({ ...base, action: "revise", applied: true, to: next.id, after: next.content });
      continue;
    }
    if (archives >= maxArchives) {
      refuse(`tonight's cap of ${maxArchives} archives reached`);
      continue;
    }
    if (d.action === "merge") {
      const into = d.into !== undefined ? m.get(d.into) : null;
      if (!into || into.archived_at !== null || into.id === f.id) {
        refuse("no live fact to merge into");
        continue;
      }
      // What this one was tied to now holds the other.
      for (const l of m.links(f.id)) m.link(into.id, l.entity, l.entity_id);
      // The fact folded into takes no other verdict tonight.
      done.add(into.id);
      let target = into;
      if (d.content && d.content !== into.content && !into.pinned) {
        target = m.revise(into.id, d.content, now, { reason: `dream: merged with #${f.id}: ${d.reason || "same thing"}`, importance: Math.max(into.importance, f.importance) });
        m.reviewed([target.id], now);
      }
      m.forget(f.id, `dream: merged into #${target.id}: ${d.reason || "same thing"}`, now);
      archives++;
      changes.push({ ...base, action: "merge", applied: true, to: target.id, after: target.content });
      continue;
    }
    m.forget(f.id, why(d), now);
    archives++;
    changes.push({ ...base, action: "archive", applied: true });
  }
  m.reviewed(batch.filter((id) => m.get(id)?.archived_at === null), now);
  return changes;
}

/** Archive the copies duplicates() found, each pointing to the one kept. */
export function archiveDuplicates(store: Store, now: number): DreamChange[] {
  const out: DreamChange[] = [];
  for (const { keep, drop, similarity } of duplicates(store.memory.live())) {
    for (const l of store.memory.links(drop.id)) store.memory.link(keep.id, l.entity, l.entity_id);
    const reason = `duplicate of #${keep.id}`;
    store.memory.forget(drop.id, `dream: ${reason}`, now);
    out.push({ id: drop.id, action: "duplicate", before: drop.content, importance: drop.importance, pinned: false, reason: `${reason} (${Math.round(similarity * 100)}% the same words)`, to: keep.id, applied: true });
  }
  return out;
}

/**
 * Pin discipline (docs/memory.md): unpin what shouldn't be pinned. Nothing is
 * changed or archived — the fact stays, fades as any other now, and
 * memory_pin puts it back:
 * - a pinned context fact (what's going on now isn't a pin);
 * - a pin the dream flagged that nobody answered in PIN_FLAG_GRACE_MS;
 * - over PIN_CAP, the stale ones (not confirmed in 90 days), least important
 *   first, until the cap holds.
 * At most UNPINS_A_NIGHT a night.
 */
export function demotePins(store: Store, now: number): DreamChange[] {
  const m = store.memory;
  const out: DreamChange[] = [];
  const unpin = (f: Fact, reason: string) => {
    if (out.length >= UNPINS_A_NIGHT) return;
    m.setPinned(f.id, false);
    out.push({ id: f.id, action: "unpin", before: f.content, importance: f.importance, pinned: true, reason, applied: true });
  };
  for (const f of m.pinned()) {
    if (f.kind === "context") unpin(f, "context isn't pinned: what's going on now goes stale");
    else if (f.flag && f.flagged_at !== null && now - f.flagged_at >= PIN_FLAG_GRACE_MS) unpin(f, `flagged ${ageOf(f.flagged_at, now)} and not answered: ${clip(oneLine(f.flag), 120)}`);
  }
  const left = m.pinned();
  if (left.length > PIN_CAP) {
    const stale = left
      .filter((f) => f.verified_at === null || now - f.verified_at >= PIN_STALE_MS)
      .sort((a, b) => a.importance - b.importance || (a.verified_at ?? 0) - (b.verified_at ?? 0) || a.id - b.id)
      .slice(0, left.length - PIN_CAP);
    for (const f of stale) unpin(f, `over the cap of ${PIN_CAP} pins, and not confirmed ${f.verified_at ? `since ${ageOf(f.verified_at, now)}` : "ever"}`);
  }
  return out;
}

// ── health, and the report ───────────────────────────────────────────────

export interface DreamStats {
  live: number;
  pinned: number;
  flagged: number;
  /** Share of live facts a source confirmed in the last 30 days. */
  fresh: number;
  /** memory_revise and memory_forget in chat turns over the last 7 days: the user correcting midna's memory. */
  corrections7d: number;
  /** Facts the model looked at tonight. */
  reviewed: number;
  /** Of those, found wrong, stale, duplicated or contradicted (archived, merged or revised). */
  wrong: number;
  faded: number;
  duplicates: number;
  batch: number;
  /** Messages read for friction this run, and the friction found in them. */
  messages?: number;
  friction?: number;
  /** Friction per 100 of the user's messages, this week and the week before (null without messages). */
  frictionPer100?: number | null;
  frictionPer100Before?: number | null;
  /** Friction this week that repeats an earlier entry, and prompt/feature fixes waiting on the developer. */
  frictionRepeats7d?: number;
  frictionOpen?: number;
  /** Every ask reviewed: this run's asks (asides left out), those done in one go, the share over 7 days and the 7 before, silent failures found. */
  asks?: number;
  oneGo?: number;
  oneGoWeek?: number | null;
  oneGoWeekBefore?: number | null;
  silentFailures?: number;
  /** The careful model's look at the hard asks: how many, on which model. */
  deep?: number;
  /** The morning brief's line on it, when it is worth one. */
  oneGoNews?: string | null;
}

export function measure(store: Store, now: number): Pick<DreamStats, "live" | "pinned" | "flagged" | "fresh" | "corrections7d"> {
  const live = store.memory.live();
  const fresh = live.filter((f) => f.verified_at !== null && now - f.verified_at <= FRESH_MS).length;
  const corrections = store.db
    .query(
      `SELECT COUNT(*) AS n FROM actions a JOIN episodes e ON e.id = a.episode_id
       WHERE e.kind = 'chat' AND a.tool IN ('memory_revise','memory_forget') AND a.at > $since`,
    )
    .get({ since: now - 7 * DAY }) as { n: number };
  return {
    live: live.length,
    pinned: live.filter((f) => f.pinned).length,
    flagged: live.filter((f) => f.flag).length,
    fresh: live.length ? fresh / live.length : 0,
    corrections7d: corrections.n,
  };
}

/** Worth a line in the morning brief: a fact that matters changed, a pin needs the user, or two facts disagreed. */
export function notable(changes: DreamChange[]): boolean {
  return changes.some(
    (c) => c.applied && c.action !== "verify" && c.action !== "faded" && (c.importance >= 7 || c.pinned || c.action === "flag" || /contradict/i.test(c.reason)),
  );
}

const quote = (s: string) => `"${clip(oneLine(s), 90)}"`;

/** The dream's report: what changed and why, then how memory is doing. Short; the morning brief quotes it only when it matters. */
export function renderReport(r: {
  at: number;
  tz: string;
  changes: DreamChange[];
  stats: DreamStats;
  model: string | null;
  costUsd: number | null;
  skipped?: string;
  friction?: Array<{ id?: number; what: string; cause: string; applied: string; repeats?: number }>;
  /** The asks not done in one go, and the measure's line. */
  missed?: Array<{ ask: number; label: string; cause?: string; what?: string }>;
  oneGo?: string;
  /** Why the careful look at the hard asks didn't run (the triage's findings stood). */
  deepSkipped?: string;
}): string {
  const applied = r.changes.filter((c) => c.applied);
  const lines: string[] = [];
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  lines.push(
    `Memory dream, ${fmt(r.at, r.tz)}: looked at ${r.stats.reviewed} fact(s), changed ${applied.filter((c) => c.action !== "verify" && c.action !== "unpin").length},${((n) => (n ? ` unpinned ${n},` : ""))(applied.filter((c) => c.action === "unpin").length)} confirmed ${applied.filter((c) => c.action === "verify").length} against sources.`,
  );
  for (const c of applied) {
    if (c.action === "verify") continue;
    if (c.action === "faded") continue;
    if (c.action === "duplicate") lines.push(`- archived #${c.id} ${quote(c.before)}: ${c.reason}`);
    else if (c.action === "unpin") lines.push(`- unpinned #${c.id} ${quote(c.before)} (kept, memory_pin puts it back): ${c.reason}`);
    else if (c.action === "archive") lines.push(`- archived #${c.id} ${quote(c.before)}: ${c.reason}${c.evidence ? ` (${clip(c.evidence, 100)})` : ""}`);
    else if (c.action === "revise") lines.push(`- revised #${c.id} → #${c.to}: ${quote(c.after ?? "")}, was ${quote(c.before)}: ${c.reason}`);
    else if (c.action === "merge") lines.push(`- merged #${c.id} ${quote(c.before)} into #${c.to}: ${c.reason}`);
    else if (c.action === "flag") lines.push(`- flagged${c.pinned ? " pinned" : ""} #${c.id} ${quote(c.before)} for the user: ${c.reason}`);
  }
  if (r.stats.faded) lines.push(`- ${r.stats.faded} faded fact(s) archived (unused, unimportant)`);
  const refused = r.changes.filter((c) => !c.applied && c.refused && !c.refused.startsWith("no source named"));
  if (refused.length) lines.push(`- ${refused.length} verdict(s) not applied (${[...new Set(refused.map((c) => c.refused))].join("; ")})`);
  for (const f of r.friction ?? []) lines.push(`- friction${f.id ? ` #${f.id}` : ""} (${f.cause}${f.repeats ? `, repeats #${f.repeats}` : ""}): ${clip(oneLine(f.what), 160)} → ${f.applied}`);
  for (const m of r.missed ?? []) lines.push(`- ask #${m.ask} ${m.label}${m.cause ? ` (${m.cause})` : ""}${m.what ? `: ${clip(oneLine(m.what), 160)}` : ""}`);
  if (r.skipped) lines.push(`- the model pass was skipped: ${r.skipped}`);
  if (r.deepSkipped) lines.push(`- the careful look at the hard asks didn't run (the first pass's findings stand): ${r.deepSkipped}`);
  lines.push(
    `Health: ${r.stats.live} live facts (${r.stats.pinned} pinned, ${r.stats.flagged} flagged); ${pct(r.stats.fresh)} confirmed in the last 30 days; ${r.stats.corrections7d} correction(s) by the user this week; tonight ${r.stats.wrong} of ${r.stats.reviewed} looked at were wrong, stale or duplicated${r.stats.reviewed ? ` (${pct(r.stats.wrong / r.stats.reviewed)})` : ""}.`,
  );
  if (r.stats.messages !== undefined) {
    const rate = (x: number | null | undefined) => (x === null || x === undefined ? "n/a" : x.toFixed(1));
    lines.push(
      `Friction: ${r.stats.friction ?? 0} found in ${r.stats.messages} new message(s); ${rate(r.stats.frictionPer100)} per 100 of the user's messages this week (${rate(r.stats.frictionPer100Before)} the week before); ${r.stats.frictionRepeats7d ?? 0} repeat(s) this week; ${r.stats.frictionOpen ?? 0} fix(es) waiting on the developer.`,
    );
  }
  if (r.oneGo) lines.push(r.oneGo);
  if (r.model) lines.push(`Model: ${r.model}${r.costUsd !== null ? `, $${r.costUsd.toFixed(2)}` : ""}.`);
  return lines.join("\n");
}

// ── the record ───────────────────────────────────────────────────────────

export interface DreamRecord {
  id: number;
  started_at: number;
  ended_at: number | null;
  episode_id: number | null;
  model: string | null;
  cost_usd: number | null;
  stats: string | null;
  changes: string | null;
  report: string | null;
  notable: number;
  error: string | null;
}

/** Each night's dream: when, what it cost, every change, the report. */
export class Dreams {
  constructor(private db: Database) {}

  start(now = Date.now()): number {
    return (this.db.query("INSERT INTO dreams (started_at) VALUES ($now) RETURNING id").get({ now }) as { id: number }).id;
  }

  finish(
    id: number,
    r: { episodeId?: number | null; model?: string | null; costUsd?: number | null; stats: DreamStats; changes: DreamChange[]; report: string; notable: boolean; error?: string | null },
    now = Date.now(),
  ): void {
    this.db
      .query(
        `UPDATE dreams SET ended_at = $now, episode_id = $ep, model = $model, cost_usd = $cost, stats = $stats, changes = $changes, report = $report, notable = $notable, error = $error WHERE id = $id`,
      )
      .run({
        id,
        now,
        ep: r.episodeId ?? null,
        model: r.model ?? null,
        cost: r.costUsd ?? null,
        stats: JSON.stringify(r.stats),
        changes: JSON.stringify(r.changes),
        report: r.report,
        notable: r.notable ? 1 : 0,
        error: r.error ?? null,
      });
  }

  /** The last finished dream, if any. */
  latest(): DreamRecord | null {
    return this.db.query("SELECT * FROM dreams WHERE ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 1").get() as DreamRecord | null;
  }
}
