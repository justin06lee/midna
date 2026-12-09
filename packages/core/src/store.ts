import type { Database } from "bun:sqlite";
import type { Account, DeliveryMode, Mode } from "@midna/protocol";
import { Attachments } from "./attachments.ts";
import { Bus } from "./bus.ts";
import { openDatabase } from "./db.ts";
import { Devices } from "./devices.ts";
import { Hands } from "./hands.ts";
import { Inbound } from "./inbound.ts";
import { Jobs, REPEAT_FAILS } from "./jobs.ts";
import { Alarms } from "./alarms.ts";
import { Focus } from "./focus.ts";
import { Location } from "./location.ts";
import { Suggestions } from "./suggestions.ts";
import { Evidence } from "./evidence.ts";
import { Permissions } from "./permissions.ts";
import { Log, MAIN } from "./log.ts";
import { Memory } from "./memory.ts";
import { Dreams } from "./dream.ts";
import { Friction } from "./friction.ts";
import { Asks } from "./review.ts";
import { Planning } from "./planning.ts";
import { Imsg } from "./imsg.ts";
import { Push } from "./push.ts";
import { Outbox, Schedule, type Wakeup } from "./schedule.ts";

export interface Settings {
  /** What the user calls the assistant. */
  name: string;
  /** "autonomous" acts without asking; "ask" routes outward actions for approval. */
  mode: Mode;
  /** yagami model ref: "claude:opus", "codex:gpt-5.6-sol", "gemini", … */
  model: string;
  /** Models to think with, in order, while the model's provider is at its usage limit: ["codex"]. None by default. */
  fallback: string[];
  /** The Claude account Claude Code runs as, for the brain and for prompt jobs: "work" (~/.claude) or "personal" (~/.claude-personal). */
  account: Account;
  /** Whether a Claude account at its usage limit hands over to the other one. Off: the user never wants one account's work to spend the other's usage unasked. */
  accountFallback: boolean;
  timezone: string;
  /** Non-urgent notifications wait until this window ends. */
  quietHours: { start: string; end: string } | null;
  /** Local times of the daily rituals, as cron expressions. */
  rituals: { morning: string | null; evening: string | null; weekly: string | null };
  /** "paused" stops every device's hands at once, whatever each app says. */
  hands: "on" | "paused";
  /** How midna reaches the user: its apps, or iMessage. */
  delivery: DeliveryMode;
}

export const DEFAULT_SETTINGS: Settings = {
  name: "midna",
  mode: "autonomous",
  model: "claude:opus",
  fallback: [],
  account: "work",
  accountFallback: false,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  quietHours: { start: "23:00", end: "08:00" },
  rituals: { morning: "0 8 * * *", evening: "0 21 * * *", weekly: "0 18 * * 0" },
  hands: "on",
  delivery: "app",
};

/** Everything midna knows, in one SQLite file. */
export class Store {
  readonly bus = new Bus();
  readonly planning: Planning;
  readonly memory: Memory;
  readonly dreams: Dreams;
  readonly friction: Friction;
  readonly asks: Asks;
  readonly log: Log;
  readonly schedule: Schedule;
  readonly outbox: Outbox;
  readonly devices: Devices;
  readonly attachments: Attachments;
  readonly inbound: Inbound;
  readonly hands: Hands;
  readonly jobs: Jobs;
  readonly push: Push;
  readonly imsg: Imsg;
  readonly location: Location;
  readonly suggestions: Suggestions;
  readonly evidence: Evidence;
  readonly alarms: Alarms;
  readonly focus: Focus;
  readonly permissions: Permissions;

  constructor(readonly db: Database) {
    this.planning = new Planning(db);
    this.memory = new Memory(db);
    this.dreams = new Dreams(db);
    this.friction = new Friction(db);
    this.asks = new Asks(db);
    this.attachments = new Attachments(db);
    this.log = new Log(db, this.attachments);
    this.schedule = new Schedule(db);
    this.outbox = new Outbox(db, this.bus, this.attachments);
    this.devices = new Devices(db);
    this.inbound = new Inbound(db, this.schedule);
    this.hands = new Hands(db);
    this.jobs = new Jobs(db, this.schedule);
    this.push = new Push(db);
    this.imsg = new Imsg(db);
    this.location = new Location(db);
    this.evidence = new Evidence(db);
    this.suggestions = new Suggestions(db, { location: this.location, planning: this.planning, settings: () => this.settings() });
    this.alarms = new Alarms(db);
    this.focus = new Focus(db);
    this.permissions = new Permissions(db);
  }

  static open(path: string): Store {
    return new Store(openDatabase(path));
  }

  settings(): Settings {
    const rows = this.db.query("SELECT key, value FROM settings").all() as Array<{ key: string; value: string }>;
    // Only keys that are settings: a stale one (wakeupBudget, removed in 0.11.2) stays in the table, unread.
    const stored = Object.fromEntries(rows.filter((r) => r.key in DEFAULT_SETTINGS).map((r) => [r.key, JSON.parse(r.value)]));
    return { ...DEFAULT_SETTINGS, ...stored } as Settings;
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const stmt = this.db.query("INSERT INTO settings (key, value) VALUES ($k, $v) ON CONFLICT(key) DO UPDATE SET value = $v");
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) stmt.run({ k, v: JSON.stringify(v) });
    return this.settings();
  }

  /** midna's own bookkeeping, kept beside the settings but never shown as one. */
  state<T>(key: string): T | undefined {
    const row = this.db.query("SELECT value FROM settings WHERE key = $k").get({ k: `state:${key}` }) as { value: string } | null;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  setState(key: string, value: unknown): void {
    this.db.query("INSERT INTO settings (key, value) VALUES ($k, $v) ON CONFLICT(key) DO UPDATE SET value = $v").run({ k: `state:${key}`, v: JSON.stringify(value) });
  }

  /** True exactly once per key, for one-time setup steps. */
  firstTime(key: string): boolean {
    return this.db.query("INSERT OR IGNORE INTO settings (key, value) VALUES ($k, 'true')").run({ k: `once:${key}` }).changes === 1;
  }

  /** Say something to the user, honouring quiet hours for non-urgent news — unless the sender kept its own (`quiet` false). */
  tell(item: Parameters<Outbox["add"]>[0], now = Date.now(), quiet = true) {
    const s = this.settings();
    return this.outbox.add(item, { tz: s.timezone, quietHours: quiet ? s.quietHours : null }, now);
  }

  /**
   * Say something to the user and record it in the conversation, linked to
   * its delivery. `seenByBrain` is false when the chat brain hasn't heard it
   * (a wakeup said it), so the next chat turn is told. `logText` is what the
   * brain reads back, when that should differ from what the user sees; the
   * names of any attachments are added to it, so the brain knows what it sent.
   */
  say(
    item: Parameters<Outbox["add"]>[0],
    record: { client: string; seenByBrain: boolean; logText?: string; quiet?: boolean },
    now = Date.now(),
  ) {
    const sent = this.tell(item, now, record.quiet ?? true);
    const files = sent.attachments.length ? `[sent with it: ${sent.attachments.map((a) => a.name).join(", ")}]` : "";
    const text = [record.logText ?? item.text, files].filter(Boolean).join("\n");
    this.log.addMessage({ conversationId: item.conversationId ?? MAIN, role: "midna", text, client: record.client, seen: record.seenByBrain, outboxId: sent.id }, now);
    return sent;
  }

  /**
   * A job ended: if a recurring wakeup started it and its last REPEAT_FAILS
   * jobs all failed or timed out, stop the wakeup (cancelled, so it isn't
   * rescheduled) and tell the user once. Returns the wakeup paused, if any.
   */
  pauseFailingRepeat(jobId: number, now = Date.now()): Wakeup | null {
    const streak = this.jobs.repeatStreak(jobId);
    if (!streak || streak.failed.length < REPEAT_FAILS) return null;
    const { wakeup, failed } = streak;
    this.schedule.cancel(wakeup.id);
    const last = failed[0]!;
    const how = last.status === "timeout" ? "timed out" : `failed${last.exit_code !== null ? ` (exit ${last.exit_code})` : ""}`;
    const what = wakeup.reason.replace(/\s+/g, " ").trim();
    this.say(
      {
        kind: "notification",
        conversationId: MAIN,
        text: `I've paused "${what.length > 80 ? `${what.slice(0, 79)}…` : what}" (wakeup #${wakeup.id}, ${wakeup.cron}): its job failed ${failed.length} times in a row (jobs ${failed.map((j) => `#${j.id}`).reverse().join(", ")}), the last one ${how}. Log: ${last.log_path}. It stays off until it's fixed and started again.`,
      },
      { client: "system", seenByBrain: false },
      now,
    );
    return wakeup;
  }

  close(): void {
    this.db.close();
  }
}
