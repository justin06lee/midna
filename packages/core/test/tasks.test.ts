import { expect, test } from "bun:test";
import { Store, contextSections, dayOf } from "../src/index.ts";

test("a day's list keeps its order, takes new tasks at the end, and shows in the context with its progress", () => {
  const s = Store.open(":memory:");
  s.updateSettings({ timezone: "Asia/Seoul" });
  const now = Date.UTC(2026, 11, 7, 1); // 10:00 in Seoul
  const day = dayOf(now, "Asia/Seoul");
  expect(day).toBe("2026-12-07");
  const [a, b, c] = ["Read 30 pages", "Gym", "Call 엄마"].map((title) => s.planning.putOnDay(s.planning.saveTask({ title }).id, day));
  expect(s.planning.dayTasks(day).map((t) => t.title)).toEqual(["Read 30 pages", "Gym", "Call 엄마"]);
  s.planning.orderDay(day, [c!.id, a!.id]);
  expect(s.planning.dayTasks(day).map((t) => t.id)).toEqual([c!.id, a!.id, b!.id]);
  s.planning.saveTask({ status: "done" }, b!.id);
  expect(s.planning.dayList(day)).toMatchObject({ date: day, done: 1, total: 3 });
  // Putting it on again keeps its place; a dropped one leaves the list.
  s.planning.putOnDay(a!.id, day);
  expect(s.planning.dayTasks(day).map((t) => t.id)).toEqual([c!.id, a!.id, b!.id]);
  s.planning.saveTask({ status: "dropped" }, c!.id);
  const today = contextSections(s, now).find((x) => x.title === "Today's list")!;
  expect(today.body).toBe(`2026-12-07: 1/2 done (the user ticks them in the app)\n- [ ] #${a!.id} Read 30 pages\n- [x] #${b!.id} Gym`);
  expect(contextSections(s, now + 86_400_000).find((x) => x.title === "Today's list")!.body).toBe("");
  s.close();
});
