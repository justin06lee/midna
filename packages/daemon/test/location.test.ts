import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MidnaClient, type LocationFix, type PairRequest } from "@midna/protocol";
import type { Brain, BrainRun } from "@midna/agent";
import { startDaemon, type RunningDaemon } from "../src/index.ts";

/**
 * Where the user is: the phone reports its fixes (with the pairing's token,
 * or a location-only one it can read while locked), midna keeps every one,
 * the apps manage the saved places, and midna's tools answer where the user
 * is and has been.
 */

const TZ = "America/Los_Angeles";
const HOME = { lat: 37.33182, lon: -122.03118 };
const GYM = { lat: 37.3349, lon: -122.009 };
const MIN = 60_000;

let home: string;
let daemon: RunningDaemon;
let host: MidnaClient;
let phone: MidnaClient;
let phoneId: string;
let tools: Client;
const runs: BrainRun[] = [];
const brain: Brain = async (run) => {
  runs.push(run);
  return { text: "ok", sessionId: `s-${runs.length}`, sessionCostUsd: 0 };
};

async function until<T>(what: string, fn: () => T | undefined, ms = 5_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) {
    const v = fn();
    if (v !== undefined) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function tool(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; error: boolean; json: any }> {
  const r = (await tools.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  const text = r.content[0]!.text;
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { text, error: !!r.isError, json };
}

const pair = async (name: string, kind: PairRequest["kind"]) => {
  const p = await new MidnaClient(daemon.url).pair({ code: (await host.pairingCode()).code, deviceName: name, kind });
  return { client: new MidnaClient(daemon.url, p.token), id: p.deviceId };
};

const fix = (where: { lat: number; lon: number }, at: number, more: Partial<LocationFix> = {}): LocationFix => ({ ...where, at, accuracy: 65, source: "significant", ...more });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "midna-location-"));
  daemon = await startDaemon({ home, port: 17000 + Math.floor(Math.random() * 20000), brain, tickMs: 3_000, introDelayMs: 10 });
  daemon.store.updateSettings({ quietHours: null, timezone: TZ });
  host = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
  ({ client: phone, id: phoneId } = await pair("Justin's iPhone", "mobile"));
  const intro = await until("a brain run", () => runs[0]);
  tools = new Client({ name: "fake-brain", version: "0" });
  await tools.connect(new StreamableHTTPClientTransport(new URL(intro.mcp.url), { requestInit: { headers: { authorization: `Bearer ${intro.mcp.token}` } } }));
}, 15_000);

afterAll(async () => {
  await tools.close().catch(() => {});
  await daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("the phone reports", () => {
  test("before any fix, midna says it doesn't know", async () => {
    expect((await tool("location_now")).text).toContain("No location yet");
    expect(await phone.location()).toMatchObject({ latest: null, place: null, points: 0 });
  });

  test("fixes are kept once each, and only the phone may send them", async () => {
    const t0 = Date.now() - 60 * MIN;
    const sent = [fix(GYM, t0), fix(HOME, t0 + 30 * MIN)];
    expect(await phone.reportLocation({ fixes: sent })).toEqual({ kept: 2, places: [] });
    // A retry after a lost answer keeps nothing new.
    expect((await phone.reportLocation({ fixes: sent })).kept).toBe(0);

    const mac = await pair("Mac", "desktop");
    await expect(mac.client.reportLocation({ fixes: [fix(HOME, t0)] })).rejects.toMatchObject({ status: 403 });
    await expect(phone.reportLocation({ fixes: [{ ...fix(HOME, t0), lat: 91 }] })).rejects.toMatchObject({ status: 400 });
    await expect(phone.reportLocation({ fixes: [] })).rejects.toMatchObject({ status: 400 });
    expect((await mac.client.location()).points).toBe(2);
  });

  test("the location-only token reports and does nothing else; a new one retires the last, and unpairing retires it", async () => {
    const p = await pair("Second iPhone", "mobile");
    const first = await p.client.locationToken();
    const second = await p.client.locationToken();
    const loc = new MidnaClient(daemon.url, second.token);
    const at = Date.now() - 45 * MIN;
    expect((await loc.reportLocation({ fixes: [fix(HOME, at, { source: "app" })] })).kept).toBe(1);
    // Kept under the phone's pairing: the same fix from its own token is the same fix.
    expect((await p.client.reportLocation({ fixes: [fix(HOME, at, { source: "app" })] })).kept).toBe(0);
    for (const call of [() => loc.location(), () => loc.status(), () => loc.history(), () => loc.places(), () => loc.locationToken(), () => loc.savePlace({ name: "x", ...HOME })]) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
    await expect(new MidnaClient(daemon.url, first.token).reportLocation({ fixes: [fix(HOME, at + 1)] })).rejects.toMatchObject({ status: 401 });
    // The host and the desktop can't mint one.
    await expect(host.locationToken()).rejects.toMatchObject({ status: 403 });

    await p.client.revokeDevice(p.id);
    await expect(loc.reportLocation({ fixes: [fix(HOME, at + 2)] })).rejects.toMatchObject({ status: 401 });
  });

  test("bridges never see where the user is", async () => {
    const hermes = await pair("Hermes", "bridge");
    await expect(hermes.client.location()).rejects.toMatchObject({ status: 403 });
    await expect(hermes.client.places()).rejects.toMatchObject({ status: 403 });
    await expect(hermes.client.savePlace({ name: "Home", ...HOME })).rejects.toMatchObject({ status: 403 });
  });
});

describe("places", () => {
  test("the app saves, moves, renames and deletes places; a name is one place, in any case", async () => {
    const saved = await phone.savePlace({ name: "Home", ...HOME });
    expect(saved).toMatchObject({ name: "Home", radius: 150 });
    const moved = await phone.savePlace({ name: "home", lat: HOME.lat + 0.0001, lon: HOME.lon, radius: 200 });
    expect(moved).toMatchObject({ id: saved.id, name: "Home", radius: 200 });
    expect((await phone.places()).length).toBe(1);

    const office = await phone.savePlace({ name: "Office", lat: 37.3861, lon: -122.0839 });
    await expect(phone.editPlace(office.id, { name: "HOME" })).rejects.toMatchObject({ status: 400 });
    expect(await phone.editPlace(office.id, { name: "Work" })).toMatchObject({ id: office.id, name: "Work" });
    await expect(phone.savePlace({ name: "Tiny", ...HOME, radius: 10 })).rejects.toMatchObject({ status: 400 });
    expect(await phone.deletePlace(office.id)).toEqual({ ok: true });
    await expect(phone.deletePlace(office.id)).rejects.toMatchObject({ status: 404 });
    await expect(phone.editPlace(office.id, { name: "Back" })).rejects.toMatchObject({ status: 404 });
    expect((await phone.places()).map((p) => p.name)).toEqual(["Home"]);
    // What the phone is told to watch comes back with every report.
    expect((await phone.reportLocation({ fixes: [fix(HOME, Date.now() - 20 * MIN)] })).places.map((p) => p.name)).toEqual(["Home"]);
  });

  test("midna's tools save a place where the phone last was, move one there, and delete one", async () => {
    // The phone was last at home (above): "this is my gym" while standing at the gym needs a fix there first.
    await phone.reportLocation({ fixes: [fix(GYM, Date.now() - 15 * MIN)] });
    const gym = await tool("place_save", { name: "Gym", watch: true });
    expect(gym.error).toBe(false);
    expect(gym.json).toMatchObject({ name: "Gym", at: `${GYM.lat.toFixed(5)},${GYM.lon.toFixed(5)}`, radius_m: 150, watched: true, saved_by: "midna" });
    // midna's own places are bookmarks unless it asks the phone to watch them.
    expect((await tool("place_save", { name: "Masjid", lat: 37.35, lon: -122.0, radius_m: 300 })).json).toMatchObject({ name: "Masjid", radius_m: 300, watched: false });
    expect((await tool("place_save", { name: "Masjid", lat: 37.35 })).error).toBe(true);
    // A saved place without coordinates keeps its own; here=true moves it to the phone.
    expect((await tool("place_save", { name: "masjid", radius_m: 250 })).json).toMatchObject({ at: "37.35000,-122.00000", radius_m: 250 });
    expect((await tool("place_save", { name: "Masjid", here: true })).json.at).toBe(gym.json.at);
    expect((await tool("places_list")).json.map((p: { name: string }) => p.name)).toEqual(["Gym", "Home", "Masjid"]);
    const masjid = (await tool("places_list")).json.find((p: { name: string }) => p.name === "Masjid");
    expect((await tool("place_delete", { id: masjid.id })).text).toBe("deleted Masjid");
    expect((await tool("place_delete", { id: masjid.id })).error).toBe(true);
    expect((await phone.places()).map((p) => p.name)).toEqual(["Gym", "Home"]);
  });
});

describe("where the user is", () => {
  test("location_now names the place, since when, and how old the fix is", async () => {
    const now = Date.now();
    await phone.reportLocation({
      fixes: [
        fix(HOME, now - 12 * MIN, { source: "arrive", place: (await phone.places()).find((p) => p.name === "Home")!.id }),
        fix({ lat: HOME.lat + 0.0003, lon: HOME.lon }, now - 5 * MIN),
      ],
    });
    const here = (await tool("location_now")).json;
    expect(here).toMatchObject({ place: "Home", reported: "on a significant move", accuracy_m: 65 });
    expect(here.fix_age).toBe("5 min ago");
    expect(here.there_for).toBe("12 min");
    expect(here.map).toStartWith("https://maps.apple.com/?ll=");
    expect((await phone.location()).place?.name).toBe("Home");
  });

  test("after leaving, midna says so and how far the nearest place is", async () => {
    const homeId = (await phone.places()).find((p) => p.name === "Home")!.id;
    await phone.reportLocation({ fixes: [fix(HOME, Date.now() - 2 * MIN, { source: "leave", place: homeId })] });
    const left = (await tool("location_now")).json;
    expect(left.place).toBeNull();
    expect(left.just_left).toBe("Home");
    expect(left.nearest_place).toBe("Home");
    expect(left.fix_age).toBe("2 min ago");

    await phone.reportLocation({ fixes: [fix({ lat: 37.4, lon: -122.1 }, Date.now() - 1 * MIN)] });
    const away = (await tool("location_now")).json;
    expect(away.place).toBeNull();
    expect(away.nearest_is).toMatch(/^\d+(\.\d)? km away$/);
  });

  test("a fix that arrives late doesn't pass for the latest", async () => {
    const before = (await tool("location_now")).json.fix_at;
    await phone.reportLocation({ fixes: [fix(GYM, Date.now() - 3 * 60 * MIN)] });
    expect((await tool("location_now")).json.fix_at).toBe(before);
  });

  test("location_history lists the fixes in a window, oldest first, with each one's place and why", async () => {
    const all = (await tool("location_history")).json;
    expect(all.total).toBe(all.points.length);
    const ats = all.points.map((p: { at: string }) => p.at);
    expect([...ats].sort()).toEqual(ats);
    const why = all.points.map((p: { why: string }) => p.why);
    expect(why).toContain("arrived at Home");
    expect(why).toContain("left Home");
    expect(why).toContain("app opened");
    expect(all.points.find((p: { why: string }) => p.why === "arrived at Home").place).toBe("Home");

    const latestTwo = (await tool("location_history", { limit: 2 })).json;
    expect(latestTwo.points.length).toBe(2);
    expect(latestTwo.total).toBe(all.total);
    expect(latestTwo.points.at(-1).at).toBe(ats.at(-1));
    expect((await tool("location_history", { from: "2026-01-02", to: "2026-01-01" })).error).toBe(true);
  });

  test("a deleted place's fixes keep its name", async () => {
    const home = (await phone.places()).find((p) => p.name === "Home")!;
    await phone.deletePlace(home.id);
    const points = (await tool("location_history")).json.points;
    expect(points.find((p: { why: string }) => p.why === "left Home").place).toBe("Home");
  });
});

describe("the map", () => {
  test("the app sees every place with ?all=1, bookmarks too; the phone is given only watched ones", async () => {
    const pin = await phone.savePlace({ name: "Kiosk", lat: 37.3, lon: -122.0, radius: 20, watched: false, category: "shop", notes: "cheap coffee" });
    expect(pin).toMatchObject({ watched: false, added_by: "user", radius: 20, category: "shop", notes: "cheap coffee" });
    expect((await phone.allPlaces()).map((p) => p.name)).toContain("Kiosk");
    expect((await phone.places()).map((p) => p.name)).not.toContain("Kiosk");
    const receipt = await phone.reportLocation({ fixes: [fix({ lat: 37.3, lon: -122.0 }, Date.now() - MIN)] });
    expect(receipt.places.map((p) => p.name)).not.toContain("Kiosk");
    // Standing at the bookmark, that's where midna says he is.
    expect((await phone.location()).place?.name).toBe("Kiosk");
    expect((await tool("location_now")).json.place).toBe("Kiosk");
    // Watching it from the map: the phone watches it at no less than 100 m.
    await phone.editPlace(pin.id, { watched: true });
    expect((await phone.places()).find((p) => p.name === "Kiosk")!.radius).toBe(100);
    expect((await phone.allPlaces()).find((p) => p.name === "Kiosk")!.radius).toBe(20);
    await phone.deletePlace(pin.id);
  });

  test("the trail: the fixes of a span, oldest first", async () => {
    const to = Date.now();
    const h = await phone.locationHistory(to - 6 * 60 * MIN, to);
    expect(h.total).toBe(h.points.length);
    expect(h.points.map((p) => p.at)).toEqual([...h.points.map((p) => p.at)].sort((a, b) => a - b));
    expect(h.points.every((p) => p.at >= to - 6 * 60 * MIN)).toBe(true);
  });

  test("the track: the same span cleaned for drawing, while the raw fixes stay as they came", async () => {
    const to = Date.now();
    const from = to - 6 * 60 * MIN;
    // A fix a kilometre off, as a "significant change" one can be.
    await phone.reportLocation({ fixes: [fix({ lat: HOME.lat + 0.008, lon: HOME.lon }, to - 30_000, { accuracy: 1400 })] });
    const raw = await phone.locationHistory(from, to);
    const track = await phone.locationTrack(from, to);
    expect(track).toMatchObject({ from, to, raw: raw.total });
    expect(track.dropped.inaccurate).toBeGreaterThanOrEqual(1);
    expect(raw.points.some((p) => p.accuracy === 1400)).toBe(true);
    const drawn = track.segments.flat();
    expect(drawn.every((v) => Math.abs(v.lat - HOME.lat) < 0.005)).toBe(true);
    // Bridges don't see it, as they don't see the fixes.
    expect(await fetch(`${daemon.url}/v1/location/track`).then((r) => r.status)).toBe(401);
  });

  test("suggestion kinds are muted from the app, and suggest keeps to the mutes and the limits", async () => {
    const view = await phone.suggestions();
    expect(view.kinds.map((k) => k.kind)).toEqual(["prayer", "errand", "leave_now", "nearby", "other"]);
    expect((await phone.setSuggestionMutes(["nearby"])).kinds.find((k) => k.kind === "nearby")!.muted).toBe(true);
    expect((await tool("suggest", { kind: "nearby", text: "a café near you" })).text).toMatch(/^not sent: the user muted nearby/);
    expect((await tool("suggest", { kind: "errand", text: "Daiso's 200 m away: the HDMI cable?" })).text).toBe("sent");
    expect((await tool("suggest", { kind: "other", text: "again" })).text).toMatch(/^not sent: .*30 min apart/);
    expect((await phone.suggestions()).recent.map((r) => r.text)).toEqual(["Daiso's 200 m away: the HDMI cable?"]);
    await phone.setSuggestionMutes([]);
    // A bridge can't see or set them.
    const bridge = await pair("hermes", "bridge");
    await expect(bridge.client.suggestions()).rejects.toMatchObject({ status: 403 });
  });

  test("midna saves a bookmark with its kind, notes and an errand; place search says how to set it up without a key", async () => {
    const saved = (await tool("place_save", { name: "다이소 관평점", lat: 36.4262, lon: 127.3926, category: "shop", notes: "he needs cables", errand: "HDMI cable", ref: "kakao:1" })).json;
    expect(saved).toMatchObject({ watched: false, category: "shop", radius_m: 40, notes: "he needs cables", errand: "HDMI cable", ref: "kakao:1", saved_by: "midna" });
    expect((await tool("places_list", { watched: false })).json.map((p: { name: string }) => p.name)).toContain("다이소 관평점");
    expect((await tool("places_nearby", { query: "PC방", near: "36.4258,127.3921" })).text).toMatch(/Kakao REST API key/);
    expect((await tool("places_nearby", { query: "cafe", near: "37.33,-122.03" })).text).toMatch(/Korea only/);
    await tool("place_delete", { id: saved.id });
  });
});

describe("the day's task list", () => {
  test("midna sends a list as a block; the app ticks, adds, reorders and drops; every change is an event; midna sees the ticks", async () => {
    const events: Array<{ type: string; date?: string }> = [];
    const off = daemon.store.bus.on((e) => void events.push(e as never));
    const sent = (await tool("day_list", { date: "2026-12-07", add: ["Read 30 pages", "Gym"] })).json;
    expect(sent).toMatchObject({ date: "2026-12-07", done: 0, total: 2 });
    expect(sent.block).toBe("```midna:tasklist 2026-12-07\n- [ ] Read 30 pages\n- [ ] Gym\n```");
    const [read, gym] = sent.tasks as Array<{ id: number }>;
    expect(await phone.editTask(read!.id, { done: true })).toMatchObject({ id: read!.id, done: true });
    const added = await phone.addDayTask({ title: "Call 엄마", date: "2026-12-07" });
    expect((await phone.orderDay("2026-12-07", [added.id, gym!.id])).tasks.map((t) => t.title)).toEqual(["Call 엄마", "Gym", "Read 30 pages"]);
    await phone.dropTask(gym!.id);
    expect(await phone.dayList("2026-12-07")).toMatchObject({ done: 1, total: 2 });
    expect(events.filter((e) => e.type === "tasks").length).toBeGreaterThanOrEqual(5);
    expect(events.every((e) => e.type !== "tasks" || e.date === "2026-12-07")).toBe(true);
    // midna ticking it is a change the apps hear of too.
    events.length = 0;
    await tool("task_save", { id: added.id, status: "done" });
    expect(events).toContainEqual({ type: "tasks", date: "2026-12-07" });
    expect((await tool("day_list", { date: "2026-12-07" })).json).toMatchObject({ done: 2, total: 2 });
    await expect(phone.editTask(999_999, { done: true })).rejects.toMatchObject({ status: 404 });
    await expect(phone.dayList("tomorrow")).rejects.toMatchObject({ status: 400 });
    off();
  });
});

describe("evidence and turn-downs", () => {
  test("remember with his words, memory_said again and against, recall shows it; turned_down notes and retires", async () => {
    const r = (await tool("remember", { content: "Justin wants short replies", kind: "preference", importance: 6, quote: "keep it short" })).text;
    const id = Number(r.replace("remembered #", ""));
    expect((await tool("memory_said", { id, quote: "always short pls" })).json).toMatchObject({ support: 2, strength: "strong" });
    expect((await tool("memory_said", { id, quote: "long is fine today", against: true })).json).toMatchObject({ support: 1, said_against: 1 });
    expect((await tool("recall", { query: "short replies" })).json[0]).toMatchObject({ id, said: "2× for, 1× against", last_said: "long is fine today" });
    const noted = (await tool("turned_down", { tried: "a weekly report email", said: "nah I don't read email", instead: "a line in chat" })).text;
    expect(noted).toMatch(/^noted #\d+$/);
    expect((await tool("turned_down", { retire: Number(noted.slice(7)) })).error).toBe(true);
    expect((await tool("turned_down", { retire: Number(noted.slice(7)), why: "he asked for it" })).text).toBe(`retired #${noted.slice(7)}`);
  });
});
