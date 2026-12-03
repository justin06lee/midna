import { DEFAULT_PORT, serveCommand, webViewBlocks, type Approval, type ApprovalAnswer, type Connection, type DiscoveredDevice, type HttpsFound, type InstallEvent } from "@midna/protocol";

/**
 * Everything the window asks of the computer it runs on. In the app that is
 * Rust (which runs the bundled `midna`); in a plain browser — the preview
 * used while working on the interface — it is the dev server running the CLI
 * from source, and localStorage.
 */

export const inApp = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** The app on macOS draws into its title bar, around the traffic lights; elsewhere the system's title bar sits above the page. */
export const macTitleBar = inApp && /Mac/.test(navigator.userAgent);

interface RunResult { code: number; stderr: string }

/** Run `midna <args>`, calling `onLine` for each line it prints. */
async function runMidna(args: string[], onLine: (line: string) => void): Promise<RunResult> {
  if (inApp) {
    const { invoke, Channel } = await import("@tauri-apps/api/core");
    const channel = new Channel<string>();
    channel.onmessage = onLine;
    return invoke<RunResult>("midna", { args, onLine: channel });
  }
  const res = await fetch("/dev/midna", { method: "POST", body: JSON.stringify(args) });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.startsWith("\u0000")) return JSON.parse(line.slice(1)) as RunResult;
      if (line) onLine(line);
    }
  }
  const tail = buf.lastIndexOf("\u0000");
  return tail >= 0 ? (JSON.parse(buf.slice(tail + 1)) as RunResult) : { code: 0, stderr: "" };
}

/** Machines midna could live on: this one, makima peers, Tailscale peers. */
export async function discoverDevices(): Promise<DiscoveredDevice[]> {
  let out = "";
  const r = await runMidna(["devices", "--json"], (l) => (out += l));
  if (r.code !== 0) throw new Error(r.stderr.trim() || "couldn't look for machines");
  return JSON.parse(out) as DiscoveredDevice[];
}

export interface InstallChoices { model: string; timezone: string; mode: "autonomous" | "ask"; deviceName: string }

/** Make `device` midna's home and pair this computer with it, reporting every step. */
export async function installOn(device: DiscoveredDevice, choices: InstallChoices, onEvent: (e: InstallEvent) => void): Promise<void> {
  const args = ["host", "install", device.id, "--json", "--model", choices.model, "--timezone", choices.timezone, "--mode", choices.mode, ...(choices.deviceName ? ["--device-name", choices.deviceName] : [])];
  const r = await runMidna(args, (line) => {
    try {
      onEvent(JSON.parse(line) as InstallEvent);
    } catch {
      /* not an event */
    }
  });
  if (r.code !== 0 && r.code !== 1) onEvent({ type: "failed", id: "reach", message: r.stderr.trim() || `midna exited with ${r.code}` });
}

// ── the connection: which midna, and this app's token for it ─────────────
const KEY = "midna.connection";

export async function loadConnection(): Promise<Connection | null> {
  if (inApp) return (await (await import("@tauri-apps/api/core")).invoke<Connection | null>("connection_load")) ?? null;
  // The preview can be handed a connection in its address (`bun run preview` prints such a link).
  const handed = new URLSearchParams(location.search).get("connect");
  if (handed) localStorage.setItem(KEY, atob(handed));
  const s = localStorage.getItem(KEY);
  return s ? (JSON.parse(s) as Connection) : null;
}

export async function saveConnection(c: Connection): Promise<void> {
  if (inApp) return (await import("@tauri-apps/api/core")).invoke("connection_save", { value: c });
  localStorage.setItem(KEY, JSON.stringify(c));
}

export async function clearConnection(): Promise<void> {
  if (inApp) return (await import("@tauri-apps/api/core")).invoke("connection_clear");
  localStorage.removeItem(KEY);
}

// ── HTTPS on the tailnet: this window can't load plain http there ────────

/** midna's HTTPS address for a connection, as the bundled `midna` finds it (it can still ask the plain-http address, which this window can't). */
export async function findHttps(c: Connection): Promise<HttpsFound> {
  let out = "";
  const r = await runMidna(["host", "https", c.url, ...(c.ssh ? ["--ssh", c.ssh] : []), "--json"], (l) => (out += l)).catch((err: Error): RunResult => ({ code: -1, stderr: err.message }));
  if (r.code === 0) {
    try {
      return JSON.parse(out) as HttpsFound;
    } catch {
      /* fall through */
    }
  }
  const port = Number(new URL(c.url).port) || DEFAULT_PORT;
  return { url: null, message: r.stderr.trim() || `couldn't look for midna's HTTPS address on ${c.host}`, command: serveCommand(port) };
}

export type Secured = { connection: Connection } | { blocked: Extract<HttpsFound, { url: null }>; connection: Connection };

/**
 * A connection this window can load. One saved with plain http to a tailnet
 * address (set up by an app of 0.13.2 or older, or by hand) moves to midna's HTTPS
 * address there and is saved so; with none to be found it is reported
 * blocked, never used as it is (chat would say "Can't reach midna" forever).
 */
export async function secured(c: Connection, find = findHttps, save = saveConnection): Promise<Secured> {
  if (!webViewBlocks(c.url)) return { connection: c };
  const found = await find(c);
  if (found.url === null) return { blocked: found, connection: c };
  const next = { ...c, url: found.url };
  await save(next);
  return { connection: next };
}

// ── small things a web view can't do alone ───────────────────────────────
export async function openTerminal(argv: string[]): Promise<void> {
  if (inApp) return (await import("@tauri-apps/api/core")).invoke("open_terminal", { argv });
  console.info("[preview] would open a terminal running:", argv.join(" "));
}

export async function openUrl(url: string): Promise<void> {
  if (inApp) return (await import("@tauri-apps/plugin-opener")).openUrl(url);
  window.open(url, "_blank", "noopener");
}

// ── files midna sent: the bytes go to Rust raw, the name in a header ─────
async function hand(command: string, blob: Blob, headers: Record<string, string>): Promise<string> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>(command, new Uint8Array(await blob.arrayBuffer()), { headers });
}

/** Save a file into Downloads, under a name of its own if that one is taken. Answers where it went (the preview hands it to the browser, and can't say). */
export async function saveToDownloads(name: string, blob: Blob): Promise<string | null> {
  if (inApp) return hand("save_download", blob, { "x-name": encodeURIComponent(name) });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return null;
}

/** Show a file this app saved in Finder (or the file manager). */
export async function showInFolder(path: string): Promise<void> {
  if (inApp) return (await import("@tauri-apps/api/core")).invoke("show_in_folder", { path });
}

/** Open a file in the app the system picks for it: Preview for a PDF, Archive Utility for a zip. */
export async function openInApp(id: string, name: string, blob: Blob): Promise<void> {
  if (inApp) return void (await hand("open_attachment", blob, { "x-id": id, "x-name": encodeURIComponent(name) }));
  const url = URL.createObjectURL(blob);
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Files copied in Finder, in the order they were copied: WebKit gives a paste only the first of several. Empty outside the app. */
export async function copiedFiles(): Promise<Array<{ name: string; size: number; read: () => Promise<ArrayBuffer> }>> {
  if (!inApp) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  const copied = await invoke<Array<{ path: string; name: string; size: number }>>("copied_files");
  return copied.map((c) => ({ name: c.name, size: c.size, read: () => invoke<ArrayBuffer>("read_copied", { path: c.path }) }));
}

export async function copy(text: string): Promise<void> {
  if (inApp) return (await import("@tauri-apps/plugin-clipboard-manager")).writeText(text);
  await navigator.clipboard.writeText(text);
}

/**
 * A password onto the clipboard, and off it again after `clearMs` — only if it is still the
 * one there, so whatever the user copied since stays (as ghostly's own copy does).
 */
export async function copySecret(text: string, clearMs = 30_000): Promise<void> {
  await copy(text);
  setTimeout(() => {
    void (async () => {
      const now = inApp ? await (await import("@tauri-apps/plugin-clipboard-manager")).readText() : await navigator.clipboard.readText();
      if (now === text) await copy("");
    })().catch(() => {});
  }, clearMs);
}

/**
 * A system notification from the browser build, when the window isn't what
 * the user is looking at. In the app they come from its Rust side
 * (src-tauri/src/notify.rs), which hears midna with the window closed too.
 */
export async function notify(title: string, body: string): Promise<void> {
  if (inApp || document.hasFocus()) return;
  if ("Notification" in window && Notification.permission === "granted") new Notification(title, { body });
}

export async function launchAtLogin(on?: boolean): Promise<boolean> {
  if (!inApp) return false;
  const a = await import("@tauri-apps/plugin-autostart");
  if (on === true) await a.enable();
  if (on === false) await a.disable();
  return a.isEnabled();
}

// ── notifications on this computer (desktop app only) ───────────────────

/** Whether midna's notifications reach the user here: on, never asked, or off (refused, or turned off in System Settings). */
export interface NotificationSetup {
  state: "on" | "ask" | "off" | "unknown";
  /** Why the last one didn't go, when it didn't. */
  problem: string | null;
}
export async function notificationSetup(): Promise<NotificationSetup | null> {
  return inApp ? (await import("@tauri-apps/api/core")).invoke<NotificationSetup>("notifications_status") : null;
}
/** Turn them on: the system asks if it never has; refused before, its settings open at midna. */
export async function enableNotifications(): Promise<void> {
  if (inApp) await (await import("@tauri-apps/api/core")).invoke("notifications_enable");
}
/** One now, as a reply would come. Rejects with why when the system wouldn't take it. */
export async function testNotification(): Promise<void> {
  if (inApp) await (await import("@tauri-apps/api/core")).invoke("notifications_test");
}
/** A notification was clicked: the window is coming forward. */
export async function onNotificationOpen(listener: () => void): Promise<() => void> {
  if (!inApp) return () => {};
  return (await import("@tauri-apps/api/event")).listen("notification-open", listener);
}

// ── midna's hands on this computer (desktop app only) ───────────────────

export type Policy = "off" | "ask" | "on";
export type PermissionState = "granted" | "not_granted" | "not_asked" | "not_running" | "unknown" | "not_applicable";
export interface HandsEntry { id: string; op: string; summary: string; at: number; ms: number; outcome: string; detail?: string }
export interface HandsStatus {
  platform: string;
  capabilities: Array<{ id: string; available: boolean; policy: Policy; needs: string | null }>;
  paused: boolean;
  state: "ready" | "paused" | "locked" | "display_asleep";
  connected: boolean;
  problem: string | null;
  /** The daemon key's fingerprint, "ab12 cd34 …": every command is checked against that key. */
  fingerprint: string | null;
  active: string | null;
  permissions: Array<{ id: string; state: PermissionState }>;
  displays: Array<{ id: string; name: string; primary: boolean; width: number; height: number; scale: number }>;
  recent: HandsEntry[];
}

const core = () => import("@tauri-apps/api/core");

export async function handsStatus(): Promise<HandsStatus | null> {
  return inApp ? (await core()).invoke<HandsStatus>("hands_status") : null;
}
export async function setOffer(capability: string, policy: Policy): Promise<void> {
  if (inApp) await (await core()).invoke("hands_set_offer", { capability, policy });
}
/** What an untouched toggle is: the policy table in packages/protocol, so the app keeps none of its own. */
export async function setHandsDefaults(defaults: Record<string, Policy>): Promise<void> {
  if (inApp) await (await core()).invoke("hands_defaults", { defaults });
}
export async function setHandsPaused(paused: boolean): Promise<void> {
  if (inApp) await (await core()).invoke("hands_set_paused", { paused });
}
export async function requestPermission(id: string): Promise<void> {
  if (inApp) await (await core()).invoke("permission_request", { id });
}
export async function openPermissionSettings(id: string): Promise<void> {
  if (inApp) await (await core()).invoke("permission_open", { id });
}
export async function relaunchApp(): Promise<void> {
  if (inApp) await (await core()).invoke("relaunch");
}
/** What waits for a yes on this computer: packages/protocol's Approval, oldest first. */
export async function handsApprovals(): Promise<Approval[]> {
  if (inApp) return (await core()).invoke<Approval[]>("hands_approvals");
  // The browser preview has no hands: ?sample puts one made-up ask in the panel, to look at it.
  if (!new URLSearchParams(location.search).has("sample")) return [];
  const now = Date.now();
  return [{ id: "apr_sample", deviceId: "dev_sample", deviceName: "this Mac", capability: "shell", op: "shell", summary: "run `brew upgrade` on this Mac", commandId: "cmd_sample", episodeId: null, outboxId: null, requestedAt: now, expiresAt: now + 96_000, state: "pending", answer: null, answeredBy: null, answeredVia: null, answeredAt: null } as Approval];
}
/** Answer an approval from this computer's panel; rejects with why when it's already over. */
export async function answerHere(id: string, answer: ApprovalAnswer): Promise<void> {
  if (inApp) await (await core()).invoke("hands_answer", { id, answer });
}
/** Called whenever the hands' state changes: a command starts or ends, a toggle, a pause. */
export async function onHands(listener: () => void): Promise<() => void> {
  if (!inApp) return () => {};
  return (await import("@tauri-apps/api/event")).listen("hands", listener);
}

// ── keeping itself up to date (src-tauri/src/update.rs) ──────────────────

/** Where the app stands on updating itself. */
export interface UpdateView {
  /** This app's version. */
  current: string;
  /** Whether this build updates itself at all, and why not when it doesn't. */
  supported: boolean;
  why: string | null;
  /** Updating by itself is on. */
  auto: boolean;
  /** "ready": checked and in place the moment this Mac is quiet. */
  phase: "idle" | "checking" | "downloading" | "ready" | "failed";
  /** The newer release, once one is known of. */
  version: string | null;
  error: string | null;
  /** When a check last answered (epoch ms). */
  checked_at: number | null;
}

/** Null in the browser, which has nothing to update. Asking also tells the app its window loaded: a new version came up. */
export async function updateStatus(): Promise<UpdateView | null> {
  if (inApp) return (await core()).invoke<UpdateView>("update_status");
  // The browser preview: ?update=ready (or idle, checking, downloading, failed, off) shows the rows in that state, to look at them.
  const phase = new URLSearchParams(location.search).get("update");
  if (!phase) return null;
  const view: UpdateView = { current: "0.13.15", supported: phase !== "off", why: phase === "off" ? "This build isn't signed with midna's Developer ID, so it doesn't update itself: a release would lose the permissions it was granted." : null, auto: true, phase: "idle", version: null, error: null, checked_at: Date.now() - 40 * 60_000 };
  if (phase === "checking" || phase === "downloading" || phase === "ready") return { ...view, phase, version: phase === "checking" ? null : "0.13.16" };
  if (phase === "failed") return { ...view, phase, version: "0.13.16", error: "the download doesn't match the release's checksum, so it wasn't installed" };
  return view;
}
export async function checkForUpdate(): Promise<UpdateView | null> {
  return inApp ? (await core()).invoke<UpdateView>("update_check") : null;
}
/** Restart into the update that is ready; rejects with why when midna is in the middle of something here. */
export async function installUpdate(): Promise<void> {
  if (inApp) await (await core()).invoke("update_install");
}
export async function setAutoUpdate(on: boolean): Promise<UpdateView | null> {
  return inApp ? (await core()).invoke<UpdateView>("update_set_auto", { on }) : null;
}
export async function onUpdate(listener: (view: UpdateView) => void): Promise<() => void> {
  if (!inApp) return () => {};
  return (await import("@tauri-apps/api/event")).listen<UpdateView>("update", (e) => listener(e.payload));
}
