import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Brain, BrainRun } from "@midna/agent";
import { startDaemon } from "@midna/daemon";
import { MidnaClient, type Connection } from "@midna/protocol";

/**
 * A throwaway midna to look at the interface against: its own home in a
 * temp folder, a stand-in brain that never spends a token, and a
 * conversation, a day and some objectives already in it. Prints a link that
 * opens the dev server's preview (`bun run dev`) connected to it:
 *
 *   bun run preview                   # then open the link it prints
 *
 * Its ledger is a stand-in for King of Greed (packages/agent/test/fake-kog.ts)
 * with a month of entries in it; PREVIEW_LEDGER=empty has nothing in it yet,
 * PREVIEW_LEDGER=none is a host without one.
 *
 * Nothing here touches the real midna. Ctrl-C stops it and removes its home.
 */

const PORT = Number(process.env.PREVIEW_PORT ?? 17719);
const SITE = process.env.PREVIEW_SITE ?? "http://localhost:5190";

const REPLY = `Here's where the week stands.

**Done** — the alarm work shipped, and Monday's 04:30 alarm is on your phone.

**Still open**
- Build 8 from the Air: \`make testflight\`
- The Family Controls request (Huiyun has to send it)
- Reading: *Justice*, chapter 4

| Day | Focus | Hours |
| --- | --- | --- |
| Sat | caveira prep | 3 |
| Sun | reading, early night | 2 |

\`\`\`sh
git pull && make update
\`\`\`

The long path wraps instead of pushing the window sideways: /Users/justin/code/github.com/justin06lee/midna/clients/desktop/src-tauri/target/universal-apple-darwin/release/bundle/macos`;

async function tools(run: BrainRun): Promise<Client> {
  const client = new Client({ name: "preview-brain", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(run.mcp.url), { requestInit: { headers: { authorization: `Bearer ${run.mcp.token}` } } }));
  return client;
}

let turn = 0;
/** What midna does and says each turn, in the order the seeded messages come. */
async function act(run: BrainRun, call: (name: string, args: Record<string, unknown>) => Promise<unknown>): Promise<string> {
  if (run.prompt.includes("First run")) {
    await call("message_user", { text: "Hi, I'm midna. Tell me what you're aiming for this year, and what's on your plate this week." });
    return "introduced";
  }
  turn++;
  if (turn === 1) {
    await call("goal_save", { title: "Ship midna to the people around me", horizon: "year", why: "It should carry the day for more than one person.", success: "Five people use it daily." });
    await call("goal_save", { title: "Read one serious book a month", horizon: "quarter", why: "The hours lost to scrolling go here instead." });
    await call("goal_save", { title: "Wake at 04:30 on weekdays", horizon: "month" });
    await call("task_save", { title: "Build 8 to TestFlight from the Air", priority: 1, due: "today 18:00", estimate_min: 30 });
    await call("task_save", { title: "Read Justice, chapter 4", priority: 2, estimate_min: 45 });
    await call("task_save", { title: "Draft the caveira agenda", priority: 2, owner: "midna", status: "doing" });
    return "Noted. I've put those down as objectives, with this week's tasks under them.";
  }
  if (turn === 2) return REPLY;
  if (turn === 3) {
    // The day's list, as midna sends one: tasks in its database, drawn live in the app; two already ticked.
    const r = (await call("day_list", { add: ["Read Justice, chapter 4", "Gym, 18:00", "Reply to the caveira thread", "Pay the phone bill", "Plan tomorrow with midna"] })) as { content: Array<{ text: string }> };
    const list = JSON.parse(r.content[0]!.text) as { tasks: Array<{ id: number }>; block: string };
    for (const x of list.tasks.slice(1, 3)) await call("task_save", { id: x.id, status: "done" });
    const sent = JSON.parse(((await call("day_list", {})) as { content: Array<{ text: string }> }).content[0]!.text) as { block: string };
    await call("message_user", { text: `Here's today:\n\n${sent.block}` });
    await call("ask_user", { question: "Want me to hold Instagram and YouTube until the reading is done?", options: ["Yes, hold them", "Just tonight", "No"] });
    return "";
  }
  await Bun.sleep(Number(process.env.PREVIEW_THINK_MS ?? 400));
  // Says what it was asked to think with, so a change of model can be seen to hold from the next turn.
  return `Okay. (This turn ran as ${run.model}${run.account ? ` on the ${run.account} account` : ""}.)`;
}

const brain: Brain = async (run) => {
  const t = await tools(run);
  try {
    const text = await act(run, (name, args) => t.callTool({ name, arguments: args }));
    return { text, sessionId: `preview-${turn}`, sessionCostUsd: 0.02 * (turn + 1) };
  } finally {
    run.inbox?.close();
    await t.close();
  }
};

/**
 * A day as midna would plan it, in this process's local time (run it with TZ=… to match a phone's): today's
 * blocks approved, tomorrow's waiting for the OK unless PREVIEW_TOMORROW=approved.
 */
const DAY_PLAN: Array<[string, string, string, string?]> = [
  ["04:30", "05:00", "Wake, Fajr"],
  ["05:00", "06:00", "caveira team call", "Zoom"],
  ["06:00", "07:00", "Read Justice, chapter 4"],
  ["07:00", "07:30", "Breakfast"],
  ["07:30", "11:30", "Deep work: midna"],
  ["11:30", "12:30", "Lunch and a walk"],
  ["12:30", "14:30", "Study: algorithms"],
  ["14:30", "17:00", "Deep work: caveira"],
  ["17:30", "18:30", "Gym"],
  ["19:00", "20:30", "Dinner with Huiyun", "Seongsu"],
  ["21:00", "21:30", "Plan tomorrow with midna"],
  ["21:30", "22:30", "Read before bed"],
];
function seedDay(store: Awaited<ReturnType<typeof startDaemon>>["store"]) {
  for (const [days, status] of [[0, "confirmed"], [1, process.env.PREVIEW_TOMORROW === "approved" ? "confirmed" : "tentative"]] as const) {
    for (const [from, to, title, location] of DAY_PLAN) {
      const at = (hm: string) => {
        const [h, m] = hm.split(":").map(Number);
        const d = new Date();
        return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, m).getTime();
      };
      store.planning.saveEvent({ title, starts_at: at(from), ends_at: at(to), location: location ?? null, source: "midna", status });
    }
  }
}

/** The map: home, the gym and the PC bang inside its circle in 관평동, a masjid bookmarked by midna, and today's walk between them. */
function seedMap(store: Awaited<ReturnType<typeof startDaemon>>["store"]) {
  const HOME = { lat: 36.42585, lon: 127.38755 };
  const GYM = { lat: 36.42585, lon: 127.39215 };
  const PC = { lat: 36.42615, lon: 127.39255 };
  store.location.savePlace({ name: "Home", ...HOME, category: "home" });
  store.location.savePlace({ name: "관평주짓수", ...GYM, category: "gym", radius: 50 });
  store.location.savePlace({ name: "PC방", ...PC, category: "pc_bang", watched: false, notes: "Where he plays with friends, 450 m from home." }, undefined, Date.now(), "midna");
  store.location.savePlace({ name: "다이소 관평점", lat: 36.4271, lon: 127.3899, category: "shop", watched: false, remind: "HDMI cable", hours: "10:00–22:00", address: "대전 유성구 관평2로 21" }, undefined, Date.now(), "midna");
  store.location.savePlace({ name: "Daejeon Islamic Center", lat: 36.3622, lon: 127.3566, category: "mosque", watched: false, notes: "The nearest masjid for Jumu'ah." }, undefined, Date.now(), "midna");
  const { device } = store.devices.create("Preview iPhone", "mobile");
  const now = Date.now();
  const path = [HOME, { lat: 36.4262, lon: 127.3885 }, { lat: 36.4268, lon: 127.3902 }, { lat: 36.4266, lon: 127.3915 }, { lat: 36.4262, lon: 127.3922 }, PC];
  store.location.report(device.id, path.map((p, i) => ({ ...p, at: now - (path.length - i) * 4 * 60_000, source: "precise" as const, accuracy: 10 })));
}

const home = mkdtempSync(join(tmpdir(), "midna-preview-"));
// The stand-in kog answers with the ledger its environment names: a month ending today, or nothing yet.
const ledger = process.env.PREVIEW_LEDGER === "none" ? null : join(import.meta.dir, "../packages/agent/test/fake-kog.ts");
if (process.env.PREVIEW_LEDGER === "empty") delete process.env.FAKE_KOG_LEDGER;
else process.env.FAKE_KOG_LEDGER = "sample-today";
const daemon = await startDaemon({ home, port: PORT, brain, tickMs: 200, introDelayMs: 50, coalesceMs: 100, https: null, vault: null, ledger });
daemon.store.updateSettings({ quietHours: null });
seedDay(daemon.store);
seedMap(daemon.store);
const host = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());

const wait = async (what: string, ok: () => Promise<boolean>) => {
  for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(100)) if (await ok()) return;
  throw new Error(`preview: timed out waiting for ${what}`);
};
const settled = async (n: number) => wait(`reply ${n}`, async () => !(await host.status()).busy && (await host.history()).filter((h) => h.role === "midna").length >= n);

await settled(1);
const said = ["This year: get midna into other people's hands. This week: build 8, the caveira call on Monday, and I want to actually read.", "Where does the week stand?", "I keep losing the evening to my phone."];
for (const [i, text] of said.entries()) {
  await host.send({ text, client: "desktop" });
  await settled(i + 2);
}

const { code } = await host.pairingCode();
const paired = await host.pair({ code, deviceName: "Preview", kind: "desktop" });
const connection: Connection = { url: daemon.url, token: paired.token, name: "midna", host: "preview", ssh: null, device: paired.deviceId };
const link = `${SITE}/?connect=${encodeURIComponent(btoa(JSON.stringify(connection)))}`;
writeFileSync(join(home, "connection.json"), JSON.stringify(connection));
console.log(`preview midna at ${daemon.url} (home ${home})`);
console.log(`open ${link}`);

const stop = async () => {
  await daemon.stop().catch(() => {});
  rmSync(home, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
