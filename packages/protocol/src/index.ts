/**
 * The midna wire protocol — the one contract every client speaks.
 *
 * The desktop app, the phone app, the CLI and any other bridge are
 * all clients of this API and nothing else. No client gets a side door into
 * the daemon, which is what keeps any one of them deletable.
 */
import { z } from "zod";

export * from "./hands.ts";
export * from "./location.ts";
export * from "./tasks.ts";
export * from "./permissions.ts";
export * from "./alarms.ts";
export * from "./focus.ts";
export * from "./models.ts";
export * from "./ledger.ts";
import { LEDGER_TIMEOUT_MS, type Ledger } from "./ledger.ts";
import type { FocusLiftAsk, FocusReport, FocusRules, FocusRulesPatch, FocusState } from "./focus.ts";
import type { Alarm, AlarmReport, AlarmSet, AlarmsState } from "./alarms.ts";
import type { AskedPermission, PermissionAsk } from "./permissions.ts";
import type { DayList, DayOrder, DayTask, DayTaskAdd, DayTaskPatch } from "./tasks.ts";
import type { LocationHistory, LocationTrack, LocationReceipt, LocationReport, LocationState, LocationToken, Place, PlacePatch, PlaceSave, SuggestionMutes, SuggestionsState } from "./location.ts";
import type { AnswerApproval, Approval, DeviceCommandRecord, HandsDevice, HandsHello, HandsResult, HandsStateUpdate, HandsWelcome } from "./hands.ts";

export const DEFAULT_PORT = 7717;
/** How long a request waits on midna before giving up, unless it says otherwise. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** A vault call runs the Bitwarden CLI on the host, and the first one in a while logs in and syncs too. */
export const VAULT_TIMEOUT_MS = 2 * 60_000;
export const SERVICE = "midna";

export const Priority = z.enum(["urgent", "normal", "fyi"]);
export type Priority = z.infer<typeof Priority>;

export const Mode = z.enum(["autonomous", "ask"]);
export type Mode = z.infer<typeof Mode>;

/**
 * A file that goes with a message, of any type: a screenshot midna took, a
 * PDF it wrote, a zip, a photo the user sent. The bytes live on the host;
 * GET /v1/attachments/:id serves them to a paired device
 * (MidnaClient.attachment). A message's attachments are listed in the order
 * the sender chose, and every client shows them in that order.
 */
export const Attachment = z.object({
  id: z.string(),
  /**
   * "image" when a client should draw it inline; anything else — and an
   * image the sender chose to send as a file, at full quality — is a file.
   */
  kind: z.enum(["image", "file"]),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  /** A line the sender put with this one file. A host older than 0.5 leaves it out. */
  caption: z.string().nullable().default(null),
});
export type Attachment = z.infer<typeof Attachment>;

/** The largest file midna keeps as an attachment: 100 MB. POST /v1/attachments answers 413 above it. */
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/** The most attachments one message carries, from the user or from midna. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 20;

/** An upload never sent with a message is deleted after this long. */
export const UNSENT_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

/** How a client uploads a file: its name, what it is, and optionally a caption and whether an image goes as a file. */
export interface UploadInfo {
  name: string;
  mime: string;
  caption?: string;
  as?: "image" | "file";
}

/** Something midna is telling or asking the user. Replayable by id. */
export const OutboxItem = z.object({
  id: z.number(),
  /** Stream position, assigned when the item is released for delivery. */
  seq: z.number(),
  kind: z.enum(["message", "notification", "question"]),
  conversationId: z.string().nullable(),
  text: z.string(),
  priority: Priority,
  /** Answer choices for a question; the user may still reply in free text. */
  options: z.array(z.string()).nullable(),
  createdAt: z.number(),
  /** Held back until this time (quiet hours); clients may show it early. */
  deliverAfter: z.number(),
  /** Images and files sent with it. A host older than 0.4 leaves this out. */
  attachments: z.array(Attachment).default([]),
});
export type OutboxItem = z.infer<typeof OutboxItem>;

/**
 * Whether an outbox item is an alert: reminders, messages midna sends on its
 * own (message_user, ask_user) and anything urgent or normal. A reply to the
 * chat (kind "message") and anything fyi stay in the app. Push notifications
 * carry alerts.
 */
export function isAlert(item: Pick<OutboxItem, "kind" | "priority">): boolean {
  if (item.priority === "fyi") return false;
  return item.kind !== "message";
}

/**
 * How midna reaches the user: through its apps ("app": the stream, and a push
 * to the phone), or by iMessage from a Mac signed into Messages ("imsg").
 * Only delivery changes; what midna can do stays the same. After 0.13.12.
 */
export const DeliveryMode = z.enum(["app", "imsg"]);
export type DeliveryMode = z.infer<typeof DeliveryMode>;
/** The client name of what the user says by iMessage: their messages are "via imsg". */
export const IMSG_CLIENT = "imsg";

/**
 * Which Claude account Claude Code runs as: "work", Claude Code's own config
 * (~/.claude), or "personal" (CLAUDE_CONFIG_DIR=~/.claude-personal). After 0.13.2.
 */
export const Account = z.enum(["work", "personal"]);
export type Account = z.infer<typeof Account>;

/** A phone's Apple push token, sent by the app once notifications are allowed. From 0.13. */
export const PushRegistration = z.object({
  /** The APNs device token, hex. */
  token: z.string().regex(/^[0-9a-fA-F]{32,200}$/),
  /** "production" for TestFlight and App Store builds, "development" for one run from Xcode. */
  environment: z.enum(["production", "development"]),
});
export type PushRegistration = z.infer<typeof PushRegistration>;

/** What became of an alert's push: "pending" while Apple hasn't answered, "none" when nothing was tried. */
export type PushState = "pending" | "sent" | "failed" | "none";

/** Live events on GET /v1/events. Only `outbox` events carry a replay id. */
export type StreamEvent =
  | { type: "outbox"; item: OutboxItem }
  | { type: "user_message"; id: number; conversationId: string; text: string; client: string; createdAt: number; replyTo: number | null; attachments: Attachment[]; inReplyTo?: ReplyRef | null }
  | { type: "status"; conversationId: string | null; state: "thinking" | "idle" }
  | { type: "activity"; conversationId: string | null; tool: string }
  /** Device hands: something waits for the user's yes (state "pending"), or was answered, expired or dropped. 0.9+. */
  | { type: "approval"; approval: Approval }
  /** A day's task list changed: ticked, added, renamed, reordered. After 0.13.19. */
  | { type: "tasks"; date: string };

/** What a client knows of a line it replies to but can't name (sent before it kept ids): who, when, its text and files. */
export const ReplyFallback = z.object({
  from: z.enum(["user", "midna"]),
  at: z.number().optional(),
  text: z.string().max(8_000),
  /** The names of files that went with it. */
  files: z.array(z.string().max(300)).max(20).optional(),
});
export type ReplyFallback = z.infer<typeof ReplyFallback>;

/**
 * A native reply (a client's "reply to this") to an earlier line: which one, and the
 * part of it the user highlighted. Separate from `replyTo`, which answers a
 * question. An id that doesn't resolve leaves the fallback, or no link; it
 * never fails the message. 0.10.1+.
 */
export const InReplyTo = z
  .object({
    /** The line's message id (HistoryItem.id, user_message.id, or the send response's messageId). */
    messageId: z.number().int().positive().optional(),
    /** Or, for one of midna's lines, its outbox id: what a client that delivered it knows. */
    outboxId: z.number().int().positive().optional(),
    /** The part of it the user highlighted, when they did. */
    quote: z.string().max(2_000).optional(),
    fallback: ReplyFallback.optional(),
  })
  .refine((r) => r.messageId !== undefined || r.outboxId !== undefined || r.fallback !== undefined, { message: "inReplyTo needs a messageId, an outboxId or a fallback" });
export type InReplyTo = z.input<typeof InReplyTo>;

/** A user line's native reply as kept: the line it points at (null when only the fallback was known), the highlighted part, and the fallback. */
export interface ReplyRef {
  messageId: number | null;
  quote: string | null;
  fallback: ReplyFallback | null;
}

/** POST /v1/messages: where the message went, and its id (from 0.10.1) for a client to map its own ids to. */
export interface MessageReceipt {
  conversationId: string;
  messageId?: number;
}

export const SendMessage = z
  .object({
    /** May be empty when the message is only attachments. */
    text: z.string(),
    conversationId: z.string().optional(),
    /** Which client this came from ("desktop", "mobile", "cli", "imsg", …). */
    client: z.string().default("unknown"),
    /** The outbox question this answers, when it answers one. */
    replyTo: z.number().optional(),
    /** A native reply to an earlier line. */
    inReplyTo: InReplyTo.optional(),
    /** Ids of attachments uploaded first with MidnaClient.upload, in the order to show them. */
    attachments: z.array(z.string()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .refine((m) => m.text.trim() || m.attachments?.length, { message: "a message needs text or an attachment" });
export type SendMessage = z.input<typeof SendMessage>;

/** How much JSON an inbound event may carry. */
export const MAX_EVENT_DATA_BYTES = 64 * 1024;
/** A source gets at most one wakeup per subject (ruri: per project) in this window; the rest are merged into it. */
export const EVENT_WINDOW_MS = 2 * 60_000;

/**
 * POST /v1/inbound: something that happened elsewhere, for midna to hear
 * in the background — never as the user's words, and never interrupting a
 * turn. `midna event --source <name> --title <t> --json <file|->` sends one.
 */
export const SendEvent = z.object({
  /** Who it's from ("ruri", "ci", …); the rate limit is per source. */
  source: z.string().trim().min(1).max(100),
  /** One line on what happened. */
  title: z.string().trim().min(1).max(1000),
  /** The sender's id for it (default: data.id): the same id from the same source counts once. */
  id: z.string().trim().min(1).max(200).optional(),
  /**
   * The event as JSON, up to MAX_EVENT_DATA_BYTES. Its kind (data.kind) is
   * shown to midna; data.project.id, when there is one, is the subject the
   * rate limit counts by.
   */
  data: z.unknown().optional(),
});
export type SendEvent = z.input<typeof SendEvent>;

/**
 * POST /v1/deliver: what another brain on this machine (Hermes) sent the user
 * on its own — a reminder, the morning brief, a question — so it reaches the
 * app and the phone too. It goes out as midna's notification, at once: the
 * sender keeps its own quiet hours. From a bridge (or the host) only. After 0.13.2.
 */
export const Deliver = z.object({
  text: z.string().trim().min(1).max(20_000),
  /** Who sent it ("hermes", "hermes:cron"), as the conversation records it. */
  source: z.string().trim().min(1).max(100).default("hermes"),
  priority: Priority.default("normal"),
});
export type Deliver = z.input<typeof Deliver>;

/**
 * A login in the vault — ghostly's Vaultwarden on midna's host, opened with
 * midna's account there. What the apps list: never its password, which
 * comes only on its own (POST /v1/vault/:id/password). After 0.13.2.
 */
export interface VaultItem {
  id: string;
  title: string;
  username: string | null;
  url: string | null;
  /** In the collection the user shares with midna, so their own Bitwarden apps see it too. */
  shared: boolean;
  /** Last changed, ms since the epoch. */
  updatedAt: number | null;
}

/** "github.com" for "https://www.github.com/login": a login's website, as a list shows it. */
export function vaultSite(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url.includes("://") ? url : `https://${url}`).hostname.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
}

/** The logins whose title, username or website holds `query` (any case); all of them for an empty one. */
export function vaultMatches(items: VaultItem[], query: string): VaultItem[] {
  const q = query.trim().toLowerCase();
  return q ? items.filter((i) => [i.title, i.username ?? "", i.url ?? ""].some((v) => v.toLowerCase().includes(q))) : items;
}

const vaultText = (max: number) => z.string().trim().max(max);

/** POST /v1/vault: a new login. The password travels in the body only, never in a URL. */
export const VaultEntry = z.object({
  title: vaultText(200).min(1),
  username: vaultText(500).optional(),
  url: vaultText(2_000).optional(),
  password: z.string().min(1).max(10_000),
});
export type VaultEntry = z.input<typeof VaultEntry>;

/** PATCH /v1/vault/:id: what changes; a field left out stays as it was, an empty username or url is cleared. */
export const VaultPatch = z
  .object({
    title: vaultText(200).min(1).optional(),
    username: vaultText(500).optional(),
    url: vaultText(2_000).optional(),
    password: z.string().min(1).max(10_000).optional(),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), "nothing to change");
export type VaultPatch = z.input<typeof VaultPatch>;

/**
 * What became of an event: queued (a wakeup at dueAt delivers it), merged
 * (into the subject's wakeup still waiting), a duplicate of one already
 * received, or ignored: nothing for midna, so nothing kept (a ruri project
 * event about a turn midna didn't start). From 0.13.1 on, ignored.
 */
export type EventReceipt = EventKept | { status: "ignored"; reason: string };
/** The receipt of an event midna kept, which a wakeup delivers. */
export type EventKept =
  | { status: "queued" | "merged"; eventId: number; wakeupId: number; dueAt: number }
  | { status: "duplicate"; eventId: number; wakeupId: number };

export const PairRequest = z.object({
  code: z.string().min(1),
  deviceName: z.string().min(1),
  /** "service" (after 0.13.3): a program that sends midna events and asks its permission, and can do nothing else. */
  kind: z.enum(["desktop", "cli", "bridge", "mobile", "service"]),
  /**
   * The token this client held before, when it pairs again (a re-install, a
   * rollout re-pairing the CLI): its device is retired once the new one is
   * paired. A wrong or revoked token is ignored. From 0.10; older daemons
   * ignore it.
   */
  replaces: z.string().min(1).optional(),
});
export type PairRequest = z.infer<typeof PairRequest>;
export interface PairResponse {
  deviceId: string;
  token: string;
  name: string;
  /** The daemon's Ed25519 public key (base64url, 32 bytes), for a desktop to pin for device hands. From 0.8. */
  daemonKey?: string;
  /** The device retired because the request's `replaces` token was its. From 0.10. */
  replaced?: string;
}

export interface DeviceInfo { id: string; name: string; kind: string; created_at: number; last_seen_at: number | null }

export interface Health {
  ok: true;
  service: typeof SERVICE;
  version: string;
  name: string;
  /** Where it answers over HTTPS on the tailnet (`tailscale serve`), when it does: the desktop app's window can't use plain http there. Hosts after 0.13.2. */
  https?: string;
}

/** One line of the conversation as a client draws it. */
export interface HistoryItem {
  id: number;
  role: "user" | "midna";
  text: string;
  client: string | null;
  createdAt: number;
  /** The question this user message answered. */
  replyTo: number | null;
  /** The earlier line a user message is a native reply to. From 0.10.1; older hosts leave it out. */
  inReplyTo?: ReplyRef | null;
  /** How a midna line was delivered — kind, priority, and a question's options. */
  outbox: { id: number; seq: number | null; kind: OutboxItem["kind"]; priority: Priority; options: string[] | null; answered: boolean } | null;
  /** Images and files that went with the line. */
  attachments: Attachment[];
}

/** What the dashboards draw: objectives, what's open, what's coming. Times are epoch ms. */
export interface Overview {
  now: string;
  goals: Array<{ id: number; parent_id: number | null; title: string; why: string | null; horizon: "life" | "years" | "year" | "quarter" | "month" | "week"; success: string | null; status: "active" | "paused" | "done" | "abandoned"; target_at: number | null }>;
  tasks: Array<{ id: number; goal_id: number | null; title: string; notes: string | null; status: "todo" | "doing" | "waiting" | "done" | "dropped"; owner: "user" | "midna"; priority: number; due_at: number | null; estimate_min: number | null }>;
  commitments: Array<{ id: number; direction: "mine" | "theirs"; counterparty: string | null; person_id: number | null; what: string; due_at: number | null; status: string }>;
  events: Array<{ id: number; title: string; starts_at: number; ends_at: number | null; all_day: number; location: string | null; source: string; status: string }>;
  wakeups: Array<{ id: number; due_at: number; reason: string; kind: string; cron: string | null }>;
  memory: { live: number | null; archived: number | null };
  spendLast7DaysUsd: number;
}

/**
 * One block of the day on midna's calendar, or an event from a connected calendar (`source`). A day midna has
 * planned is "tentative" until the user approves it, then "confirmed"; cancelled ones aren't sent. After 0.13.7.
 */
export interface CalendarBlock {
  id: number;
  title: string;
  /** Epoch ms. */
  starts_at: number;
  ends_at: number | null;
  all_day: number;
  location: string | null;
  notes: string | null;
  /** "midna" for midna's own blocks; otherwise the calendar it came from. */
  source: string;
  status: "tentative" | "confirmed";
  updated_at: number;
}

/** An agent CLI on the host that could be midna's brain. */
export interface BrainInfo { id: string; label: string; installed: boolean; loginCommand: string; installHint: string }
/** One model a brain offers, as it lists it itself. `id` is what follows the provider in a model ref: "claude:<id>". After 0.13.6. */
export interface BrainModel {
  id: string;
  /** What the brain calls it. */
  name: string;
  description?: string;
  /** The model an alias stands for, when the brain says: "opus" is "claude-opus-5-5". */
  resolved?: string;
  default?: boolean;
}

/** A bridge to somewhere else: a separate process, launched by the daemon, that speaks this API. */
export interface BridgeInfo { name: string; enabled: boolean }
export interface BridgeSetupResult {
  /** What the user does next, in a sentence or two. */
  instructions: string;
  /** Where to do it, e.g. a link to open. */
  link?: string;
  /** What to send there, e.g. a pairing code. */
  code?: string;
}

export interface Status {
  version: string;
  name: string;
  mode: Mode;
  model: string;
  timezone: string;
  quietHours: { start: string; end: string } | null;
  busy: boolean;
  pendingWakeups: number;
  modes: Mode[];
  /** Current outbox stream position — where a new client starts reading. */
  outboxSeq: number;
  /** The machine midna lives on. */
  host: { name: string; platform: string };
  /** Whether midna can think: null until it has tried. */
  brain: BrainHealth;
  /** Device hands, all paused or not. From 0.8. */
  hands?: "on" | "paused";
  /** What thinking cost, each of the last 7 local days, today first. From 0.11. */
  spend?: SpendDay[];
  /** Today's wakeup turns and what they cost; a count, no limit. From 0.11. */
  wakeups?: { turns: number; usd: number };
  /** Models to think with, in order, while the one before is out of usage. From 0.12. */
  fallback?: string[];
  /** The model midna thinks with right now: `model`, or a fallback while it's capped. From 0.12. */
  activeModel?: string;
  /** Providers out of usage, and when each resets (epoch ms). After 0.13.2, Claude's are per account: "claude@work", "claude@personal". From 0.12. */
  caps?: Record<string, number>;
  /** The Claude account midna thinks and runs prompt jobs with. After 0.13.2. */
  account?: Account;
  /** Whether a capped Claude account hands over to the other one. Off unless set. After 0.13.2. */
  accountFallback?: boolean;
  /** The account thinking right now, when the brain is Claude: `account`, or the other while it's capped. After 0.13.2. */
  activeAccount?: Account;
  /** The email each account is signed in as on the host, null when it isn't. After 0.13.2. */
  accounts?: Record<Account, string | null>;
  /** Push notifications: whether the host has an APNs key, and how many phones are registered. From 0.13. */
  push?: { configured: boolean; phones: number };
  /** Whether the host keeps the user's ledger (King of Greed), which GET /v1/ledger reads. After 0.13.10. */
  ledger?: boolean;
  /** How midna reaches the user. After 0.13.12. */
  delivery?: DeliveryMode;
  /** iMessage: whether config.json sets it up, and whether the Mac that sends it is online now. After 0.13.12. */
  imsg?: { configured: boolean; online: boolean };
}

/** What started a turn: a chat, or a wakeup — midna's own follow-up, an event from another program, a job's end, a ritual. */
export type SpendKind = "chat" | "followup" | "event" | "job" | "ritual";

/** One local day's spend on thinking, in USD, and how many turns it took. */
export interface SpendDay {
  /** YYYY-MM-DD, in midna's timezone. */
  date: string;
  usd: number;
  turns: number;
  byKind: Partial<Record<SpendKind, { usd: number; turns: number }>>;
  /** Turns that finished without a price, such as Codex on a ChatGPT plan; counted in turns, not usd. Absent when none, and from hosts before 0.12. */
  unpriced?: number;
  /** Claude's turns, by the account they ran on. Absent from hosts up to 0.13.2. */
  byAccount?: Partial<Record<Account, { usd: number; turns: number }>>;
}

export interface BrainHealth {
  ok: boolean | null;
  checkedAt: number | null;
  reason?: "signed_out" | "not_installed" | "unusable" | "capped";
  message?: string;
  loginCommand?: string;
  installHint?: string;
  /** When "capped": the provider's usage limit resets then (epoch ms). */
  until?: number;
}

export const SettingsPatch = z.object({
  mode: Mode.optional(),
  model: z.string().min(1).optional(),
  /** Models to fall back to, in order, while the one before is out of usage; [] for none. */
  fallback: z.array(z.string().min(1)).max(4).optional(),
  /** The Claude account to think and run prompt jobs with. */
  account: Account.optional(),
  /** Whether a capped Claude account hands over to the other one. */
  accountFallback: z.boolean().optional(),
  timezone: z.string().min(1).optional(),
  quietHours: z.object({ start: z.string(), end: z.string() }).nullable().optional(),
  /** "paused" stops every device's hands at once, whatever each app says. */
  hands: z.enum(["on", "paused"]).optional(),
  /** How midna reaches the user: its apps, or iMessage ("imsg" needs config.json's imsg). */
  delivery: DeliveryMode.optional(),
});
export type SettingsPatch = z.infer<typeof SettingsPatch>;

/** What a client can upload: a file's bytes. */
export type Upload = Blob | ArrayBuffer | Uint8Array<ArrayBuffer>;

export class MidnaError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** What MidnaClient fetches with: the global fetch, or one that streams where that one can't. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A typed client for the midna API. Works anywhere `fetch` does. */
/** How long a dream asked for may take: its model turn is stopped at 10 minutes. */
const DREAM_TIMEOUT_MS = 12 * 60_000;

/** A dream's outcome (GET/POST /v1/dream). */
export interface DreamResult {
  dream: { id: number; startedAt: number; endedAt: number | null; model: string | null; costUsd: number | null; notable: boolean; report: string | null; error: string | null } | null;
  /** Prompt and feature fixes the dream filed for midna's developer. */
  work: Array<{ id: number; foundAt: number; what: string; cause: string; kind: string; fix: string | null; recurred: number }>;
}

export class MidnaClient {
  /**
   * `opts.fetch` replaces the global fetch for every call: React Native's
   * can't stream a body, so the event stream needs expo/fetch's there.
   */
  constructor(readonly baseUrl: string, private token?: string, private readonly opts: { fetch?: Fetch } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  // Called unbound: a browser's fetch throws when called on another object.
  private fetch(url: string, init: RequestInit): Promise<Response> {
    return (this.opts.fetch ?? globalThis.fetch)(url, init);
  }

  setToken(token: string): void {
    this.token = token;
  }

  /**
   * One request. It gives up after `timeoutMs` (30 s unless the call says
   * otherwise): a request on a connection that died under it (a phone back
   * from the background, a VPN that dropped) may otherwise never end — the
   * iPhone's fetch sets no timeout of its own.
   */
  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    raw?: { body: Upload; type: string },
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, timeoutMs);
    const stop = () => ctl.abort();
    if (signal?.aborted) ctl.abort();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const res = await this.fetch(this.baseUrl + path, {
        method,
        headers: {
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : raw ? { "content-type": raw.type } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : raw ? { body: raw.body } : {}),
        signal: ctl.signal,
      });
      const text = await res.text();
      const data = text ? JSON.parse(text) : undefined;
      if (!res.ok) throw new MidnaError(res.status, data?.error ?? res.statusText);
      return data as T;
    } catch (err) {
      if (timedOut) throw new MidnaError(0, `midna didn't answer in ${Math.round(timeoutMs / 1000)} s`);
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }

  /** Is midna there? Pass a signal (e.g. `AbortSignal.timeout(2_000)`) to stop waiting on a machine that never answers. */
  health(signal?: AbortSignal): Promise<Health> {
    return this.call("GET", "/healthz", undefined, signal);
  }
  pair(req: PairRequest): Promise<PairResponse> {
    return this.call("POST", "/v1/pair", req);
  }
  /** Mint a one-time code another device can pair with. */
  pairingCode(): Promise<{ code: string; expiresAt: number }> {
    return this.call("POST", "/v1/pairing-codes");
  }
  status(signal?: AbortSignal, timeoutMs?: number): Promise<Status> {
    return this.call("GET", "/v1/status", undefined, signal, undefined, timeoutMs);
  }
  /** Run the dream now: memory checked against the records and the conversation since the last run reviewed for friction (docs/memory.md). Takes a minute or a few. */
  dream(signal?: AbortSignal): Promise<DreamResult> {
    return this.call("POST", "/v1/dream", undefined, signal, undefined, DREAM_TIMEOUT_MS);
  }
  /** The last dream's report, and the fixes it filed for midna's developer. */
  lastDream(signal?: AbortSignal): Promise<DreamResult> {
    return this.call("GET", "/v1/dream", undefined, signal);
  }
  updateSettings(patch: SettingsPatch): Promise<Status> {
    return this.call("PATCH", "/v1/settings", patch);
  }
  send(msg: SendMessage, timeoutMs?: number): Promise<MessageReceipt> {
    return this.call("POST", "/v1/messages", msg, undefined, undefined, timeoutMs);
  }
  /** Every paired device that has said hello to hands, online or not. */
  handsDevices(): Promise<HandsDevice[]> {
    return this.call("GET", "/v1/hands/devices");
  }
  /** What midna had a device do, newest first. */
  deviceCommands(deviceId: string, limit = 200): Promise<DeviceCommandRecord[]> {
    return this.call("GET", `/v1/devices/${encodeURIComponent(deviceId)}/commands?limit=${limit}`);
  }
  /** The device side of hands (the desktop app does this in Rust): start a session. */
  handsHello(hello: HandsHello): Promise<HandsWelcome> {
    return this.call("POST", "/v1/hands/hello", hello);
  }
  handsState(update: HandsStateUpdate): Promise<{ ok: true }> {
    return this.call("POST", "/v1/hands/state", update);
  }
  handsResult(result: HandsResult): Promise<{ ok: true }> {
    return this.call("POST", `/v1/hands/results/${encodeURIComponent(result.id)}`, result);
  }
  /** What waits for the user's yes right now. */
  approvals(): Promise<Approval[]> {
    return this.call("GET", "/v1/approvals");
  }
  /** Answer an approval; the first answer wins (409 once it's over). */
  answerApproval(id: string, answer: AnswerApproval): Promise<Approval> {
    return this.call("POST", `/v1/approvals/${encodeURIComponent(id)}`, answer);
  }
  /** Tell midna about something that happened elsewhere; it hears it in the background. */
  event(e: SendEvent): Promise<EventReceipt> {
    return this.call("POST", "/v1/inbound", e);
  }
  /** The conversation, newest `limit` lines before message `before`, oldest first. */
  history(opts: { before?: number; limit?: number; conversationId?: string } = {}, signal?: AbortSignal): Promise<HistoryItem[]> {
    const q = new URLSearchParams();
    if (opts.before) q.set("before", String(opts.before));
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.conversationId) q.set("conversation", opts.conversationId);
    return this.call("GET", `/v1/history?${q}`, undefined, signal);
  }
  brains(): Promise<BrainInfo[]> {
    return this.call("GET", "/v1/brains");
  }
  /**
   * The models one brain offers; Claude's are an account's (the setting's when left out). After 0.13.6: an older host answers 404.
   * The brain is started to ask it, so this gives up after 20 s rather than leave a picker waiting.
   */
  brainModels(id: string, account?: Account, signal?: AbortSignal): Promise<BrainModel[]> {
    return this.call("GET", `/v1/brains/${encodeURIComponent(id)}/models${account ? `?account=${account}` : ""}`, undefined, signal, undefined, 20_000);
  }
  /** Try the brain now (a tiny real turn); work that was waiting on it runs if it answers. */
  checkBrain(): Promise<BrainHealth> {
    // A real turn of the brain: a minute or more on a slow one.
    return this.call("POST", "/v1/brains/check", undefined, undefined, undefined, 5 * 60_000);
  }
  bridges(): Promise<BridgeInfo[]> {
    return this.call("GET", "/v1/bridges");
  }
  setupBridge(name: string, input: Record<string, string>): Promise<BridgeSetupResult> {
    return this.call("POST", `/v1/bridges/${encodeURIComponent(name)}/setup`, input, undefined, undefined, 2 * 60_000);
  }
  /** An attachment's bytes. The desktop draws an image from them with URL.createObjectURL. */
  async attachment(id: string, signal?: AbortSignal): Promise<Blob> {
    const res = await this.fetch(`${this.baseUrl}/v1/attachments/${encodeURIComponent(id)}`, {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
      throw new MidnaError(res.status, data?.error ?? res.statusText);
    }
    // Bun types Response.blob() as node:buffer's Blob; it is the global one.
    return (await res.blob()) as unknown as Blob;
  }
  /** Put a file of any type (up to MAX_ATTACHMENT_BYTES) on the host, to send with a message: `send({ text, attachments: [id, …] })`. */
  upload(data: Upload, file: UploadInfo): Promise<Attachment> {
    const q = new URLSearchParams({ name: file.name });
    if (file.caption) q.set("caption", file.caption);
    if (file.as) q.set("as", file.as);
    // Up to 100 MB over a phone's uplink: minutes, not seconds.
    return this.call("POST", `/v1/attachments?${q}`, undefined, undefined, { body: data, type: file.mime || "application/octet-stream" }, 15 * 60_000);
  }
  /**
   * Take back an upload that was never sent (the user removed it before
   * sending). One already sent with a message stays: 409. Unsent uploads
   * are also deleted on their own after UNSENT_ATTACHMENT_TTL_MS.
   */
  deleteAttachment(id: string): Promise<{ ok: true }> {
    return this.call("DELETE", `/v1/attachments/${encodeURIComponent(id)}`);
  }
  /** Released outbox items after stream position `since`. */
  outbox(since = 0): Promise<OutboxItem[]> {
    return this.call("GET", `/v1/outbox?since=${since}`);
  }
  /** Register this phone for push notifications; again whenever the token may have changed. From 0.13. */
  registerPush(reg: PushRegistration): Promise<{ ok: true }> {
    return this.call("POST", "/v1/push", reg);
  }
  /** Stop push notifications to this token. */
  unregisterPush(token: string): Promise<{ ok: true }> {
    return this.call("DELETE", `/v1/push/${encodeURIComponent(token)}`);
  }
  overview(signal?: AbortSignal): Promise<Overview> {
    return this.call("GET", "/v1/overview", undefined, signal);
  }
  /** Calendar blocks overlapping [from, to) (epoch ms, at most 31 days), in order. After 0.13.7: an older host answers 404. */
  calendar(from: number, to: number, signal?: AbortSignal): Promise<CalendarBlock[]> {
    return this.call("GET", `/v1/calendar?from=${Math.floor(from)}&to=${Math.floor(to)}`, undefined, signal);
  }
  /**
   * The user's money, as King of Greed on midna's host holds it: balances, this month, budgets, zakat and the
   * latest entries. 503 where the host keeps no ledger; `fresh` reads past the host's short memory of the last
   * answer. After 0.13.10: an older host answers 404.
   */
  ledger(fresh = false, signal?: AbortSignal): Promise<Ledger> {
    return this.call("GET", `/v1/ledger${fresh ? "?fresh=1" : ""}`, undefined, signal, undefined, LEDGER_TIMEOUT_MS);
  }
  devices(): Promise<DeviceInfo[]> {
    return this.call("GET", "/v1/devices");
  }
  revokeDevice(id: string): Promise<{ ok: true }> {
    return this.call("DELETE", `/v1/devices/${encodeURIComponent(id)}`);
  }
  /** Ask the daemon to re-read its config and restart its bridges. */
  reloadBridges(): Promise<{ ok: true }> {
    return this.call("POST", "/v1/bridges/reload");
  }

  // The vault: every call is a run of the Bitwarden CLI on midna's host, a few seconds each.
  /** The logins in the vault, by title; `query` keeps those whose title, username or website has it. */
  vault(query?: string, signal?: AbortSignal): Promise<VaultItem[]> {
    return this.call("GET", `/v1/vault${query ? `?q=${encodeURIComponent(query)}` : ""}`, undefined, signal, undefined, VAULT_TIMEOUT_MS);
  }
  addToVault(entry: VaultEntry): Promise<VaultItem> {
    return this.call("POST", "/v1/vault", entry, undefined, undefined, VAULT_TIMEOUT_MS);
  }
  editVault(id: string, patch: VaultPatch): Promise<VaultItem> {
    return this.call("PATCH", `/v1/vault/${encodeURIComponent(id)}`, patch, undefined, undefined, VAULT_TIMEOUT_MS);
  }
  /** To the vault's trash, where Bitwarden can still restore it. */
  removeFromVault(id: string): Promise<{ ok: true }> {
    return this.call("DELETE", `/v1/vault/${encodeURIComponent(id)}`, undefined, undefined, undefined, VAULT_TIMEOUT_MS);
  }
  /** One login's password, asked for on its own, in a response body and never a URL. */
  vaultPassword(id: string): Promise<{ password: string }> {
    return this.call("POST", `/v1/vault/${encodeURIComponent(id)}/password`, undefined, undefined, undefined, VAULT_TIMEOUT_MS);
  }

  // Where the user is: the phone reports, the apps show it and manage the saved places.
  /** The phone's fixes since it last got through; the answer carries the places to watch. */
  reportLocation(report: LocationReport): Promise<LocationReceipt> {
    return this.call("POST", "/v1/location", report);
  }
  /** The latest fix, the saved place it's in, and every saved place. */
  location(signal?: AbortSignal): Promise<LocationState> {
    return this.call("GET", "/v1/location", undefined, signal);
  }
  /**
   * Ask midna's permission for something. With `waitMs` the answer waits for
   * the decision that long (the daemon holds it at most 5 minutes); else it
   * comes back "pending" at once, to be read with `permission`.
   */
  askPermission(ask: PermissionAsk, waitMs = 0, signal?: AbortSignal): Promise<AskedPermission> {
    return this.call("POST", `/v1/permissions?wait=${waitMs}`, ask, signal, undefined, waitMs + 10_000);
  }
  /** An ask this device made, and what became of it; with `waitMs`, once it's decided or that long has passed. */
  permission(id: string, waitMs = 0, signal?: AbortSignal): Promise<AskedPermission> {
    return this.call("GET", `/v1/permissions/${encodeURIComponent(id)}?wait=${waitMs}`, undefined, signal, undefined, waitMs + 10_000);
  }
  // Alarms on the phone: midna holds the list, the phone carries it out.
  /** The alarms the phone should hold, and what each phone said it holds. The phone's location-only token may ask too. */
  alarms(signal?: AbortSignal): Promise<AlarmsState> {
    return this.call("GET", "/v1/alarms", undefined, signal);
  }
  /** A new alarm, or with `id` a change to one. */
  setAlarm(alarm: AlarmSet): Promise<Alarm> {
    return this.call("POST", "/v1/alarms", alarm);
  }
  cancelAlarm(id: string): Promise<{ ok: true }> {
    return this.call("DELETE", `/v1/alarms/${encodeURIComponent(id)}`);
  }
  /** The phone: what iOS holds now. */
  reportAlarms(report: AlarmReport): Promise<{ ok: true }> {
    return this.call("POST", "/v1/alarms/report", report);
  }
  /** Screen Time: the rules midna holds, the days the phone reported, and the lifts. */
  focus(signal?: AbortSignal): Promise<FocusState> {
    return this.call("GET", "/v1/focus", undefined, signal);
  }
  /** Change the rules; the phones get them in a silent push. */
  setFocusRules(patch: FocusRulesPatch): Promise<FocusRules> {
    return this.call("PATCH", "/v1/focus/rules", patch);
  }
  /** Lift the shield for a while, for a reason. */
  liftFocus(ask: FocusLiftAsk): Promise<FocusRules> {
    return this.call("POST", "/v1/focus/lift", ask);
  }
  /** The phone says how the last days went; the location-only token may send it too. */
  reportFocus(report: FocusReport): Promise<{ ok: true }> {
    return this.call("POST", "/v1/focus/report", report);
  }
  /** A token that can only report this phone's location, for the phone to use while it is locked. A new one retires the last. */
  locationToken(): Promise<LocationToken> {
    return this.call("POST", "/v1/location/token");
  }
  /** The places the phone watches, each radius its geofence. */
  places(): Promise<Place[]> {
    return this.call("GET", "/v1/places");
  }
  /** Every saved place, bookmarks too, as saved: the map. After 0.13.18. */
  allPlaces(signal?: AbortSignal): Promise<Place[]> {
    return this.call("GET", "/v1/places?all=1", undefined, signal);
  }
  /** The phone's fixes from `from` to `to` (ms), oldest first: the map's trail. After 0.13.18. */
  locationHistory(from: number, to: number, signal?: AbortSignal): Promise<LocationHistory> {
    return this.call("GET", `/v1/location/history?from=${from}&to=${to}`, undefined, signal);
  }
  /** Where the user went from `from` to `to`, cleaned for the map: lines with no bad fixes, spikes or jitter, and the stays. After 0.13.24 (older hosts answer 404). */
  locationTrack(from: number, to: number, signal?: AbortSignal): Promise<LocationTrack> {
    return this.call("GET", `/v1/location/track?from=${from}&to=${to}`, undefined, signal);
  }
  /** The kinds of suggestions midna makes from where the user is, which are muted, and the latest. After 0.13.18. */
  suggestions(signal?: AbortSignal): Promise<SuggestionsState> {
    return this.call("GET", "/v1/suggestions", undefined, signal);
  }
  setSuggestionMutes(muted: SuggestionMutes["muted"]): Promise<SuggestionsState> {
    return this.call("PUT", "/v1/suggestions", { muted });
  }
  /** A new place; one already so named (any case) moves instead. */
  savePlace(place: PlaceSave): Promise<Place> {
    return this.call("POST", "/v1/places", place);
  }
  editPlace(id: number, patch: PlacePatch): Promise<Place> {
    return this.call("PATCH", `/v1/places/${id}`, patch);
  }
  /** A day's task list (today's, in midna's timezone, without a date). After 0.13.19. */
  dayList(date?: string, signal?: AbortSignal): Promise<DayList> {
    return this.call("GET", `/v1/tasks/day${date ? `?date=${date}` : ""}`, undefined, signal);
  }
  addDayTask(task: DayTaskAdd): Promise<DayTask> {
    return this.call("POST", "/v1/tasks/day", task);
  }
  editTask(id: number, patch: DayTaskPatch): Promise<DayTask> {
    return this.call("PATCH", `/v1/tasks/${id}`, patch);
  }
  /** Take it off its list (it's kept, as dropped). */
  dropTask(id: number): Promise<{ ok: true }> {
    return this.call("DELETE", `/v1/tasks/${id}`);
  }
  orderDay(date: string, ids: DayOrder["ids"]): Promise<DayList> {
    return this.call("PUT", `/v1/tasks/day/${date}/order`, { ids });
  }
  /** The phone stops watching it and the map drops it. The fixes taken there keep its name. */
  deletePlace(id: number): Promise<{ ok: true }> {
    return this.call("DELETE", `/v1/places/${id}`);
  }

  /**
   * The live event stream. Outbox items after stream position `since` are
   * replayed first, so a client that remembers the last `seq` it showed never
   * misses one.
   *
   * However it ends — the caller's signal, an error, the caller breaking off,
   * or `idleMs` without a byte (the daemon writes a keepalive every 25s, so
   * silence means a dead connection) — the connection is closed. A browser
   * keeps an abandoned response open, and WebKit allows six per host: leak
   * six and every other request to midna waits forever.
   */
  async *events(since = 0, signal?: AbortSignal, idleMs = 60_000): AsyncGenerator<StreamEvent> {
    const ctl = new AbortController();
    let silent = false;
    const stop = () => ctl.abort();
    signal?.addEventListener("abort", stop, { once: true });
    let idle: ReturnType<typeof setTimeout> | undefined;
    // Only time spent waiting on the network counts, not the caller handling an event.
    const watch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        silent = true;
        ctl.abort();
      }, idleMs);
    };
    try {
      if (signal?.aborted) return;
      watch();
      const res = await this.fetch(`${this.baseUrl}/v1/events?since=${since}`, {
        headers: { authorization: `Bearer ${this.token ?? ""}`, accept: "text/event-stream" },
        signal: ctl.signal,
      });
      if (!res.ok || !res.body) throw new MidnaError(res.status, `event stream: ${res.statusText}`);
      // A reader, not `for await` over the body: WebKit's streams aren't async-iterable.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        clearTimeout(idle);
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const data = frame
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (data) yield JSON.parse(data) as StreamEvent;
        }
        watch();
      }
    } catch (err) {
      if (silent) throw new Error(`event stream: nothing from midna for ${Math.round(idleMs / 1000)}s`);
      throw err;
    } finally {
      clearTimeout(idle);
      signal?.removeEventListener("abort", stop);
      ctl.abort();
    }
  }
}
export * from "./hosting.ts";
export * from "./plain.ts";
