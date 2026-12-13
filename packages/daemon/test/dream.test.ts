import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CHECK_REASON, DREAM_REASON, type DreamStats } from "@midna/core";
import { BrainError, DEEP_MODEL, DREAM_ASKED, DREAM_MODEL, DREAM_TOOLS, type Brain, type BrainRun } from "@midna/agent";
import { MidnaClient } from "@midna/protocol";
import { readFileSync } from "node:fs";
import { startDaemon, type RunningDaemon } from "../src/index.ts";

/**
 * The nightly dream end to end (docs/memory.md): the 02:00 wakeup, its one
 * model turn with its own prompt in ask mode, only read-only tools served to
 * it, its verdicts applied under core's guards, the report kept, and the
 * morning brief told only when it matters. The model is a stand-in that
 * answers with the verdicts each test gives it.
 */

const runs: BrainRun[] = [];
let answer: (run: BrainRun, tools: Client) => Promise<string> = async () => "[]";

const fakeBrain: Brain = async (run) => {
  runs.push(run);
  const tools = new Client({ name: "fake-brain", version: "0" });
  await tools.connect(new StreamableHTTPClientTransport(new URL(run.mcp.url), { requestInit: { headers: { authorization: `Bearer ${run.mcp.token}` } } }));
  try {
    return { text: await answer(run, tools), sessionId: `s-${runs.length}`, sessionCostUsd: 0.04 * runs.length };
  } finally {
    await tools.close();
  }
};

let home: string;
let daemon: RunningDaemon;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "midna-dream-"));
  daemon = await startDaemon({ home, port: 17000 + Math.floor(Math.random() * 20000), brain: fakeBrain, tickMs: 50, introDelayMs: -1 });
  daemon.store.updateSettings({ quietHours: null, model: "claude:opus", timezone: "Asia/Seoul" });
});

afterAll(async () => {
  await daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

const DAY = 86_400_000;
/** The dream's own wakeup, due now: the scheduler runs it. */
const dreamNow = () => {
  const w = daemon.store.db.query("SELECT id FROM wakeups WHERE reason = $r AND status = 'pending'").get({ r: DREAM_REASON }) as { id: number };
  daemon.store.db.query("UPDATE wakeups SET due_at = $now WHERE id = $id").run({ now: Date.now(), id: w.id });
};
async function until<T>(what: string, fn: () => T | undefined | null | false, ms = 5_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
    const v = fn();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("the memory dream", () => {
  test("scheduled at 02:00 in place of the old upkeep", () => {
    const rows = daemon.store.db.query("SELECT reason, kind, cron FROM wakeups WHERE kind IN ('ritual','system') AND status = 'pending' ORDER BY reason").all();
    expect(rows).toContainEqual({ reason: "memory dream", kind: "system", cron: "0 2 * * *" });
    expect(rows.map((r) => (r as { reason: string }).reason)).not.toContain("memory maintenance");
  });

  test("one model turn reads tonight's facts with only read-only tools; its verdicts are applied, and the report kept", async () => {
    const s = daemon.store;
    const task = s.planning.saveTask({ title: "Renew the passport" });
    s.planning.saveTask({ status: "done" }, task.id);
    const stale = s.memory.remember({ content: "Still has to renew the passport", kind: "context", importance: 7, links: [{ entity: "task", id: task.id }] }, Date.now() - 12 * DAY);
    const pinned = s.memory.remember({ content: "Lives in Seoul", kind: "identity", importance: 9, pinned: true }, Date.now() - 60 * DAY);
    const ok = s.memory.remember({ content: "Brother is called Daniel", kind: "relationship", importance: 6 }, Date.now() - 30 * DAY);
    const copy1 = s.memory.remember({ content: "Prefers deep work before noon", kind: "preference", importance: 5 }, Date.now() - 20 * DAY);
    const copy2 = s.memory.remember({ content: "Prefers deep work before noon.", kind: "preference", importance: 5 }, Date.now() - 2 * DAY);
    let served: string[] = [];
    let mutated = "";
    answer = async (run, tools) => {
      served = (await tools.listTools()).tools.map((t) => t.name).sort();
      // A mutating tool isn't there to call.
      mutated = String(((await tools.callTool({ name: "memory_forget", arguments: { id: ok.id, reason: "x" } })) as { content: Array<{ text: string }> }).content[0]?.text);
      return `Checked.\n\`\`\`json\n${JSON.stringify([
        { id: stale.id, action: "archive", reason: "the task is done: status lives in the task", evidence: `task #${task.id} is done` },
        { id: pinned.id, action: "revise", content: "Lives in San Francisco", reason: "contradicted by a message" },
        { id: ok.id, action: "verify", reason: "said again", evidence: "the user said on Dec 2 'my brother Daniel'" },
      ])}\n\`\`\``;
    };
    const before = runs.length;
    dreamNow();
    const dream = await until("the dream", () => s.dreams.latest());
    const run = runs[before]!;
    expect(runs.length).toBe(before + 1);
    expect(run).toMatchObject({ model: DREAM_MODEL, mode: "ask" });
    expect(run.systemPrompt).toStartWith("You are the memory keeper of midna");
    expect(run.prompt).toContain(`### #${stale.id}: Still has to renew the passport`);
    expect(run.prompt).toContain(`about task #${task.id} "Renew the passport": done`);
    // No state note, no ledger: the packet is the whole prompt.
    expect(run.prompt).not.toContain("# Current state");
    expect(run.ledger).toBeUndefined();
    expect(served).toEqual([...DREAM_TOOLS].sort());
    expect(mutated).toMatch(/not found|unknown/i);
    expect(s.memory.get(ok.id)!.archived_at).toBeNull();

    // The verdicts, under the guards.
    expect(s.memory.get(stale.id)!.archive_reason).toBe("dream: the task is done: status lives in the task");
    expect(s.memory.get(pinned.id)).toMatchObject({ archived_at: null, content: "Lives in Seoul" });
    expect(s.memory.get(pinned.id)!.flag).toContain('would revise to "Lives in San Francisco"');
    expect(s.memory.get(ok.id)!.verified_by).toBe("dream: the user said on Dec 2 'my brother Daniel'");
    // The free part: the older copy archived before the model ran.
    expect(s.memory.get(copy1.id)!.archive_reason).toBe(`dream: duplicate of #${copy2.id}`);

    expect(dream).toMatchObject({ model: DREAM_MODEL, notable: 1, error: null });
    expect(dream.cost_usd).toBeCloseTo(0.04 * runs.length, 5);
    const stats = JSON.parse(dream.stats!) as DreamStats;
    expect(stats).toMatchObject({ duplicates: 1, wrong: 1, flagged: 1 });
    expect(stats.reviewed).toBeGreaterThanOrEqual(3);
    expect(dream.report).toContain(`- archived #${stale.id} "Still has to renew the passport": the task is done: status lives in the task`);
    expect(dream.report).toContain(`- flagged pinned #${pinned.id} "Lives in Seoul" for the user`);
    // The dream comes round again tomorrow night.
    await until("next dream", () => daemon.store.db.query("SELECT 1 FROM wakeups WHERE reason = $r AND status = 'pending'").get({ r: DREAM_REASON }));
  });

  test("the morning brief hears of a notable dream; recall cites and dates what it returns", async () => {
    const s = daemon.store;
    let brief = "";
    let recalled: Array<Record<string, unknown>> = [];
    answer = async (run, tools) => {
      if (run.prompt.includes("Morning brief")) {
        recalled = JSON.parse(((await tools.callTool({ name: "recall", arguments: { query: "brother daniel" } })) as { content: Array<{ text: string }> }).content[0]!.text);
        const report = JSON.parse(((await tools.callTool({ name: "memory_dream_report", arguments: {} })) as { content: Array<{ text: string }> }).content[0]!.text);
        expect(report.flagged.map((f: { content: string }) => f.content)).toEqual(["Lives in Seoul"]);
        brief = run.prompt;
      }
      return "ok";
    };
    s.schedule.add({ dueAt: Date.now(), reason: "morning brief", kind: "ritual", createdBy: "system", tz: "Asia/Seoul" });
    await until("the brief", () => brief);
    expect(brief).toContain("Last night's memory dream changed something that may matter");
    expect(brief).toContain("flagged pinned");
    expect(recalled[0]).toMatchObject({ content: "Brother is called Daniel", confidence: "high", age: "4 weeks ago" });
    expect(String(recalled[0]!.verified)).toStartWith("today, by dream: the user said on Dec 2");
  });

  test("a turn that runs past its tool calls is stopped, and nothing it would say is applied", async () => {
    const s = daemon.store;
    const f = s.memory.remember({ content: "Has a dentist appointment on Friday", kind: "context", importance: 4 }, Date.now() - 9 * DAY);
    answer = async (run) => {
      for (let i = 0; i < 16; i++) run.onActivity?.("mcp__midna__recall");
      await new Promise((_, reject) => run.signal!.addEventListener("abort", () => reject(new BrainError("claude turn interrupted")), { once: true }));
      return `[{"id": ${f.id}, "action": "archive", "reason": "too late"}]`;
    };
    const last = s.dreams.latest()!.id;
    dreamNow();
    const dream = await until("the dream", () => (s.dreams.latest()!.id !== last ? s.dreams.latest() : null));
    expect(s.memory.get(f.id)!.archived_at).toBeNull();
    expect(dream.report).toContain("ran past its 15 tool calls or 10 minutes and was stopped");
  });

  test("a model answer that isn't verdicts changes nothing, and says so", async () => {
    const s = daemon.store;
    const f = s.memory.remember({ content: "Is going to Busan next weekend", kind: "context", importance: 4 }, Date.now() - 9 * DAY);
    answer = async () => "I couldn't decide.";
    const last = s.dreams.latest()!.id;
    dreamNow();
    const dream = await until("the dream", () => (s.dreams.latest()!.id !== last ? s.dreams.latest() : null));
    expect(s.memory.get(f.id)!.archived_at).toBeNull();
    expect(dream.report).toContain("the model pass was skipped: its answer wasn't the JSON asked for, so nothing changed");
    expect(dream.notable).toBe(0);
  });

  test("friction in the conversation since the last run: memory and playbook fixes applied, the rest filed; run again, nothing new is read", async () => {
    const s = daemon.store;
    const client = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
    const say = (role: "user" | "midna", text: string) => s.log.addMessage({ conversationId: "main", role, text, client: role === "user" ? "imsg" : "chat", seen: true }).id;
    const q = say("user", "can caveira's traction help us get Korean funding?");
    const a = say("midna", "Nova is a good fit, and you keep the IP.");
    const angry = say("user", "no, I asked about caveira's traction, not Nova. read the question");
    const inbox = say("user", "and send it from the caveira inbox, not my personal one");
    let packetSeen = "";
    answer = async (run) => {
      packetSeen = run.prompt;
      return JSON.stringify({
        facts: [],
        friction: [
          { messages: [q, a, angry], what: "answered about Nova when asked about caveira's traction", cause: "misread_question", fix: { kind: "playbook", content: "When Justin asks about funding for caveira, answer from caveira's own traction first" } },
          { messages: [inbox], what: "sent from the personal inbox", cause: "wrong_tool_or_account", fix: { kind: "memory", content: "Justin sends caveira mail from the caveira inbox, never his personal one" } },
          { messages: [angry], what: "no check of what was asked before answering", cause: "misread_question", fix: { kind: "prompt", content: "Restate the question in one line before a long answer" } },
          { messages: [999999], what: "old news", cause: "other", fix: { kind: "memory", content: "should not land" } },
        ],
      });
    };
    const before = runs.length;
    const r = await client.dream();
    expect(runs.length).toBe(before + 1);
    expect(packetSeen).toContain(`[#${angry}]`);
    expect(packetSeen).toContain("USER (via imsg): no, I asked about caveira's traction");
    const playbook = s.memory.live().find((f) => f.content.startsWith("When Justin asks about funding"))!;
    expect(playbook).toMatchObject({ kind: "procedure", importance: 8, verified_by: `the user (message #${angry})` });
    expect(s.memory.live().some((f) => f.content.startsWith("Justin sends caveira mail"))).toBe(true);
    expect(s.memory.live().some((f) => f.content === "should not land")).toBe(false);
    expect(r.work.map((w) => w.fix)).toEqual(["Restate the question in one line before a long answer"]);
    expect(r.dream!.report).toContain("friction #");
    expect(r.dream!.report).toContain("→ playbook #");
    expect(r.dream!.report).toContain("→ filed for midna's developer");
    expect(r.dream!.report).toMatch(/Friction: 3 found in 4 new message\(s\)/);
    // The playbook is in every turn's context from now on.
    const { contextSections } = await import("@midna/core");
    expect(contextSections(s, Date.now()).find((x) => x.title.startsWith("Your playbook"))!.body).toContain("When Justin asks about funding");

    // Again at once: nothing new to read, no model turn, nothing spent.
    const again = await client.dream();
    expect(runs.length).toBe(before + 1);
    expect(again.dream!.report).toContain("the model pass was skipped: nothing new since the last run");
    expect(again.dream!.costUsd).toBeNull();

    // A repeat of an entry counts on it, and is worth the morning brief.
    const first = s.friction.recent(10).find((f) => f.fix_kind === "playbook")!;
    const repeat = say("user", "again you talked about Nova. caveira's traction!");
    answer = async () => JSON.stringify({ facts: [], friction: [{ messages: [repeat], what: "Nova again", cause: "misread_question", recurs: first.id, fix: { kind: "playbook", revise: playbook.id, content: "When Justin asks about funding for caveira, answer only from caveira's own traction; never bring up Nova unless he does" } }] });
    const third = await client.dream();
    expect(s.friction.get(first.id)!.recurred).toBe(1);
    expect(third.dream!.notable).toBe(true);
    expect(s.memory.get(playbook.id)!.superseded_by).not.toBeNull();
    expect(third.dream!.report).toContain(`repeats #${first.id}`);
  });

  test("remember refuses status as context and a second copy of a fact, confirms one said again, and holds pins to their rules", async () => {
    const s = daemon.store;
    const out: Record<string, { text: string; error: boolean }> = {};
    answer = async (run, tools) => {
      if (run.systemPrompt.startsWith("You are the memory keeper")) return JSON.stringify({ facts: [], friction: [] });
      const call = async (key: string, args: Record<string, unknown>, name = "remember") => {
        const r = (await tools.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
        out[key] = { text: r.content[0]!.text, error: !!r.isError };
      };
      await call("status", { content: "Still has to send the visa form this week", kind: "context", importance: 6 });
      await call("durable", { content: "Still has to send the visa form this week", kind: "context", importance: 6, durable: true });
      await call("first", { content: "Takes the 7:40 bus to the lab on weekdays", kind: "pattern", importance: 5 });
      await call("again", { content: "takes the 7:40 bus to the lab on weekdays", kind: "pattern", importance: 5, confirmed: true });
      await call("near", { content: "Takes the 7:40 bus to the lab on most weekdays", kind: "preference", importance: 5 });
      await call("distinct", { content: "Takes the 7:40 bus to the lab on most weekdays", kind: "preference", importance: 5, distinct: true });
      await call("pinctx", { content: "Is in Busan for the weekend", kind: "context", importance: 5, pinned: true });
      return "ok";
    };
    s.schedule.add({ dueAt: Date.now(), reason: "try the write guard", tz: "Asia/Seoul" });
    await until("the calls", () => (out.pinctx ? out : null));
    expect(out.status).toMatchObject({ error: true });
    expect(out.status!.text).toContain("task, commitment, calendar event or note");
    expect(out.durable!.error).toBe(false);
    const bus = s.memory.live().find((f) => f.content.startsWith("Takes the 7:40 bus to the lab on weekdays"))!;
    expect(out.again!.text).toBe(`already remembered as #${bus.id}, confirmed today`);
    expect(s.memory.get(bus.id)!.verified_at).not.toBeNull();
    expect(out.near).toMatchObject({ error: true });
    expect(out.near!.text).toContain(`memory_revise #${bus.id}`);
    expect(out.distinct!.error).toBe(false);
    expect(out.pinctx).toMatchObject({ error: true });
    expect(out.pinctx!.text).toContain("context isn't pinned");
  });

  test("the memory_dream tool sets the dream going after the turn; one at a time", async () => {
    const s = daemon.store;
    const said = s.log.addMessage({ conversationId: "main", role: "user", text: "you keep forgetting my brother's name", client: "chat", seen: true }).id;
    const last = s.dreams.latest()!.id;
    let replies: string[] = [];
    // The dream's model turn waits until the second ask is in, so the dream is still going when it comes.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    answer = async (run, tools) => {
      if (run.systemPrompt.startsWith("You are the memory keeper")) {
        await held;
        return JSON.stringify({ facts: [], friction: [] });
      }
      const call = async () => ((await tools.callTool({ name: "memory_dream", arguments: {} })) as { content: Array<{ text: string }> }).content[0]!.text;
      const first = await call();
      // The scheduler takes the asked dream up while this turn goes on (it did on the Jetson): a second ask then still finds it.
      await until("the asked dream taken up", () => s.schedule.ritual(DREAM_ASKED)?.status === "running");
      replies = [first, await call()];
      release();
      return "ok";
    };
    s.schedule.add({ dueAt: Date.now(), reason: "check on the brother thing", tz: "Asia/Seoul" });
    await until("both asks", () => replies.length === 2);
    const dream = await until("the dream", () => (s.dreams.latest()!.id !== last ? s.dreams.latest() : null));
    await Bun.sleep(200);
    // One dream, not two.
    expect((s.db.query("SELECT COUNT(*) AS n FROM dreams WHERE id > $last").get({ last }) as { n: number }).n).toBe(1);
    expect(replies[0]).toContain("the dream starts in a moment");
    expect(replies[1]).toContain("already on its way");
    expect(JSON.parse(dream.stats!).messages).toBeGreaterThanOrEqual(1);
    expect(s.friction.cursor(s)).toBeGreaterThanOrEqual(said);
  });

  test("every ask is judged: the triage labels them all, the careful model takes the hard one, a silent failure gets a check, and the brief hears of it", async () => {
    const s = daemon.store;
    const client = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
    const say = (role: "user" | "midna", text: string) => s.log.addMessage({ conversationId: "main", role, text, client: role === "user" ? "imsg" : "chat", seen: true }).id;
    const q1 = say("user", "what's on today?");
    say("midna", "Gym at 7, then the funding call.");
    const q2 = say("user", "move gym to 8");
    const r2 = say("midna", "Should I move it to 8am or 8pm?");
    const q3 = say("user", "8pm obviously, like always");
    say("midna", "Moved to 20:00.");
    // Tonight's study round died, and nobody said so.
    const study = s.schedule.add({ dueAt: Date.now(), reason: "Run tonight's study round", tz: "Asia/Seoul" });
    s.db.query("UPDATE wakeups SET status = 'failed', fired_at = $at WHERE id = $id").run({ at: Date.now(), id: study.id });
    await Bun.sleep(5);
    let triage = "";
    let careful: BrainRun | null = null;
    answer = async (run) => {
      if (run.systemPrompt.startsWith("You are the memory keeper")) {
        triage = run.prompt;
        return JSON.stringify({
          facts: [],
          asks: [
            { ask: q1, label: "one_go" },
            { ask: q2, label: "clarified", cause: "needless_question", what: "asked am or pm", hard: true },
            { ask: q3, label: "one_go" },
          ],
          friction: [
            { messages: [q2, r2], what: "the triage's guess", cause: "other", fix: { kind: "memory", content: "should be replaced by the careful pass" } },
            { failures: [`wakeup #${study.id}`], what: "the study round failed and nobody said", cause: "silent_failure", fix: { kind: "check", content: "See that tonight's study round ran; if it didn't, tell Justin why", inHours: 20 } },
          ],
        });
      }
      if (run.systemPrompt.startsWith("You are the careful half")) {
        careful = run;
        return JSON.stringify({ friction: [{ messages: [q2, r2, q3], what: "asked am or pm though the gym is always in the evening", cause: "needless_question", fix: { kind: "playbook", content: "When Justin moves the gym, it's the evening unless he says otherwise" }, quote: "8pm obviously" }] });
      }
      return "ok";
    };
    const r = await client.dream();
    expect(triage).toContain(`## Ask #${q2}\n`);
    expect(triage).toContain("(noticed: midna's last word asks the user a question");
    expect(triage).toContain(`- wakeup #${study.id}`);
    // Only the hard ask goes to the careful model, in full.
    expect(careful).not.toBeNull();
    expect(careful!).toMatchObject({ model: DEEP_MODEL, mode: "ask" });
    expect(careful!.prompt).toContain(`## Ask #${q2}: the triage says clarified (needless_question): asked am or pm`);
    expect(careful!.prompt).not.toContain(`## Ask #${q1}`);
    // Its finding stands in place of the triage's for that ask.
    expect(s.memory.live().some((f) => f.content === "should be replaced by the careful pass")).toBe(false);
    const rule = s.memory.live().find((f) => f.content.startsWith("When Justin moves the gym"))!;
    expect(rule.kind).toBe("procedure");
    expect(s.evidence.of(rule.id)).toMatchObject({ for: 1, said: "8pm obviously" });
    // The silent failure's fix: a check, a wakeup for later.
    const check = s.db.query("SELECT due_at, created_by FROM wakeups WHERE reason LIKE $r AND status = 'pending'").get({ r: `${CHECK_REASON}%` }) as { due_at: number; created_by: string };
    expect(check.created_by).toBe("dream");
    expect(check.due_at).toBeGreaterThan(Date.now() + 19 * 3_600_000);
    // Every ask labelled and kept; the measure.
    const kept = s.db.query("SELECT first_message, label, friction_id FROM exchanges ORDER BY first_message").all() as Array<{ first_message: number; label: string; friction_id: number | null }>;
    expect(kept.map((k) => [k.first_message, k.label])).toEqual([
      [q1, "one_go"],
      [q2, "clarified"],
      [q3, "one_go"],
    ]);
    expect(kept[1]!.friction_id).not.toBeNull();
    const stats = JSON.parse((s.dreams.latest()!).stats!) as DreamStats;
    expect(stats).toMatchObject({ asks: 3, oneGo: 2, silentFailures: 1, deep: 1 });
    expect(stats.oneGoNews).toBe("1 piece(s) of work failed overnight and nobody told the user");
    expect(r.dream!.report).toContain("One go: 2 of 3 ask(s) done in one go (67%)");
    expect(r.dream!.report).toContain(`- ask #${q2} clarified (needless_question): asked am or pm`);
    expect(r.dream!.model).toBe(`${DREAM_MODEL}+${DEEP_MODEL}`);
    expect(r.dream!.report).toContain(`Model: ${DREAM_MODEL} for every ask, ${DEEP_MODEL} for 1 hard one(s)`);

    // The morning brief gets a line on it.
    let brief = "";
    answer = async (run) => {
      if (run.prompt.includes("Morning brief")) brief = run.prompt;
      return "ok";
    };
    s.schedule.add({ dueAt: Date.now(), reason: "morning brief", kind: "ritual", createdBy: "system", tz: "Asia/Seoul" });
    await until("the brief", () => brief);
    expect(brief).toContain("How well you've been understanding the user, from the dream's review of every ask: 1 piece(s) of work failed overnight and nobody told the user.");

    // The next run judges the last ask again, with what came after it, and counts it once.
    const q4 = say("user", "wait, did you move it to 20:00 on the calendar too?");
    let again = "";
    answer = async (run) => {
      if (run.systemPrompt.startsWith("You are the memory keeper")) {
        again = run.prompt;
        return JSON.stringify({ facts: [], asks: [{ ask: q3, label: "redo", cause: "incomplete" }, { ask: q4, label: "one_go" }], friction: [] });
      }
      return "ok";
    };
    // (The stand-in's costs climb run by run: tonight's budget is reset so the model pass runs.)
    s.db.query("UPDATE dreams SET cost_usd = 0").run();
    await client.dream();
    expect(again).toContain(`## Ask #${q3} (judged last time: one_go`);
    expect(s.db.query("SELECT label, cause FROM exchanges WHERE first_message = $q").all({ q: q3 })).toEqual([{ label: "redo", cause: "incomplete" }]);
  });

  test("past the day's budget only the free part runs", async () => {
    const s = daemon.store;
    s.db.query("UPDATE dreams SET cost_usd = 2 WHERE id = (SELECT MAX(id) FROM dreams)").run();
    s.log.addMessage({ conversationId: "main", role: "user", text: "one more thing", client: "chat", seen: true });
    const before = runs.length;
    const client = new MidnaClient(daemon.url, readFileSync(join(home, "host.token"), "utf8").trim());
    const r = await client.dream();
    expect(runs.length).toBe(before);
    expect(r.dream!.report).toMatch(/the dreams of the last 24 hours spent \$\d+\.\d\d, past the \$1\.50 a day they may/);
  });
});
