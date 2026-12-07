import { expect, test } from "bun:test";
import { MAIN, Store, applyFriction, contextSections, strengthOf } from "../src/index.ts";

const fresh = () => {
  const s = Store.open(":memory:");
  s.updateSettings({ timezone: "Asia/Seoul" });
  return s;
};
const section = (s: Store, title: string, now = Date.now()) => contextSections(s, now).find((x) => x.title.startsWith(title))!.body;

test("strength is counted from what the user said: once a lean, twice or with 'always' strong, four times hard", () => {
  expect(strengthOf(1, ["short replies please"])).toBe("lean");
  expect(strengthOf(1, ["always keep it short"])).toBe("strong");
  expect(strengthOf(2, ["a", "b"])).toBe("strong");
  expect(strengthOf(4, [])).toBe("hard");
  expect(strengthOf(-1, ["never"])).toBe("lean");
});

test("a fact said four times is a rule in the playbook; said otherwise until nothing holds it, it's flagged, never removed", () => {
  const s = fresh();
  const f = s.memory.remember({ content: "Justin wants replies in 1–3 lines", kind: "preference", importance: 5 });
  for (const q of ["keep it short", "too long", "shorter", "bro just 2 lines"]) s.evidence.add(f.id, { quote: q });
  expect(s.evidence.of(f.id)).toMatchObject({ support: 4, strength: "hard", said: "bro just 2 lines" });
  expect(section(s, "Your playbook")).toBe(`- #${f.id} Justin wants replies in 1–3 lines (said 4×)`);
  expect(section(s, "What you know")).not.toContain(`#${f.id} `);

  const g = s.memory.remember({ content: "Justin prefers dark mode", kind: "preference", importance: 4 });
  s.evidence.add(g.id, { quote: "dark mode" });
  expect(s.evidence.add(g.id, { quote: "actually light mode is better" , against: true })).toMatchObject({ support: 0, against: 1 });
  expect(s.memory.get(g.id)).toMatchObject({ flag: 'the user said otherwise: "actually light mode is better"', archived_at: null });
  expect(() => s.evidence.add(g.id, { quote: "  " })).toThrow();
  s.close();
});

test("turn-downs are shown every turn until retired with a reason", () => {
  const s = fresh();
  const t = s.evidence.turnDown({ tried: "Nova + IP ownership for caveira funding", said: "no, caveira's own traction", instead: "caveira's traction" });
  expect(section(s, "Tried and turned down")).toMatch(/^- #\d+ Nova \+ IP ownership for caveira funding — they said: "no, caveira's own traction" → went with: caveira's traction \(\d{4}-\d{2}-\d{2}\)$/);
  expect(s.evidence.retire(t.id, "he asked about Nova again")).toBe(true);
  expect(s.evidence.retire(t.id, "again")).toBe(false);
  expect(section(s, "Tried and turned down")).toBe("");
  s.close();
});

test("the dream's friction quote counts only if the user said it; it backs the new fact and goes against the one revised; a decline is a turn-down", () => {
  const s = fresh();
  const old = s.memory.remember({ content: "Usage limits count from signup", kind: "world", importance: 5 });
  const m = s.log.addMessage({ conversationId: MAIN, role: "user", text: "no, the limits reset weekly from the first use, not signup", client: "mobile", seen: true });
  const [ok, made] = applyFriction(s, [
    { messages: [m.id], what: "stated limits wrong", cause: "unverified", fix: { kind: "memory", content: "Claude usage limits reset weekly from first use", revise: old.id }, quote: "the limits reset weekly from the first use" },
    { messages: [m.id], what: "made up words", cause: "other", fix: { kind: "memory", content: "Something else" }, quote: "words he never said" },
  ], [m.id], null, Date.now());
  expect(ok!.applied).toMatch(/^revised #\d+ → #\d+$/);
  const next = Number(ok!.applied.split("#").at(-1));
  expect(s.evidence.of(next)).toMatchObject({ for: 1, said: "the limits reset weekly from the first use" });
  expect(s.evidence.of(old.id)).toMatchObject({ against: 1 });
  const other = Number(made!.applied.split("#").at(-1));
  expect(s.evidence.of(other).for).toBe(0);

  const [d] = applyFriction(s, [{ messages: [m.id], what: "offered the wrong thing", cause: "misread_question", fix: { kind: "none" }, quote: "not signup", declined: { tried: "explaining signup-based limits", instead: "weekly reset" } }], [m.id], null, Date.now());
  expect(d!.applied).toMatch(/turn-down #\d+/);
  expect(s.evidence.turnedDown()[0]).toMatchObject({ tried: "explaining signup-based limits", said: "not signup", instead: "weekly reset" });
  s.close();
});
