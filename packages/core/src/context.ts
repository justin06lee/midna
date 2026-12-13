import { metresBetween, type LocationState, type Place } from "@midna/protocol";
import { confidence, PIN_CAP, type Fact } from "./memory.ts";
import type { Goal } from "./planning.ts";
import type { Store } from "./store.ts";
import { DAY, HOUR, MINUTE, dayOf, fmt } from "./time.ts";

/**
 * The working context: what midna holds in mind at the start of every
 * session. It is rendered fresh from the database each time and every
 * section has a hard size cap — this, not an ever-growing file, is what the
 * model always sees. Everything else is a tool call away.
 *
 * It changes turn by turn, so it never goes in the system prompt, whose
 * bytes must stay the same for the prompt cache: each turn's prompt ends
 * with it. Pinned facts are the exception — they never fade or reorder, so
 * they go in the system prompt (pinnedFacts).
 */

/**
 * A fact's kind and how far to trust it as current: the month it was
 * remembered, and "confirmed" (a source checked it in the last 30 days) or
 * "unconfirmed" (old, never checked) — nothing in between (docs/memory.md).
 */
function factTag(f: Fact, now: number, tz: string): string {
  const c = confidence(f, now);
  const when = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: tz }).format(f.created_at);
  return `${f.kind}, ${when}${c === "high" ? ", confirmed" : c === "low" ? ", unconfirmed" : ""}`;
}

/** A rule learned from friction (docs/memory.md): a procedure fact of importance 7 or more. */
const isPlaybook = (f: Fact) => f.kind === "procedure" && f.importance >= 7;

/** A section of the working context; its body is empty while there's nothing to show. */
export interface ContextSection {
  title: string;
  body: string;
}

function capped(lines: string[], maxChars: number, empty?: string): string {
  if (lines.length === 0) return empty ?? "";
  const out: string[] = [];
  let used = 0;
  for (const [i, line] of lines.entries()) {
    if (used + line.length > maxChars) {
      out.push(`… and ${lines.length - i} more (use the tools to see them)`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join("\n");
}

function goalTree(goals: Goal[], tz: string): string[] {
  const byParent = new Map<number | null, Goal[]>();
  const ids = new Set(goals.map((g) => g.id));
  for (const g of goals) {
    const parent = g.parent_id != null && ids.has(g.parent_id) ? g.parent_id : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), g]);
  }
  const lines: string[] = [];
  const walk = (parent: number | null, depth: number) => {
    for (const g of byParent.get(parent) ?? []) {
      const bits = [
        `${"  ".repeat(depth)}- #${g.id} [${g.horizon}${g.status === "paused" ? ", paused" : ""}] ${g.title}`,
        g.why ? ` — why: ${g.why}` : "",
        g.success ? ` — done when: ${g.success}` : "",
        g.target_at ? ` — by ${fmt(g.target_at, tz).slice(0, 10)}` : "",
      ];
      lines.push(bits.join(""));
      walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines;
}

/** A fix older than this is called stale in the Now section. */
const STALE_FIX_MS = 6 * HOUR;

/** How long ago, to the minute: "just now", "6 min ago", "2 h 5 min ago", "3 days ago". */
function ago(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / MINUTE);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min ago` : `${m / 60} h ago`;
  return `${Math.floor(m / (24 * 60))} days ago`;
}

/** A moment, as short as it can be from `now`: "14:02" today, "Sat 22:10" this week, else the date. */
function shortWhen(ms: number, now: number, tz: string): string {
  const at = fmt(ms, tz);
  if (at.slice(0, 10) === fmt(now, tz).slice(0, 10)) return at.slice(-5);
  return now - ms < 6 * DAY ? at.slice(11) : at.slice(0, 10);
}

const metres = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`);

/**
 * Where the user is, in one short line, from the phone's latest fix as kept
 * (no asking the phone): the saved place they're in and since when, or the
 * nearest one and how far, and always how old the fix is. location_now has
 * the rest.
 */
export function whereLine(s: LocationState, now: number, tz: string, places: Place[] = s.places): string {
  const l = s.latest;
  if (!l) return "location: no fix from the phone yet";
  const age = ago(now - l.at);
  const where = s.place
    ? `at ${s.place.name}${s.since ? ` since ${shortWhen(s.since, now, tz)}` : ""}`
    : l.source === "leave" && l.place_name
      ? `just left ${l.place_name}`
      : (() => {
          const nearest = places.map((x) => ({ x, d: metresBetween(x, l) })).sort((a, b) => a.d - b.d)[0];
          return nearest ? `not at a saved place, ${metres(nearest.d)} from ${nearest.x.name}` : "not at a saved place";
        })();
  if (now - l.at > STALE_FIX_MS) return `location: stale, last fix ${age} (${where.replace(/^at /, "was at ")})`;
  return `location: ${where} · fix ${age}`;
}

/**
 * The working context's first section, given every turn: the time, how midna
 * is set up, and where the user is. It changes every turn (the clock, the
 * fix's age), so it is never diffed: every prompt carries it whole.
 */
export function renderNow(store: Store, now = Date.now()): string {
  const s = store.settings();
  return (
    `## Now\n${fmt(now, s.timezone)} (${s.timezone}) · mode: ${s.mode} · model: ${s.model}` +
    (s.quietHours ? ` · quiet hours ${s.quietHours.start}–${s.quietHours.end}` : "") +
    `\n${whereLine(store.location.state(), now, s.timezone, store.location.allPlaces())}`
  );
}

/** The rest of the working context, section by section, always the same sections in the same order. */
export function contextSections(store: Store, now = Date.now()): ContextSection[] {
  const tz = store.settings().timezone;
  const p = store.planning;

  const goals = p.goals();
  const tasks = p.tasks();
  const today = dayOf(now, tz);
  const list = p.dayTasks(today);
  const commitments = p.commitments();
  const soonEvents = p.events(now - 2 * HOUR, now + 2 * DAY);
  const wakeups = store.schedule.pending().filter((w) => w.due_at < now + DAY && w.kind !== "system");
  const reviews = p.decisions({ dueForReview: now });
  const reconnect = p.overdueContacts(now).slice(0, 5);
  // The playbook: rules midna learned from past conversations (procedure facts of weight), every turn, apart from the rest.
  const strongest = store.memory.strongest(60, now, { unpinned: true });
  // Facts the user has said again and again (hard, by their evidence) are rules too, whether or not they're strongest now.
  const hard = new Set(store.evidence.hard());
  const rule = (f: Fact) => isPlaybook(f) || hard.has(f.id);
  const playbook = [...strongest.filter(rule), ...[...hard].filter((id) => !strongest.some((f) => f.id === id)).map((id) => store.memory.get(id)).filter((f): f is Fact => !!f && !f.archived_at && !f.superseded_by && !f.pinned)];
  // The profile: fewer, surer facts. Old unconfirmed context (what was going on, never checked) stays out unless it was used this week; recall finds it.
  const facts = strongest.filter((f) => !rule(f) && !(f.kind === "context" && confidence(f, now) === "low" && now - f.last_used_at > 7 * DAY)).slice(0, 25);
  const flagged = store.memory.flagged();
  const said = store.evidence.many([...playbook, ...facts].map((f) => f.id));
  const times = (id: number) => ((n) => (n >= 2 ? ` (said ${n}×)` : ""))(said.get(id)?.support ?? 0);
  const turned = store.evidence.turnedDown(20);

  const due = (ms: number | null) => (ms ? (ms < now ? ` — OVERDUE since ${fmt(ms, tz)}` : ` — due ${fmt(ms, tz)}`) : "");

  return [
    {
      title: "The user's objectives",
      body: capped(goalTree(goals, tz), 3500, "(none recorded yet — learning them is the first priority; see Onboarding)"),
    },
    {
      title: "Calendar, next 48 hours",
      body: capped(
        soonEvents.map((e) => `- #${e.id} ${fmt(e.starts_at, tz)}${e.ends_at ? `–${fmt(e.ends_at, tz).slice(-5)}` : ""} ${e.title}${e.location ? ` @ ${e.location}` : ""}${e.source !== "midna" ? ` (${e.source})` : ""}`),
        1500,
      ),
    },
    {
      title: "Open tasks",
      body: capped(
        tasks.map((t) => `- #${t.id} ${t.owner === "midna" ? "[yours] " : ""}${t.status !== "todo" ? `(${t.status}) ` : ""}P${t.priority} ${t.title}${t.goal_id ? ` → goal #${t.goal_id}` : " → NO GOAL"}${due(t.due_at)}`),
        2500,
      ),
    },
    {
      title: "Today's list",
      body: list.length
        ? capped([`${today}: ${list.filter((t) => t.status === "done").length}/${list.length} done (the user ticks them in the app)`, ...list.map((t) => `- [${t.status === "done" ? "x" : " "}] #${t.id} ${t.title}`)], 1500)
        : "",
    },
    {
      title: "Open commitments",
      body: capped(
        commitments.map((c) => `- #${c.id} ${c.direction === "mine" ? "user owes" : "owed to user by"} ${c.counterparty ?? (c.person_id ? `person #${c.person_id}` : "someone")}: ${c.what}${due(c.due_at)}`),
        1500,
      ),
    },
    { title: "Your own scheduled wakeups, next 24 hours", body: capped(wakeups.map((w) => `- #${w.id} ${fmt(w.due_at, tz)} [${w.kind}] ${w.reason}`), 1000) },
    { title: "Decisions due for review", body: capped(reviews.map((d) => `- #${d.id} ${d.title} (chose: ${d.choice ?? "?"}; expected: ${d.expected ?? "?"})`), 800) },
    {
      title: "People overdue for contact",
      body: capped(reconnect.map((x) => `- #${x.id} ${x.name}${x.relation ? ` (${x.relation})` : ""}, every ${x.contact_every_days}d, last ${x.last_contact_at ? fmt(x.last_contact_at, tz).slice(0, 10) : "never"}`), 600),
    },
    { title: "Your playbook (rules learned from past conversations)", body: capped(playbook.map((f) => `- #${f.id} ${f.content}${times(f.id)}`), 2000) },
    {
      title: "Tried and turned down (don't offer again unless they ask)",
      body: capped(turned.map((x) => `- #${x.id} ${x.tried} — they said: "${x.said}"${x.instead ? ` → went with: ${x.instead}` : ""} (${fmt(x.at, tz).slice(0, 10)})`), 1500),
    },
    {
      title: "Memories waiting on the user's word (ask when it fits, then memory_verify, memory_revise or memory_forget)",
      body: capped(flagged.map((f) => `- #${f.id}${f.pinned ? " (pinned)" : ""} ${f.content} — ${f.flag}${f.flagged_at ? ` (flagged ${fmt(f.flagged_at, tz).slice(0, 10)})` : ""}`), 800),
    },
    {
      title: "What you know about the user (strongest memories)",
      body: capped(facts.map((f) => `- #${f.id} (${factTag(f, now, tz)}) ${f.content}${times(f.id)}`), 2500, "(nothing yet)"),
    },
  ];
}

/** The whole working context as one text: the clock, then every section with something in it. */
export function renderContext(store: Store, now = Date.now()): string {
  return [renderNow(store, now), ...contextSections(store, now).filter((x) => x.body).map((x) => `## ${x.title}\n${x.body}`)].join("\n\n");
}

/**
 * The pinned facts, one line each, the most important first; "" while none
 * is pinned. At most PIN_CAP: pins over it (from before the cap) are left out
 * by name, and the dream unpins the stale ones.
 */
export function pinnedFacts(store: Store): string {
  const pins = store.memory.pinned();
  const lines = pins.slice(0, PIN_CAP).map((f) => `- #${f.id} (${f.kind}) ${f.content}`);
  if (pins.length > PIN_CAP) lines.push(`- (${pins.length - PIN_CAP} more pinned over the cap of ${PIN_CAP}, left out here: recall finds them)`);
  return capped(lines, 5000);
}
