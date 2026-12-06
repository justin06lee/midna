import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { MidnaError, type DayList, type DayTask, type MidnaClient } from "@midna/protocol";

/**
 * The day's task list in a message (docs/tasks.md): a ```midna:tasklist
 * <date>``` block, drawn as the live list from midna and ticked here; it's
 * fetched again whenever the stream says a list changed.
 */

export const MidnaContext = createContext<{ client: MidnaClient; tasksChanged: number } | null>(null);

const localDay = (plus = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + plus);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
function dayName(date: string): string {
  if (date === localDay()) return "Today";
  if (date === localDay(1)) return "Tomorrow";
  if (date === localDay(-1)) return "Yesterday";
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}
function snapshot(date: string, text: string): DayList {
  const tasks = text
    .split("\n")
    .map((l) => /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m, i): DayTask => ({ id: -1 - i, title: m[2]!.trim(), notes: null, done: m[1] !== " ", position: i, owner: "user", done_at: null }));
  return { date, tasks, done: tasks.filter((t) => t.done).length, total: tasks.length };
}
const recount = (l: DayList): DayList => ({ ...l, done: l.tasks.filter((t) => t.done).length, total: l.tasks.length });

export function Check({ done, onClick, label, children }: { done: boolean; onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button type="button" role="checkbox" aria-checked={done} aria-label={label} onClick={onClick} className={`md-check${done ? " done" : ""}`}>
      <span className="md-box" aria-hidden>
        {done ? (
          <svg viewBox="0 0 12 12" width="10" height="10">
            <path d="M2.5 6.2l2.3 2.3 4.7-4.9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : null}
      </span>
      <span className="md-check-text">{children}</span>
    </button>
  );
}

export function TaskListBlock({ date, text }: { date: string; text: string }) {
  const ctx = useContext(MidnaContext);
  const shot = useMemo(() => snapshot(date, text), [date, text]);
  const [list, setList] = useState<DayList>(shot);
  const [live, setLive] = useState(!!ctx);
  const load = useCallback(async () => {
    if (!ctx) return;
    try {
      setList(await ctx.client.dayList(date));
    } catch (err) {
      if (err instanceof MidnaError && err.status === 404) setLive(false);
    }
  }, [ctx?.client, date]);
  useEffect(() => void load(), [load, ctx?.tasksChanged]);
  const tick = (task: DayTask) => {
    const flip = (done: boolean) => setList((l) => recount({ ...l, tasks: l.tasks.map((x) => (x.id === task.id ? { ...x, done } : x)) }));
    flip(!task.done);
    if (ctx && live && task.id > 0) void ctx.client.editTask(task.id, { done: !task.done }).catch(() => flip(task.done));
  };
  return (
    <div className="md-tasklist">
      <div className="md-tasklist-head">
        <span>{dayName(date)}</span>
        <span>{`${list.done}/${list.total}`}</span>
      </div>
      {list.tasks.map((task) => (
        <Check key={task.id} done={task.done} label={task.title} onClick={() => tick(task)}>
          {task.title}
        </Check>
      ))}
    </div>
  );
}

/** A markdown checklist item that isn't one of midna's lists: ticked here only. */
export function LooseCheck({ checked, children }: { checked: boolean; children: ReactNode }) {
  const [done, setDone] = useState(checked);
  return (
    <Check done={done} label="item" onClick={() => setDone(!done)}>
      {children}
    </Check>
  );
}
