import { MAIN, type Store } from "@midna/core";
import type { HandsHandle, HandsOutcome } from "@midna/agent";
import { IMSG_CLIENT, isAlert, plainText, type DeliveryMode, type MessageReceipt, type OutboxItem } from "@midna/protocol";
import { asString, presenceScript, type PresenceAction } from "./imsg-presence.ts";
import { PHONE_CLIENT } from "./push.ts";

/**
 * iMessage delivery (docs/imsg.md). A Mac signed into Messages with midna's
 * own Apple ID carries midna to the user, through that Mac's midna app — its
 * hands: AppleScript sends, a `sqlite3` on ~/Library/Messages/chat.db reads.
 * While delivery is "imsg", what the phone's push would carry goes by
 * iMessage instead, and if a send fails, by the app after all. What the
 * user texts from their own handle comes in as their chat message, "via
 * imsg", whatever the delivery. "/mode imsg" and "/mode app", typed
 * anywhere, switch, and the new channel says so.
 */

/** `imsg` in config.json. */
export interface ImsgConfig {
  /** The Mac signed into Messages: its device id or name among midna's hands ("dev_6ce8179a217a"). */
  device: string;
  /** Where to text the user: their phone number in E.164 ("+8210…") or their Apple ID's email. */
  to: string;
  /** The user's handles whose messages count as theirs; [to] when left out. */
  from?: string[];
  /** midna's own Apple ID on that Mac; when set, Messages sends from that account and no other. */
  account?: string;
  /** Where files wait on the Mac for Messages to send them; ~/Pictures/midna when left out. */
  stage?: string;
  /**
   * The typing bubble: while midna works on an answer to a text (and delivery
   * is iMessage), the Mac types into the conversation's box and deletes it,
   * again and again, until the answer goes. Needs a Mac that is midna's
   * alone (docs/imsg.md). Off when left out.
   */
  typing?: boolean;
  /** When the user's texts arrive, bring their conversation to the front, so Messages marks them Read. Off when left out. */
  readReceipts?: boolean;
  /** How long one bubble may last at most, in seconds; 600 when left out. */
  typingMaxS?: number;
}

/** The config as used: every handle normalized. */
export interface Imsg {
  device: string;
  to: string;
  from: string[];
  account: string | null;
  stage: string;
  typing: boolean;
  readReceipts: boolean;
  typingMaxS: number;
}

/** config.json's imsg, checked, or null when it's absent or unusable (said why, never fatal). */
export function loadImsg(config: Partial<ImsgConfig> | undefined): Imsg | null {
  if (!config) return null;
  if (!config.device?.trim() || !config.to?.trim()) {
    console.error("[midna] imsg: config.json's imsg needs device and to — iMessage is off");
    return null;
  }
  const to = normalizeHandle(config.to);
  const from = [...new Set((config.from?.length ? config.from : [config.to]).map(normalizeHandle).filter(Boolean))];
  const maxS = Number(config.typingMaxS);
  return {
    device: config.device.trim(),
    to,
    from,
    account: config.account?.trim() || null,
    stage: (config.stage?.trim() || "~/Pictures/midna").replace(/\/+$/, ""),
    typing: config.typing === true,
    readReceipts: config.readReceipts === true,
    typingMaxS: Number.isFinite(maxS) && maxS > 0 ? Math.min(Math.floor(maxS), 3600) : TYPING_MAX_S,
  };
}

/** How long one typing bubble lasts at most, unless config says otherwise. */
const TYPING_MAX_S = 600;

/** A handle as chat.db keeps it: an email in lower case, a phone number as + and digits. */
export function normalizeHandle(h: string): string {
  const t = h.trim();
  if (t.includes("@")) return t.toLowerCase();
  const plus = t.startsWith("+");
  return (plus ? "+" : "") + t.replace(/\D/g, "");
}

// ── outbound ─────────────────────────────────────────────────────────────

/**
 * Whether an outbox item goes by iMessage: only while delivery is "imsg",
 * and then what the phone's push would carry (wantsPush) — every alert, and
 * a reply to what was said on the phone — plus every reply to a text.
 */
export function wantsImsg(item: Pick<OutboxItem, "kind" | "priority" | "conversationId">, mode: DeliveryMode, lastUserClient: (conversationId: string) => string | null): boolean {
  if (mode !== "imsg") return false;
  if (isAlert(item)) return true;
  if (item.kind !== "message" || item.conversationId === null) return false;
  const from = lastUserClient(item.conversationId);
  return from === IMSG_CLIENT || (from === PHONE_CLIENT && item.priority !== "fyi");
}

/** What a reply of a number means, said under a question's numbered options. */
export const CARD_HINT = "Reply with a number.";

/** The text an item becomes: plain, a question's options numbered, urgent marked. Empty when it is only files. */
export function renderImsg(item: Pick<OutboxItem, "kind" | "text" | "priority" | "options">): string {
  let text = plainText(item.text).trim();
  if (item.kind === "question" && item.options?.length) {
    const list = item.options.map((o, i) => `${i + 1}. ${plainText(o).trim()}`).join("\n");
    text = `${text ? `${text}\n\n` : ""}${list}\n\n${CARD_HINT}`;
  }
  if (text && item.priority === "urgent") text = `❗ ${text}`;
  return text;
}

/** Words alone, for telling a reply from an option: lower case, no punctuation or extra spaces. */
const bare = (s: string) => plainText(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Which option a reply picks: its number ("2", "2.", "#2", "option 2"), or
 * the option's own words, in any case and punctuation. Null when it picks
 * none, and it's an ordinary message.
 */
export function matchCard(reply: string, options: string[]): number | null {
  const t = reply.trim();
  const n = /^(?:#|no\.?\s*|option\s*)?(\d{1,2})[.)]?$/i.exec(t);
  if (n) {
    const i = Number(n[1]) - 1;
    return i >= 0 && i < options.length ? i : null;
  }
  const words = bare(t);
  if (!words) return null;
  const i = options.findIndex((o) => bare(o) === words);
  return i >= 0 ? i : null;
}

/** "/mode", "/mode imsg", "/mode app" (and "imessage", "phone"): what was asked, or null when the text isn't one. */
export function parseModeCommand(text: string): { kind: "show" } | { kind: "set"; mode: DeliveryMode } | { kind: "bad"; arg: string } | null {
  const m = /^\/mode(?:\s+(.*?))?\s*$/is.exec(text.trim());
  if (!m) return null;
  const arg = (m[1] ?? "").trim().toLowerCase();
  if (!arg) return { kind: "show" };
  if (["imsg", "imessage", "messages", "text"].includes(arg)) return { kind: "set", mode: "imsg" };
  if (["app", "phone", "push"].includes(arg)) return { kind: "set", mode: "app" };
  return { kind: "bad", arg };
}

/** A path on the Mac as AppleScript: one under ~ is found from the home folder. */
const asPath = (p: string) => (p.startsWith("~/") ? `((POSIX path of (path to home folder)) & ${asString(p.slice(2))})` : asString(p));

/** The AppleScript that sends `what` — text, or a staged file — to the user, from midna's account. */
export function sendScript(imsg: Pick<Imsg, "to" | "account">, what: { text: string } | { file: string }): string {
  const account = imsg.account
    ? `set svc to 1st account whose service type = iMessage and enabled is true and description is ${asString(imsg.account)}`
    : "set svc to 1st account whose service type = iMessage and enabled is true";
  // A file is made into a reference here, outside the tell: the script
  // (not sandboxed Messages) resolves the path, so Messages is handed the
  // file with leave to read it. Resolved inside the tell, Messages answers
  // "sent" and sends nothing (macOS 26).
  const payload = "text" in what ? asString(what.text) : "f";
  return [
    ...("file" in what ? [`set f to POSIX file ${asPath(what.file)}`] : []),
    'tell application "Messages"',
    "  try",
    `    ${account}`,
    "  on error",
    `    error ${asString(imsg.account ? `Messages has no signed-in iMessage account ${imsg.account}` : "Messages has no signed-in iMessage account")}`,
    "  end try",
    `  send ${payload} to participant ${asString(imsg.to)} of svc`,
    "end tell",
    'return "sent"',
  ].join("\n");
}

/** A file's name as it can sit on disk. */
const safeName = (name: string) => name.replace(/[/\\:\0]/g, "_").replace(/^\.+/, "_").slice(0, 120) || "file";

// ── inbound: chat.db ─────────────────────────────────────────────────────

const CHAT_DB = '"$HOME/Library/Messages/chat.db"';
/** At most this many messages a read. */
const ROWS_MAX = 20;
/** Messages counts time from 2001-01-01, in nanoseconds (seconds before High Sierra). */
const APPLE_EPOCH_MS = 978_307_200_000;

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** A string as one shell word. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The user's new messages after `cursor`: one-to-one (not a group), from one
 * of their handles, real messages (no tapbacks or system items). The text
 * column is often empty; then attributedBody, as hex, carries it.
 */
export function rowsSql(cursor: number, from: string[]): string {
  return `SELECT m.ROWID AS id, m.guid AS guid, m.text AS text,
  CASE WHEN m.text IS NULL OR m.text = '' THEN hex(m.attributedBody) END AS body,
  h.id AS handle, m.date AS date, m.cache_has_attachments AS files
FROM message m JOIN handle h ON h.ROWID = m.handle_id
WHERE m.ROWID > ${Math.max(0, Math.floor(cursor))} AND m.is_from_me = 0 AND m.item_type = 0 AND m.associated_message_type = 0
  AND (m.cache_roomnames IS NULL OR m.cache_roomnames = '')
  AND lower(h.id) IN (${from.map((f) => sqlString(f.toLowerCase())).join(", ") || "''"})
ORDER BY m.ROWID LIMIT ${ROWS_MAX}`;
}

/** The files a message came with, as chat.db names them (~/Library/Messages/Attachments/…). */
export function filesSql(messageId: number): string {
  return `SELECT a.filename AS path, a.transfer_name AS name, a.mime_type AS mime
FROM attachment a JOIN message_attachment_join j ON j.attachment_id = a.ROWID
WHERE j.message_id = ${Math.floor(messageId)} AND a.filename IS NOT NULL ORDER BY a.ROWID`;
}

/** How far chat.db has got: where to start reading on a first run, so nothing old is replayed. */
export const HEAD_SQL = "SELECT COALESCE(MAX(ROWID), 0) AS id FROM message";

/** Exit code of a watch whose sqlite3 failed: usually Full Disk Access. */
const SQLITE_FAILED = 3;

/** One read of chat.db, as a shell command: `sqlite3 -json`, its error on stderr. */
export function queryCommand(sql: string): string {
  return `out=$(/usr/bin/sqlite3 -readonly -json -cmd '.timeout 3000' ${CHAT_DB} ${shq(sql)} 2>&1) || { printf '%s\\n' "$out" >&2; exit ${SQLITE_FAILED}; }; printf '%s\\n' "$out"`;
}

/**
 * Wait on the Mac for the user's next messages: read every `everyS`
 * seconds (one: Read follows a text by a second or two), and answer as soon
 * as there are any, or after `waitS` with none.
 * One command a wait rather than one a read keeps the hands' audit log to a
 * few lines an hour.
 */
export function watchCommand(cursor: number, from: string[], waitS: number, everyS = 1): string {
  return [
    `q=${shq(rowsSql(cursor, from))}`,
    `end=$((SECONDS+${Math.max(0, Math.floor(waitS))}))`,
    "while :; do",
    `  out=$(/usr/bin/sqlite3 -readonly -json -cmd '.timeout 3000' ${CHAT_DB} "$q" 2>&1) || { printf '%s\\n' "$out" >&2; exit ${SQLITE_FAILED}; }`,
    '  if [ -n "$out" ] || [ $SECONDS -ge $end ]; then printf \'%s\\n\' "$out"; exit 0; fi',
    `  sleep ${everyS}`,
    "done",
  ].join("\n");
}

/** A message the user texted midna. */
export interface ImsgInbound {
  /** chat.db's ROWID: the cursor moves past it. */
  rowid: number;
  guid: string;
  handle: string;
  text: string;
  /** Epoch ms. */
  at: number;
  hasFiles: boolean;
}

/** Messages' date: nanoseconds (or, before 10.13, seconds) since 2001-01-01, as epoch ms. */
export function appleDate(v: number): number {
  return Math.round((v > 1e12 ? v / 1e6 : v * 1000) + APPLE_EPOCH_MS);
}

/**
 * The text an attributedBody blob carries: an NSAttributedString in
 * NeXTSTEP typedstream form. Its string follows the "NSString" class name:
 * 01 94 84 01, a '+' (0x2B), then the UTF-8 length — one byte, or 0x81 and
 * two bytes, or 0x82 and four (little-endian) — then the bytes. Null when
 * the blob isn't one.
 */
export function decodeAttributedBody(blob: Uint8Array): string | null {
  const marker = new TextEncoder().encode("NSString");
  let at = -1;
  outer: for (let i = 0; i + marker.length <= blob.length; i++) {
    for (let j = 0; j < marker.length; j++) if (blob[i + j] !== marker[j]) continue outer;
    at = i + marker.length;
    break;
  }
  if (at < 0) return null;
  const plus = blob.indexOf(0x2b, at);
  if (plus < 0 || plus - at > 8) return null;
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  let len: number;
  let start: number;
  const b = blob[plus + 1];
  if (b === undefined) return null;
  if (b === 0x81) {
    if (plus + 4 > blob.length) return null;
    len = view.getUint16(plus + 2, true);
    start = plus + 4;
  } else if (b === 0x82) {
    if (plus + 6 > blob.length) return null;
    len = view.getUint32(plus + 2, true);
    start = plus + 6;
  } else {
    len = b;
    start = plus + 2;
  }
  if (start + len > blob.length) return null;
  return new TextDecoder().decode(blob.subarray(start, start + len));
}

const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));

/** sqlite3 -json's output for rowsSql: the user's messages, text decoded. Empty output is no messages. */
export function parseRows(stdout: string): ImsgInbound[] {
  const out = stdout.trim();
  if (!out) return [];
  const rows = JSON.parse(out) as Array<{ id: number; guid: string; text: string | null; body: string | null; handle: string; date: number | null; files: number | null }>;
  return rows.map((r) => {
    const raw = r.text?.length ? r.text : r.body ? (decodeAttributedBody(hexBytes(r.body)) ?? "") : "";
    // U+FFFC stands where a file sat in the text.
    const text = raw.replace(/￼/g, "").trim();
    return { rowid: Number(r.id), guid: r.guid, handle: r.handle, text, at: r.date ? appleDate(Number(r.date)) : Date.now(), hasFiles: !!r.files };
  });
}

// ── the bridge ───────────────────────────────────────────────────────────

/** What the bridge takes the user's words to. */
export interface ImsgInlets {
  /** As POST /v1/messages does: into the conversation, the chat turn told. */
  receive(m: { text: string; client: string; replyTo?: number; attachments?: string[] }): MessageReceipt;
  /** An answer to an approval's question, which a numbered reply may be. Null when it isn't one. */
  approve(m: { replyTo: number; text: string; client: string }): unknown;
  /** Whether that outbox item is an approval's question. */
  isApproval(outboxId: number): boolean;
  /** The app's own way to them, for what iMessage couldn't carry, or wasn't asked to: the phone's push. */
  app(item: OutboxItem, fallback: boolean): void;
}

export interface ImsgOptions {
  store: Store;
  hands: HandsHandle;
  config: Imsg | null;
  inlets: ImsgInlets;
  /** How long one wait on chat.db lasts (default 9 min, inside the shell's 10). */
  waitS?: number;
  /** The first pause after a failed read; it doubles to 5 min. */
  retryMs?: number;
  /** The typing bubble's pace: how long the marker stays (5 s), and the pause before the next one (2 s). */
  typingHoldMs?: number;
  typingGapMs?: number;
}

const CURSOR = "imsg:cursor";
const WAIT_S = 540;
const RETRY_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;
const TYPING_HOLD_MS = 5_000;
const TYPING_GAP_MS = 2_000;
/** Someone touched the Mac fewer seconds ago than this (and after midna's own last key): no typing that round. */
const IDLE_MIN_S = 30;
/** One presence step on the Mac at most (opening the conversation waits up to 5 s). */
const STEP_MS = 30_000;

export class ImsgBridge {
  readonly config: Imsg | null;
  private readonly store: Store;
  private readonly hands: ImsgOptions["hands"];
  private readonly inlets: ImsgInlets;
  private readonly waitS: number;
  private readonly retryMs: number;
  /** Sends go out one at a time, in the order they were released. */
  private queue: Promise<void> = Promise.resolve();
  private stopping = new AbortController();
  private reading: Promise<void> | null = null;
  private lastError: string | null = null;
  /** The conversation whose turn answers a text, while that turn runs: the bubble shows for it. */
  private typingIn: string | null = null;
  /** Whether the bubble is up: the loop runs, and a stop (emptying the box) is owed. */
  private typingOn = false;
  /** The current bubble's number: a loop whose number isn't this one has ended. */
  private typingRound = 0;
  /** Cuts the current hold or gap short. */
  private wake: (() => void) | null = null;
  /** The box may hold midna's marker: only then is it emptied. */
  private dirty = false;
  /** When midna last sent a key to the Mac: its own keys aren't someone at the Mac. */
  private lastKeyAt = 0;
  /** Said once while someone uses the Mac. */
  private away = false;
  private readonly holdMs: number;
  private readonly gapMs: number;
  private presenceError: string | null = null;
  /** Said once while the Mac stays idle through peek's key: Messages marks nothing Read then. */
  private unread = false;

  constructor(opts: ImsgOptions) {
    this.store = opts.store;
    this.hands = opts.hands;
    this.config = opts.config;
    this.inlets = opts.inlets;
    this.waitS = opts.waitS ?? WAIT_S;
    this.retryMs = opts.retryMs ?? RETRY_MS;
    this.holdMs = opts.typingHoldMs ?? TYPING_HOLD_MS;
    this.gapMs = opts.typingGapMs ?? TYPING_GAP_MS;
  }

  get configured(): boolean {
    return this.config !== null;
  }

  /** Whether the Mac that sends is connected now. */
  online(): boolean {
    if (!this.config) return false;
    const d = this.hands.devices().find((x) => x.id === this.config!.device || x.name.toLowerCase() === this.config!.device.toLowerCase());
    return !!d?.online;
  }

  // ── out ──

  /** A released outbox item: by iMessage when wantsImsg says so, falling back to the app; otherwise the app's as ever. */
  onOutbox(item: OutboxItem): void {
    const mode = this.config ? this.store.settings().delivery : "app";
    if (!wantsImsg(item, mode, (c) => this.store.log.lastUserClient(c))) return this.inlets.app(item, false);
    this.queue = this.queue.then(async () => {
      // The box is emptied first, so the bubble goes as the message comes.
      await this.stopTyping();
      await this.deliver(item);
      // Said mid-turn (message_user), with the answer still to come: the bubble again.
      if (this.typingIn !== null) await this.startTyping();
    });
  }

  /** Every send queued so far has finished. */
  idle(): Promise<void> {
    return this.queue;
  }

  private async deliver(item: OutboxItem): Promise<void> {
    try {
      await this.send(item);
      this.store.imsg.record(item.id, "sent");
    } catch (err) {
      const why = (err as Error).message;
      this.store.imsg.record(item.id, "failed", why);
      console.error(`[midna] imsg: outbox #${item.id} didn't go by iMessage (${why}); the app delivers it`);
      this.inlets.app(item, true);
    }
  }

  private async send(item: OutboxItem): Promise<void> {
    const c = this.config!;
    const text = renderImsg(item);
    if (text) await this.run("script", { language: "applescript", source: sendScript(c, { text }) });
    for (const a of item.attachments) {
      // A folder of its own, so the file arrives under its own name.
      const file = `${c.stage}/${item.id}-${a.id.replace(/^att_/, "").slice(0, 8)}/${safeName(a.name)}`;
      await this.run("file_write", { path: file, attachmentId: a.id, mode: "overwrite" });
      await this.run("script", { language: "applescript", source: sendScript(c, { file }) });
    }
  }

  private async run(op: "script" | "shell" | "file_write" | "file_read", args: Record<string, unknown>, timeoutMs?: number): Promise<Extract<HandsOutcome, { ok: true }>> {
    const r = await this.hands.run({ device: this.config!.device, op, args, episodeId: null, system: true, signal: this.stopping.signal, ...(timeoutMs ? { timeoutMs } : {}) });
    if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
    return r;
  }

  // ── presence: the typing bubble, and Read ──

  /**
   * A conversation's turn began ("thinking") or ended ("idle": answered,
   * failed, or interrupted with nothing after it). A turn that answers a
   * text, while delivery is iMessage and config.typing is on, shows the
   * typing bubble until it ends or its answer goes.
   */
  onStatus(e: { conversationId: string | null; state: "thinking" | "idle" }): void {
    if (!this.config?.typing || e.conversationId === null || this.stopping.signal.aborted) return;
    if (e.state === "thinking") {
      // An interrupted turn's next one: the bubble is up already.
      if (this.typingIn === e.conversationId) return;
      if (this.store.settings().delivery !== "imsg" || this.store.log.lastUserClient(e.conversationId) !== IMSG_CLIENT) return;
      this.typingIn = e.conversationId;
      this.queue = this.queue.then(() => this.startTyping());
    } else if (this.typingIn === e.conversationId) {
      this.typingIn = null;
      this.queue = this.queue.then(() => this.stopTyping());
    }
  }

  /** Whether the Mac is (as far as midna knows) showing the typing bubble. */
  get typing(): boolean {
    return this.typingOn;
  }

  /** Runs in the queue: the bubble's first round now, then a loop paced by timers until it stops or typingMaxS. */
  private async startTyping(): Promise<void> {
    // The turn was over before the queue came to it.
    if (this.typingIn === null || this.typingOn || this.stopping.signal.aborted) return;
    // Counted on from the attempt: a stop always follows, whatever the start did.
    this.typingOn = true;
    const round = ++this.typingRound;
    const until = Date.now() + this.config!.typingMaxS * 1000;
    const typed = await this.typeOnce(round);
    void this.typingLoop(round, until, typed);
  }

  /** Runs in the queue: the loop ends, and the box is emptied if midna may have left something in it. */
  private async stopTyping(): Promise<void> {
    if (!this.typingOn) return;
    this.typingOn = false;
    this.typingRound++;
    this.wake?.();
    if (this.dirty) await this.clearBox();
  }

  /** type → hold → untype → gap, again; every step on the Mac in the queue, after any send before it. */
  private async typingLoop(round: number, until: number, typed: boolean): Promise<void> {
    const live = () => this.typingRound === round && !this.stopping.signal.aborted;
    while (live()) {
      if (typed) {
        await this.pause(this.holdMs);
        if (!live()) return;
        await this.serial(async () => {
          if (live()) await this.untype();
        });
        if (!live()) return;
      }
      await this.pause(this.gapMs);
      if (!live()) return;
      if (Date.now() >= until) {
        // Ended by itself, the box left empty; a later send's stop has nothing to do.
        return this.serial(async () => {
          if (live()) await this.stopTyping();
        });
      }
      typed = await this.serial(async () => (live() ? this.typeOnce(round) : false));
    }
  }

  /** One typing step, unless someone is at the Mac. Whether the marker went in. */
  private async typeOnce(round: number): Promise<boolean> {
    if (this.typingRound !== round) return false;
    const c = this.config!;
    // Seconds since midna's own last key, less a second's slack: an input event newer than that is someone else's.
    const ours = this.lastKeyAt ? (Date.now() - this.lastKeyAt) / 1000 - 1 : Infinity;
    const quiet = Math.floor(Math.min(IDLE_MIN_S, ours));
    const was = this.dirty;
    this.dirty = true;
    const r = await this.presence("type", quiet);
    if (r === "typed") {
      this.lastKeyAt = Date.now();
      this.away = false;
      return true;
    }
    if (r === "busy") {
      if (!this.away) console.log(`[midna] imsg: someone is using the Mac (${c.device}); not typing while they are`);
      this.away = true;
    }
    // "busy", or a step the Mac refused before its key: the box holds nothing new of midna's. Cut off on the way, it may.
    if (r !== null || this.lastPresenceCode === "failed") this.dirty = was;
    else this.lastKeyAt = Date.now();
    return false;
  }

  private async untype(): Promise<void> {
    if ((await this.presence("untype")) !== null) this.dirty = false;
    this.lastKeyAt = Date.now();
  }

  private async clearBox(): Promise<void> {
    if ((await this.presence("clear")) !== null) this.dirty = false;
    this.lastKeyAt = Date.now();
  }

  /**
   * Read: the conversation to the front. Messages marks nothing Read on a Mac
   * that isn't in use (no key or mouse event for 30 s), so the step taps
   * Shift first on one that isn't: "woke" when that counted, "idle" when it
   * didn't, and the texts stay unread.
   */
  private async peek(): Promise<void> {
    const r = await this.presence("peek");
    // The tap is midna's own key, not someone at the Mac: the bubble's next round types. A step cut off may have tapped too.
    if (r !== "shown") this.lastKeyAt = Date.now();
    if (r === "idle" && !this.unread) console.error(`[midna] imsg: the Mac (${this.config!.device}) still counts as idle after midna's key; Messages won't mark texts Read`);
    if (r !== null) this.unread = r === "idle";
  }

  /** fn after everything queued before it (sends, other steps); never two steps on the Mac at once. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  /** A hold or gap; a stop or midna's end cuts it short. */
  private pause(ms: number): Promise<void> {
    if (this.stopping.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.stopping.signal.removeEventListener("abort", done);
        if (this.wake === done) this.wake = null;
        resolve();
      };
      const t = setTimeout(done, ms);
      this.wake = done;
      this.stopping.signal.addEventListener("abort", done, { once: true });
    });
  }

  /** How the last failed presence step failed (the hands' error code: "failed" is the script's own error). */
  private lastPresenceCode: string | undefined;

  /**
   * One presence step: an AppleScript run by the app's script capability —
   * the one that holds Accessibility. What it returned, or null when it
   * failed. Never throws: a failure is said once, and nothing else changes.
   */
  private async presence(action: PresenceAction, quiet = 0): Promise<string | null> {
    const c = this.config!;
    try {
      const r = await this.run("script", { language: "applescript", source: presenceScript(action, c.to, c.from, quiet) }, STEP_MS);
      if (this.presenceError) console.log(`[midna] imsg: typing and Read work on the Mac again`);
      this.presenceError = null;
      this.lastPresenceCode = undefined;
      return String((r.data as { result?: unknown } | null)?.result ?? "").trim();
    } catch (err) {
      const why = (err as Error).message;
      this.lastPresenceCode = (err as { code?: string }).code;
      if (why !== this.presenceError) console.error(`[midna] imsg: ${action} on the Mac didn't work (${why})`);
      this.presenceError = why;
      return null;
    }
  }

  // ── mode ──

  /** "/mode …" from any channel: kept as what the user said, and answered. Null when the text isn't one. */
  command(text: string, client: string): MessageReceipt | null {
    const cmd = parseModeCommand(text);
    if (!cmd) return null;
    const { store } = this;
    const msg = store.log.addMessage({ conversationId: MAIN, role: "user", text: text.trim(), client, seen: true });
    store.bus.emit({ type: "user_message", id: msg.id, conversationId: MAIN, text: text.trim(), client, createdAt: msg.created_at, replyTo: null, attachments: [] });
    const now = store.settings().delivery;
    if (cmd.kind === "show") this.say(`Delivery is ${now === "imsg" ? "iMessage" : "the app"}. /mode imsg or /mode app switches.`);
    else if (cmd.kind === "bad") this.say(`There's no delivery mode "${cmd.arg}": /mode imsg or /mode app.`);
    else this.switchTo(cmd.mode);
    return { conversationId: MAIN, messageId: msg.id };
  }

  /** Switch delivery, and say so on the new channel. False when iMessage isn't set up. */
  switchTo(mode: DeliveryMode): boolean {
    if (mode === "imsg" && !this.config) {
      this.say("iMessage isn't set up on this midna: config.json needs an imsg section (docs/imsg.md). Delivery stays the app.");
      return false;
    }
    if (this.store.settings().delivery === mode) {
      this.say(`Delivery is already ${mode === "imsg" ? "iMessage" : "the app"}.`);
      return true;
    }
    this.store.updateSettings({ delivery: mode });
    console.log(`[midna] imsg: delivery is now ${mode}`);
    this.confirm(mode);
    return true;
  }

  /** Said once delivery changed: as an alert, it reaches the user on the new channel. */
  confirm(mode: DeliveryMode): void {
    this.say(mode === "imsg" ? "Delivery is iMessage now: I'll reach you here. /mode app switches back to the app." : "Delivery is the app now. /mode imsg, here or by iMessage, switches back.");
  }

  private say(text: string): void {
    this.store.say({ kind: "notification", conversationId: MAIN, text, priority: "normal" }, { client: "delivery", seenByBrain: true, quiet: false });
  }

  // ── in ──

  /** Start waiting on chat.db for the user's messages. */
  start(): void {
    if (!this.config || this.reading) return;
    this.reading = this.readLoop();
  }

  async stop(): Promise<void> {
    // The bubble goes with midna, the box left empty; a Mac that doesn't answer isn't waited on for long.
    this.typingIn = null;
    const last = (this.queue = this.queue.then(() => this.stopTyping()));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([last, new Promise<void>((r) => (timer = setTimeout(r, 5_000)))]);
    clearTimeout(timer);
    this.stopping.abort();
    await this.reading?.catch(() => {});
    await this.queue.catch(() => {});
  }

  private async readLoop(): Promise<void> {
    let pause = this.retryMs;
    while (!this.stopping.signal.aborted) {
      const began = Date.now();
      try {
        const n = await this.readOnce();
        pause = this.retryMs;
        if (this.lastError) console.log(`[midna] imsg: reading Messages again`);
        this.lastError = null;
        // A wait that ended at once with nothing (a Mac that answers early) isn't spun on.
        if (n === 0 && Date.now() - began < 1_000) await this.sleep(1_000);
      } catch (err) {
        if (this.stopping.signal.aborted) return;
        const why = (err as Error).message;
        if (why !== this.lastError) console.error(`[midna] imsg: can't read Messages on the Mac (${why}); trying again`);
        this.lastError = why;
        await this.sleep(pause);
        pause = Math.min(pause * 2, RETRY_MAX_MS);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.stopping.signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
    });
  }

  /** Wait for the user's next messages once, and take each. How many came. */
  async readOnce(waitS = this.waitS): Promise<number> {
    const c = this.config!;
    let cursor = this.store.state<number>(CURSOR);
    if (cursor === undefined) {
      const head = parseHead(await this.shell(queryCommand(HEAD_SQL)));
      this.store.setState(CURSOR, head);
      cursor = head;
    }
    const rows = parseRows(await this.shell(watchCommand(cursor, c.from, waitS), (waitS + 30) * 1000));
    // Read: bring the conversation in front on every new text, even while the bubble
    // shows. Messages only marks a text Read when it lands while the chat is in front,
    // and the bubble's start can race the text in, so never skip this.
    if (rows.length && c.readReceipts) this.queue = this.queue.then(() => this.peek());
    for (const row of rows) {
      if (this.stopping.signal.aborted) break;
      await this.take(row);
      this.store.setState(CURSOR, row.rowid);
    }
    return rows.length;
  }

  private async shell(command: string, timeoutMs = 30_000): Promise<string> {
    const r = await this.run("shell", { command }, timeoutMs);
    const d = r.data as { exit: number | null; stdout: string; stderr: string; truncated?: boolean };
    if (d.exit === SQLITE_FAILED) {
      const err = d.stderr.trim();
      throw new Error(/authoriz|not permitted|unable to open/i.test(err) ? `chat.db is closed to midna.app: give it Full Disk Access (${err})` : `sqlite3: ${err}`);
    }
    if (d.exit !== 0) throw new Error(`the read exited ${d.exit}: ${d.stderr.trim().slice(0, 200)}`);
    if (d.truncated) throw new Error("the read came back cut short");
    return d.stdout;
  }

  /** One message from the user: a /mode, an answer to a question by its number or words, or words for midna. */
  async take(m: ImsgInbound): Promise<void> {
    const attachments = m.hasFiles ? await this.files(m.rowid) : [];
    if (!m.text && !attachments.length) return;
    if (m.text && !attachments.length && this.command(m.text, IMSG_CLIENT)) return;
    const card = attachments.length ? null : this.store.imsg.openCard();
    const pick = card ? matchCard(m.text, card.options) : null;
    if (card && pick !== null) {
      const answer = card.options[pick]!;
      if (this.inlets.isApproval(card.outboxId) && this.inlets.approve({ replyTo: card.outboxId, text: answer, client: IMSG_CLIENT })) return;
      this.inlets.receive({ text: answer, client: IMSG_CLIENT, replyTo: card.outboxId });
      return;
    }
    this.inlets.receive({ text: m.text, client: IMSG_CLIENT, ...(attachments.length ? { attachments } : {}) });
  }

  /** The files a message came with, fetched from the Mac as attachments. One that can't be read is left out, and said. */
  private async files(messageId: number): Promise<string[]> {
    const listed = JSON.parse((await this.shell(queryCommand(filesSql(messageId)))).trim() || "[]") as Array<{ path: string; name: string | null; mime: string | null }>;
    const ids: string[] = [];
    for (const f of listed) {
      try {
        const r = await this.run("file_read", { path: f.path });
        const att = r.attachments[0];
        if (att) ids.push(att.id);
        else {
          const text = (r.data as { text?: string | null }).text;
          if (text) ids.push(this.store.attachments.add({ data: new TextEncoder().encode(text), name: f.name || f.path.split("/").pop() || "file", mime: f.mime }).id);
        }
      } catch (err) {
        console.error(`[midna] imsg: couldn't fetch ${f.name ?? f.path} from the Mac: ${(err as Error).message}`);
      }
    }
    return ids;
  }
}

/** HEAD_SQL's answer. */
function parseHead(stdout: string): number {
  const rows = JSON.parse(stdout.trim() || "[]") as Array<{ id: number }>;
  return Number(rows[0]?.id ?? 0);
}
