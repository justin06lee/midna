import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN, Store } from "@midna/core";
import type { Brain, HandsOutcome, HandsRequest } from "@midna/agent";
import { IMSG_CLIENT, MidnaClient, MidnaError, type HandsDevice, type MessageReceipt, type OutboxItem } from "@midna/protocol";
import {
  CARD_HINT,
  HEAD_SQL,
  ImsgBridge,
  PRESENCE_APPLESCRIPT,
  appleDate,
  decodeAttributedBody,
  filesSql,
  loadImsg,
  matchCard,
  normalizeHandle,
  parseModeCommand,
  parseRows,
  presenceScript,
  renderImsg,
  rowsSql,
  sendScript,
  startDaemon,
  wantsImsg,
  watchCommand,
} from "../src/index.ts";
import { asString } from "../src/imsg-presence.ts";
import { wantsPush } from "../src/push.ts";
import { AT, BODY_HEAD_HEX, HELLO_BODY_HEX, JUSTIN_EMAIL, JUSTIN_PHONE, LONG, attributedBody, chatDb } from "./fixtures/chatdb.ts";

/**
 * iMessage delivery: what goes by iMessage and how it reads, a numbered
 * reply back to the question it answers, switching with /mode, and the
 * user's messages read out of a stand-in chat.db. The Mac is a fake that
 * answers hands commands the way the midna app on it does.
 */

const temp: string[] = [];
afterAll(() => {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
});
const tmp = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `midna-imsg-${name}-`));
  temp.push(d);
  return d;
};

const item = (o: Partial<OutboxItem>): OutboxItem => ({
  id: 1,
  seq: 1,
  kind: "notification",
  conversationId: MAIN,
  text: "Stand-up in 10 minutes",
  priority: "normal",
  options: null,
  createdAt: 0,
  deliverAfter: 0,
  attachments: [],
  ...o,
});

describe("config", () => {
  test("handles are kept as chat.db writes them", () => {
    expect(normalizeHandle(" +82 10-1234-5678 ")).toBe(JUSTIN_PHONE);
    expect(normalizeHandle("Justin@Example.com")).toBe(JUSTIN_EMAIL);
  });

  test("from defaults to the handle midna texts; a config without device or to is off", () => {
    expect(loadImsg({ device: "dev_6ce8179a217a", to: "+82 10 1234 5678" })).toEqual({ device: "dev_6ce8179a217a", to: JUSTIN_PHONE, from: [JUSTIN_PHONE], account: null, stage: "~/Pictures/midna", typing: false, readReceipts: false, typingMaxS: 600 });
    expect(loadImsg({ device: "charizard", to: JUSTIN_PHONE, from: [JUSTIN_PHONE, "JUSTIN@example.com"], account: "midna@icloud.com", stage: "~/x/" })?.from).toEqual([JUSTIN_PHONE, JUSTIN_EMAIL]);
    expect(loadImsg({ device: "charizard" })).toBeNull();
    expect(loadImsg({ device: "mbp", to: JUSTIN_PHONE, typing: true, readReceipts: true, typingMaxS: 120 })).toMatchObject({ typing: true, readReceipts: true, typingMaxS: 120 });
    expect(loadImsg({ device: "mbp", to: JUSTIN_PHONE, typing: "yes" as never, typingMaxS: -1 })).toMatchObject({ typing: false, typingMaxS: 600 });
    expect(loadImsg(undefined)).toBeNull();
  });
});

describe("what goes by iMessage", () => {
  const last = (client: string | null) => () => client;

  test("nothing while delivery is the app", () => {
    expect(wantsImsg(item({ priority: "urgent" }), "app", last(IMSG_CLIENT))).toBe(false);
  });

  test("while it is iMessage: what a push would carry, and every reply to a text", () => {
    expect(wantsImsg(item({ kind: "notification" }), "imsg", last(null))).toBe(true);
    expect(wantsImsg(item({ kind: "question", options: ["a"] }), "imsg", last(null))).toBe(true);
    expect(wantsImsg(item({ kind: "notification", priority: "fyi" }), "imsg", last(null))).toBe(false);
    expect(wantsImsg(item({ kind: "message" }), "imsg", last(IMSG_CLIENT))).toBe(true);
    expect(wantsImsg(item({ kind: "message", priority: "fyi" }), "imsg", last(IMSG_CLIENT))).toBe(true);
    expect(wantsImsg(item({ kind: "message" }), "imsg", last("mobile"))).toBe(true);
    expect(wantsImsg(item({ kind: "message", priority: "fyi" }), "imsg", last("mobile"))).toBe(false);
    // Said on the desktop: answered there.
    expect(wantsImsg(item({ kind: "message" }), "imsg", last("desktop"))).toBe(false);
  });

  test("a reply to a text, while delivery is the app, is pushed to the phone", () => {
    expect(wantsPush(item({ kind: "message" }), last(IMSG_CLIENT))).toBe(true);
    expect(wantsPush(item({ kind: "message" }), last("desktop"))).toBe(false);
  });
});

describe("cards as text", () => {
  test("a question's options are numbered under it, as plain text", () => {
    expect(renderImsg(item({ kind: "question", text: "Move the **gym** to 7pm?", options: ["Yes, move it", "No", "Ask me *tonight*"] }))).toBe(
      `Move the gym to 7pm?\n\n1. Yes, move it\n2. No\n3. Ask me tonight\n\n${CARD_HINT}`,
    );
  });

  test("urgent is marked; a file alone sends no text", () => {
    expect(renderImsg(item({ text: "Leave now", priority: "urgent" }))).toBe("❗ Leave now");
    expect(renderImsg(item({ kind: "message", text: "" }))).toBe("");
  });

  test("a number, or the option's words, picks it", () => {
    const options = ["Allow", "Allow for 10 min", "Deny"];
    expect(matchCard("1", options)).toBe(0);
    expect(matchCard(" 2. ", options)).toBe(1);
    expect(matchCard("#3", options)).toBe(2);
    expect(matchCard("option 2", options)).toBe(1);
    expect(matchCard("allow for 10 min!", options)).toBe(1);
    expect(matchCard("DENY", options)).toBe(2);
  });

  test("anything else is a message, not an answer", () => {
    const options = ["Yes", "No"];
    expect(matchCard("3", options)).toBeNull();
    expect(matchCard("0", options)).toBeNull();
    expect(matchCard("yes but later", options)).toBeNull();
    expect(matchCard("2 apples", options)).toBeNull();
    expect(matchCard("", options)).toBeNull();
  });
});

describe("/mode", () => {
  test("is read wherever it's typed", () => {
    expect(parseModeCommand("/mode imsg")).toEqual({ kind: "set", mode: "imsg" });
    expect(parseModeCommand("/MODE iMessage ")).toEqual({ kind: "set", mode: "imsg" });
    expect(parseModeCommand("/mode app")).toEqual({ kind: "set", mode: "app" });
    expect(parseModeCommand("/mode")).toEqual({ kind: "show" });
    expect(parseModeCommand("/mode carrier-pigeon")).toEqual({ kind: "bad", arg: "carrier-pigeon" });
    expect(parseModeCommand("what /mode is this")).toBeNull();
    expect(parseModeCommand("/modest")).toBeNull();
  });
});

describe("AppleScript", () => {
  test("text is escaped, and sent to the user's handle from the first iMessage account", () => {
    const s = sendScript({ to: JUSTIN_PHONE, account: null }, { text: 'He said "hi" \\ bye\r\nline 2' });
    expect(s).toContain('send "He said \\"hi\\" \\\\ bye\nline 2" to participant "+821012345678" of svc');
    expect(s).toContain("set svc to 1st account whose service type = iMessage and enabled is true\n");
  });

  test("with an account, only that one; a file under ~ is found from the home folder", () => {
    const s = sendScript({ to: JUSTIN_EMAIL, account: "midna@icloud.com" }, { file: "~/Pictures/midna/7-x-a.png" });
    expect(s).toContain('and description is "midna@icloud.com"');
    expect(s.startsWith('set f to POSIX file ((POSIX path of (path to home folder)) & "Pictures/midna/7-x-a.png")\ntell application "Messages"')).toBe(true);
    expect(s).toContain('send f to participant "justin@example.com" of svc');
  });
});

describe("chat.db", () => {
  test("attributedBody: one-byte, two-byte and multibyte lengths", () => {
    expect(decodeAttributedBody(Uint8Array.from(Buffer.from(HELLO_BODY_HEX, "hex")))).toBe("hello");
    expect(decodeAttributedBody(attributedBody(LONG))).toBe(LONG);
    expect(LONG.length).toBeGreaterThan(127);
    expect(decodeAttributedBody(attributedBody("2 🙂 한국어도"))).toBe("2 🙂 한국어도");
    const big = "x".repeat(70_000);
    expect(decodeAttributedBody(attributedBody(big))).toBe(big);
    expect(decodeAttributedBody(new TextEncoder().encode("not a typedstream"))).toBeNull();
    // Cut off inside its text.
    expect(decodeAttributedBody(attributedBody("cut me short").subarray(0, BODY_HEAD_HEX.length / 2 + 1 + 5))).toBeNull();
  });

  test("Messages' dates", () => {
    expect(appleDate(AT)).toBe(Date.UTC(2026, 10, 29, 12));
    expect(appleDate(AT / 1e9)).toBe(Date.UTC(2026, 10, 29, 12));
  });

  test("the user's messages: one-to-one, from their handles, no tapbacks, groups or system items", () => {
    const db = chatDb();
    const rows = parseRows(JSON.stringify(db.query(rowsSql(0, [JUSTIN_PHONE, JUSTIN_EMAIL])).all()));
    expect(rows.map((r) => r.rowid)).toEqual([1, 2, 3, 8, 9, 11]);
    expect(rows.map((r) => r.text)).toEqual(["hey midna", "hello", LONG, "2 🙂 한국어도", "", "by SMS from another handle row"]);
    expect(rows[0]).toEqual({ rowid: 1, guid: "G-1", handle: JUSTIN_PHONE, text: "hey midna", at: Date.UTC(2026, 10, 29, 12) + 1000, hasFiles: false });
    expect(rows[4]!.hasFiles).toBe(true);
    // After the cursor only, and only the handles asked for.
    expect(parseRows(JSON.stringify(db.query(rowsSql(3, [JUSTIN_PHONE])).all())).map((r) => r.rowid)).toEqual([9, 11]);
    expect(db.query(rowsSql(0, [])).all()).toEqual([]);
    expect(parseRows("")).toEqual([]);
    expect(db.query(HEAD_SQL).get()).toEqual({ id: 11 });
    expect(db.query(filesSql(9)).all()).toEqual([{ path: "~/Library/Messages/Attachments/ab/11/A-1/IMG_0001.jpeg", name: "IMG_0001.jpeg", mime: "image/jpeg" }]);
  });

  test("a handle with a quote can't break out of the query", () => {
    const db = chatDb();
    expect(db.query(rowsSql(0, ["x' OR '1'='1"])).all()).toEqual([]);
  });

  test("the watch is one shell script with the query quoted", () => {
    const cmd = watchCommand(42, [JUSTIN_PHONE, "o'brien@example.com"], 540);
    expect(cmd).toContain("m.ROWID > 42");
    expect(cmd).toContain("'\\''o'\\'''\\''brien@example.com'\\''");
    expect(cmd).toContain("end=$((SECONDS+540))");
    expect(cmd).toContain("/usr/bin/sqlite3 -readonly -json");
    // Every second: Read follows a text by a second or two.
    expect(cmd).toContain("\n  sleep 1\n");
  });
});

// ── the bridge, with a fake Mac ──────────────────────────────────────────

const MAC: HandsDevice = { id: "dev_mac", name: "charizard", online: true, lastSeenAt: 0, state: "ready", os: null, app: null, displays: [], capabilities: [] };

class FakeMac {
  calls: HandsRequest[] = [];
  db = chatDb();
  /** Make the next commands fail, the way the hub says a Mac is offline. */
  failing: string | null = null;
  shellExit: { exit: number; stderr: string } | null = null;
  /** How the next presence steps answer: what the script returned, or an error from it; then as they would. */
  presence: Array<string | Error> = [];
  devices = () => [MAC];
  run = async (req: HandsRequest): Promise<HandsOutcome> => {
    this.calls.push(req);
    if (this.failing) return { ok: false, code: "offline", message: this.failing };
    const ok = (data: unknown, attachments: HandsOutcome extends infer O ? (O extends { ok: true; attachments: infer A } ? A : never) : never = []): HandsOutcome => ({ ok: true, device: { id: MAC.id, name: MAC.name }, commandId: "cmd_x", data, attachments, ms: 1 });
    const command = String(req.args.command ?? "");
    const step = presenceStep(req);
    if (step) {
      const r = this.presence.shift() ?? { peek: "shown", type: "typed", untype: "untyped", clear: "cleared" }[step];
      return r instanceof Error ? { ok: false, code: "failed", message: r.message } : ok({ result: r });
    }
    if (req.op === "shell" && this.shellExit) return ok({ ...this.shellExit, stdout: "", truncated: false });
    if (req.op === "shell") {
      // The fake answers the query in the command against the stand-in chat.db, as sqlite3 -json would.
      const sql = command.includes("COALESCE(MAX(ROWID)") ? HEAD_SQL : command.includes("message_attachment_join") ? filesSql(Number(/j\.message_id = (\d+)/.exec(command)![1])) : rowsSql(Number(/m\.ROWID > (\d+)/.exec(command)![1]), [JUSTIN_PHONE, JUSTIN_EMAIL]);
      const rows = this.db.query(sql).all();
      return ok({ exit: 0, stdout: rows.length ? JSON.stringify(rows) + "\n" : "\n", stderr: "", truncated: false });
    }
    if (req.op === "file_read") return ok({ path: req.args.path, size: 3, text: null }, [store.attachments.add({ data: new Uint8Array([0xff, 0xd8, 0xff]), name: "IMG_0001.jpeg" })]);
    return ok(req.op === "script" ? { result: "sent" } : { bytes: 3 });
  };
  sends = () => this.calls.filter((c) => c.op === "script" && !presenceStep(c)).map((c) => String(c.args.source));
  /** What the Mac was asked, in short: a presence step ("type", "untype", "clear", "peek"), "send", "read". */
  steps = () => this.calls.map((c) => presenceStep(c) ?? (c.op === "script" ? "send" : c.op === "shell" ? "read" : c.op));
}

/** The presence action a hands command runs, if it is one. */
function presenceStep(req: HandsRequest): string | null {
  if (req.op !== "script") return null;
  return /^\treturn my main\("(\w+)"/m.exec(String(req.args.source))?.[1] ?? null;
}

let store: Store;
let mac: FakeMac;
let bridge: ImsgBridge;
let toApp: Array<{ id: number; text: string; fallback: boolean }>;
let received: Array<{ text: string; client: string; replyTo?: number; attachments?: string[] }>;
let approved: Array<{ replyTo: number; text: string }>;
let approvals: Set<number>;

function setup(config: Parameters<typeof loadImsg>[0] | null = { device: "dev_mac", to: JUSTIN_PHONE, from: [JUSTIN_PHONE, JUSTIN_EMAIL] }, pace = { typingHoldMs: 60_000, typingGapMs: 60_000 }) {
  store = Store.open(join(tmp("store"), "midna.db"));
  store.updateSettings({ quietHours: null });
  mac = new FakeMac();
  toApp = [];
  received = [];
  approved = [];
  approvals = new Set();
  bridge = new ImsgBridge({
    store,
    hands: mac,
    config: config ? loadImsg(config) : null,
    waitS: 0,
    ...pace,
    inlets: {
      receive: (m) => {
        received.push(m);
        return { conversationId: MAIN, messageId: store.log.addMessage({ conversationId: MAIN, role: "user", text: m.text, client: m.client, seen: false }).id } satisfies MessageReceipt;
      },
      approve: (m) => (approved.push(m), true),
      isApproval: (id) => approvals.has(id),
      app: (i, fallback) => toApp.push({ id: i.id, text: i.text, fallback }),
    },
  });
  store.bus.on((e) => (e.type === "outbox" ? bridge.onOutbox(e.item) : e.type === "status" && bridge.onStatus(e)));
}

const tell = (o: { kind?: OutboxItem["kind"]; text?: string; priority?: OutboxItem["priority"]; options?: string[]; attachments?: string[] } = {}) =>
  store.tell({ kind: o.kind ?? "notification", text: o.text ?? "Stand-up in 10 minutes", priority: o.priority ?? "normal", conversationId: MAIN, ...(o.options ? { options: o.options } : {}), ...(o.attachments ? { attachments: o.attachments } : {}) });

describe("the bridge: out", () => {
  beforeEach(() => setup());

  test("while delivery is the app, everything goes the app's way and the Mac hears nothing", async () => {
    tell({ priority: "urgent", text: "Leave now" });
    await bridge.idle();
    expect(mac.calls).toEqual([]);
    expect(toApp).toEqual([{ id: 1, text: "Leave now", fallback: false }]);
  });

  test("while it is iMessage, an alert is texted, and the app doesn't push it", async () => {
    store.updateSettings({ delivery: "imsg" });
    const sent = tell({ text: "Stand-up in **10** minutes" });
    await bridge.idle();
    expect(mac.sends()).toHaveLength(1);
    expect(mac.sends()[0]).toContain('send "Stand-up in 10 minutes" to participant "+821012345678"');
    expect(mac.calls[0]).toMatchObject({ device: "dev_mac", op: "script", system: true, episodeId: null });
    expect(toApp).toEqual([]);
    expect(store.imsg.outcome(sent.id)?.state).toBe("sent");
  });

  test("what iMessage doesn't carry (an fyi) still goes the app's way", async () => {
    store.updateSettings({ delivery: "imsg" });
    tell({ priority: "fyi", text: "FYI" });
    await bridge.idle();
    expect(mac.calls).toEqual([]);
    expect(toApp).toEqual([{ id: 1, text: "FYI", fallback: false }]);
  });

  test("files are staged on the Mac and sent after the text, in order", async () => {
    store.updateSettings({ delivery: "imsg" });
    const a = store.attachments.add({ data: new TextEncoder().encode("%PDF-1.4"), name: "plan.pdf" });
    tell({ text: "Here's the plan", attachments: [a.id] });
    tell({ text: "and another thing" });
    await bridge.idle();
    expect(mac.calls.map((c) => c.op)).toEqual(["script", "file_write", "script", "script"]);
    const write = mac.calls[1]!;
    expect(write.args).toMatchObject({ attachmentId: a.id, mode: "overwrite" });
    expect(String(write.args.path)).toMatch(/^~\/Pictures\/midna\/1-.{8}\/plan\.pdf$/);
    expect(mac.sends()[1]).toContain(`set f to POSIX file ((POSIX path of (path to home folder)) & "${String(write.args.path).slice(2)}")`);
    expect(mac.sends()[2]).toContain('send "and another thing"');
  });

  test("a failed send goes to the app after all, and is kept as failed", async () => {
    store.updateSettings({ delivery: "imsg" });
    mac.failing = "charizard is offline (last seen …); nothing is queued for later";
    const sent = tell({ text: "Leave now", priority: "urgent" });
    await bridge.idle();
    expect(toApp).toEqual([{ id: sent.id, text: "Leave now", fallback: true }]);
    expect(store.imsg.outcome(sent.id)).toMatchObject({ state: "failed", error: mac.failing });
  });

  test("quiet hours hold an alert for iMessage as for the app; urgent breaks through", async () => {
    store.updateSettings({ delivery: "imsg", quietHours: { start: "00:00", end: "23:59" }, timezone: "UTC" });
    const now = Date.UTC(2026, 10, 29, 12);
    store.tell({ kind: "notification", text: "later", priority: "normal", conversationId: MAIN }, now);
    store.tell({ kind: "notification", text: "now", priority: "urgent", conversationId: MAIN }, now);
    await bridge.idle();
    expect(mac.sends()).toHaveLength(1);
    expect(mac.sends()[0]).toContain('send "❗ now"');
  });
});

describe("the bridge: cards", () => {
  beforeEach(() => {
    setup();
    store.updateSettings({ delivery: "imsg" });
  });
  const text = (t: string) => ({ rowid: 1, guid: "G", handle: JUSTIN_PHONE, text: t, at: 0, hasFiles: false });

  test("a question goes out numbered, and a reply of its number answers it", async () => {
    const q = tell({ kind: "question", text: "Gym tonight?", options: ["Yes", "No, tomorrow"] });
    await bridge.idle();
    expect(mac.sends()[0]).toContain('send "Gym tonight?\n\n1. Yes\n2. No, tomorrow\n\nReply with a number." to participant');
    await bridge.take(text("2"));
    expect(received).toEqual([{ text: "No, tomorrow", client: IMSG_CLIENT, replyTo: q.id }]);
  });

  test("the option's words answer it too; other words are a message", async () => {
    const q = tell({ kind: "question", text: "Gym tonight?", options: ["Yes", "No, tomorrow"] });
    await bridge.idle();
    await bridge.take(text("no tomorrow"));
    await bridge.take(text("what time is it"));
    expect(received).toEqual([
      { text: "No, tomorrow", client: IMSG_CLIENT, replyTo: q.id },
      { text: "what time is it", client: IMSG_CLIENT },
    ]);
  });

  test("an answered question takes no more numbers; the latest open one does", async () => {
    const first = tell({ kind: "question", text: "A?", options: ["a1", "a2"] });
    const second = tell({ kind: "question", text: "B?", options: ["b1", "b2"] });
    await bridge.idle();
    await bridge.take(text("1"));
    expect(received.at(-1)).toEqual({ text: "b1", client: IMSG_CLIENT, replyTo: second.id });
    store.outbox.answered(second.id);
    await bridge.take(text("2"));
    expect(received.at(-1)).toEqual({ text: "a2", client: IMSG_CLIENT, replyTo: first.id });
    store.outbox.answered(first.id);
    await bridge.take(text("2"));
    expect(received.at(-1)).toEqual({ text: "2", client: IMSG_CLIENT });
  });

  test("a question that fell back to the app isn't answered by a text's number", async () => {
    mac.failing = "offline";
    tell({ kind: "question", text: "A?", options: ["a1", "a2"] });
    await bridge.idle();
    mac.failing = null;
    await bridge.take(text("1"));
    expect(received).toEqual([{ text: "1", client: IMSG_CLIENT }]);
  });

  test("a number answering an approval's question is that approval's answer", async () => {
    const q = tell({ kind: "question", text: "Allow midna to run `brew upgrade` on charizard?", options: ["Allow", "Allow for 10 min", "Deny"] });
    approvals.add(q.id);
    await bridge.idle();
    await bridge.take(text("3"));
    expect(approved).toEqual([{ replyTo: q.id, text: "Deny", client: IMSG_CLIENT } as never]);
    expect(received).toEqual([]);
  });
});

describe("the bridge: /mode", () => {
  test("/mode imsg from the app switches, and says so by iMessage", async () => {
    setup();
    expect(bridge.command("/mode imsg", "mobile")).toMatchObject({ conversationId: MAIN });
    await bridge.idle();
    expect(store.settings().delivery).toBe("imsg");
    expect(mac.sends()).toHaveLength(1);
    expect(mac.sends()[0]).toContain("Delivery is iMessage now");
    expect(toApp).toEqual([]);
    // What the user typed shows in the chat; the brain needn't hear it.
    expect(store.log.history(MAIN).some((m) => m.role === "user" && m.text === "/mode imsg" && m.client === "mobile")).toBe(true);
    expect(store.log.unseen(MAIN)).toEqual([]);
  });

  test("/mode app by iMessage switches back, and the app says so", async () => {
    setup();
    store.updateSettings({ delivery: "imsg" });
    await bridge.take({ rowid: 1, guid: "G", handle: JUSTIN_PHONE, text: "/mode app", at: 0, hasFiles: false });
    await bridge.idle();
    expect(store.settings().delivery).toBe("app");
    expect(mac.calls).toEqual([]);
    expect(toApp.map((t) => t.text)).toEqual(["Delivery is the app now. /mode imsg, here or by iMessage, switches back."]);
    expect(received).toEqual([]);
  });

  test("/mode says which; a wrong one says what there is; the same one changes nothing", async () => {
    setup();
    bridge.command("/mode", "desktop");
    bridge.command("/mode fax", "desktop");
    bridge.command("/mode app", "desktop");
    await bridge.idle();
    expect(toApp.map((t) => t.text)).toEqual([
      "Delivery is the app. /mode imsg or /mode app switches.",
      'There\'s no delivery mode "fax": /mode imsg or /mode app.',
      "Delivery is already the app.",
    ]);
    expect(bridge.command("hello", "desktop")).toBeNull();
  });

  test("without an imsg config, /mode imsg is refused and delivery stays the app", async () => {
    setup(null);
    bridge.command("/mode imsg", "mobile");
    await bridge.idle();
    expect(store.settings().delivery).toBe("app");
    expect(toApp.map((t) => t.text)).toEqual(["iMessage isn't set up on this midna: config.json needs an imsg section (docs/imsg.md). Delivery stays the app."]);
  });
});

describe("the bridge: in", () => {
  beforeEach(() => setup());

  test("the first read starts at chat.db's end: nothing old is replayed", async () => {
    expect(await bridge.readOnce()).toBe(0);
    expect(store.state<number>("imsg:cursor")).toBe(11);
    expect(received).toEqual([]);
  });

  test("the user's new messages come in as theirs, via imsg, in order, with their files; the cursor follows", async () => {
    store.setState("imsg:cursor", 0);
    expect(await bridge.readOnce()).toBe(6);
    expect(received.map((r) => r.text)).toEqual(["hey midna", "hello", LONG, "2 🙂 한국어도", "", "by SMS from another handle row"]);
    expect(received.every((r) => r.client === IMSG_CLIENT)).toBe(true);
    expect(received[4]!.attachments).toHaveLength(1);
    expect(store.attachments.get(received[4]!.attachments![0]!)?.name).toBe("IMG_0001.jpeg");
    expect(mac.calls.find((c) => c.op === "file_read")?.args.path).toBe("~/Library/Messages/Attachments/ab/11/A-1/IMG_0001.jpeg");
    expect(store.state<number>("imsg:cursor")).toBe(11);
    expect(await bridge.readOnce()).toBe(0);
    expect(received).toHaveLength(6);
  });

  test("a chat.db midna.app can't open says it needs Full Disk Access", async () => {
    mac.shellExit = { exit: 3, stderr: 'Error: unable to open database "/Users/justin06lee/Library/Messages/chat.db": authorization denied' };
    expect(bridge.readOnce()).rejects.toThrow(/Full Disk Access/);
  });
});

describe("presence: the script", () => {
  test("is one AppleScript for the app's script capability, its arguments AppleScript strings", () => {
    const s = presenceScript("type", "o\"neil\\@example.com", ["o\"neil\\@example.com", "+821012345678", "a,b"], 30);
    expect(s.startsWith(PRESENCE_APPLESCRIPT)).toBe(true);
    expect(s).toEndWith(`on run\n\treturn my main("type", "o\\"neil\\\\@example.com", "+821012345678", 30)\nend run\n`);
    // Read only waits for nothing: no idle check, the user's other handles still told.
    expect(presenceScript("peek", "+821012345678")).toContain(`return my main("peek", "+821012345678", "", 0)`);
    expect(presenceScript("clear", "x", [], -3.5)).toContain(`return my main("clear", "x", "", 0)`);
  });

  test("never presses Return, types only its marker, and checks the conversation before any key", () => {
    // Return is key code 36, keypad Enter 76; the only keys are the marker, Delete (51), ⌘A, and peek's bare Shift (56).
    expect(PRESENCE_APPLESCRIPT).not.toMatch(/key code (36|76)\b|keystroke return|keystroke (linefeed|"\\[rn]")|\bsend\b/i);
    expect([...PRESENCE_APPLESCRIPT.matchAll(/key code (\d+)/g)].map((m) => m[1])).toEqual(["51", "51", "56"]);
    expect([...PRESENCE_APPLESCRIPT.matchAll(/keystroke (.+)/g)].map((m) => m[1])).toEqual(["marker", `"a" using command down`]);
    expect(PRESENCE_APPLESCRIPT).toContain(`set marker to "."`);
    const main = PRESENCE_APPLESCRIPT.slice(0, PRESENCE_APPLESCRIPT.indexOf("end main"));
    const firstKey = main.search(/keystroke|key code/);
    expect(main.indexOf("my convName(h, same)")).toBeGreaterThan(-1);
    expect(main.indexOf("my convName(h, same)")).toBeLessThan(firstKey);
    expect(main.indexOf("my inFront(n)")).toBeLessThan(firstKey);
    expect(main.indexOf("my composeBox(n)")).toBeLessThan(firstKey);
    // Someone at the Mac: no typing that round, and the conversation isn't even opened.
    expect(PRESENCE_APPLESCRIPT).toContain("HIDIdleTime");
    expect(main.indexOf(`if my idleSeconds() < quiet then return "busy"`)).toBeLessThan(main.indexOf("my convName(h, same)"));
  });
});

describe("presence: the script, run", () => {
  // The script itself, run by osascript: main and nudge as they are; whatever touches the Mac
  // (Messages, System Events, Finder, the idle clock, a pause) replaced by a line in a log.
  const mac = process.platform === "darwin";
  const run = (action: "peek" | "type", o: { idle: number[]; front: boolean }) => {
    const dir = tmp("peek");
    const log = join(dir, "log");
    const idle = join(dir, "idle");
    writeFileSync(log, "");
    writeFileSync(idle, o.idle.join("\n") + "\n");
    const stand = `
on wrote(t)
	do shell script "echo " & quoted form of t & " >> " & quoted form of ${asString(log)}
end wrote
-- The idle clock: the next number in the file.
on idleSeconds()
	set n to (do shell script "head -1 " & quoted form of ${asString(idle)} & "; sed -i '' 1d " & quoted form of ${asString(idle)}) as integer
	my wrote("idle? " & n)
	return n
end idleSeconds
on convName(h, same)
	return "Justin"
end convName
-- In front from the start, or once the conversation was opened.
on inFront(n)
	if ${o.front} then return true
	return (do shell script "grep -qx open " & quoted form of ${asString(log)} & " && echo yes || echo no") is "yes"
end inFront
on openChat(h)
	my wrote("open")
end openChat
on composeBox(n)
	return "box"
end composeBox
on boxValue(f)
	return ""
end boxValue
`;
    const body = PRESENCE_APPLESCRIPT.replace(/^on (idleSeconds|convName|inFront|openChat|composeBox|boxValue)\(.*?^end \1\n/gms, "")
      .replace(`tell application "System Events" to key code 56`, `my wrote("shift")`)
      .replace(`tell application "System Events" to keystroke marker`, `my wrote("key .")`)
      .replace(`tell application "Finder" to activate`, `my wrote("finder")`)
      .replace(`tell application "Messages" to activate`, `my wrote("messages")`)
      .replace(/^(\t*)(delay [\d.]+)$/gm, `$1my wrote("$2")`);
    // What is left of main and nudge up to the box's keys talks to no app.
    expect(body.slice(0, body.indexOf(`else if act is "untype"`))).not.toMatch(/tell application/);
    const file = join(dir, "step.applescript");
    writeFileSync(file, `${body}${stand}\non run\n\treturn my main("${action}", "+821012345678", "", ${action === "type" ? 30 : 0})\nend run\n`);
    const p = Bun.spawnSync(["/usr/bin/osascript", file]);
    return { out: p.stdout.toString().trim(), err: p.stderr.toString().trim(), steps: readFileSync(log, "utf8").trim().split("\n") };
  };

  test.skipIf(!mac)("peek on a Mac nobody has touched taps Shift before the conversation gains focus, and says so", () => {
    // In front already (the bubble's last turn left it there): the tap, its second, then Finder and back.
    const front = run("peek", { idle: [4821, 1], front: true });
    expect(front.err).toBe("");
    expect(front.out).toBe("woke");
    expect(front.steps).toEqual(["idle? 4821", "shift", "delay 1", "idle? 1", "finder", "delay 0.3", "messages"]);
    // Not in front: the tap comes before the conversation is opened.
    const away = run("peek", { idle: [45, 1], front: false });
    expect(away.out).toBe("woke");
    expect(away.steps.slice(0, 5)).toEqual(["idle? 45", "shift", "delay 1", "idle? 1", "open"]);
  });

  test.skipIf(!mac)("peek on a Mac in use (someone, or midna's own typing) presses nothing; a tap that didn't count is said", () => {
    const used = run("peek", { idle: [6], front: true });
    expect(used.out).toBe("shown");
    expect(used.steps).toEqual(["idle? 6", "finder", "delay 0.3", "messages"]);
    const stuck = run("peek", { idle: [900, 901], front: true });
    expect(stuck.out).toBe("idle");
    expect(stuck.steps.slice(0, 4)).toEqual(["idle? 900", "shift", "delay 1", "idle? 901"]);
    // An idle clock that can't be read is no reason to call the Mac idle.
    expect(run("peek", { idle: [1000000, 1000000], front: true }).out).toBe("woke");
  });

  test.skipIf(!mac)("typing never taps Shift", () => {
    const typed = run("type", { idle: [600], front: true });
    expect(typed.out).toBe("typed");
    expect(typed.steps).toEqual(["idle? 600", "key ."]);
  });
});

describe("presence: the bubble", () => {
  const typing = { device: "dev_mac", to: JUSTIN_PHONE, from: [JUSTIN_PHONE, JUSTIN_EMAIL], typing: true, readReceipts: true };
  /** The user texted, and midna's turn on it began. */
  const texted = (text = "are you there?") => {
    store.log.addMessage({ conversationId: MAIN, role: "user", text, client: IMSG_CLIENT, seen: false });
    store.bus.emit({ type: "status", conversationId: MAIN, state: "thinking" });
  };
  const ended = () => store.bus.emit({ type: "status", conversationId: MAIN, state: "idle" });
  const reply = (text = "Here.") => store.say({ kind: "message", conversationId: MAIN, text }, { client: "chat", seenByBrain: true });
  const until = async (ok: () => boolean, ms = 3_000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await Bun.sleep(5);
    expect(ok()).toBe(true);
  };

  beforeEach(() => {
    setup(typing);
    store.updateSettings({ delivery: "imsg" });
  });
  afterEach(() => bridge.stop());

  test("a turn on a text types; the answer empties the box, then goes; the turn's end asks nothing more", async () => {
    texted();
    await bridge.idle();
    expect(mac.steps()).toEqual(["type"]);
    // Every step is the app's own script capability (it holds Accessibility): never a shell.
    expect(mac.calls[0]).toMatchObject({ device: "dev_mac", op: "script", system: true, args: { language: "applescript" } });
    expect(String(mac.calls[0]!.args.source)).toContain(`return my main("type", "${JUSTIN_PHONE}", "${JUSTIN_EMAIL}", 30)`);
    expect(bridge.typing).toBe(true);
    reply();
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual(["type", "clear", "send"]);
    expect(bridge.typing).toBe(false);
  });

  test("the loop: type, hold, untype, gap, again; a send waits for the step and empties the box first", async () => {
    setup(typing, { typingHoldMs: 30, typingGapMs: 10 });
    store.updateSettings({ delivery: "imsg" });
    texted();
    await until(() => mac.steps().length >= 4);
    expect(mac.steps().slice(0, 4)).toEqual(["type", "untype", "type", "untype"]);
    // The second type, right after midna's own keys, doesn't take them for someone at the Mac.
    expect(String(mac.calls[2]!.args.source)).toMatch(/, 0\)\nend run/);
    reply();
    ended();
    await bridge.idle();
    const s = mac.steps();
    expect(s.at(-1)).toBe("send");
    // Whatever the loop was at, the box is empty before the send: a clear after its last type, or its untype.
    const beforeSend = s.slice(0, -1).filter((x) => x === "type" || x === "untype" || x === "clear");
    expect(["untype", "clear"]).toContain(beforeSend.at(-1)!);
    const n = mac.calls.length;
    await Bun.sleep(80);
    expect(mac.calls.length).toBe(n);
  });

  test("ends by itself after typingMaxS, the box left empty", async () => {
    setup({ ...typing, typingMaxS: 1 }, { typingHoldMs: 200, typingGapMs: 200 });
    store.updateSettings({ delivery: "imsg" });
    texted();
    await bridge.idle();
    expect(bridge.typing).toBe(true);
    await until(() => !bridge.typing, 3_000);
    const n = mac.calls.length;
    expect(mac.steps().at(-1)).toBe("untype");
    await Bun.sleep(500);
    expect(mac.calls.length).toBe(n);
  });

  test("someone at the Mac: no key that round, said once; the box isn't touched after", async () => {
    setup(typing, { typingHoldMs: 10, typingGapMs: 10 });
    store.updateSettings({ delivery: "imsg" });
    mac.presence = ["busy", "busy", "busy"];
    texted();
    await until(() => mac.steps().length >= 4);
    expect(mac.steps().slice(0, 4)).toEqual(["type", "type", "type", "type"]);
    reply();
    ended();
    await bridge.idle();
    // The fourth type went in; whatever came after, no clear is owed unless a marker may be there.
    expect(mac.steps().at(-1)).toBe("send");
  });

  test("a turn that ends without an answer (failed, or interrupted with nothing after) stops it", async () => {
    texted();
    ended();
    await bridge.idle();
    // The turn was over before the first step went: nothing at all.
    expect(mac.steps()).toEqual([]);
    texted();
    await bridge.idle();
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual(["type", "clear"]);
  });

  test("an interrupted turn's next one keeps the one bubble; a word mid-turn hides it while it goes", async () => {
    texted();
    await bridge.idle();
    texted("wait, one more thing");
    await bridge.idle();
    expect(mac.steps()).toEqual(["type"]);
    // message_user mid-turn: empty the box, send, and the bubble again while the answer is still to come.
    reply("Looking now…");
    await bridge.idle();
    expect(mac.steps()).toEqual(["type", "clear", "send", "type"]);
    reply("Found it.");
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual(["type", "clear", "send", "type", "clear", "send"]);
  });

  test("an error said for a failed turn goes after the clear too", async () => {
    texted();
    await bridge.idle();
    store.say({ kind: "message", conversationId: MAIN, text: "I couldn't finish that — …" }, { client: "error", seenByBrain: false });
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual(["type", "clear", "send"]);
  });

  test("nothing while typing is off, while delivery is the app, or for a turn on what wasn't a text", async () => {
    await bridge.stop();
    setup({ ...typing, typing: false });
    store.updateSettings({ delivery: "imsg" });
    texted();
    reply();
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual(["send"]);

    setup(typing);
    texted();
    reply();
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual([]);
    expect(toApp).toHaveLength(1);

    setup(typing);
    store.updateSettings({ delivery: "imsg" });
    store.log.addMessage({ conversationId: MAIN, role: "user", text: "from the desktop", client: "desktop", seen: false });
    store.bus.emit({ type: "status", conversationId: MAIN, state: "thinking" });
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual([]);

    setup(null);
    texted();
    ended();
    await bridge.idle();
    expect(mac.steps()).toEqual([]);
  });

  test("a step that fails changes nothing else: said once, the answer goes all the same", async () => {
    const errors: string[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      setup(typing, { typingHoldMs: 10, typingGapMs: 10 });
      store.updateSettings({ delivery: "imsg" });
      const refused = new Error("the message box of the conversation with +82 isn't focused; did nothing");
      mac.presence = [refused, refused, refused];
      texted();
      await until(() => mac.steps().length >= 3);
      reply();
      ended();
      await bridge.idle();
      // Refused before any key: nothing of midna's in the box, nothing to empty.
      expect(mac.steps().slice(0, 3)).toEqual(["type", "type", "type"]);
      expect(mac.steps().at(-1)).toBe("send");
      expect(errors.filter((e) => e.includes("isn't focused"))).toHaveLength(1);
      expect(store.imsg.outcome(store.outbox.since(0).at(-1)!.id)?.state).toBe("sent");
      expect(toApp).toEqual([]);

      // A clear that fails before a send: the send goes anyway.
      setup(typing);
      store.updateSettings({ delivery: "imsg" });
      texted();
      await bridge.idle();
      mac.presence = [new Error("couldn't empty the message box")];
      reply();
      await bridge.idle();
      expect(mac.steps().slice(0, 3)).toEqual(["type", "clear", "send"]);
      expect(store.imsg.outcome(store.outbox.since(0).at(-1)!.id)?.state).toBe("sent");
    } finally {
      console.error = error;
    }
  });

  test("midna stopping takes the bubble down", async () => {
    texted();
    await bridge.idle();
    await bridge.stop();
    expect(mac.steps()).toEqual(["type", "clear"]);
    expect(bridge.typing).toBe(false);
  });
});

describe("presence: Read", () => {
  test("the user's new texts bring their conversation to the front once", async () => {
    setup({ device: "dev_mac", to: JUSTIN_PHONE, from: [JUSTIN_PHONE, JUSTIN_EMAIL], readReceipts: true });
    store.setState("imsg:cursor", 0);
    await bridge.readOnce();
    await bridge.idle();
    expect(mac.steps().filter((s) => s !== "read" && s !== "file_read")).toEqual(["peek"]);
    expect(mac.calls.find((c) => presenceStep(c) === "peek")).toMatchObject({ op: "script", args: { language: "applescript" } });
    // Nothing new: nothing.
    const n = mac.calls.length;
    await bridge.readOnce();
    await bridge.idle();
    expect(mac.calls.slice(n).map((c) => c.op)).toEqual(["shell"]);
  });

  test("off unless asked for", async () => {
    setup();
    store.setState("imsg:cursor", 0);
    await bridge.readOnce();
    await bridge.idle();
    expect(mac.steps()).not.toContain("peek");
  });

  // Messages marks nothing Read on a Mac nobody has touched for 30 s, so peek taps Shift there first.
  test("the tap that wakes an idle Mac is midna's own key: the bubble's first round still types", async () => {
    const both = { device: "dev_mac", to: JUSTIN_PHONE, from: [JUSTIN_PHONE, JUSTIN_EMAIL], typing: true, readReceipts: true };
    const firstType = async (peek: string) => {
      setup(both);
      store.updateSettings({ delivery: "imsg" });
      store.setState("imsg:cursor", 0);
      mac.presence = [peek];
      await bridge.readOnce();
      store.bus.emit({ type: "status", conversationId: MAIN, state: "thinking" });
      await bridge.idle();
      const steps = mac.steps().filter((s) => s !== "read" && s !== "file_read");
      const source = String(mac.calls.find((c) => presenceStep(c) === "type")!.args.source);
      await bridge.stop();
      return { steps: steps.slice(0, 2), quiet: Number(/my main\("type", .*, (\d+)\)/.exec(source)![1]) };
    };
    // Read comes first, before the bubble's first key. After a tap, the type step asks for no quiet Mac.
    expect(await firstType("woke")).toEqual({ steps: ["peek", "type"], quiet: 0 });
    // No tap (someone was just at the Mac): the type step still holds back for them.
    expect(await firstType("shown")).toEqual({ steps: ["peek", "type"], quiet: 30 });
  });

  test("a Mac that stays idle through the tap is said once, and again only after it worked", async () => {
    const errors: string[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      setup({ device: "dev_mac", to: JUSTIN_PHONE, from: [JUSTIN_PHONE, JUSTIN_EMAIL], readReceipts: true });
      mac.presence = ["idle", "idle", "woke", "idle"];
      for (let i = 0; i < 4; i++) {
        store.setState("imsg:cursor", 0);
        await bridge.readOnce();
        await bridge.idle();
      }
      expect(errors.filter((e) => e.includes("still counts as idle"))).toHaveLength(2);
      expect(errors[0]).toContain("Messages won't mark texts Read");
    } finally {
      console.error = error;
    }
  });
});

// ── the daemon: /mode through the API, the setting, the fallback ─────────

describe("the daemon", () => {
  const brain: Brain = async () => ({ text: "ok", sessionId: "s", sessionCostUsd: 0 });
  const port = () => 17000 + Math.floor(Math.random() * 20000);

  test("an app's /mode and the setting switch delivery; with the Mac away, the confirmation falls back to the app", async () => {
    const home = tmp("daemon");
    writeFileSync(join(home, "config.json"), JSON.stringify({ imsg: { device: "charizard", to: "+82 10-1234-5678" } }));
    const daemon = await startDaemon({ home, port: port(), brain, tickMs: 50, introDelayMs: -1, imsgWaitS: 0 });
    try {
      const host = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
      expect(await host.status()).toMatchObject({ delivery: "app", imsg: { configured: true, online: false } });
      const r = await host.send({ text: "/mode imsg", client: "mobile" });
      expect(r.conversationId).toBe(MAIN);
      expect(daemon.store.settings().delivery).toBe("imsg");
      await daemon.imsg.idle();
      const confirm = daemon.store.outbox.since(0).find((i) => i.text.startsWith("Delivery is iMessage now"))!;
      expect(daemon.store.imsg.outcome(confirm.id)?.state).toBe("failed");
      expect(daemon.store.imsg.outcome(confirm.id)?.error).toMatch(/charizard|no device/);
      expect((await host.updateSettings({ delivery: "app" })).delivery).toBe("app");
      expect(daemon.store.outbox.since(0).at(-1)?.text).toMatch(/^Delivery is the app now/);
    } finally {
      await daemon.stop();
    }
  });

  test("a turn on a text tells the bridge when it starts and ends", async () => {
    const home = tmp("daemon-typing");
    writeFileSync(join(home, "config.json"), JSON.stringify({ imsg: { device: "charizard", to: JUSTIN_PHONE, typing: true } }));
    const daemon = await startDaemon({ home, port: port(), brain, tickMs: 50, introDelayMs: -1, imsgWaitS: 0 });
    try {
      const seen: string[] = [];
      const onStatus = daemon.imsg.onStatus.bind(daemon.imsg);
      daemon.imsg.onStatus = (e) => (seen.push(e.state), onStatus(e));
      daemon.store.updateSettings({ delivery: "imsg" });
      const host = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
      await host.send({ text: "hello?", client: IMSG_CLIENT });
      await daemon.assistant.idle();
      await daemon.imsg.idle();
      expect(seen).toEqual(["thinking", "idle"]);
      expect(daemon.imsg.typing).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  test("without an imsg config, the setting can't be iMessage", async () => {
    const home = tmp("daemon-off");
    const daemon = await startDaemon({ home, port: port(), brain, tickMs: 50, introDelayMs: -1 });
    try {
      const host = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
      const err = await host.updateSettings({ delivery: "imsg" }).catch((e) => e);
      expect(err).toBeInstanceOf(MidnaError);
      expect((err as MidnaError).status).toBe(400);
      expect((await host.status()).imsg).toEqual({ configured: false, online: false });
    } finally {
      await daemon.stop();
    }
  });
});
