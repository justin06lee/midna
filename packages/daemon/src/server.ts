import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { timingSafeEqual } from "node:crypto";
import { arch, hostname, platform } from "node:os";
import { HOUR, MAIN, DAY, dayOf, fmt, fromLocal, trackOf, type Device, type DreamRecord, type Store } from "@midna/core";
import { QUEUE_PREFIX, type NearbySearch, accountEmails, brainModels, checkModel, handleLedgerMcp, handleMcp, LedgerError, ledgerReader, handleVaultMcp, installedBrains, type Assistant, type JobsHandle } from "@midna/agent";
import {
  Account,
  AlarmReport,
  AlarmSet,
  AnswerApproval,
  FocusLiftAsk,
  FocusReport,
  FocusRulesPatch,
  HandsHello,
  HandsResult,
  HandsStateUpdate,
  LocationReport,
  SuggestionMutes,
  DayDate,
  DayOrder,
  DayTaskAdd,
  DayTaskPatch,
  type LocationHistory,
  type LocationTrack,
  MAX_ATTACHMENT_BYTES,
  MAX_EVENT_DATA_BYTES,
  PairRequest,
  PlacePatch,
  PlaceSave,
  PushRegistration,
  SendEvent,
  Deliver,
  SendMessage,
  SettingsPatch,
  SERVICE,
  VaultEntry,
  VaultPatch,
  type BridgeInfo,
  type CalendarBlock,
  type BridgeSetupResult,
  type HandsStreamEvent,
  type Health,
  MAX_PERMISSION_DATA_BYTES,
  PERMISSION_TIMEOUT_MAX_MS,
  PermissionAsk,
  SERVICE_KIND,
  type AlarmsState,
  type FocusRules,
  type Ledger,
  type LocationReceipt,
  type LocationToken,
  type MessageReceipt,
  type PairResponse,
  type StreamEvent,
  type Status,
} from "@midna/protocol";
import { answerIn } from "./approvals.ts";
import type { HandsHub } from "./hands.ts";
import type { ImsgBridge } from "./imsg.ts";
import { answer as permissionAnswer, type PermissionDesk } from "./permissions.ts";
import type { PushSender } from "./push.ts";
import { Vault, VaultError } from "./vault.ts";
import { VERSION } from "./version.ts";

export interface ServerDeps {
  store: Store;
  assistant: Assistant;
  /** The user's ledger's CLI (kog) when it is set up on this host, else null; left out where there is none to look for. */
  ledger?: () => Promise<string | null>;
  /** Per-run secret that opens /mcp — only midna's own brain sessions hold it. */
  mcpToken: string;
  /** Re-read config and restart bridges. */
  reloadBridges: () => void;
  bridges: () => BridgeInfo[];
  /** Connect a bridge by name; throws with a message the user can act on. */
  setupBridge: (name: string, input: Record<string, string>) => Promise<BridgeSetupResult>;
  onSettingsChanged: (changed: SettingsPatch) => void;
  /** The user's computers that offer midna their hands. */
  hands: HandsHub;
  /** Long work midna runs detached from its turns. */
  jobs?: JobsHandle;
  /** midna's working directory, where its tools put files for the brain. */
  workspace: string;
  /** Push notifications to the iPhone app. */
  push?: PushSender;
  /** iMessage delivery, and the /mode command. */
  imsg?: ImsgBridge;
  /** Where programs the user runs ask midna's permission. */
  permissions?: PermissionDesk;
  /** The vault (ghostly's Vaultwarden on this host), or why there is none. */
  vault?: Vault | string;
  /** midna's HTTPS address on the tailnet (`tailscale serve`), which /healthz advertises. */
  https?: () => Promise<string | null>;
  /** Place search around a point (Kakao's Local API), when config.json has its key. */
  nearby?: NearbySearch;
  /** Host self-update & self-improve handle for midna's tools. */
  selfUpdate?: { status(): unknown; binaryPath: string; repoDir: string };
}

type Env = { Variables: { device: Device } };

/** All a service's token opens. */
const SERVICE_ROUTES: Array<[string, RegExp]> = [
  ["POST", /^\/v1\/inbound$/],
  ["POST", /^\/v1\/permissions$/],
  ["GET", /^\/v1\/permissions\/[^/]+$/],
];

/** The kind of a phone's location-only token (POST /v1/location/token). */
export const LOCATION_KIND = "location";
/** All it opens: what the phone does while locked. */
const LOCATION_ROUTES: Array<[string, string]> = [
  ["POST", "/v1/location"],
  ["GET", "/v1/alarms"],
  ["POST", "/v1/alarms/report"],
  ["POST", "/v1/focus/report"],
];

const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const bearer = (c: Context) => c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";

/** A request body, read no further than `max` bytes: null when it is longer (a chunked upload has no length to check first). */
async function readCapped(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!req.body) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

export function createApp(deps: ServerDeps): Hono<Env> {
  const { store, assistant } = deps;
  const app = new Hono<Env>();

  app.onError((err, c) => {
    console.error("[midna] request failed:", err);
    return c.json({ error: err.message }, 500);
  });

  // The desktop app's web view calls from its own origin. Auth is a bearer
  // token, never a cookie, so allowing any origin hands nothing to a page
  // that doesn't already hold a token.
  const crossOrigin = cors({ origin: (o) => o || "*", allowHeaders: ["authorization", "content-type"], allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"], maxAge: 600 });
  app.use("/healthz", crossOrigin);
  app.use("/v1/*", crossOrigin);

  // ── open: liveness and pairing ───────────────────────────────────────
  app.get("/healthz", async (c) => {
    const https = await deps.https?.();
    return c.json<Health>({ ok: true, service: SERVICE, version: VERSION, name: store.settings().name, ...(https ? { https } : {}) });
  });

  app.post("/v1/pair", async (c) => {
    const req = PairRequest.safeParse(await c.req.json().catch(() => null));
    if (!req.success) return c.json({ error: "code, deviceName and kind are required" }, 400);
    const paired = store.devices.pair(req.data.code, req.data.deviceName, req.data.kind, Date.now(), req.data.replaces);
    if (!paired) return c.json({ error: "that pairing code is wrong or expired" }, 403);
    if (paired.replaced) deps.hands.disconnect(paired.replaced);
    console.log(`[midna] paired ${req.data.kind} "${req.data.deviceName}" (${paired.device.id})${paired.replaced ? `, retiring ${paired.replaced}` : ""}`);
    return c.json<PairResponse>({ deviceId: paired.device.id, token: paired.token, name: store.settings().name, daemonKey: deps.hands.publicKey, replaced: paired.replaced });
  });

  // ── the user's ledger (kog), for the brains that take only HTTP MCP servers: behind the same per-run token ──
  app.all("/mcp-kog", async (c) => {
    if (!safeEqual(bearer(c), deps.mcpToken)) return c.json({ error: "unauthorized" }, 401);
    const command = await deps.ledger?.();
    if (!command) return c.json({ error: "there's no ledger here: kog isn't installed and set up on this host" }, 503);
    return handleLedgerMcp(c.req.raw, command);
  });

  // ── midna's own tools, for its brain sessions only ───────────────────
  app.all("/mcp/:episode", async (c) => {
    if (!safeEqual(bearer(c), deps.mcpToken)) return c.json({ error: "unauthorized" }, 401);
    const episodeId = Number(c.req.param("episode"));
    if (!store.log.episodeExists(episodeId)) return c.json({ error: "unknown episode" }, 404);
    const episode = store.db.query("SELECT kind, conversation_id FROM episodes WHERE id = $id").get({ id: episodeId }) as { kind: "chat" | "wakeup"; conversation_id: string | null };
    // The dream's model reads only: its answer comes back as text, applied under core's guards.
    const limit = assistant.toolsFor(episodeId);
    const only = limit ? { only: limit } : {};
    return handleMcp(c.req.raw, { store, episodeId, episodeKind: episode.kind, conversationId: episode.conversation_id ?? MAIN, ...only, hands: deps.hands, ...(deps.jobs ? { jobs: deps.jobs } : {}), ...(deps.push ? { askLocation: () => deps.push!.requestLocation(), syncAlarms: () => deps.push!.syncAlarms(store.alarms.list()), syncFocus: () => deps.push!.syncFocus(store.focus.rules()) } : {}), ...(deps.permissions ? { permissions: deps.permissions } : {}), ...(deps.nearby ? { nearby: deps.nearby } : {}), ...(deps.selfUpdate ? { selfUpdate: deps.selfUpdate } : {}), signal: c.req.raw.signal, workspace: deps.workspace });
  });

  // ── everything else needs a paired device ────────────────────────────
  app.use("/v1/*", async (c, next) => {
    const device = store.devices.authenticate(bearer(c));
    if (!device) return c.json({ error: "unauthorized — pair this device first" }, 401);
    // A phone's location-only token reports where the phone is, reads and reports its alarms and says how its Screen Time day went (all while locked), and opens nothing else.
    if (device.kind === LOCATION_KIND && !LOCATION_ROUTES.some(([method, path]) => c.req.method === method && c.req.path === path)) return c.json({ error: "this token only reports the phone's location, alarms and Screen Time" }, 403);
    // A service sends midna events and asks its permission. It can't speak as the user, answer an approval or change anything.
    if (device.kind === SERVICE_KIND && !SERVICE_ROUTES.some(([method, path]) => c.req.method === method && path.test(c.req.path))) {
      return c.json({ error: "a service's token sends events (POST /v1/inbound) and asks permission (/v1/permissions), nothing else" }, 403);
    }
    c.set("device", device);
    await next();
  });

  // Whether the host keeps a ledger, as last found: asked again behind each status, never waited for
  // (a first `kog status` can take seconds).
  let ledgerHere = false;
  const lookForLedger = () => void deps.ledger?.().then((kog) => (ledgerHere = kog !== null), () => {});
  lookForLedger();

  const status = (): Status => {
    lookForLedger();
    const s = store.settings();
    return {
      version: VERSION,
      name: s.name,
      mode: s.mode,
      model: s.model,
      timezone: s.timezone,
      quietHours: s.quietHours,
      busy: assistant.busy,
      pendingWakeups: store.schedule.pending(1000).filter((w) => w.kind !== "system").length,
      modes: ["autonomous", "ask"],
      outboxSeq: store.outbox.head(),
      host: { name: hostname(), platform: `${platform()} ${arch()}` },
      brain: assistant.brainHealth,
      hands: s.hands,
      spend: store.log.spendByDay(7, s.timezone),
      wakeups: store.log.wakeupsToday(s.timezone),
      fallback: s.fallback,
      activeModel: assistant.activeModel() ?? s.model,
      caps: assistant.caps(),
      account: s.account,
      accountFallback: s.accountFallback,
      ...(assistant.activeBrain()?.account ? { activeAccount: assistant.activeBrain()!.account } : {}),
      accounts: accountEmails(),
      push: { configured: deps.push?.configured ?? false, phones: deps.push?.phones() ?? 0 },
      ledger: ledgerHere,
      delivery: s.delivery,
      imsg: { configured: deps.imsg?.configured ?? false, online: deps.imsg?.online() ?? false },
    };
  };

  app.get("/v1/status", (c) => c.json(status()));

  // ── the dream (docs/memory.md): run it now, or read the last one ─────
  const dreamOf = (d: DreamRecord | null) => ({
    dream: d ? { id: d.id, startedAt: d.started_at, endedAt: d.ended_at, model: d.model, costUsd: d.cost_usd, notable: !!d.notable, report: d.report, error: d.error } : null,
    work: store.friction.work().map((f) => ({ id: f.id, foundAt: f.found_at, what: f.what, cause: f.cause, kind: f.fix_kind, fix: f.fix, recurred: f.recurred })),
  });
  const ownDevice = (c: Context<Env>) => (["desktop", "mobile", "cli", "host"].includes(c.get("device").kind) ? null : c.json({ error: "the dream is run from your own devices or the host" }, 403));
  app.get("/v1/dream", (c) => ownDevice(c) ?? c.json(dreamOf(store.dreams.latest())));
  app.post("/v1/dream", async (c) => {
    const refused = ownDevice(c);
    if (refused) return refused;
    console.log(`[midna] dream asked for by ${c.get("device").name}`);
    return c.json(dreamOf(await assistant.dreamNow()));
  });

  app.patch("/v1/settings", async (c) => {
    const patch = SettingsPatch.safeParse(await c.req.json().catch(() => null));
    if (!patch.success) return c.json({ error: patch.error.message }, 400);
    for (const model of [patch.data.model ?? [], patch.data.fallback ?? []].flat()) {
      const problem = checkModel(model);
      if (problem) return c.json({ error: problem }, 400);
    }
    if (patch.data.timezone) {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: patch.data.timezone });
      } catch {
        return c.json({ error: `unknown timezone "${patch.data.timezone}"` }, 400);
      }
    }
    if (patch.data.delivery === "imsg" && !deps.imsg?.configured) return c.json({ error: "iMessage isn't set up on this midna: config.json needs an imsg section (docs/imsg.md)" }, 400);
    const delivery = store.settings().delivery;
    store.updateSettings(patch.data);
    if (patch.data.delivery && patch.data.delivery !== delivery) deps.imsg?.confirm(patch.data.delivery);
    console.log(`[midna] settings changed by ${c.get("device").name}: ${JSON.stringify(patch.data)}`);
    deps.onSettingsChanged(patch.data);
    return c.json(status());
  });

  app.post("/v1/pairing-codes", (c) => c.json(store.devices.pairingCode()));

  app.get("/v1/devices", (c) => c.json(store.devices.list()));
  app.delete("/v1/devices/:id", (c) => {
    store.devices.revoke(c.req.param("id"));
    deps.hands.disconnect(c.req.param("id"));
    return c.json({ ok: true });
  });
  app.get("/v1/devices/:id/commands", (c) => c.json(store.hands.commands(c.req.param("id"), Math.min(500, Number(c.req.query("limit") ?? 200) || 200))));

  app.get("/v1/brains", (c) => c.json(installedBrains()));
  // What a model picker lists: the harness is asked itself (no tokens), so this can take a few seconds the first time.
  app.get("/v1/brains/:id/models", async (c) => {
    const account = Account.safeParse(c.req.query("account"));
    try {
      return c.json(await brainModels(c.req.param("id"), account.success ? account.data : store.settings().account));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });
  app.post("/v1/brains/check", async (c) => c.json(await assistant.checkBrain()));

  app.get("/v1/history", (c) =>
    c.json(
      store.log.history(c.req.query("conversation") ?? MAIN, {
        before: Number(c.req.query("before") ?? 0) || undefined,
        limit: Math.min(200, Number(c.req.query("limit") ?? 50) || 50),
      }),
    ),
  );

  app.get("/v1/bridges", (c) => c.json(deps.bridges()));

  app.post("/v1/bridges/:name/setup", async (c) => {
    const input = (await c.req.json().catch(() => ({}))) as Record<string, string>;
    try {
      const result = await deps.setupBridge(c.req.param("name"), input);
      console.log(`[midna] bridge ${c.req.param("name")} set up by ${c.get("device").name}`);
      return c.json(result);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post("/v1/bridges/reload", (c) => {
    deps.reloadBridges();
    return c.json({ ok: true });
  });

  app.post("/v1/messages", async (c) => {
    const msg = SendMessage.safeParse(await c.req.json().catch(() => null));
    if (!msg.success) return c.json({ error: msg.error.message }, 400);
    // "/mode imsg", "/mode app": how midna reaches the user, switched from any client.
    const switched = msg.data.attachments?.length ? null : deps.imsg?.command(msg.data.text, msg.data.client);
    if (switched) return c.json<MessageReceipt>(switched, 202);
    // A reply to an approval's question that answers it ("Allow", a tapped button) is that answer, not a message for midna.
    if (msg.data.replyTo !== undefined && store.hands.approvalAsked(msg.data.replyTo) && !msg.data.attachments?.length) {
      const refused = fromHost(c);
      const r = refused ? null : deps.hands.approvals.reply({ replyTo: msg.data.replyTo, text: msg.data.text, client: msg.data.client }, { name: c.get("device").name });
      if (refused && answerIn(msg.data.text)) return refused;
      if (r === "over") return c.json({ error: "that approval is already over: answered, timed out or dropped" }, 409);
      if (r) return c.json({ conversationId: MAIN, approval: r }, 202);
    }
    if (!msg.data.text.replace(QUEUE_PREFIX, "").trim() && !msg.data.attachments?.length) return c.json({ error: "a message needs text or an attachment" }, 400);
    const unknown = msg.data.attachments?.find((id) => !store.attachments.get(id));
    if (unknown) return c.json({ error: `no attachment ${unknown} — upload it first` }, 400);
    const receipt = assistant.receive({
      text: msg.data.text,
      client: msg.data.client,
      ...(msg.data.conversationId ? { conversationId: msg.data.conversationId } : {}),
      ...(msg.data.replyTo ? { replyTo: msg.data.replyTo } : {}),
      ...(msg.data.attachments?.length ? { attachments: msg.data.attachments } : {}),
      ...(msg.data.inReplyTo ? { inReplyTo: msg.data.inReplyTo } : {}),
    });
    return c.json<MessageReceipt>(receipt, 202);
  });

  // ── inbound events: what other programs tell midna, heard in the background ──
  app.post("/v1/inbound", async (c) => {
    const e = SendEvent.safeParse(await c.req.json().catch(() => null));
    if (!e.success) return c.json({ error: e.error.message }, 400);
    if (e.data.data !== undefined && new TextEncoder().encode(JSON.stringify(e.data.data)).byteLength > MAX_EVENT_DATA_BYTES) {
      return c.json({ error: `an event's data can be at most ${MAX_EVENT_DATA_BYTES / 1024} KB of JSON` }, 413);
    }
    return c.json(assistant.hear(e.data), 202);
  });

  // ── permission: a program the user runs asks, midna (or the user) decides, the asker waits ──
  const waitFor = (c: Context<Env>) => Math.min(PERMISSION_TIMEOUT_MAX_MS, Math.max(0, Number(c.req.query("wait") ?? 0) || 0));

  app.post("/v1/permissions", async (c) => {
    if (!deps.permissions) return c.json({ error: "this midna takes no asks" }, 404);
    const ask = PermissionAsk.safeParse(await c.req.json().catch(() => null));
    if (!ask.success) return c.json({ error: ask.error.issues[0]?.message ?? "an ask needs kind, summary and scope" }, 400);
    if (ask.data.data !== undefined && new TextEncoder().encode(JSON.stringify(ask.data.data)).byteLength > MAX_PERMISSION_DATA_BYTES) {
      return c.json({ error: `an ask's data can be at most ${MAX_PERMISSION_DATA_BYTES / 1024} KB of JSON` }, 413);
    }
    const kept = deps.permissions.ask(c.get("device"), ask.data);
    const settled = (await deps.permissions.wait(kept.id, waitFor(c))) ?? kept;
    return c.json(permissionAnswer(settled), settled.status === "pending" ? 202 : 200);
  });

  app.get("/v1/permissions/:id", async (c) => {
    const d = c.get("device");
    const p = deps.permissions?.get(c.req.param("id"));
    // An ask is its asker's, and the user's own devices'; to anyone else it doesn't exist.
    if (!p || (p.deviceId !== d.id && !["desktop", "mobile", "cli", "host"].includes(d.kind))) return c.json({ error: "no such ask" }, 404);
    return c.json(permissionAnswer((await deps.permissions!.wait(p.id, waitFor(c))) ?? p));
  });

  // ── deliveries: what Hermes said on its own, into the conversation and the outbox ──
  app.post("/v1/deliver", async (c) => {
    const kind = c.get("device").kind;
    if (kind !== "bridge" && kind !== "host") return c.json({ error: "only a bridge (Hermes) delivers into midna's outbox" }, 403);
    const d = Deliver.safeParse(await c.req.json().catch(() => null));
    if (!d.success) return c.json({ error: d.error.message }, 400);
    // The chat brain hasn't heard it: the next turn is told, so a reply to it makes sense.
    const item = store.say({ kind: "notification", conversationId: MAIN, text: d.data.text, priority: d.data.priority }, { client: d.data.source, seenByBrain: false, quiet: false });
    console.log(`[midna] delivered from ${d.data.source} (${c.get("device").name}): ${d.data.text.slice(0, 80).replace(/\s+/g, " ")}`);
    return c.json({ id: item.id }, 202);
  });

  // ── the vault: ghostly's logins, for the user's own devices; Hermes looks them up through its MCP ──
  const vault = deps.vault instanceof Vault ? deps.vault : null;
  const noVault = typeof deps.vault === "string" ? deps.vault : "there's no vault here";
  /** Bridges (Hermes) and midna's host never open the vault through the API. */
  const vaultDevice = (c: Context<Env>) => (["desktop", "mobile", "cli"].includes(c.get("device").kind) ? null : c.json({ error: "the vault opens on your own devices only" }, 403));
  const vaultFailed = (c: Context<Env>, err: unknown) =>
    err instanceof VaultError ? c.json({ error: err.message }, err.status) : c.json({ error: (err as Error).message }, 500);
  const withVault = async (c: Context<Env>, work: (v: Vault) => Promise<Response>) => {
    const refused = vaultDevice(c);
    if (refused) return refused;
    if (!vault) return c.json({ error: noVault }, 503);
    try {
      return await work(vault);
    } catch (err) {
      return vaultFailed(c, err);
    }
  };

  app.all("/v1/vault/mcp", async (c) => {
    const d = c.get("device");
    if (d.kind !== "bridge" || d.name !== "Hermes") return c.json({ error: "the vault's tools are for Hermes" }, 403);
    return handleVaultMcp(c.req.raw, vault ? { find: (t) => vault.find(t), password: (id) => vault.password(id, { forAnotherProgram: true }) } : null, noVault, (line) => console.log(`[midna] vault: Hermes ${line}`));
  });

  app.get("/v1/vault", (c) => withVault(c, async (v) => c.json(await v.list(c.req.query("q") || undefined))));

  app.post("/v1/vault", (c) =>
    withVault(c, async (v) => {
      const e = VaultEntry.safeParse(await c.req.json().catch(() => null));
      if (!e.success) return c.json({ error: "a title and a password are needed" }, 400);
      const item = await v.add(e.data);
      console.log(`[midna] vault: ${c.get("device").name} added "${item.title}"`);
      return c.json(item, 201);
    }),
  );

  app.patch("/v1/vault/:id", (c) =>
    withVault(c, async (v) => {
      const p = VaultPatch.safeParse(await c.req.json().catch(() => null));
      if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? "nothing to change" }, 400);
      const item = await v.edit(c.req.param("id"), p.data);
      console.log(`[midna] vault: ${c.get("device").name} changed "${item.title}"${p.data.password ? " and its password" : ""}`);
      return c.json(item);
    }),
  );

  app.delete("/v1/vault/:id", (c) =>
    withVault(c, async (v) => {
      await v.remove(c.req.param("id"));
      console.log(`[midna] vault: ${c.get("device").name} moved ${c.req.param("id")} to the trash`);
      return c.json({ ok: true as const });
    }),
  );

  app.post("/v1/vault/:id/password", (c) =>
    withVault(c, async (v) => {
      const { item, password } = await v.password(c.req.param("id"));
      console.log(`[midna] vault: ${c.get("device").name} was shown the password of "${item.title}"`);
      c.header("cache-control", "no-store");
      return c.json({ password });
    }),
  );

  // ── attachments: the bytes behind images and files in the conversation ──
  // Any type, up to MAX_ATTACHMENT_BYTES; ?name= is required, ?caption= and ?as=file optional.
  app.post("/v1/attachments", async (c) => {
    const tooBig = () => c.json({ error: `the most midna keeps is ${MAX_ATTACHMENT_BYTES / 1048576} MB` }, 413);
    if (Number(c.req.header("content-length") ?? 0) > MAX_ATTACHMENT_BYTES) return tooBig();
    const data = await readCapped(c.req.raw, MAX_ATTACHMENT_BYTES);
    if (!data) return tooBig();
    const as = c.req.query("as") as "image" | "file" | undefined;
    if (as !== undefined && as !== "image" && as !== "file") return c.json({ error: 'as is "image" or "file"' }, 400);
    try {
      const file = { data, name: c.req.query("name") ?? "", mime: c.req.header("content-type") ?? null, source: `upload from ${c.get("device").name}` };
      return c.json(store.attachments.add({ ...file, caption: c.req.query("caption") ?? null, ...(as ? { as } : {}) }), 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.delete("/v1/attachments/:id", (c) => {
    const r = store.attachments.remove(c.req.param("id"));
    if (r === "missing") return c.json({ error: "no such attachment" }, 404);
    if (r === "sent") return c.json({ error: "that attachment was sent with a message; it stays with it" }, 409);
    return c.json({ ok: true });
  });

  app.get("/v1/attachments/:id", (c) => {
    const file = store.attachments.read(c.req.param("id"));
    if (!file) return c.json({ error: "no such attachment" }, 404);
    const { attachment: a, data } = file;
    return c.body(data as Uint8Array<ArrayBuffer>, 200, {
      "content-type": a.mime,
      "content-length": String(data.byteLength),
      // An attachment never changes; the name is for a save dialog, and nothing in it runs.
      "cache-control": "private, max-age=31536000, immutable",
      "content-disposition": `${a.kind === "image" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  });

  // ── device hands: the desktop app on the user's computers, as midna's hands ──
  // Only the app offers them; commands go out solely from midna's tools, never from a /v1 route.
  // midna's own host token is on the machine midna runs on, where its brain could reach it: a yes comes from a person's device.
  const fromHost = (c: Context<Env>) =>
    c.get("device").kind === "host" ? c.json({ error: "approvals are answered from the user's own devices, not from midna's host" }, 403) : null;
  const handsDevice = (c: Context<Env>) => (c.get("device").kind === "desktop" ? null : c.json({ error: "only the midna desktop app offers its hands" }, 403));

  app.post("/v1/hands/hello", async (c) => {
    const refused = handsDevice(c);
    if (refused) return refused;
    const hello = HandsHello.safeParse(await c.req.json().catch(() => null));
    if (!hello.success) return c.json({ error: hello.error.message }, 400);
    const welcome = deps.hands.hello(c.get("device").id, hello.data);
    if ("error" in welcome) return c.json(welcome, 400);
    const { os, app: a } = hello.data;
    console.log(`[midna] hands: ${c.get("device").name} said hello (${os.family} ${os.version}, app ${a.version})`);
    return c.json(welcome);
  });

  app.get("/v1/hands/stream", (c) => {
    const refused = handsDevice(c);
    if (refused) return refused;
    const queue: HandsStreamEvent[] = [];
    let wake: (() => void) | null = null;
    let closing = false;
    const detach = deps.hands.attach(c.get("device").id, c.req.query("session") ?? "", {
      send: (e) => {
        queue.push(e);
        wake?.();
      },
      close: () => {
        closing = true;
        wake?.();
      },
    });
    if (!detach) return c.json({ error: "that session is over — say hello again" }, 409);
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => wake?.());
      try {
        // Headers go out with the first bytes: say something at once, so the device knows it's connected.
        await stream.write(": connected\n\n");
        while (!stream.aborted) {
          const e = queue.shift();
          if (e) {
            await stream.writeSSE({ data: JSON.stringify(e) });
            continue;
          }
          if (closing) break;
          await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(25_000)]);
          wake = null;
          if (!queue.length && !closing && !stream.aborted) await stream.write(": keepalive\n\n");
        }
      } finally {
        detach();
      }
    });
  });

  app.post("/v1/hands/state", async (c) => {
    const refused = handsDevice(c);
    if (refused) return refused;
    const update = HandsStateUpdate.safeParse(await c.req.json().catch(() => null));
    if (!update.success) return c.json({ error: update.error.message }, 400);
    if (!deps.hands.state(c.get("device").id, update.data)) return c.json({ error: "that session is over — say hello again" }, 409);
    return c.json({ ok: true });
  });

  app.post("/v1/hands/results/:id", async (c) => {
    const refused = handsDevice(c);
    if (refused) return refused;
    const result = HandsResult.safeParse(await c.req.json().catch(() => null));
    if (!result.success) return c.json({ error: result.error.message }, 400);
    if (result.data.id !== c.req.param("id")) return c.json({ error: "the result's id isn't the one in its path" }, 400);
    const r = deps.hands.result(c.get("device").id, result.data);
    if (r === "unknown") return c.json({ error: "no such command" }, 404);
    if (r === "other") return c.json({ error: "that command was sent to another device" }, 403);
    if (r === "done") return c.json({ error: "that command is already over: answered, timed out or cancelled" }, 409);
    return c.json({ ok: true });
  });

  app.get("/v1/hands/devices", (c) => c.json(deps.hands.devices()));

  // ── approvals: what waits for the user's yes; the first answer wins ──
  app.get("/v1/approvals", (c) => c.json(deps.hands.approvals.pending()));

  app.post("/v1/approvals/:id", async (c) => {
    const refused = fromHost(c);
    if (refused) return refused;
    const body = AnswerApproval.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.message }, 400);
    const r = deps.hands.approvals.answer(c.req.param("id"), body.data.answer, { name: c.get("device").name, via: body.data.client });
    if (r === "unknown") return c.json({ error: "no such approval" }, 404);
    if (r === "over") return c.json({ error: "that approval is already over: answered, timed out or dropped", approval: store.hands.approval(c.req.param("id")) }, 409);
    return c.json(r);
  });

  app.get("/v1/outbox", (c) => c.json(store.outbox.since(Number(c.req.query("since") ?? 0))));

  /** A phone's Apple push token, kept with the pairing that sent it. */
  app.post("/v1/push", async (c) => {
    if (c.get("device").kind === "host") return c.json({ error: "push notifications go to the user's phone, not to midna's host" }, 403);
    const reg = PushRegistration.safeParse(await c.req.json().catch(() => null));
    if (!reg.success) return c.json({ error: reg.error.message }, 400);
    // The same token again changes nothing and says nothing: a phone in a loop once logged it thousands of times a minute.
    if (store.push.register(c.get("device").id, reg.data)) console.log(`[midna] push: ${c.get("device").name} registered for notifications (${reg.data.environment})`);
    return c.json({ ok: true });
  });
  app.delete("/v1/push/:token", (c) => {
    if (!store.push.unregister(c.req.param("token"), c.get("device").id)) return c.json({ error: "this device has no such push token" }, 404);
    return c.json({ ok: true });
  });

  // ── where the user is: the phone's fixes, kept forever, and the places it watches ──
  /** The user's own devices see it; bridges (Hermes) don't. */
  const locationViewer = (c: Context<Env>) =>
    ["desktop", "mobile", "cli", "host"].includes(c.get("device").kind) ? null : c.json({ error: "where you are is shown on your own devices only" }, 403);

  app.post("/v1/location", async (c) => {
    const d = c.get("device");
    if (d.kind !== "mobile" && d.kind !== LOCATION_KIND) return c.json({ error: "only the phone reports where you are" }, 403);
    const report = LocationReport.safeParse(await c.req.json().catch(() => null));
    if (!report.success) return c.json({ error: report.error.issues[0]?.message ?? "fixes are needed" }, 400);
    // Kept under the phone's own pairing, whichever of its tokens sent them, so a retry with the other is still the same fix.
    const kept = store.location.report(store.devices.owner(d.id), report.data.fixes);
    // The watched places at their geofence size, which is what every version of the phone watches.
    return c.json({ kept, places: store.location.fenced() } satisfies LocationReceipt);
  });

  app.get("/v1/location", (c) => locationViewer(c) ?? c.json(store.location.state()));

  /** The fixes in a span (default: the last 24 hours), for the map's trail. */
  app.get("/v1/location/history", (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const to = Number(c.req.query("to")) || Date.now();
    const from = Number(c.req.query("from")) || to - DAY;
    if (from > to) return c.json({ error: "from is after to" }, 400);
    const limit = Math.min(5000, Math.max(1, Number(c.req.query("limit")) || 2000));
    return c.json({ from, to, total: store.location.count(from, to), points: store.location.history(from, to, limit) } satisfies LocationHistory);
  });

  /** The same span cleaned for drawing (core/track.ts): what the map's trail shows. The raw fixes are untouched. */
  app.get("/v1/location/track", (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const to = Number(c.req.query("to")) || Date.now();
    const from = Number(c.req.query("from")) || to - DAY;
    if (from > to) return c.json({ error: "from is after to" }, 400);
    return c.json(trackOf(store.location.history(from, to, 20_000), store.location.allPlaces(), { from, to }) satisfies LocationTrack);
  });

  // ── the day's task list (docs/tasks.md): ticked from chat, the Today tab or by midna ──
  const today = () => dayOf(Date.now(), store.settings().timezone);
  const tasksChanged = (date: string | null) => date && store.bus.emit({ type: "tasks", date });
  app.get("/v1/tasks/day", (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const date = DayDate.safeParse(c.req.query("date") ?? today());
    if (!date.success) return c.json({ error: "date: YYYY-MM-DD" }, 400);
    return c.json(store.planning.dayList(date.data));
  });
  app.post("/v1/tasks/day", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const a = DayTaskAdd.safeParse(await c.req.json().catch(() => null));
    if (!a.success) return c.json({ error: a.error.issues[0]?.message ?? "a title is needed" }, 400);
    const day = a.data.date ?? today();
    const made = store.planning.saveTask({ title: a.data.title, notes: a.data.notes, owner: "user", due_at: endOfDay(day) });
    store.planning.putOnDay(made.id, day);
    tasksChanged(day);
    return c.json(store.planning.dayList(day).tasks.find((t) => t.id === made.id)!, 201);
  });
  app.patch("/v1/tasks/:id", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const id = Number(c.req.param("id"));
    const was = store.planning.task(id);
    if (!was) return c.json({ error: "no such task" }, 404);
    const p = DayTaskPatch.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? "nothing to change" }, 400);
    const status = p.data.done === undefined ? undefined : p.data.done ? "done" : "todo";
    const t = store.planning.saveTask({ title: p.data.title, notes: p.data.notes, status }, id);
    if (status) console.log(`[midna] tasks: ${c.get("device").name} ${status === "done" ? "ticked" : "unticked"} #${id}`);
    tasksChanged(t.day);
    return c.json(t.day ? store.planning.dayList(t.day).tasks.find((x) => x.id === id) ?? null : { id, title: t.title, notes: t.notes, done: t.status === "done", position: 0, owner: t.owner, done_at: t.done_at });
  });
  app.delete("/v1/tasks/:id", (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const id = Number(c.req.param("id"));
    const was = store.planning.task(id);
    if (!was) return c.json({ error: "no such task" }, 404);
    store.planning.saveTask({ status: "dropped" }, id);
    tasksChanged(was.day);
    return c.json({ ok: true as const });
  });
  app.put("/v1/tasks/day/:date/order", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const date = DayDate.safeParse(c.req.param("date"));
    const o = DayOrder.safeParse(await c.req.json().catch(() => null));
    if (!date.success || !o.success) return c.json({ error: "a day (YYYY-MM-DD) and ids in order" }, 400);
    store.planning.orderDay(date.data, o.data.ids);
    tasksChanged(date.data);
    return c.json(store.planning.dayList(date.data));
  });
  /** The last minute of a day, in midna's timezone: when a task on that day's list is due. */
  const endOfDay = (day: string) => {
    const [y, m, d] = day.split("-").map(Number) as [number, number, number];
    return fromLocal(y, m, d, 23, 59, store.settings().timezone);
  };

  // ── suggestions midna makes from where the user is: each kind can be muted ──
  app.get("/v1/suggestions", (c) => locationViewer(c) ?? c.json(store.suggestions.view()));
  app.put("/v1/suggestions", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const m = SuggestionMutes.safeParse(await c.req.json().catch(() => null));
    if (!m.success) return c.json({ error: m.error.issues[0]?.message ?? "muted: a list of kinds" }, 400);
    const muted = store.suggestions.setMuted(m.data.muted);
    console.log(`[midna] suggestions: ${c.get("device").name} muted ${muted.length ? muted.join(", ") : "none"}`);
    return c.json(store.suggestions.view());
  });

  // ── Screen Time: midna holds the rules, the phone carries them out and says how the day went ──
  /** New rules go to the phones at once, in a silent push; a phone also fetches them when it opens. */
  const sendFocus = (rules: FocusRules) => void deps.push?.syncFocus(rules).catch((err: Error) => console.error(`[midna] push: screen time rules: ${err.message}`));

  app.get("/v1/focus", (c) => locationViewer(c) ?? c.json(store.focus.state(Math.min(60, Number(c.req.query("days") ?? 7) || 7))));

  app.patch("/v1/focus/rules", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const p = FocusRulesPatch.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? "rules are needed" }, 400);
    const before = store.focus.rules();
    if (p.data.held === false && before.held) return c.json({ error: "letting go of a hold is a lift: POST /v1/focus/lift with a reason" }, 409);
    const rules = store.focus.setRules(p.data);
    console.log(`[midna] focus: ${c.get("device").name} changed the rules (${Object.keys(p.data).join(", ")})`);
    sendFocus(rules);
    return c.json(rules);
  });

  app.post("/v1/focus/lift", async (c) => {
    if (c.get("device").kind !== "mobile") return c.json({ error: "the shield is lifted on the phone, or by midna when asked with a reason" }, 403);
    const a = FocusLiftAsk.safeParse(await c.req.json().catch(() => null));
    if (!a.success) return c.json({ error: a.error.issues[0]?.message ?? "a lift needs minutes and a reason" }, 400);
    const rules = store.focus.lift(a.data, "phone");
    console.log(`[midna] focus: lifted on ${c.get("device").name} for ${a.data.minutes} min: ${a.data.reason}`);
    sendFocus(rules);
    return c.json(rules);
  });

  app.post("/v1/focus/report", async (c) => {
    const d = c.get("device");
    if (d.kind !== "mobile" && d.kind !== LOCATION_KIND) return c.json({ error: "only the phone reports its Screen Time" }, 403);
    const r = FocusReport.safeParse(await c.req.json().catch(() => null));
    if (!r.success) return c.json({ error: r.error.issues[0]?.message ?? "a report is needed" }, 400);
    store.focus.report(r.data);
    return c.json({ ok: true as const });
  });

  // ── alarms: midna holds the list, the phone gives it to iOS and says what iOS holds ──
  /** A changed list goes to the phones at once, in a silent push; a phone also fetches it when it opens. */
  const sendAlarms = () => void deps.push?.syncAlarms(store.alarms.list()).catch((err: Error) => console.error(`[midna] push: alarms: ${err.message}`));
  const alarmViewer = (c: Context<Env>) => (c.get("device").kind === LOCATION_KIND ? null : locationViewer(c));

  app.get("/v1/alarms", (c) => alarmViewer(c) ?? c.json({ alarms: store.alarms.list(), asOf: Date.now(), phones: store.alarms.phones() } satisfies AlarmsState));

  app.post("/v1/alarms", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const a = AlarmSet.safeParse(await c.req.json().catch(() => null));
    if (!a.success) return c.json({ error: a.error.issues[0]?.message ?? "an alarm needs a label and a time" }, 400);
    try {
      const { id, label, at, time, days } = a.data;
      const set = store.alarms.set({ label, ...(id ? { id } : {}), ...(at !== undefined ? { at } : {}), ...(time !== undefined ? { time } : {}), ...(days ? { days } : {}) });
      console.log(`[midna] alarms: ${c.get("device").name} set "${set.label}"`);
      sendAlarms();
      return c.json(set);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.delete("/v1/alarms/:id", (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const was = store.alarms.cancel(c.req.param("id"));
    if (!was) return c.json({ error: "no such alarm" }, 404);
    console.log(`[midna] alarms: ${c.get("device").name} cancelled "${was.label}"`);
    sendAlarms();
    return c.json({ ok: true as const });
  });

  app.post("/v1/alarms/report", async (c) => {
    const d = c.get("device");
    if (d.kind !== "mobile" && d.kind !== LOCATION_KIND) return c.json({ error: "only the phone reports its alarms" }, 403);
    const r = AlarmReport.safeParse(await c.req.json().catch(() => null));
    if (!r.success) return c.json({ error: r.error.issues[0]?.message ?? "a report is needed" }, 400);
    store.alarms.report(store.devices.owner(d.id), r.data);
    return c.json({ ok: true as const });
  });

  app.post("/v1/location/token", (c) => {
    const d = c.get("device");
    if (d.kind !== "mobile") return c.json({ error: "a location token is for the phone" }, 403);
    const made = store.devices.child(d.id, `${d.name} · location`, LOCATION_KIND);
    console.log(`[midna] location: ${d.name} has a location-only token (${made.device.id})`);
    return c.json({ deviceId: made.device.id, token: made.token } satisfies LocationToken);
  });

  // Every place, bookmarks too, with ?all=1 (the map); without it, the watched ones at their geofence size, as apps before the map expect.
  app.get("/v1/places", (c) => locationViewer(c) ?? c.json(c.req.query("all") ? store.location.allPlaces() : store.location.fenced()));

  app.post("/v1/places", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const p = PlaceSave.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? "a name and where it is are needed" }, 400);
    try {
      const had = store.location.named(p.data.name);
      const place = store.location.savePlace(p.data);
      console.log(`[midna] location: ${c.get("device").name} ${had ? "moved" : "saved"} the place "${place.name}"`);
      return c.json(place, had ? 200 : 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.patch("/v1/places/:id", async (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const id = Number(c.req.param("id"));
    if (!store.location.place(id)) return c.json({ error: "no such place" }, 404);
    const p = PlacePatch.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? "nothing to change" }, 400);
    try {
      const place = store.location.savePlace(p.data, id);
      console.log(`[midna] location: ${c.get("device").name} changed the place "${place.name}"`);
      return c.json(place);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.delete("/v1/places/:id", (c) => {
    const refused = locationViewer(c);
    if (refused) return refused;
    const place = store.location.place(Number(c.req.param("id")));
    if (!place || !store.location.deletePlace(place.id)) return c.json({ error: "no such place" }, 404);
    console.log(`[midna] location: ${c.get("device").name} deleted the place "${place.name}"`);
    return c.json({ ok: true as const });
  });

  /** A read-only snapshot for dashboards: objectives, today, what's open. */
  app.get("/v1/overview", (c) => {
    const now = Date.now();
    const tz = store.settings().timezone;
    const p = store.planning;
    return c.json({
      now: fmt(now, tz),
      goals: p.goals(),
      tasks: p.tasks(),
      commitments: p.commitments(),
      events: p.events(now - 2 * HOUR, now + 7 * DAY),
      wakeups: store.schedule.pending(100).filter((w) => w.kind !== "system"),
      memory: store.memory.count(),
      spendLast7DaysUsd: store.log.spend(now - 7 * DAY),
    });
  });

  /** Calendar blocks overlapping [from, to): what the phone's timetable shows. The overview starts two hours back; a day starts at midnight. */
  app.get("/v1/calendar", (c) => {
    const from = Number(c.req.query("from"));
    const to = Number(c.req.query("to"));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return c.json({ error: "from and to are epoch ms, from before to" }, 400);
    if (to - from > 31 * DAY) return c.json({ error: "at most 31 days at a time" }, 400);
    return c.json<CalendarBlock[]>(
      store.planning.events(from, to).map((e) => ({
        id: e.id, title: e.title, starts_at: e.starts_at, ends_at: e.ends_at, all_day: e.all_day, location: e.location, notes: e.notes,
        source: e.source, status: e.status === "tentative" ? "tentative" : "confirmed", updated_at: e.updated_at,
      })),
    );
  });

  // ── the user's money: what King of Greed holds, for the apps' Money view. Reading only: an entry is made by
  // telling midna, whose brain has kog's own tools. For the user's own devices, like the vault. ──
  const readLedger = ledgerReader();
  app.get("/v1/ledger", async (c) => {
    if (!["desktop", "mobile", "cli"].includes(c.get("device").kind)) return c.json({ error: "the ledger opens on your own devices only" }, 403);
    const kog = await deps.ledger?.();
    if (!kog) return c.json({ error: "there's no ledger here: King of Greed (kog) isn't set up on midna's host" }, 503);
    try {
      return c.json<Ledger>(await readLedger(kog, c.req.query("fresh") === "1"));
    } catch (err) {
      return c.json({ error: `the ledger didn't answer: ${err instanceof LedgerError ? err.message : (err as Error).message}` }, 502);
    }
  });

  app.get("/v1/events", (c) => {
    const since = Number(c.req.query("since") ?? 0);
    return streamSSE(c, async (stream) => {
      // Subscribe before replaying so nothing released in between is lost.
      const queue: StreamEvent[] = [];
      let wake: (() => void) | null = null;
      const off = store.bus.on((e) => {
        queue.push(e);
        wake?.();
      });
      stream.onAbort(() => {
        off();
        wake?.();
      });
      let last = since;
      try {
        for (const item of store.outbox.since(since)) {
          await stream.writeSSE({ id: String(item.seq), data: JSON.stringify({ type: "outbox", item } satisfies StreamEvent) });
          last = item.seq;
        }
        while (!stream.aborted) {
          const e = queue.shift();
          if (!e) {
            await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(25_000)]);
            wake = null;
            if (!queue.length && !stream.aborted) await stream.write(": keepalive\n\n");
            continue;
          }
          if (e.type === "outbox") {
            if (e.item.seq <= last) continue;
            last = e.item.seq;
            await stream.writeSSE({ id: String(e.item.seq), data: JSON.stringify(e) });
          } else {
            await stream.writeSSE({ data: JSON.stringify(e) });
          }
        }
      } finally {
        off();
      }
    });
  });

  return app;
}
