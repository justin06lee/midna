import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Animated, AppState, Easing, LayoutAnimation, PanResponder, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { MidnaError, type DayList, type DayTask, type MidnaClient } from "@midna/protocol";
import { radius, type as face, useTheme } from "./theme";
import { Icon } from "./ui";

/**
 * The day's task list (docs/tasks.md), as the app draws it: in a message
 * (```midna:tasklist <date>``` — tick only) and on the Today tab (tick,
 * add, rename, drag to reorder, delete). Both read the list from midna and
 * fetch it again whenever the stream says it changed, so a tick anywhere
 * shows everywhere.
 */

/** What a component in a message needs of the app: midna, and a count that moves when a task list changed. */
export const MidnaContext = createContext<{ client: MidnaClient; tasksChanged: number } | null>(null);

/** Today's date as midna names days, on this phone's clock: "2026-12-07". */
export function localDay(at = Date.now(), plus = 0): string {
  const d = new Date(at);
  d.setDate(d.getDate() + plus);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "Today", "Tomorrow", "Yesterday", else the weekday and date. */
export function dayName(date: string): string {
  if (date === localDay()) return "Today";
  if (date === localDay(Date.now(), 1)) return "Tomorrow";
  if (date === localDay(Date.now(), -1)) return "Yesterday";
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

/** The lines a block was sent with ("- [x] Gym"), shown until the live list comes, or if it can't. */
export function snapshot(date: string, text: string): DayList {
  const tasks = text
    .split("\n")
    .map((l) => /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m, i): DayTask => ({ id: -1 - i, title: m[2]!.trim(), notes: null, done: m[1] !== " ", position: i, owner: "user", done_at: null }));
  return { date, tasks, done: tasks.filter((t) => t.done).length, total: tasks.length };
}

/** A day's list from midna, kept current: fetched again on every change the stream reports and when the app comes back. */
export function useDayList(client: MidnaClient, date: string, changed: number, fallback?: DayList) {
  const [list, setList] = useState<DayList | null>(fallback ?? null);
  const [gone, setGone] = useState(false);
  const load = useCallback(async () => {
    try {
      setList(await client.dayList(date));
    } catch (err) {
      // A host before the task list keeps the snapshot, ticked here only.
      if (err instanceof MidnaError && err.status === 404) setGone(true);
    }
  }, [client, date]);
  useEffect(() => void load(), [load, changed]);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => s === "active" && void load());
    return () => sub.remove();
  }, [load]);
  return { list, setList, load, live: !gone };
}

/** A round box, ticked in the accent; the tick comes in with a small give, the one motion that says it took. */
export function Check({ done, onPress, label }: { done: boolean; onPress?: () => void; label: string }) {
  const t = useTheme();
  const pop = useRef(new Animated.Value(1)).current;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) return void (first.current = false);
    pop.setValue(0.75);
    Animated.timing(pop, { toValue: 1, duration: 180, easing: Easing.out(Easing.back(2)), useNativeDriver: true }).start();
  }, [done, pop]);
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: done }} accessibilityLabel={label} hitSlop={10} onPress={onPress} disabled={!onPress}>
      <Animated.View style={[s.box, { transform: [{ scale: pop }] }, done ? { backgroundColor: t.accent } : { borderColor: t.inkFaint, borderWidth: 1.5 }]}>
        {done ? <Icon name="checkmark" size={12} color={t.paper} weight="bold" /> : null}
      </Animated.View>
    </Pressable>
  );
}

/** A checklist item's words: done ones greyed and struck through. */
function Title({ task, children }: { task: Pick<DayTask, "done">; children: ReactNode }) {
  const t = useTheme();
  return <Text style={[s.title, { color: task.done ? t.inkFaint : t.ink }, task.done && s.struck]}>{children}</Text>;
}

/** Tick or untick, at once on screen; put back if midna says no. */
function useTick(client: MidnaClient, setList: (f: (l: DayList | null) => DayList | null) => void, live: boolean) {
  return (task: DayTask) => {
    const flip = (done: boolean) => setList((l) => (l ? recount({ ...l, tasks: l.tasks.map((x) => (x.id === task.id ? { ...x, done } : x)) }) : l));
    flip(!task.done);
    if (live && task.id > 0) void client.editTask(task.id, { done: !task.done }).catch(() => flip(task.done));
  };
}
const recount = (l: DayList): DayList => ({ ...l, done: l.tasks.filter((t) => t.done).length, total: l.tasks.length });

/** The list in a message: the day, how far along, and each task to tick. */
export function TaskListBlock({ date, text }: { date: string; text: string }) {
  const t = useTheme();
  const ctx = useContext(MidnaContext);
  const shot = useMemo(() => snapshot(date, text), [date, text]);
  const [local, setLocal] = useState<DayList>(shot);
  const day = useDayList(ctx?.client as MidnaClient, date, ctx?.tasksChanged ?? 0, shot);
  const list = ctx && day.live ? (day.list ?? shot) : local;
  const setList = ctx && day.live ? day.setList : (f: (l: DayList | null) => DayList | null) => setLocal((l) => f(l) ?? l);
  const tick = useTick(ctx?.client as MidnaClient, setList, !!ctx && day.live);
  return (
    <View testID="tasklist" style={[s.card, { backgroundColor: t.paperDim }]}>
      <View style={s.head}>
        <Text style={[s.day, { color: t.inkSoft }]}>{dayName(date)}</Text>
        <Text style={[s.day, { color: t.inkSoft }]}>{`${list.done}/${list.total}`}</Text>
      </View>
      {list.tasks.map((task) => (
        <Pressable key={task.id} accessibilityRole="none" onPress={() => tick(task)} style={s.row}>
          <Check done={task.done} label={task.title} onPress={() => tick(task)} />
          <Title task={task}>{task.title}</Title>
        </Pressable>
      ))}
      {list.total === 0 ? <Text style={[s.day, { color: t.inkSoft }]}>Nothing on it.</Text> : null}
    </View>
  );
}

/** A markdown checklist item that isn't one of midna's lists: ticked here only. */
export function LooseCheck({ checked, children }: { checked: boolean; children: ReactNode }) {
  const [done, setDone] = useState(checked);
  return (
    <Pressable accessibilityRole="none" onPress={() => setDone(!done)} style={s.row}>
      <Check done={done} label="item" onPress={() => setDone(!done)} />
      <Title task={{ done }}>{children}</Title>
    </Pressable>
  );
}

/**
 * The day's list on the Today tab: tick, tap the words to rename (empty
 * them to delete), hold the handle and drag to reorder, and add at the foot.
 */
export function DayTasks({ client, changed, date, onDragging }: { client: MidnaClient; changed: number; date: string; onDragging?: (on: boolean) => void }) {
  const t = useTheme();
  const { list, setList, load, live } = useDayList(client, date, changed);
  const tick = useTick(client, setList, live);
  const [adding, setAdding] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const heights = useRef(new Map<number, number>());

  if (!live) return <Text style={[s.day, { color: t.inkSoft }]}>This midna is too old for a task list: update it first.</Text>;
  if (!list) return null;

  const add = async () => {
    const title = adding.trim();
    if (!title) return;
    setAdding("");
    try {
      const made = await client.addDayTask({ title, date });
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setList((l) => (l && !l.tasks.some((x) => x.id === made.id) ? recount({ ...l, tasks: [...l.tasks, made] }) : l));
    } catch {
      setAdding(title);
    }
  };

  const rename = async (task: DayTask, title: string) => {
    setEditing(null);
    const next = title.trim();
    if (next === task.title) return;
    if (!next)
      return Alert.alert(`Delete "${task.title}"?`, undefined, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
            setList((l) => (l ? recount({ ...l, tasks: l.tasks.filter((x) => x.id !== task.id) }) : l));
            void client.dropTask(task.id).catch(() => void load());
          },
        },
      ]);
    setList((l) => (l ? { ...l, tasks: l.tasks.map((x) => (x.id === task.id ? { ...x, title: next } : x)) } : l));
    void client.editTask(task.id, { title: next }).catch(() => void load());
  };

  const move = (from: number, to: number) => {
    LayoutAnimation.configureNext({ duration: 160, update: { type: "easeInEaseOut" } });
    setList((l) => {
      if (!l) return l;
      const tasks = [...l.tasks];
      const [x] = tasks.splice(from, 1);
      tasks.splice(to, 0, x!);
      return { ...l, tasks };
    });
  };
  const settle = (ids: number[]) => void client.orderDay(date, ids).then(setList, () => void load());

  return (
    <View testID="day-tasks" style={[s.group, { backgroundColor: t.raised }]}>
      {list.tasks.map((task, i) => (
        <DragRow
          key={task.id}
          index={i}
          tasks={list.tasks}
          heights={heights.current}
          onMove={move}
          onSettle={settle}
          onDragging={onDragging}
          first={i === 0}
        >
          <Check done={task.done} label={task.title} onPress={() => tick(task)} />
          {editing === task.id ? (
            <TextInput autoFocus defaultValue={task.title} onEndEditing={(e) => void rename(task, e.nativeEvent.text)} returnKeyType="done" style={[s.title, s.input, { color: t.ink }]} />
          ) : (
            <Pressable style={s.grow} onPress={() => setEditing(task.id)}>
              <Title task={task}>{task.title}</Title>
            </Pressable>
          )}
        </DragRow>
      ))}
      <View style={[s.row, s.inset, list.tasks.length > 0 && { borderTopColor: t.hairline, borderTopWidth: StyleSheet.hairlineWidth }]}>
        <Icon name="plus" size={16} color={t.inkSoft} />
        <TextInput testID="task-add" value={adding} onChangeText={setAdding} onSubmitEditing={() => void add()} placeholder="Add a task" placeholderTextColor={t.inkFaint} returnKeyType="done" blurOnSubmit={false} style={[s.title, s.input, { color: t.ink }]} />
      </View>
    </View>
  );
}

/** A row the handle at its right drags up and down the list; the others make way as it passes, and the order is saved when it's let go. */
function DragRow({ index, tasks, heights, onMove, onSettle, onDragging, first, children }: {
  index: number;
  tasks: DayTask[];
  heights: Map<number, number>;
  onMove: (from: number, to: number) => void;
  onSettle: (ids: number[]) => void;
  onDragging?: (on: boolean) => void;
  first: boolean;
  children: ReactNode;
}) {
  const t = useTheme();
  const id = tasks[index]!.id;
  const dy = useRef(new Animated.Value(0)).current;
  const [held, setHeld] = useState(false);
  // The latest order and place, for the responder made once.
  const now = useRef({ tasks, index });
  now.current = { tasks, index };
  const pan = useMemo(() => {
    let offset = 0;
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        offset = 0;
        dy.setValue(0);
        setHeld(true);
        onDragging?.(true);
      },
      onPanResponderMove: (_, g) => {
        let y = g.dy - offset;
        const { tasks: list, index: i } = now.current;
        const below = list[i + 1];
        const above = list[i - 1];
        const hb = below ? (heights.get(below.id) ?? 50) : 0;
        const ha = above ? (heights.get(above.id) ?? 50) : 0;
        if (below && y > hb / 2) {
          offset += hb;
          y -= hb;
          onMove(i, i + 1);
        } else if (above && y < -ha / 2) {
          offset -= ha;
          y += ha;
          onMove(i, i - 1);
        }
        dy.setValue(y);
      },
      onPanResponderRelease: () => end(),
      onPanResponderTerminate: () => end(),
    });
    function end() {
      setHeld(false);
      onDragging?.(false);
      Animated.timing(dy, { toValue: 0, duration: 140, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
      onSettle(now.current.tasks.map((x) => x.id));
    }
  }, [dy, heights, onMove, onSettle, onDragging]);
  return (
    <Animated.View
      onLayout={(e) => heights.set(id, e.nativeEvent.layout.height)}
      style={[{ transform: [{ translateY: dy }], zIndex: held ? 2 : 0 }, held && { backgroundColor: t.raisedHigh, shadowColor: "#000", shadowOpacity: 0.12, shadowRadius: 10, shadowOffset: { width: 0, height: 3 } }]}
    >
      <View style={[s.row, s.inset, !first && !held && { borderTopColor: t.hairline, borderTopWidth: StyleSheet.hairlineWidth }]}>
        {children}
        <View {...pan.panHandlers} accessibilityLabel="Reorder" hitSlop={8} style={s.handle}>
          <Icon name="line.3.horizontal" size={15} color={t.inkFaint} />
        </View>
      </View>
    </Animated.View>
  );
}

/** How far along a day's list is, for a heading ("3/10"), and how many are on it (null until known). */
export function useProgress(client: MidnaClient, date: string, changed: number): { label: string; total: number | null } {
  const { list } = useDayList(client, date, changed);
  return { label: list && list.total ? `${list.done}/${list.total}` : "", total: list ? list.total : null };
}

const s = StyleSheet.create({
  card: { borderRadius: radius.chip + 4, borderCurve: "continuous", paddingHorizontal: 14, paddingVertical: 12, gap: 10, alignSelf: "stretch" },
  head: { flexDirection: "row", justifyContent: "space-between" },
  day: face(13, "medium"),
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 28 },
  inset: { minHeight: 50, paddingHorizontal: 16, paddingVertical: 12 },
  group: { borderRadius: radius.card, overflow: "hidden" },
  box: { width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  title: { ...face(16, "regular", 22), flex: 1 },
  struck: { textDecorationLine: "line-through" },
  grow: { flex: 1 },
  input: { paddingVertical: 0 },
  handle: { width: 28, height: 28, alignItems: "center", justifyContent: "center" },
});
