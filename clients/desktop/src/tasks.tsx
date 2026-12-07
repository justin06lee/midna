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

/** Today's date as midna names days, on this Mac's clock. */
export const today = () => localDay();

/**
 * The day's list on the Today screen: click a box to tick, the words to
 * rename (empty them to delete), drag a row by its handle to reorder, and
 * add at the foot. It reads midna's list and fetches it again on each change.
 */
export function DayTasks({ client, changed, date, onList }: { client: MidnaClient; changed: number; date: string; onList?: (list: DayList) => void }) {
  const [list, setList] = useState<DayList | null>(null);
  const [old, setOld] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [adding, setAdding] = useState("");
  const [dragged, setDragged] = useState<number | null>(null);
  const load = useCallback(async () => {
    try {
      setList(await client.dayList(date));
    } catch (err) {
      if (err instanceof MidnaError && err.status === 404) setOld(true);
    }
  }, [client, date]);
  useEffect(() => void load(), [load, changed]);
  useEffect(() => void (list && onList?.(list)), [list, onList]);

  if (old) return <p className="px-3 text-[13px] text-dim">This midna is too old for a task list: update it first.</p>;
  if (!list) return null;

  const set = (f: (l: DayList) => DayList) => setList((l) => (l ? recount(f(l)) : l));
  const tick = (task: DayTask) => {
    set((l) => ({ ...l, tasks: l.tasks.map((x) => (x.id === task.id ? { ...x, done: !task.done } : x)) }));
    void client.editTask(task.id, { done: !task.done }).catch(() => void load());
  };
  const rename = (task: DayTask, title: string) => {
    setEditing(null);
    const next = title.trim();
    if (next === task.title) return;
    if (!next) {
      if (!window.confirm(`Delete "${task.title}"?`)) return;
      set((l) => ({ ...l, tasks: l.tasks.filter((x) => x.id !== task.id) }));
      void client.dropTask(task.id).catch(() => void load());
      return;
    }
    set((l) => ({ ...l, tasks: l.tasks.map((x) => (x.id === task.id ? { ...x, title: next } : x)) }));
    void client.editTask(task.id, { title: next }).catch(() => void load());
  };
  const add = async () => {
    const title = adding.trim();
    if (!title) return;
    setAdding("");
    try {
      const made = await client.addDayTask({ title, date });
      set((l) => (l.tasks.some((x) => x.id === made.id) ? l : { ...l, tasks: [...l.tasks, made] }));
    } catch {
      setAdding(title);
    }
  };
  // Dragging over a row moves the dragged one there; letting go saves the order.
  const over = (id: number) => {
    if (dragged === null || dragged === id) return;
    set((l) => {
      const tasks = [...l.tasks];
      const from = tasks.findIndex((x) => x.id === dragged);
      const to = tasks.findIndex((x) => x.id === id);
      const [x] = tasks.splice(from, 1);
      tasks.splice(to, 0, x!);
      return { ...l, tasks };
    });
  };
  const drop = () => {
    setDragged(null);
    if (list) void client.orderDay(date, list.tasks.map((x) => x.id)).then(setList, () => void load());
  };

  return (
    <div className="sheet day-tasks overflow-hidden rounded-[10px]">
      {list.tasks.map((task) => (
        <div
          key={task.id}
          className={`day-task${dragged === task.id ? " dragging" : ""}`}
          onDragOver={(e) => (e.preventDefault(), over(task.id))}
          onDrop={(e) => (e.preventDefault(), drop())}
        >
          <button type="button" role="checkbox" aria-checked={task.done} aria-label={task.title} onClick={() => tick(task)} className={`md-check${task.done ? " done" : ""}`}>
            <span className="md-box" aria-hidden>
              {task.done ? (
                <svg viewBox="0 0 12 12" width="10" height="10">
                  <path d="M2.5 6.2l2.3 2.3 4.7-4.9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : null}
            </span>
          </button>
          {editing === task.id ? (
            <input
              autoFocus
              defaultValue={task.title}
              className="day-task-input"
              onBlur={(e) => rename(task, e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") setEditing(null);
              }}
            />
          ) : (
            <span className={`day-task-title${task.done ? " done" : ""}`} onClick={() => setEditing(task.id)}>
              {task.title}
            </span>
          )}
          <span className="day-task-handle" draggable onDragStart={(e) => (e.dataTransfer.setData("text/plain", String(task.id)), setDragged(task.id))} onDragEnd={() => dragged !== null && drop()} aria-label="Reorder" title="Drag to reorder">
            <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden>
              <path d="M2 3.5h8M2 6h8M2 8.5h8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </span>
        </div>
      ))}
      <div className="day-task">
        <span className="day-task-plus" aria-hidden>
          +
        </span>
        <input value={adding} onChange={(e) => setAdding(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void add()} placeholder="Add a task" className="day-task-input" />
      </div>
    </div>
  );
}
