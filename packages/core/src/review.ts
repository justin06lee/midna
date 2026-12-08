import type { Database } from "bun:sqlite";
import { words } from "./dream.ts";
import { logTail } from "./jobs.ts";
import type { Message } from "./log.ts";
import type { Store } from "./store.ts";
import { DAY, HOUR, MINUTE, fmt } from "./time.ts";

/**
 * Every ask reviewed (docs/memory.md): the dream reads each thing the user
 * asked since the last run, not just the ones that went badly, and asks of
 * each: did one reply do it? If not, why not — a question back midna
 * didn't need, the user repeating or correcting himself, the user having to
 * ask about something midna should have brought up, work that failed. The
 * share done in one go is the number to watch, night by night.
 *
 * Everything here is deterministic: building the asks out of the messages,
 * finding work that failed without anyone saying so, the packets the
 * models read, reading their labels, and the measure. The assistant runs
 * the two model passes (a cheap triage of every ask, a careful look at the
 * hard ones) in between.
 */

/**
 * What became of an ask:
 * - one_go: done or answered by midna's reply, nothing more needed from the user;
 * - aside: not a request (thanks, "ok", small talk): left out of the measure;
 * - clarified: midna asked something back before it could do it;
 * - redo: the user had to repeat, rephrase or correct it (misread, wrong, done in part);
 * - prompted: the user had to ask about something midna should have brought up itself;
 * - failed: the work failed, or no reply came.
 */
export const LABELS = ["one_go", "aside", "clarified", "redo", "prompted", "failed"] as const;
export type AskLabel = (typeof LABELS)[number];
/** The user's messages this close together, before midna answers, are one ask. */
const BURST_MS = 5 * MINUTE;
/** Hard asks the careful model looks at in one run at most. */
export const DEEP_MAX = 4;
/** Messages already reviewed shown before tonight's, so a re-ask of something earlier can be seen for what it is. */
const CONTEXT_BEFORE = 6;
const MESSAGE_CHARS = 700;
const DEEP_MESSAGE_CHARS = 3_000;
const ASKS_MAX_CHARS = 32_000;

/** One ask: the user's message (or a burst of them before midna answered) and midna's messages until the user wrote again. */
export interface Ask {
  /** The first of the user's messages: the ask's id. */
  first: number;
  /** The last message, the user's or midna's, before the user's next ask. */
  last: number;
  at: number;
  user: Message[];
  replies: Message[];
  /** midna's last word ends on a question to the user. */
  askedBack: boolean;
  /** How long after midna's last word the user wrote again (null: hasn't yet, or midna never answered). */
  nextAfterMs: number | null;
}

/** midna's last line asks the user something. */
function endsOnQuestion(text: string): boolean {
  const lines = text.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  return /\?["'”’)\]*_]*$/.test(lines.at(-1) ?? "");
}

/** The asks in these messages, in order. midna's messages before the user's first are no ask's. */
export function asksOf(messages: Message[]): Ask[] {
  const out: Ask[] = [];
  let cur: Ask | null = null;
  for (const m of messages) {
    if (m.role === "user") {
      // A burst before midna answers is one ask; a message long after one midna never answered is a new one.
      if (cur && !cur.replies.length && m.created_at - cur.user.at(-1)!.created_at <= BURST_MS) {
        cur.user.push(m);
        cur.last = m.id;
        continue;
      }
      if (cur) cur.nextAfterMs = m.created_at - (cur.replies.at(-1) ?? cur.user.at(-1)!).created_at;
      cur = { first: m.id, last: m.id, at: m.created_at, user: [m], replies: [], askedBack: false, nextAfterMs: null };
      out.push(cur);
    } else if (cur) {
      cur.replies.push(m);
      cur.last = m.id;
    }
  }
  for (const a of out) a.askedBack = a.replies.length > 0 && endsOnQuestion(a.replies.at(-1)!.text);
  return out;
}

/**
 * The ask judged last time, with its messages up to the cursor: judged
 * again tonight, since only what came after it (the user asking again)
 * shows it wasn't done. Its label is kept once, whatever it says now.
 */
export function priorAsk(store: Store, cursor: number): { record: AskRecord; messages: Message[] } | null {
  const record = store.asks.lastBefore(cursor);
  if (!record) return null;
  const messages = store.db.query("SELECT * FROM messages WHERE id >= $a AND id <= $c AND role IN ('user','midna') ORDER BY id LIMIT 30").all({ a: record.first_message, c: cursor }) as Message[];
  return messages.length ? { record, messages } : null;
}

// ── work that failed without a word ──────────────────────────────────────

/** A piece of work that failed, and whether midna told the user. */
export interface Failure {
  /** "job #12", "wakeup #40". */
  ref: string;
  at: number;
  what: string;
  error: string;
  told: boolean;
}

/** A log line that says the work didn't happen, even when the exit code says it did. */
const TROUBLE = /not logged in|please run \/login|\/login\b|invalid api key|unauthori[sz]ed|authentication (?:failed|error)|permission denied|usage limit|rate limit|command not found|no such file or directory|traceback \(most recent call last\)|^error:|\berror: /im;
/** Words midna uses when it tells the user something went wrong. */
const SAID_WRONG = /\b(fail\w*|error\w*|broke\w*|didn'?t|couldn'?t|can'?t|could not|did not|not logged in|sign(?:ed)? (?:in|out)|stopped|crash\w*|died|timed? ?out)\b/i;

/** Whether a midna message after the failure says so: within half an hour in words of failure, or within a day naming the work. */
function told(db: Database, at: number, what: string): boolean {
  const said = db.query("SELECT text, created_at FROM messages WHERE role = 'midna' AND created_at >= $at AND created_at < $until ORDER BY id").all({ at, until: at + DAY }) as Array<{ text: string; created_at: number }>;
  const key = [...words(what)].sort((a, b) => b.length - a.length).slice(0, 3);
  return said.some((m) => {
    if (!SAID_WRONG.test(m.text)) return false;
    if (m.created_at - at <= 30 * MINUTE) return true;
    const w = words(m.text);
    return key.length > 0 && key.filter((k) => w.has(k)).length >= Math.min(2, key.length);
  });
}

/**
 * Work that failed in [since, until): one-off wakeups that failed, and
 * jobs that failed, timed out, or "finished" with a log that says they
 * didn't (signed out, an error). Each says whether midna told the user.
 */
export function failures(store: Store, since: number, until: number): Failure[] {
  const out: Failure[] = [];
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const wakeups = store.db
    .query(
      `SELECT w.id, w.reason, w.fired_at, (SELECT e.error FROM episodes e WHERE e.wakeup_id = w.id ORDER BY e.id DESC LIMIT 1) AS error
       FROM wakeups w WHERE w.status = 'failed' AND w.fired_at >= $since AND w.fired_at < $until ORDER BY w.fired_at`,
    )
    .all({ since, until }) as Array<{ id: number; reason: string; fired_at: number; error: string | null }>;
  for (const w of wakeups) out.push({ ref: `wakeup #${w.id}`, at: w.fired_at, what: clip(w.reason.replace(/\s+/g, " "), 200), error: clip(w.error ?? "failed", 300), told: false });
  const jobs = store.db
    .query("SELECT id, label, status, exit_code, reason, log_path, ended_at FROM jobs WHERE status IN ('done','failed','timeout') AND ended_at >= $since AND ended_at < $until ORDER BY ended_at")
    .all({ since, until }) as Array<{ id: number; label: string; status: string; exit_code: number | null; reason: string | null; log_path: string; ended_at: number }>;
  for (const j of jobs) {
    const tail = logTail(j.log_path, 4_000, 40)?.text ?? "";
    const trouble = tail.split("\n").find((l) => TROUBLE.test(l))?.trim();
    if (j.status === "done" && !trouble) continue;
    const how = j.status === "timeout" ? "timed out" : j.status === "failed" ? `failed${j.exit_code !== null ? ` (exit ${j.exit_code})` : ""}` : "finished, but its log says it didn't work";
    out.push({ ref: `job #${j.id}`, at: j.ended_at, what: clip(j.label, 200), error: clip([how, j.reason, trouble].filter(Boolean).join(": "), 300), told: false });
  }
  for (const f of out) f.told = told(store.db, f.at, f.what);
  return out.sort((a, b) => a.at - b.at);
}

// ── what the models read ─────────────────────────────────────────────────

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const ago = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.round(ms / MINUTE))} min` : ms < DAY ? `${Math.round(ms / HOUR)} h` : `${Math.round(ms / DAY)} d`);

function line(m: Message, tz: string, chars: number): string {
  return `[#${m.id}] ${fmt(m.created_at, tz)} ${m.role === "user" ? "USER" : "MIDNA"}${m.client ? ` (via ${m.client})` : ""}: ${clip(oneLine(m.text), chars)}`;
}

/** What the code noticed about an ask, for the model to weigh. */
function signals(a: Ask): string[] {
  const s: string[] = [];
  if (!a.replies.length) s.push("midna never replied");
  if (a.askedBack) s.push("midna's last word asks the user a question");
  if (a.nextAfterMs !== null && a.nextAfterMs < 10 * MINUTE) s.push(`the user wrote again ${ago(a.nextAfterMs)} later`);
  if (a.user.length > 1) s.push(`${a.user.length} messages from the user before midna answered`);
  return s;
}

/** The messages just before `id`, already reviewed. */
function before(store: Store, id: number, n: number): Message[] {
  return (store.db.query("SELECT * FROM messages WHERE id < $id AND role IN ('user','midna') ORDER BY id DESC LIMIT $n").all({ id, n }) as Message[]).reverse();
}

/**
 * Every ask since the last run, as the triage reads it (the one judged last
 * time first, to be judged again); then the work that failed unsaid, and the
 * friction log.
 */
export function reviewPacket(store: Store, messages: Message[], fails: Failure[], now: number, prior?: AskRecord | null): string {
  const tz = store.settings().timezone;
  const asks = asksOf(messages);
  const first = messages[0]?.id;
  const context = first ? before(store, first, CONTEXT_BEFORE) : [];
  // midna's messages before the first ask (a wakeup's, say) are context too.
  const lead = messages.filter((m) => !asks.length || m.id < asks[0]!.first);
  const blocks = asks.map((a) => {
    const sig = signals(a);
    const again = prior && prior.first_message === a.first ? ` (judged last time: ${prior.label}${prior.cause ? `, ${prior.cause}` : ""} — label it again, changing it only if what came after shows otherwise; its own friction was logged then)` : "";
    return [`## Ask #${a.first}${again}`, ...[...a.user, ...a.replies].map((m) => line(m, tz, MESSAGE_CHARS)), ...(sig.length ? [`(noticed: ${sig.join("; ")})`] : [])].join("\n");
  });
  let body = blocks.join("\n\n");
  if (body.length > ASKS_MAX_CHARS) body = `… (earlier asks cut)\n${body.slice(body.length - ASKS_MAX_CHARS)}`;
  const silent = fails.filter((f) => !f.told);
  const failText = silent.length ? silent.map((f) => `- ${f.ref}, ${fmt(f.at, tz)}: "${f.what}" — ${f.error}; nothing midna said after it mentions it`).join("\n") : "(none)";
  const log = store.friction
    .recent(30)
    .map((f) => `- friction #${f.id} (${fmt(f.found_at, tz).slice(0, 10)}, ${f.cause}, fix ${f.fix_kind}: ${clip(f.fix ?? "", 120)}; ${f.status}${f.recurred ? `, came back ${f.recurred}×` : ""}): ${clip(f.what, 160)}`)
    .join("\n");
  return [
    `# Every ask since the last dream (${asks.length})`,
    context.length ? `Already reviewed, for context only (don't label these):\n${context.map((m) => line(m, tz, 300)).join("\n")}` : "",
    lead.length ? `Before the first ask:\n${lead.map((m) => line(m, tz, MESSAGE_CHARS)).join("\n")}` : "",
    body || "(no asks)",
    `# Work that failed and nobody told the user (${silent.length})\n\n${failText}`,
    `# The friction log so far (newest first)\n\n${log || "(empty)"}`,
    `Today is ${fmt(now, tz)}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The hard asks in full, with what came around them, for the careful model. */
export function deepPacket(store: Store, hard: Array<{ ask: Ask; label: AskLabelEntry }>, fails: Failure[], now: number): string {
  const tz = store.settings().timezone;
  const blocks = hard.map(({ ask, label }) => {
    const ctx = before(store, ask.first, 4);
    const after = store.db.query("SELECT * FROM messages WHERE id > $id AND role IN ('user','midna') ORDER BY id LIMIT 4").all({ id: ask.last }) as Message[];
    return [
      `## Ask #${ask.first}: the triage says ${label.label}${label.cause ? ` (${label.cause})` : ""}${label.what ? `: ${label.what}` : ""}`,
      ctx.length ? `Before:\n${ctx.map((m) => line(m, tz, 600)).join("\n")}` : "",
      `The ask:\n${[...ask.user, ...ask.replies].map((m) => line(m, tz, DEEP_MESSAGE_CHARS)).join("\n")}`,
      after.length ? `After:\n${after.map((m) => line(m, tz, 1_000)).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  const silent = fails.filter((f) => !f.told);
  const playbook = store.memory
    .live()
    .filter((f) => f.kind === "procedure" && f.importance >= 7)
    .slice(0, 30)
    .map((f) => `- #${f.id} ${clip(oneLine(f.content), 200)}`);
  const log = store.friction
    .recent(20)
    .map((f) => `- friction #${f.id} (${f.cause}, fix ${f.fix_kind}: ${clip(f.fix ?? "", 120)}; ${f.status}${f.recurred ? `, came back ${f.recurred}×` : ""}): ${clip(f.what, 160)}`);
  return [
    `# The hard asks (${hard.length})`,
    blocks.join("\n\n"),
    silent.length ? `# Work that failed and nobody told the user\n\n${silent.map((f) => `- ${f.ref}, ${fmt(f.at, tz)}: "${f.what}" — ${f.error}`).join("\n")}` : "",
    `# midna's playbook now\n\n${playbook.join("\n") || "(empty)"}`,
    `# The friction log (newest first)\n\n${log.join("\n") || "(empty)"}`,
    `Today is ${fmt(now, tz)}.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ── the labels ───────────────────────────────────────────────────────────

/** What the triage said of one ask. */
export interface AskLabelEntry {
  ask: number;
  label: AskLabel;
  cause?: string;
  what?: string;
  /** The root cause or the fix isn't clear from the packet: the careful model looks. */
  hard?: boolean;
}

/** Labels from the model's answer: well-formed entries only, one per ask (the first). */
export function parseAsks(raw: unknown): AskLabelEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AskLabelEntry[] = [];
  const seen = new Set<number>();
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || typeof r !== "object") continue;
    const ask = Number(r.ask);
    const label = String(r.label ?? "").toLowerCase() as AskLabel;
    if (!Number.isInteger(ask) || ask <= 0 || !LABELS.includes(label) || seen.has(ask)) continue;
    seen.add(ask);
    const e: AskLabelEntry = { ask, label };
    if (typeof r.cause === "string" && r.cause.trim()) e.cause = r.cause.trim().slice(0, 60);
    if (typeof r.what === "string" && r.what.trim()) e.what = r.what.trim().slice(0, 300);
    if (r.hard === true && label !== "one_go" && label !== "aside") e.hard = true;
    out.push(e);
  }
  return out;
}

/** The hard asks, at most DEEP_MAX, the order they came in. */
export function hardAsks(asks: Ask[], labels: AskLabelEntry[], max = DEEP_MAX): Array<{ ask: Ask; label: AskLabelEntry }> {
  const by = new Map(asks.map((a) => [a.first, a]));
  return labels
    .filter((l) => l.hard && by.has(l.ask))
    .slice(0, max)
    .map((l) => ({ ask: by.get(l.ask)!, label: l }));
}

export interface AskRecord {
  id: number;
  first_message: number;
  last_message: number;
  at: number;
  dream_id: number | null;
  label: AskLabel;
  cause: string | null;
  what: string | null;
  hard: number;
  friction_id: number | null;
}

/** Each ask's label, kept: the measure is counted from these. */
export class Asks {
  constructor(private db: Database) {}

  /**
   * Keep the labels for tonight's asks. Only asks built from tonight's
   * messages count; one labelled before is labelled again (a rerun over
   * the same messages changes nothing new). `friction` links an ask to the
   * friction entry made of its messages.
   */
  record(asks: Ask[], labels: AskLabelEntry[], dreamId: number | null, friction: Array<{ id: number; messages: number[] }> = []): AskRecord[] {
    const by = new Map(asks.map((a) => [a.first, a]));
    const out: AskRecord[] = [];
    for (const l of labels) {
      const a = by.get(l.ask);
      if (!a) continue;
      const f = friction.find((x) => x.messages.some((id) => id >= a.first && id <= a.last));
      out.push(
        this.db
          .query(
            `INSERT INTO exchanges (first_message, last_message, at, dream_id, label, cause, what, hard, friction_id)
             VALUES ($first, $last, $at, $dream, $label, $cause, $what, $hard, $friction)
             ON CONFLICT(first_message) DO UPDATE SET last_message = $last, dream_id = $dream, label = $label, cause = $cause, what = $what, hard = $hard, friction_id = COALESCE($friction, friction_id)
             RETURNING *`,
          )
          .get({ first: a.first, last: a.last, at: a.at, dream: dreamId, label: l.label, cause: l.cause ?? null, what: l.what ?? null, hard: l.hard ? 1 : 0, friction: f?.id ?? null }) as AskRecord,
      );
    }
    return out;
  }

  /** Asks in [from, to): how many count (all but asides), and how many of those were done in one go. */
  count(from: number, to: number): { asks: number; oneGo: number; missed: Partial<Record<AskLabel, number>> } {
    const rows = this.db.query("SELECT label, COUNT(*) AS n FROM exchanges WHERE at >= $from AND at < $to GROUP BY label").all({ from, to }) as Array<{ label: AskLabel; n: number }>;
    const missed: Partial<Record<AskLabel, number>> = {};
    let asks = 0;
    let oneGo = 0;
    for (const r of rows) {
      if (r.label === "aside") continue;
      asks += r.n;
      if (r.label === "one_go") oneGo += r.n;
      else missed[r.label] = r.n;
    }
    return { asks, oneGo, missed };
  }

  /** The newest ask labelled at or before this message. */
  lastBefore(message: number): AskRecord | null {
    return this.db.query("SELECT * FROM exchanges WHERE first_message <= $m ORDER BY first_message DESC LIMIT 1").get({ m: message }) as AskRecord | null;
  }
}

// ── the measure ──────────────────────────────────────────────────────────

export interface OneGo {
  /** This run's asks (asides left out) and how many were done in one go. */
  asks: number;
  oneGo: number;
  /** The share done in one go over the last 7 days, and the 7 before (null with no asks). */
  week: number | null;
  weekBefore: number | null;
  weekAsks: number;
  weekBeforeAsks: number;
  /** Work that failed tonight with nobody telling the user. */
  silent: number;
}

export function oneGo(store: Store, tonight: AskLabelEntry[], silent: number, now: number): OneGo {
  const counted = tonight.filter((l) => l.label !== "aside");
  const w = store.asks.count(now - 7 * DAY, now + 1);
  const b = store.asks.count(now - 14 * DAY, now - 7 * DAY);
  return {
    asks: counted.length,
    oneGo: counted.filter((l) => l.label === "one_go").length,
    week: w.asks ? w.oneGo / w.asks : null,
    weekBefore: b.asks ? b.oneGo / b.asks : null,
    weekAsks: w.asks,
    weekBeforeAsks: b.asks,
    silent,
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** The report's line on it. */
export function oneGoLine(o: OneGo): string {
  const tonight = o.asks ? `${o.oneGo} of ${o.asks} ask(s) done in one go (${pct(o.oneGo / o.asks)})` : "no asks to judge";
  const week = o.week === null ? "" : `; ${pct(o.week)} over the last 7 days (${o.weekAsks} asks)${o.weekBefore === null ? "" : `, ${pct(o.weekBefore)} the 7 before`}`;
  return `One go: ${tonight}${week}${o.silent ? `; ${o.silent} piece(s) of work failed with nobody telling the user` : ""}.`;
}

/**
 * The morning brief's line, only when it is worth one: work failed and
 * nobody said so; the weekly share moved 10 points or more on enough asks
 * either side; or tonight went badly (under 60% on five asks or more).
 */
export function oneGoNews(o: OneGo): string | null {
  const parts: string[] = [];
  if (o.silent) parts.push(`${o.silent} piece(s) of work failed overnight and nobody told the user`);
  if (o.week !== null && o.weekBefore !== null && o.weekAsks >= 10 && o.weekBeforeAsks >= 10 && Math.abs(o.week - o.weekBefore) >= 0.1) {
    parts.push(`${pct(o.week)} of the user's asks were done in one go this week, ${o.week > o.weekBefore ? "up" : "down"} from ${pct(o.weekBefore)}`);
  } else if (o.asks >= 5 && o.oneGo / o.asks < 0.6) {
    parts.push(`only ${o.oneGo} of the user's ${o.asks} asks since the last dream were done in one go`);
  }
  return parts.length ? parts.join("; ") : null;
}
