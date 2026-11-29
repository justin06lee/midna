#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { arch, hostname, platform } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { DEFAULT_PORT, MidnaClient, MidnaError, serveCommand, type Account, type HttpsFound, type OutboxItem, type SpendDay, type SpendKind, type Status } from "@midna/protocol";
import {
  VERSION,
  accountEmails,
  checkBrainLive,
  checkModel,
  ensureHome,
  hostSettings,
  installService,
  installedBrains,
  loadConfig,
  midnaHome,
  paths,
  restartService,
  saveConfig,
  serviceInstalled,
  startDaemon,
  uninstallService,
  updateHostSettings,
  writePrivate,
  type BridgeSetup,
} from "@midna/daemon";
import { TelegramBridge, setupTelegram } from "@midna/telegram";
import { discover, findHttps } from "./discover.ts";
import { hermesSetup } from "./hermes.ts";
import { STEPS, defaultKits, install, sameHost, type InstallEvent } from "./install.ts";

const HELP = `midna ${VERSION} — a proactive personal assistant

  midna setup                     first-time setup on this machine (--yes for no questions)
  midna serve                     run midna in the foreground
  midna chat                      talk to midna here
  midna send <text>               send one message
  midna event --source <name> --title <text> [--json -|<file>]
                                  tell midna something happened elsewhere; it hears it in the background
  midna status                    mode, model, what it's doing
  midna mode [autonomous|ask]     show or switch the permission mode
  midna model [ref]               show or set the brain: claude:opus, codex:gpt-5.6-sol, gemini, hermes, …
    --fallback codex[,…]|none     what to think with while the brain is out of usage
  midna account [work|personal]   show or set the Claude account midna thinks and runs prompt jobs with
    --fallback on|off             while it's out of usage, carry on with the other account (off by default)
  midna alerts [telegram|both|push]
                                  where reminders, questions and notifications go:
                                  push to the phone, Telegram, or both (push falls back to Telegram)
  midna delivery [app|imsg]       how midna reaches you: its apps, or iMessage (docs/imsg.md);
                                  "/mode app" and "/mode imsg" in any chat do the same
  midna pair                      a one-time code for adding another device
  midna connect <url> <code>      point this machine's CLI at a midna elsewhere
  midna devices                   machines midna could live on (this one, makima, Tailscale)
  midna host install <machine>    make one of them midna's home, over SSH, and pair with it
  midna paired [revoke <id>]      devices paired with this midna
  midna telegram setup            connect a Telegram bot (your phone, for now)
  midna doctor [--live <model>] [--account work|personal]
                                  which brains are here, and whether one answers
  midna hermes setup              set up Hermes on this host as midna's brain (its pinned deploy, the app
                                  delivery, the vault's tools, and \`model hermes\` once Hermes is the
                                  writer); re-runnable
    --keep-model                  leave the brain setting alone
  midna service install|uninstall|restart

  --json on status, pair, version, doctor, devices, setup, hermes setup and host install prints machine-readable output.
  On event, --json names the event's JSON (a file, or - for stdin), and the receipt prints as JSON.
`;

// ── helpers ────────────────────────────────────────────────────────────
interface ClientConfig { url: string; token: string }
const clientFile = () => join(midnaHome(), "client.json");
const args = process.argv.slice(2);
const json = args.includes("--json");
const out = (v: unknown) => console.log(JSON.stringify(v));

/** How to launch this same program again: the compiled binary, or bun + this script. */
function selfCommand(): string[] {
  return Bun.main.startsWith("/$bunfs/") || /^[A-Z]:\\~BUN/.test(Bun.main) ? [process.execPath] : [process.execPath, Bun.main];
}

function localUrl(): string {
  const c = loadConfig();
  return `http://${c.host.includes(":") ? `[${c.host}]` : c.host}:${c.port}`;
}

/** This machine's way in: the host's own token when midna lives here, else a connection made with `connect`. */
function client(): MidnaClient {
  if (process.env.MIDNA_URL && process.env.MIDNA_TOKEN) return new MidnaClient(process.env.MIDNA_URL, process.env.MIDNA_TOKEN);
  const tokenFile = paths().hostToken;
  if (existsSync(tokenFile)) return new MidnaClient(localUrl(), readFileSync(tokenFile, "utf8").trim());
  if (existsSync(clientFile())) {
    const c = JSON.parse(readFileSync(clientFile(), "utf8")) as ClientConfig;
    return new MidnaClient(c.url, c.token);
  }
  die("midna isn't set up on this machine. Run `midna setup` here, or `midna connect <url> <code>` to reach one elsewhere.");
}

/** A saved connection, if `text` holds one. */
function connectionIn(text: string | undefined): ClientConfig | undefined {
  try {
    const c = JSON.parse(text ?? "") as Partial<ClientConfig>;
    return c.url && c.token ? { url: c.url, token: c.token } : undefined;
  } catch {
    return undefined;
  }
}

/** The connection `connect` or `host install` saved here. */
const savedClient = () => (existsSync(clientFile()) ? connectionIn(readFileSync(clientFile(), "utf8")) : undefined);

function die(msg: string): never {
  if (json) out({ ok: false, error: msg });
  else console.error(msg);
  process.exit(1);
}

async function reach<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof MidnaError) die(`midna: ${err.message}`);
    die(`can't reach midna — is it running? (\`midna serve\`, or \`midna service install\`)\n  ${(err as Error).message}`);
  }
}

function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function flags(name: string): string[] {
  return args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]!] : []));
}

async function waitForHealth(url: string, ms = 15_000): Promise<boolean> {
  const c = new MidnaClient(url);
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(300)) {
    if (await c.health(AbortSignal.timeout(2_000)).then(() => true, () => false)) return true;
  }
  return false;
}

function show(item: OutboxItem): void {
  const tag = item.kind === "message" ? "" : item.kind === "question" ? "[question] " : `[${item.priority}] `;
  const files = (item.attachments ?? []).map((a) => `\n  [${a.kind}: ${a.name}]${a.caption ? ` ${a.caption}` : ""}`).join("");
  console.log(`\n${tag}${item.text}${files}${item.options?.length ? `\n  options: ${item.options.join(" / ")}` : ""}\n`);
}

/**
 * The PATH a login shell here would have. Over SSH, and under systemd, PATH is
 * bare (no ~/.local/bin, where `claude` usually lives); the service should see
 * what the user's own terminal sees.
 */
const SPEND_KINDS: Record<SpendKind, string> = { chat: "chat", followup: "follow-ups", event: "events", job: "jobs", ritual: "rituals" };

/** What thinking cost: today by what started it, then each of the last days. Hosts before 0.11 don't say. */
function spendLines(days: SpendDay[] | undefined): string {
  if (!days?.length) return "";
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const today = days[0]!;
  const kinds = Object.entries(today.byKind)
    .sort(([, a], [, b]) => b.usd - a.usd)
    .map(([k, v]) => `${SPEND_KINDS[k as SpendKind] ?? k} ${usd(v.usd)}`);
  const week = days.reduce((n, d) => n + d.usd, 0);
  return (
    `\n  spent     today ${usd(today.usd)} in ${today.turns} turn(s)${kinds.length ? `: ${kinds.join(" · ")}` : ""}` +
    (today.unpriced ? `\n            ${today.unpriced} of them on a plan with no price per turn (Codex)` : "") +
    `\n            ${days.length} days ${usd(week)}: ${days.map((d) => `${d.date.slice(5)} ${usd(d.usd)}`).join(" · ")}` +
    accountSpend(days)
  );
}

/** Claude's spend by account, today and over the days, once there's a turn that knows its account. Hosts up to 0.13.2 don't say. */
function accountSpend(days: SpendDay[]): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const sum = (a: Account, ds: SpendDay[]) => ds.reduce((n, d) => ({ usd: n.usd + (d.byAccount?.[a]?.usd ?? 0), turns: n.turns + (d.byAccount?.[a]?.turns ?? 0) }), { usd: 0, turns: 0 });
  const used = ACCOUNT_NAMES.filter((a) => sum(a, days).turns > 0);
  if (!used.length) return "";
  const line = (ds: SpendDay[]) => used.map((a) => `${a} ${usd(sum(a, ds).usd)} (${sum(a, ds).turns})`).join(" · ");
  return `\n  claude    today ${line(days.slice(0, 1))}; ${days.length} days ${line(days)}`;
}

const ACCOUNT_NAMES: Account[] = ["work", "personal"];

/** The Claude account, whether it may hand over to the other, who each is signed in as, and which one thinks while the other is capped. Hosts up to 0.13.2 say nothing. */
function accountLines(s: Status): string[] {
  if (!s.account) return [];
  const who = (a: Account) => (s.accounts ? ` (${s.accounts[a] ?? "not signed in here"})` : "");
  const lines = [`account   ${s.account}${who(s.account)}`, `fallback  ${s.accountFallback ? `on: the ${other(s.account)} account${who(other(s.account))} while it's out of usage` : "off: it never moves to the other account"}`];
  for (const a of ACCOUNT_NAMES) {
    const until = s.caps?.[`claude@${a}`];
    if (until) lines.push(`capped    ${a} until ${new Date(until).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`);
  }
  if (s.activeAccount && s.activeAccount !== s.account) lines.push(`thinking  on ${s.activeAccount} meanwhile`);
  return lines;
}

const other = (a: Account): Account => (a === "work" ? "personal" : "work");

/** The model, its fallbacks, and which one is thinking while another is out of usage. Hosts before 0.12 say only the model. */
function modelLines(s: Status): string[] {
  const lines = [`model     ${s.model}`];
  if (s.fallback?.length) lines.push(`fallback  ${s.fallback.join(", ")}`);
  for (const [provider, until] of Object.entries(s.caps ?? {})) lines.push(`capped    ${provider} until ${new Date(until).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`);
  if (s.activeModel && s.activeModel !== s.model) lines.push(`thinking  with ${s.activeModel} meanwhile`);
  return lines;
}

/** `midna model`: the bare model as before, or every line once there's more to say. */
function modelReport(s: Status): string {
  const lines = modelLines(s);
  return lines.length === 1 ? s.model : lines.join("\n");
}

/** Where alerts go, and whether push can carry them. Hosts before 0.13 say nothing. */
function alertsLine(s: Status): string {
  if (!s.alerts) return "";
  const phones = s.push?.phones ?? 0;
  const push = !s.push?.configured ? "push not set up (no APNs key)" : `${phones} phone${phones === 1 ? "" : "s"} for push`;
  return `alerts    ${s.alerts === "push" ? "push, Telegram when a push fails" : s.alerts === "both" ? "push and Telegram" : "Telegram"} · ${push}`;
}

/** How midna reaches the user. Hosts up to 0.13.12 say nothing. */
function deliveryLine(s: Status): string {
  if (!s.delivery) return "";
  const imsg = !s.imsg?.configured ? "iMessage not set up" : `iMessage's Mac ${s.imsg.online ? "online" : "offline"}`;
  return `delivery  ${s.delivery === "imsg" ? "iMessage, the app when a send fails" : "the app"} · ${imsg}`;
}

/** Today's wakeup turns and what they cost. */
function wakeupLine(w: Status["wakeups"]): string {
  if (!w) return "";
  return `\n  wakeups   ${w.turns} today, $${w.usd.toFixed(2)}`;
}

function loginPath(): string {
  const parts: string[] = [];
  const shell = process.env.SHELL;
  if (shell) {
    const r = Bun.spawnSync([shell, "-lic", 'printf "__MIDNA__%s__MIDNA__" "$PATH"'], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
    const m = /__MIDNA__(.*?)__MIDNA__/s.exec(r.stdout.toString());
    if (m?.[1]) parts.push(...m[1].split(":"));
  }
  const home = process.env.HOME ?? "";
  parts.push(...(process.env.PATH ?? "").split(":"), `${home}/.local/bin`, `${home}/.bun/bin`, `${home}/.npm-global/bin`, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin");
  return [...new Set(parts.filter(Boolean))].join(":");
}

// ── bridges: what the daemon is told about how to connect each one ────
const bridgeSetups: Record<string, BridgeSetup> = {
  telegram: async (input, ctx) => {
    if (!input.token) throw new Error("paste the bot token @BotFather gave you");
    const file = join(ctx.home, "telegram.json");
    const { username, pairCode } = await setupTelegram({ botToken: input.token.trim(), midnaUrl: ctx.url, pairingCode: ctx.pairingCode, deviceName: "Telegram bridge", file }).catch((err) => {
      throw new Error(/unauthorized|not found/i.test((err as Error).message) ? "Telegram didn't accept that token — copy it again from @BotFather" : (err as Error).message);
    });
    return {
      command: [...selfCommand(), "telegram", "run", "--state", file],
      result: { instructions: `Open @${username} in Telegram and send it this message. That makes the bot yours; it ignores everyone else.`, link: `https://t.me/${username}`, code: `/start ${pairCode}` },
    };
  },
};

// ── commands ───────────────────────────────────────────────────────────
async function serve(): Promise<void> {
  // MIDNA_NO_INTRO: a throwaway instance (tests, a trial install) shouldn't start an onboarding.
  const daemon = await startDaemon({ bridgeSetups, ...(process.env.MIDNA_NO_INTRO ? { introDelayMs: -1 } : {}) });
  const stop = async () => {
    console.log("stopping…");
    await daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function chat(): Promise<void> {
  const c = client();
  const status = await reach(() => c.status());
  console.log(`${status.name} on ${status.host.name} · ${status.model} · ${status.mode}. Type to talk (/stop interrupts, /queue … waits); Ctrl-D to leave.\n`);
  const abort = new AbortController();
  void (async () => {
    for (let since = status.outboxSeq; !abort.signal.aborted; await Bun.sleep(2_000)) {
      try {
        for await (const e of c.events(since, abort.signal)) {
          if (e.type === "outbox") {
            since = e.item.seq;
            show(e.item);
          } else if (e.type === "status" && e.state === "thinking") process.stdout.write("  …thinking\n");
          else if (e.type === "activity") process.stdout.write(`  · ${e.tool}\n`);
          else if (e.type === "user_message" && e.client !== "cli") console.log(`\n(you, via ${e.client}) ${e.text}`);
        }
      } catch {
        /* reconnect */
      }
    }
  })();
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  for await (const line of rl) {
    const text = line.trim();
    if (text) await reach(() => c.send({ text, client: "cli" }));
  }
  abort.abort();
}

/** Start the daemon here as a plain background process — for isolated installs without a service. */
async function startProcess(): Promise<void> {
  const log = openSync(join(paths().logs, "midna.log"), "a");
  const child = spawn(selfCommand()[0]!, [...selfCommand().slice(1), "serve"], { detached: true, stdio: ["ignore", log, log], env: { ...process.env, PATH: loginPath() } });
  child.unref();
}

/** `setup --yes`: everything from flags, nothing asked — what a remote install runs. */
async function setupUnattended(): Promise<void> {
  ensureHome();
  const model = flag("--model");
  if (model) {
    const problem = checkModel(model);
    if (problem) die(problem);
  }
  const mode = flag("--mode");
  if (mode && mode !== "autonomous" && mode !== "ask") die("--mode is autonomous or ask");
  updateHostSettings({
    ...(model ? { model } : {}),
    ...(flag("--timezone") ? { timezone: flag("--timezone")! } : {}),
    ...(mode ? { mode: mode as "autonomous" | "ask" } : {}),
  });
  const config = loadConfig();
  if (flag("--port")) config.port = Number(flag("--port"));
  config.listen = [...new Set([...config.listen, ...flags("--listen")])];
  saveConfig(config);

  let service = "process";
  let notes: string[] = [];
  if (args.includes("--no-service")) await startProcess();
  else {
    notes = installService([...selfCommand(), "serve"], { PATH: loginPath() });
    service = platform() === "darwin" ? "launchd" : "systemd";
  }
  const url = localUrl();
  if (!(await waitForHealth(url, 30_000))) die(`midna didn't come up on ${url} — see ${join(paths().logs, "midna.log")}${service === "systemd" ? " or journalctl --user -u midna" : ""}`);
  if (json) out({ ok: true, url, version: VERSION, service, notes });
  else console.log(`midna ${VERSION} is running (${service}) on ${url}\n${notes.map((n) => `  ${n}`).join("\n")}`);
}

async function setup(): Promise<void> {
  if (args.includes("--yes")) return setupUnattended();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q: string, def = "") => (await rl.question(def ? `${q} [${def}] ` : `${q} `)).trim() || def;
  const yes = async (q: string, def: boolean) => /^y/i.test(await ask(`${q} (${def ? "Y/n" : "y/N"})`, def ? "y" : "n"));

  console.log(`Setting up midna on ${hostname()}.\n`);
  const current = hostSettings();
  const brains = installedBrains().filter((b) => b.installed);
  if (!brains.length) die("No agent CLI found. Install and sign in to one first — Claude Code (`claude`) is the default.");
  console.log(`Agent CLIs on this machine: ${brains.map((b) => b.id).join(", ")}`);
  console.log(`The brain is "<provider>:<model>" — e.g. claude:opus, claude:sonnet, codex:gpt-5.6-sol — or just a provider.`);
  let model = await ask("Brain?", current.model);
  for (let problem = checkModel(model); problem; problem = checkModel(model)) model = await ask(`${problem}\nBrain?`, "claude:opus");

  const timezone = await ask("Timezone?", current.timezone);
  const mode = (await yes("Let midna act on its own (autonomous mode)? You can switch to ask-first any time.", current.mode === "autonomous")) ? "autonomous" : "ask";
  updateHostSettings({ model, timezone, mode });
  console.log(`\nSaved: ${model}, ${timezone}, ${mode}.`);

  const url = localUrl();
  if (await yes(`\nRun midna in the background now and at every boot?`, true)) {
    for (const n of installService([...selfCommand(), "serve"], { PATH: loginPath() })) console.log(`  ${n}`);
    if (!(await waitForHealth(url))) console.log(`  midna didn't answer on ${url} yet — check the logs.`);
  } else {
    console.log("  Start it yourself with `midna serve`.");
  }

  if (await yes(`\nConnect a Telegram bot so midna can reach your phone?`, false)) {
    if (!(await waitForHealth(url, 2_000))) console.log("  midna isn't running, so Telegram can't be connected yet: start it, then `midna telegram setup`.");
    else await telegramSetup(rl);
  }
  rl.close();
  console.log(`\nDone. Talk to midna with \`midna chat\`${loadConfig().bridges.telegram ? " or on Telegram" : ""}. It will introduce itself and start getting to know you.`);
  console.log(`From another computer, the desktop app finds it over makima or Tailscale — or \`midna pair\` here and \`midna connect\` there.`);
}

async function telegramSetup(existing?: ReturnType<typeof createInterface>): Promise<void> {
  const rl = existing ?? createInterface({ input: process.stdin, output: process.stdout });
  let token = flag("--token");
  if (!token) {
    console.log("  1. In Telegram, open @BotFather and send /newbot. Pick any name.");
    console.log("  2. Paste the token it gives you.");
    token = (await rl.question("  Bot token: ")).trim();
  }
  if (!existing) rl.close();
  const r = await reach(() => client().setupBridge("telegram", { token: token! }));
  console.log(`\n  ${r.instructions}\n\n      ${r.link}\n      ${r.code}\n`);
}

async function hostInstall(): Promise<void> {
  const target = args[2];
  if (!target || target.startsWith("--")) die("usage: midna host install <machine> — `midna devices` lists them");
  const devices = await discover();
  const device = devices.find((d) => d.id === target || d.name.toLowerCase() === target.toLowerCase() || d.address === target);
  if (!device) die(`no machine called "${target}" — \`midna devices\` lists the ones this computer can see`);
  if (!device.online) die(`${device.name} is offline`);
  const current = hostSettings();
  // Without --json the CLI pairs for itself and keeps the token in client.json.
  // With it, the caller (the desktop app) keeps the connection, and hands over
  // the one it held before in MIDNA_REPLACES, out of argv.
  const replaces = connectionIn(process.env.MIDNA_REPLACES) ?? (json ? undefined : savedClient());
  const emit = (e: InstallEvent) => {
    if (json) return out(e);
    if (e.type === "step") console.log(`${e.status === "done" ? "✓" : e.status === "failed" ? "✗" : e.status === "skipped" ? "–" : "…"} ${e.title}${e.detail ? ` — ${e.detail}` : ""}`);
    else if (e.type === "failed") console.log(`\n${e.message}${e.hint ? `\n${e.hint}` : ""}${e.action ? `\n  to fix: ${e.action.terminal.join(" ")}` : ""}`);
    else if (e.type === "done") {
      ensureHome();
      writePrivate(clientFile(), JSON.stringify({ url: e.connection.url, token: e.connection.token } satisfies ClientConfig, null, 2) + "\n");
      console.log(`\nmidna lives on ${e.connection.host} now (${e.connection.url}). This machine's CLI is paired with it.`);
    }
  };
  const ok = await install(
    device,
    {
      model: flag("--model") ?? current.model,
      timezone: flag("--timezone") ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      mode: (flag("--mode") as "autonomous" | "ask") ?? "autonomous",
      ...(flag("--port") ? { port: Number(flag("--port")) } : {}),
      ...(flag("--home") ? { home: flag("--home")! } : {}),
      ...(flag("--bin") ? { bin: flag("--bin")! } : {}),
      ...(flag("--device-name") ? { deviceName: flag("--device-name")! } : {}),
      kind: json ? "desktop" : "cli",
      ...(replaces ? { replaces } : {}),
      noService: args.includes("--no-service"),
      noIntro: args.includes("--no-intro"),
      skipBrainCheck: args.includes("--skip-brain-check"),
      kits: [...flags("--kits"), ...defaultKits()],
    },
    emit,
  );
  if (!ok) process.exit(1);
}

/**
 * `midna host https <url> [--ssh <host>]`: midna's HTTPS address on the tailnet
 * for a connection saved with plain http there — the desktop app asks before it
 * opens one, since its window can't load plain http to a Tailscale address.
 */
async function hostHttps(url: string | undefined): Promise<void> {
  if (!url) die("usage: midna host https <url> [--ssh <host>]");
  const found = await findHttps({ url, ssh: flag("--ssh") ?? null });
  const port = Number(new URL(url).port) || DEFAULT_PORT;
  const answer: HttpsFound = found
    ? { url: found }
    : { url: null, message: `midna at ${url} has no HTTPS address on the tailnet.`, command: serveCommand(port) };
  if (json) return out(answer);
  console.log(answer.url ?? `${answer.message}\nOn its host, run: ${answer.command}`);
}

/** `midna event`: something that happened elsewhere, for midna to hear in the background. */
async function sendEvent(): Promise<void> {
  const source = flag("--source");
  const title = flag("--title");
  const from = flag("--json");
  if (!source || !title || (args.includes("--json") && !from)) die("usage: midna event --source <name> --title <text> [--json -|<file>]");
  let data: unknown;
  if (from) {
    const text = from === "-" ? await Bun.stdin.text() : existsSync(from) ? readFileSync(from, "utf8") : die(`no such file: ${from}`);
    try {
      data = JSON.parse(text);
    } catch (err) {
      die(`--json ${from}: not JSON (${(err as Error).message})`);
    }
  }
  // The daemon takes the event's id (for dedup) and project (for the rate limit) from the JSON itself.
  const r = await reach(() => client().event({ source, title, ...(data !== undefined ? { data } : {}) }));
  if (json) return out({ ok: true, ...r });
  if (r.status === "ignored") return console.log(`not for midna: ${r.reason}`);
  if (r.status === "duplicate") return console.log(`already heard: event ${r.eventId}`);
  if (r.status === "merged") return console.log(`merged with the events midna hears at ${new Date(r.dueAt).toLocaleTimeString()}`);
  console.log(`midna hears it ${r.dueAt <= Date.now() + 1_000 ? "now" : `at ${new Date(r.dueAt).toLocaleTimeString()}`}`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = args;
  switch (cmd) {
    case "serve":
      return serve();
    case "setup":
      return setup();
    case "chat":
      return chat();
    case "send": {
      const text = rest.filter((a) => a !== "--json").join(" ").trim();
      if (!text) die("usage: midna send <text>");
      await reach(() => client().send({ text, client: "cli" }));
      return console.log("sent — the reply arrives on your clients (or `midna chat`).");
    }
    case "event":
      return sendEvent();
    case "status": {
      const s = await reach(() => client().status());
      if (json) return out(s);
      return console.log(`${s.name} ${s.version} on ${s.host.name}\n  mode      ${s.mode}\n  ${[...modelLines(s), ...accountLines(s).slice(0, 1)].join("\n  ")}\n  timezone  ${s.timezone}${alertsLine(s) ? `\n  ${alertsLine(s)}` : ""}${deliveryLine(s) ? `\n  ${deliveryLine(s)}` : ""}\n  ${s.busy ? "working" : "idle"} · ${s.pendingWakeups} scheduled wakeup(s)${spendLines(s.spend)}${wakeupLine(s.wakeups)}`);
    }
    case "version":
    case "--version":
      if (json) return out({ version: VERSION, platform: `${platform()}-${arch()}`, configured: existsSync(paths().db) });
      return console.log(VERSION);
    case "doctor": {
      const live = flag("--live");
      const account = flag("--account");
      if (account !== undefined && account !== "work" && account !== "personal") die("the account is `work` or `personal`");
      const report = { version: VERSION, brains: installedBrains(), accounts: accountEmails(), ...(live ? { live: await checkBrainLive(live, account) } : {}) };
      if (json) return out(report);
      for (const b of report.brains) console.log(`${b.installed ? "✓" : "·"} ${b.id.padEnd(10)} ${b.label}${b.installed ? "" : `  (${b.installHint})`}`);
      for (const a of ACCOUNT_NAMES) console.log(`  claude account ${a.padEnd(8)} ${report.accounts[a] ?? "not signed in"}`);
      const which = `${live}${account ? ` (${account} account)` : ""}`;
      if (report.live) console.log(report.live.ok ? `\n${which} answers.` : `\n${which}: ${report.live.message}`);
      return;
    }
    case "mode": {
      const c = client();
      if (!rest[0]) return console.log((await reach(() => c.status())).mode);
      if (rest[0] !== "autonomous" && rest[0] !== "ask") die("mode is `autonomous` or `ask`");
      return console.log(`mode: ${(await reach(() => c.updateSettings({ mode: rest[0] as "autonomous" | "ask" }))).mode}`);
    }
    case "model": {
      const c = client();
      const model = rest[0]?.startsWith("--") ? undefined : rest[0];
      const fallback = flag("--fallback");
      if (!model && fallback === undefined) return console.log(modelReport(await reach(() => c.status())));
      const list = fallback === undefined || fallback === "none" ? [] : fallback.split(",").map((m) => m.trim()).filter(Boolean);
      return console.log(modelReport(await reach(() => c.updateSettings({ ...(model ? { model } : {}), ...(fallback !== undefined ? { fallback: list } : {}) }))));
    }
    case "account": {
      const c = client();
      const account = rest[0]?.startsWith("--") ? undefined : rest[0];
      const fallback = flag("--fallback");
      if (account !== undefined && account !== "work" && account !== "personal") die("the account is `work` or `personal`");
      if (fallback !== undefined && fallback !== "on" && fallback !== "off") die("--fallback is `on` or `off`");
      const s = await reach(() => (account || fallback ? c.updateSettings({ ...(account ? { account } : {}), ...(fallback ? { accountFallback: fallback === "on" } : {}) }) : c.status()));
      const lines = accountLines(s);
      if (!lines.length) die("this midna is older than accounts: it thinks with Claude Code's default account");
      return console.log(lines.join("\n"));
    }
    case "alerts": {
      const c = client();
      const channel = rest[0];
      if (!channel) return console.log(alertsLine(await reach(() => c.status())) || "this midna is older than 0.13: alerts go to Telegram");
      if (channel !== "telegram" && channel !== "both" && channel !== "push") die("alerts go to `telegram`, `both` or `push`");
      return console.log(alertsLine(await reach(() => c.updateSettings({ alerts: channel }))));
    }
    case "delivery": {
      const c = client();
      const mode = rest[0];
      if (!mode) return console.log(deliveryLine(await reach(() => c.status())) || "this midna is older than delivery modes: it reaches you through its apps");
      if (mode !== "app" && mode !== "imsg") die("delivery is `app` or `imsg`");
      return console.log(deliveryLine(await reach(() => c.updateSettings({ delivery: mode }))));
    }
    case "pair": {
      const { code, expiresAt } = await reach(() => client().pairingCode());
      if (json) return out({ code, expiresAt });
      return console.log(`Pairing code: ${code}  (single use, expires ${new Date(expiresAt).toLocaleTimeString()})\nOn the other machine: midna connect <url> ${code}`);
    }
    case "connect": {
      const [url, code] = rest;
      if (!url || !code) die("usage: midna connect <url> <code>   e.g. midna connect http://10.77.0.1:7717 ABCD2345");
      const c = new MidnaClient(url);
      const health = await reach(() => c.health());
      const before = savedClient();
      const paired = await reach(() => c.pair({ code, deviceName: `${hostname().replace(/\.local$/, "")} (cli)`, kind: "cli", ...(before && sameHost(before.url, url) ? { replaces: before.token } : {}) }));
      ensureHome();
      writePrivate(clientFile(), JSON.stringify({ url, token: paired.token } satisfies ClientConfig, null, 2) + "\n");
      return console.log(`Connected to ${health.name} at ${url}. Try \`midna chat\`.`);
    }
    case "devices": {
      const devices = await discover();
      if (json) return out(devices);
      for (const d of devices) {
        const state = !d.online ? "offline" : d.midna.running ? `midna ${d.midna.version} running` : "online";
        console.log(`${d.id.padEnd(24)} ${d.name.padEnd(20)} ${(d.self ? "this computer" : `${d.via} ${d.address}`).padEnd(22)} ${state}`);
      }
      return;
    }
    case "host":
      if (rest[0] === "install") return hostInstall();
      if (rest[0] === "https") return hostHttps(rest[1]);
      return die(`usage: midna host install <machine>   (steps: ${Object.values(STEPS).join(" → ")})\n       midna host https <url> [--ssh <host>]`);
    case "paired": {
      const c = client();
      if (rest[0] === "revoke" && rest[1]) {
        await reach(() => c.revokeDevice(rest[1]!));
        return console.log(`revoked ${rest[1]}`);
      }
      for (const d of await reach(() => c.devices())) {
        console.log(`${d.id}  ${d.kind.padEnd(7)} ${d.name}${d.last_seen_at ? `  (seen ${new Date(d.last_seen_at).toLocaleString()})` : ""}`);
      }
      return;
    }
    case "telegram": {
      if (rest[0] === "setup") return telegramSetup();
      if (rest[0] === "run") {
        const file = flag("--state") ?? join(midnaHome(), "telegram.json");
        const bridge = new TelegramBridge(file, { ...(process.env.MIDNA_URL ? { midnaUrl: process.env.MIDNA_URL } : {}), ...(process.env.MIDNA_BRIDGE_MODE ? { mode: process.env.MIDNA_BRIDGE_MODE } : {}) });
        process.on("SIGTERM", () => (bridge.stop(), process.exit(0)));
        return bridge.run();
      }
      return die("usage: midna telegram setup | run [--state <file>]");
    }
    case "hermes": {
      if (rest[0] !== "setup") return die("usage: midna hermes setup [--keep-model]");
      const r = await reach(() =>
        hermesSetup({
          home: midnaHome(),
          url: localUrl(),
          client: client(),
          keepModel: args.includes("--keep-model"),
          force: args.includes("--force"),
          ...(flag("--ref") ? { ref: flag("--ref")! } : {}),
          ...(flag("--repo") ? { repo: flag("--repo")! } : {}),
          log: (line) => (json ? console.error(line) : console.log(`  ${line}`)),
        }),
      );
      if (json) return out(r);
      if (!r.ok) die(r.error ?? "Hermes setup failed");
      return console.log(r.skipped ? `Hermes: skipped — ${r.skipped}` : `Hermes: set up (${r.detail})`);
    }
    case "service": {
      if (rest[0] === "install") return void installService([...selfCommand(), "serve"], { PATH: loginPath() }).forEach((n) => console.log(n));
      if (rest[0] === "uninstall") return void uninstallService().forEach((n) => console.log(n));
      if (rest[0] === "restart") return restartService() ? console.log("restarted") : die("restart failed — is the service installed? (`midna service install`)");
      if (rest[0] === "status" || !rest[0]) return console.log(serviceInstalled() ? "installed" : "not installed");
      return die("usage: midna service install|uninstall|restart|status");
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return console.log(HELP);
    default:
      die(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

await main();
