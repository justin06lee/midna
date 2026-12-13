import type { Database } from "bun:sqlite";
import type { Message } from "./log.ts";
import type { Store } from "./store.ts";
import { DAY, fmt } from "./time.ts";

/**
 * The self-improvement half of the dream (docs/memory.md): read the
 * conversation since the last dream for friction — the user repeating or
 * re-explaining, correcting a fact, "no, I meant…", frustration, midna
 * answering a different question or assuming instead of checking — and keep
 * a log of it: the root cause, the fix, what was done, and whether it came
 * back. The dream applies memory and playbook fixes itself; prompt and
 * feature fixes are filed as work for midna's developer.
 */

export const CAUSES = [
  "missing_context",
  "wrong_memory",
  "bad_assumption",
  "misread_question",
  "unverified",
  "wrong_tool_or_account",
  "too_long",
  "needless_question",
  "incomplete",
  "not_proactive",
  "silent_failure",
  "other",
] as const;
export type FrictionCause = (typeof CAUSES)[number];
export const FIX_KINDS = ["memory", "playbook", "check", "prompt", "feature", "none"] as const;
export type FixKind = (typeof FIX_KINDS)[number];
/** Friction findings applied in one run at most. */
export const FRICTION_MAX = 8;
/** Follow-up checks the dream schedules in one run at most, and how far ahead (hours). */
export const CHECKS_MAX = 3;
const CHECK_HOURS_DEFAULT = 12;
const CHECK_HOURS_MAX = 7 * 24;
/** A check the dream scheduled: its wakeup's reason starts so. */
export const CHECK_REASON = "Check (from the dream):";
/** Messages read in one run at most (the newest are kept), and characters each. */
const MESSAGES_MAX = 200;
const MESSAGE_CHARS = 700;
const CONVERSATION_MAX = 30_000;

export interface FrictionRecord {
  id: number;
  dream_id: number | null;
  found_at: number;
  message_ids: string;
  what: string;
  cause: string;
  fix_kind: FixKind;
  fix: string | null;
  applied: string | null;
  status: "applied" | "filed" | "done" | "declined" | "noted";
  recurs_of: number | null;
  recurred: number;
  last_recurred_at: number | null;
}

/** What the dream reported about one friction point. */
export interface FrictionFinding {
  messages: number[];
  what: string;
  cause: FrictionCause;
  fix: {
    kind: FixKind;
    /** memory and playbook: the claim or the rule; prompt and feature: the change, for the developer. */
    content?: string;
    /** memory and playbook: the fact this revises, instead of a new one. */
    revise?: number;
    /** memory: the fact's kind (preference by default). */
    factKind?: string;
    /** check: how many hours from now midna runs it (12 by default, a week at most). */
    inHours?: number;
  };
  /** Silent failures this is about ("job #12", "wakeup #40", "episode #7"), from tonight's list: a failure needs no message. */
  failures?: string[];
  /** An earlier friction entry this one repeats. */
  recurs?: number;
  /** The user's own words, verbatim from one of the messages: kept as evidence for the fact the fix writes (and against the one it revises). */
  quote?: string;
  /** midna offered something and the user turned it down: what it tried, and what they went with instead. Kept as a turn-down, with the quote as what they said. */
  declined?: { tried: string; instead?: string };
}

const CURSOR = "dream:messages";

export class Friction {
  constructor(private db: Database) {}

  add(r: { dreamId: number | null; messages: number[]; what: string; cause: string; fixKind: FixKind; fix: string | null; applied: string | null; status: FrictionRecord["status"]; recursOf: number | null }, now = Date.now()): FrictionRecord {
    return this.db
      .query(
        `INSERT INTO friction (dream_id, found_at, message_ids, what, cause, fix_kind, fix, applied, status, recurs_of)
         VALUES ($dream, $now, $msgs, $what, $cause, $kind, $fix, $applied, $status, $recurs) RETURNING *`,
      )
      .get({ dream: r.dreamId, now, msgs: JSON.stringify(r.messages), what: r.what, cause: r.cause, kind: r.fixKind, fix: r.fix, applied: r.applied, status: r.status, recurs: r.recursOf }) as FrictionRecord;
  }

  get(id: number): FrictionRecord | null {
    return this.db.query("SELECT * FROM friction WHERE id = $id").get({ id }) as FrictionRecord | null;
  }

  /** The same friction came back: counted on the entry it first showed up as. */
  recurred(id: number, now = Date.now()): void {
    this.db.query("UPDATE friction SET recurred = recurred + 1, last_recurred_at = $now WHERE id = $id").run({ id, now });
  }

  setStatus(id: number, status: FrictionRecord["status"]): void {
    this.db.query("UPDATE friction SET status = $status WHERE id = $id").run({ id, status });
  }

  /** Record the outcome of an item (e.g. marking a filed item done with its commit hash and summary). */
  resolve(id: number, r: { status: FrictionRecord["status"]; applied: string }): FrictionRecord | null {
    return this.db
      .query("UPDATE friction SET status = $status, applied = $applied WHERE id = $id RETURNING *")
      .get({ id, status: r.status, applied: r.applied }) as FrictionRecord | null;
  }

  /** The newest entries, for the dream to tell a repeat from something new. */
  recent(limit = 30): FrictionRecord[] {
    return this.db.query("SELECT * FROM friction ORDER BY id DESC LIMIT $n").all({ n: limit }) as FrictionRecord[];
  }

  /** Prompt and feature fixes waiting on midna's developer. */
  work(): FrictionRecord[] {
    return this.db.query("SELECT * FROM friction WHERE status = 'filed' ORDER BY recurred DESC, id").all() as FrictionRecord[];
  }

  /** How many were found in [from, to), and how many of those repeat an earlier one. */
  count(from: number, to: number): { found: number; repeats: number } {
    return this.db.query("SELECT COUNT(*) AS found, COALESCE(SUM(recurs_of IS NOT NULL), 0) AS repeats FROM friction WHERE found_at >= $from AND found_at < $to").get({ from, to }) as { found: number; repeats: number };
  }

  /** The last message the dream read; 0 before the first. */
  cursor(store: Store): number {
    return store.state<number>(CURSOR) ?? 0;
  }

  setCursor(store: Store, id: number): void {
    store.setState(CURSOR, id);
  }
}

/** The user's and midna's messages after `cursor`, the newest MESSAGES_MAX of them, in order. */
export function conversationSince(store: Store, cursor: number): Message[] {
  const rows = store.db
    .query("SELECT * FROM messages WHERE id > $c AND role IN ('user','midna') ORDER BY id DESC LIMIT $n")
    .all({ c: cursor, n: MESSAGES_MAX }) as Message[];
  return rows.reverse();
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The conversation as the dream reads it, then the recent friction log, to tell a repeat from something new. */
export function frictionPacket(store: Store, messages: Message[], now: number): string {
  const tz = store.settings().timezone;
  let convo = messages.map((m) => `[#${m.id}] ${fmt(m.created_at, tz)} ${m.role === "user" ? "USER" : "MIDNA"}${m.client ? ` (via ${m.client})` : ""}: ${clip(m.text.replace(/\s+/g, " ").trim(), MESSAGE_CHARS)}`).join("\n");
  if (convo.length > CONVERSATION_MAX) convo = `… (earlier cut)\n${convo.slice(convo.length - CONVERSATION_MAX)}`;
  const log = store.friction
    .recent(30)
    .map((f) => `- friction #${f.id} (${fmt(f.found_at, tz).slice(0, 10)}, ${f.cause}, fix ${f.fix_kind}: ${clip(f.fix ?? "", 120)}; ${f.status}${f.recurred ? `, came back ${f.recurred}×` : ""}): ${clip(f.what, 160)}`)
    .join("\n");
  return `# The conversation since the last dream (${messages.length} messages)\n\n${convo || "(nothing new)"}\n\n# The friction log so far (newest first)\n\n${log || "(empty)"}\n\nToday is ${fmt(now, tz)}.`;
}

/** Findings from the model's answer: well-formed entries only. */
export function parseFriction(raw: unknown): FrictionFinding[] {
  if (!Array.isArray(raw)) return [];
  const out: FrictionFinding[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || typeof r !== "object") continue;
    const messages = Array.isArray(r.messages) ? (r.messages as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    const failures = Array.isArray(r.failures) ? (r.failures as unknown[]).map((x) => String(x).trim().toLowerCase()).filter((x) => /^(job|wakeup|episode) #\d+$/.test(x)) : [];
    const what = typeof r.what === "string" ? r.what.trim() : "";
    const fix = (r.fix && typeof r.fix === "object" ? r.fix : {}) as Record<string, unknown>;
    const kind = String(fix.kind ?? "none") as FixKind;
    if ((!messages.length && !failures.length) || !what || !FIX_KINDS.includes(kind)) continue;
    const cause = (CAUSES as readonly string[]).includes(String(r.cause)) ? (String(r.cause) as FrictionCause) : "other";
    const f: FrictionFinding = { messages, what, cause, fix: { kind } };
    if (failures.length) f.failures = failures;
    if (Number.isFinite(Number(fix.inHours ?? fix.in_hours)) && Number(fix.inHours ?? fix.in_hours) > 0) f.fix.inHours = Number(fix.inHours ?? fix.in_hours);
    if (typeof fix.content === "string" && fix.content.trim()) f.fix.content = fix.content.trim();
    if (Number.isInteger(Number(fix.revise)) && Number(fix.revise) > 0) f.fix.revise = Number(fix.revise);
    if (typeof fix.factKind === "string") f.fix.factKind = fix.factKind;
    if (Number.isInteger(Number(r.recurs)) && Number(r.recurs) > 0) f.recurs = Number(r.recurs);
    if (typeof r.quote === "string" && r.quote.trim()) f.quote = r.quote.trim().slice(0, 500);
    const d = (r.declined && typeof r.declined === "object" ? r.declined : null) as Record<string, unknown> | null;
    if (d && typeof d.tried === "string" && d.tried.trim()) f.declined = { tried: d.tried.trim().slice(0, 300), ...(typeof d.instead === "string" && d.instead.trim() ? { instead: d.instead.trim().slice(0, 300) } : {}) };
    out.push(f);
  }
  return out;
}

export interface FrictionChange {
  finding: FrictionFinding;
  /** The log entry, when it was kept. */
  id?: number;
  /** What was done: "remembered #45", "revised #12 → #46", "filed for the developer", or why nothing. */
  applied: string;
  ok: boolean;
}

const MEMORY_KINDS = new Set(["identity", "preference", "relationship", "pattern", "context", "procedure", "world"]);

/**
 * Apply friction findings under guards: only friction in tonight's messages
 * (or tonight's silent failures); at most FRICTION_MAX; a memory fix is one
 * fact (new, or a revision of an unpinned one — a pinned one is flagged), a
 * playbook a procedure fact the context carries (importance 8), a check a
 * one-off follow-up wakeup within the week (CHECKS_MAX a run); prompt and
 * feature fixes are filed, never applied. Each is logged, and a repeat
 * counts on the entry it repeats.
 */
export function applyFriction(store: Store, findings: FrictionFinding[], read: number[], dreamId: number | null, now: number, opts: { failures?: string[] } = {}): FrictionChange[] {
  const seen = new Set(read);
  const failed = new Set(opts.failures ?? []);
  const changes: FrictionChange[] = [];
  let checks = 0;
  for (const f of findings) {
    const no = (applied: string) => changes.push({ finding: f, applied, ok: false });
    const about = f.messages.some((id) => seen.has(id)) || (f.failures ?? []).some((x) => failed.has(x));
    if (!about) {
      no("not about tonight's messages");
      continue;
    }
    if (changes.filter((c) => c.ok).length >= FRICTION_MAX) {
      no(`tonight's cap of ${FRICTION_MAX} reached`);
      continue;
    }
    const recursOf = f.recurs && store.friction.get(f.recurs) ? f.recurs : null;
    const said = f.messages.filter((id) => seen.has(id)).at(-1);
    const source = said ? `the user (message #${said})` : `the records (${(f.failures ?? []).join(", ")})`;
    let applied = "nothing to do";
    let status: FrictionRecord["status"] = "noted";
    const kind = f.fix.kind;
    // A quote counts only if the user really said it, in one of the messages named: the dream may not put words in their mouth.
    const quote = f.quote && saidIn(store, f.messages, f.quote) ? f.quote : null;
    let wrote: number | null = null;
    let replaced: number | null = null;
    if ((kind === "memory" || kind === "playbook") && f.fix.content) {
      const evidence = `friction: ${clip(f.what, 160)}`;
      const target = f.fix.revise ? store.memory.get(f.fix.revise) : null;
      if (target && target.archived_at === null && target.pinned) {
        store.memory.setFlag(target.id, `friction: ${clip(f.what, 120)}; would revise to "${clip(f.fix.content, 200)}"`);
        applied = `flagged pinned #${target.id} for the user`;
        replaced = target.id;
      } else if (target && target.archived_at === null) {
        const next = store.memory.revise(target.id, f.fix.content, now, { reason: `dream: ${evidence}`, evidence, verifiedBy: source, ...(kind === "playbook" ? { importance: Math.max(8, target.importance) } : {}) });
        // Made by the dream: looked at already, so a run later today doesn't read it again.
        store.memory.reviewed([next.id], now);
        applied = `revised #${target.id} → #${next.id}`;
        replaced = target.id;
        wrote = next.id;
      } else {
        const factKind = kind === "playbook" ? "procedure" : MEMORY_KINDS.has(f.fix.factKind ?? "") ? f.fix.factKind! : "preference";
        const fact = store.memory.remember({ content: f.fix.content, kind: factKind as never, importance: kind === "playbook" ? 8 : 7, evidence, verifiedBy: source, source: "dream" }, now);
        store.memory.reviewed([fact.id], now);
        applied = `${kind === "playbook" ? "playbook" : "remembered"} #${fact.id}`;
        wrote = fact.id;
      }
      status = "applied";
      if (quote) {
        if (wrote) store.evidence.add(wrote, { quote }, now);
        if (replaced) store.evidence.add(replaced, { quote, against: true }, now);
      }
    } else if (kind === "check" && f.fix.content) {
      if (checks >= CHECKS_MAX) applied = `tonight's cap of ${CHECKS_MAX} checks reached`;
      else {
        const hours = Math.min(CHECK_HOURS_MAX, Math.max(1, f.fix.inHours ?? CHECK_HOURS_DEFAULT));
        const w = store.schedule.add({ dueAt: now + hours * 3_600_000, reason: `${CHECK_REASON} ${f.fix.content}`, kind: "followup", createdBy: "dream", tz: store.settings().timezone }, now);
        checks++;
        applied = `check scheduled, wakeup #${w.id} at ${fmt(w.due_at, store.settings().timezone)}`;
        status = "applied";
      }
    } else if (kind === "prompt" || kind === "feature") {
      applied = "filed for midna's developer";
      status = "filed";
    }
    if (f.declined && quote) {
      const t = store.evidence.turnDown({ tried: f.declined.tried, said: quote, instead: f.declined.instead ?? null }, now);
      applied += `; turn-down #${t.id}`;
      if (status === "noted") status = "applied";
    }
    const rec = store.friction.add({ dreamId, messages: f.messages, what: f.failures?.length ? `${f.what} [${f.failures.join(", ")}]` : f.what, cause: f.cause, fixKind: kind, fix: f.fix.content ?? null, applied, status, recursOf }, now);
    if (recursOf) store.friction.recurred(recursOf, now);
    changes.push({ finding: f, id: rec.id, applied, ok: true });
  }
  return changes;
}

/** Whether the user said these words (spacing and case aside) in one of these messages. */
function saidIn(store: Store, ids: number[], quote: string): boolean {
  if (!ids.length) return false;
  const norm = (x: string) => x.replace(/\s+/g, " ").trim().toLowerCase();
  const rows = store.db.query(`SELECT text FROM messages WHERE role = 'user' AND id IN (${ids.map((_, i) => `$m${i}`).join(",")})`).all(Object.fromEntries(ids.map((id, i) => [`m${i}`, id])) as never) as Array<{ text: string }>;
  return rows.some((r) => norm(r.text).includes(norm(quote)));
}

/** The success measure: friction per 100 of the user's messages, this week against the week before, and how much repeats. */
export function frictionHealth(store: Store, now: number): { per100: number | null; per100Before: number | null; repeats7d: number; open: number } {
  const users = (from: number, to: number) => (store.db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'user' AND created_at >= $from AND created_at < $to").get({ from, to }) as { n: number }).n;
  const rate = (from: number, to: number) => {
    const n = users(from, to);
    return n ? (100 * store.friction.count(from, to).found) / n : null;
  };
  return {
    per100: rate(now - 7 * DAY, now + 1),
    per100Before: rate(now - 14 * DAY, now - 7 * DAY),
    repeats7d: store.friction.count(now - 7 * DAY, now + 1).repeats,
    open: store.friction.work().length,
  };
}
