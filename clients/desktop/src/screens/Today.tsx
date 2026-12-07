import { useCallback, useState } from "react";
import type { DayList, MidnaClient, Overview } from "@midna/protocol";
import { DayTasks, today } from "../tasks";
import { Empty, Section } from "../ui";

const DAY = 86_400_000;
const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const when = (ms: number, now: number) => {
  const d = new Date(ms);
  const today = new Date(now).toDateString();
  const tomorrow = new Date(now + DAY).toDateString();
  const label = d.toDateString() === today ? "today" : d.toDateString() === tomorrow ? "tomorrow" : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return `${label} ${time(ms)}`;
};

/** The day at a glance: what's on, what's due, who's owed what, and what midna will do on its own. */
export function Today({ overview, client, tasksChanged }: { overview: Overview; client: MidnaClient; tasksChanged: number }) {
  const now = Date.now();
  const [day, setDay] = useState<DayList | null>(null);
  const onList = useCallback((l: DayList) => setDay(l), []);
  const progress = day && day.total ? `${day.done}/${day.total}` : "";
  const endOfTomorrow = new Date(new Date(now + DAY).toDateString()).getTime() + DAY;
  const events = overview.events.filter((e) => e.starts_at < endOfTomorrow);
  // The day's list shows its own; Due is what's left.
  const due = overview.tasks.filter((t) => !day?.tasks.some((x) => x.id === t.id) && t.owner === "user" && (t.priority === 1 || (t.due_at !== null && t.due_at < now + 2 * DAY)));
  const mine = overview.commitments.filter((c) => c.direction === "mine");
  const theirs = overview.commitments.filter((c) => c.direction === "theirs");
  const midnaWill = [...overview.tasks.filter((t) => t.owner === "midna").map((t) => ({ key: `t${t.id}`, at: t.due_at, text: t.title })), ...overview.wakeups.map((w) => ({ key: `w${w.id}`, at: w.due_at, text: w.reason }))]
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity))
    .slice(0, 8);
  const overdue = due.filter((t) => t.due_at !== null && t.due_at < now).length;

  return (
    <div className="mx-auto w-full max-w-[880px] px-8 pt-2 pb-10">
      <header className="mb-6">
        <h1 className="text-[20px] font-semibold">{new Date(now).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</h1>
        <p className="mt-0.5 text-[13px] text-dim">
          {[
            events.length ? `${events.length} on the calendar` : "nothing on the calendar",
            due.length ? `${due.length} to do${overdue ? `, ${overdue} overdue` : ""}` : "nothing due",
            overview.commitments.length ? `${overview.commitments.length} open promise${overview.commitments.length === 1 ? "" : "s"}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </header>

      {/* The day's list first, apart from the timed blocks: ticked here, in chat or on the phone. */}
      <Section title="Tasks" aside={progress ? <span className="text-[12px] text-dim tabular">{progress}</span> : null} className="mb-7">
        <DayTasks client={client} changed={tasksChanged} date={today()} onList={onList} />
      </Section>

      <div className="grid grid-cols-1 gap-7 lg:grid-cols-2">
        <Section title="Today and tomorrow">
          <List empty="Nothing scheduled.">
            {events.map((e) => (
              <Row key={e.id} lead={e.all_day ? "all day" : when(e.starts_at, now)} text={e.title} sub={[e.location, e.source !== "midna" ? e.source : null].filter(Boolean).join(" · ")} />
            ))}
          </List>
        </Section>

        <Section title="Due">
          <List empty="Nothing due in the next two days.">
            {due.map((t) => (
              <Row key={t.id} lead={t.due_at ? (t.due_at < now ? "overdue" : when(t.due_at, now)) : `P${t.priority}`} strong={t.due_at !== null && t.due_at < now} text={t.title} sub={t.goal_id ? null : "serves no goal yet"} />
            ))}
          </List>
        </Section>

        <Section title="Promises">
          <List empty="No open promises.">
            {mine.map((c) => (
              <Row key={c.id} lead="you owe" text={`${c.counterparty ?? "someone"}: ${c.what}`} sub={c.due_at ? `by ${when(c.due_at, now)}` : null} strong={c.due_at !== null && c.due_at < now} />
            ))}
            {theirs.map((c) => (
              <Row key={c.id} lead="owed to you" text={`${c.counterparty ?? "someone"}: ${c.what}`} sub={c.due_at ? `by ${when(c.due_at, now)}` : null} strong={c.due_at !== null && c.due_at < now} />
            ))}
          </List>
        </Section>

        <Section title="midna will">
          <List empty="Nothing scheduled.">
            {midnaWill.map((m) => (
              <Row key={m.key} lead={m.at ? when(m.at, now) : "soon"} text={m.text} />
            ))}
          </List>
        </Section>
      </div>
    </div>
  );
}

function List({ children, empty }: { children: React.ReactNode[] | React.ReactNode; empty: string }) {
  const items = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean);
  return <div className="sheet divide-y divide-line overflow-hidden rounded-[10px]">{items.length ? items : <Empty>{empty}</Empty>}</div>;
}

function Row({ lead, text, sub, strong }: { lead: string; text: string; sub?: string | null; strong?: boolean }) {
  return (
    <div className="flex gap-3 px-3 py-2">
      <span className={`w-[124px] shrink-0 pt-px text-[12px] tabular ${strong ? "font-medium text-[var(--bad)]" : "text-dim"}`}>{lead}</span>
      <div className="min-w-0 flex-1">
        <div className="selectable text-[13px] leading-[1.4]">{text}</div>
        {sub && <div className="mt-0.5 text-[11.5px] text-dim">{sub}</div>}
      </div>
    </div>
  );
}
