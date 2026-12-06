import { z } from "zod";

/**
 * The day's task list (docs/tasks.md): tasks in midna's database that
 * belong to one day, in the user's order, ticked from chat, the Today tab
 * or by midna. Separate from the calendar's timed blocks. After 0.13.19.
 */

/** A day, as the user's calendar names it: "2026-12-07". */
export const DayDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a day is YYYY-MM-DD");

export interface DayTask {
  id: number;
  title: string;
  notes: string | null;
  done: boolean;
  /** Its place in the day's order, from 0. */
  position: number;
  /** Who will do it: the user, or midna itself. */
  owner: "user" | "midna";
  done_at: number | null;
}

/** GET /v1/tasks/day?date=: a day's list, in order, and how far along it is. */
export interface DayList {
  date: string;
  tasks: DayTask[];
  done: number;
  total: number;
}

/** POST /v1/tasks/day: a new task on a day's list (today's, without a date), at its end. */
export const DayTaskAdd = z.object({ title: z.string().trim().min(1).max(300), date: DayDate.optional(), notes: z.string().trim().max(2000).optional() });
export type DayTaskAdd = z.infer<typeof DayTaskAdd>;

/** PATCH /v1/tasks/:id: tick or untick it, rename it, change its notes. */
export const DayTaskPatch = z
  .object({ title: z.string().trim().min(1).max(300).optional(), done: z.boolean().optional(), notes: z.string().trim().max(2000).nullable().optional() })
  .refine((p) => Object.values(p).some((v) => v !== undefined), "nothing to change");
export type DayTaskPatch = z.infer<typeof DayTaskPatch>;

/** PUT /v1/tasks/day/:date/order: the day's tasks in their new order. */
export const DayOrder = z.object({ ids: z.array(z.number().int().positive()).max(500) });
export type DayOrder = z.infer<typeof DayOrder>;

/**
 * A component in a message: a fenced block whose info string is
 * "midna:<kind> <arg>", which the apps draw as a live piece of UI and
 * everything else reads as its lines (plainText). The first:
 *
 *   ```midna:tasklist 2026-12-07
 *   - [ ] Read 30 pages
 *   - [x] Gym
 *   ```
 *
 * The lines are what the list held when it was sent; an app shows the day's
 * list as it is now.
 */
export const COMPONENT_FENCE = /^midna:([a-z][a-z0-9_-]*)(?:\s+(.*))?$/;
export function componentOf(lang: string): { kind: string; arg: string } | null {
  const m = COMPONENT_FENCE.exec(lang.trim());
  return m ? { kind: m[1]!, arg: (m[2] ?? "").trim() } : null;
}

/** A day's list as the block midna puts in a message. */
export function tasklistBlock(list: Pick<DayList, "date" | "tasks">): string {
  return ["```midna:tasklist " + list.date, ...list.tasks.map((t) => `- [${t.done ? "x" : " "}] ${t.title.replace(/\n/g, " ")}`), "```"].join("\n");
}
