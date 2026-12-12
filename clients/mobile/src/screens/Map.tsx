import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Animated, AppState, Easing, Modal, Platform, Settings as RNSettings, ScrollView, StyleSheet, Text, View } from "react-native";
import { AppleMaps } from "expo-maps";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CATEGORY_LABEL, CATEGORY_RADIUS, PLACE_CATEGORIES, type LocationState, type TrackPoint, type Place, type PlaceCategory, type PlaceSave } from "@midna/protocol";
import { here } from "../location";
import { preview } from "../preview";
import { useTheme, type as face, type Theme } from "../theme";
import { Button, CircleButton, Field, Glass, Group, GroupNote, Problem, Row, SheetBar, ToggleRow } from "../ui";
import type { Midna } from "../useMidna";

/** The symbol each kind of place wears on the map. */
const SYMBOL: Record<PlaceCategory, string> = {
  home: "house.fill", work: "briefcase.fill", school: "graduationcap.fill", gym: "figure.martial.arts", cafe: "cup.and.saucer.fill", restaurant: "fork.knife",
  shop: "bag.fill", pc_bang: "desktopcomputer", mosque: "moon.stars.fill", park: "leaf.fill", transit: "tram.fill", health: "cross.case.fill", other: "mappin",
};
/** The sizes a place can be, metres across from its centre: a room, a building, a block. */
const SIZES = [30, 50, 100, 150, 300, 500];
/** Where the map opens before midna has a fix: Daejeon. */
const FALLBACK = { latitude: 36.3504, longitude: 127.3845 };
const REFRESH_MS = 60_000;
/** A preview launch may open with a place chosen (-midnaPlace <name>; sim-shot's --place). */
const askedPlace = preview && Platform.OS === "ios" ? ((v) => (typeof v === "string" ? v : ""))(RNSettings.get("midnaPlace") as unknown) : "";

type Placing = { what: "new" } | { what: "move"; id: number };
type Editing = { place: Place | null; at: { lat: number; lon: number } };

/**
 * The map: where the user is, today's trail, and every saved place — the
 * ones the phone watches and the bookmarks, the user's and midna's — on
 * Apple Maps. Tap a pin for what midna knows of it; add, change, move and
 * delete places from here. Runs under the top bar and the tab bar.
 */
export function MapScreen({ midna, head, foot }: { midna: Midna; head: number; foot: number }) {
  const t = useTheme();
  const map = useRef<AppleMaps.MapView>(null);
  const [places, setPlaces] = useState<Place[]>([]);
  const [state, setState] = useState<LocationState | null>(null);
  /** Today's track: unbroken lines, cleaned by midna of bad fixes, spikes and jitter (one line of raw fixes from an older host). */
  const [trail, setTrail] = useState<TrackPoint[][]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [placing, setPlacing] = useState<Placing | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [problem, setProblem] = useState("");
  const [camera, setCamera] = useState<{ coordinates: { latitude: number; longitude: number }; zoom: number } | null>(null);

  const refresh = useCallback(async () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const [all, now, day] = await Promise.all([
      midna.client.allPlaces().catch(() => null),
      midna.client.location().catch(() => null),
      midna.client
        .locationTrack(start.getTime(), Date.now())
        .then((tr) => tr.segments)
        .catch(() => midna.client.locationHistory(start.getTime(), Date.now()).then((h) => [h.points], () => null)),
    ]);
    if (all) setPlaces(all);
    if (all && askedPlace) setSelected((sel) => sel ?? all.find((p) => p.name === askedPlace)?.id ?? null);
    if (now) setState(now);
    setTrail(day ?? []);
    // The first look centres on the latest fix, else home, else Daejeon.
    setCamera((c) => {
      if (c) return c;
      const home = all?.find((p) => p.category === "home") ?? all?.[0];
      const at = now?.latest ?? home;
      return { coordinates: at ? { latitude: at.lat, longitude: at.lon } : FALLBACK, zoom: at ? 15 : 12 };
    });
  }, [midna.client]);

  useEffect(() => {
    void refresh();
    const every = setInterval(() => void refresh(), REFRESH_MS);
    const sub = AppState.addEventListener("change", (a) => a === "active" && void refresh());
    return () => {
      clearInterval(every);
      sub.remove();
    };
  }, [refresh]);

  const chosen = places.find((p) => p.id === selected) ?? null;

  const markers = useMemo<AppleMaps.Marker[]>(
    () =>
      places.map((p) => ({
        id: String(p.id),
        coordinates: { latitude: p.lat, longitude: p.lon },
        title: p.name,
        systemImage: SYMBOL[p.category ?? "other"],
        // The places the phone watches wear the accent; bookmarks are quieter.
        tintColor: p.watched === false ? t.inkSoft : t.accent,
      })),
    [places, t],
  );
  const polylines = useMemo<AppleMaps.MapProps["polylines"]>(
    () => trail.filter((line) => line.length > 1).map((line, i) => ({ id: `today-${i}`, coordinates: line.map((p) => ({ latitude: p.lat, longitude: p.lon })), color: t.accent, width: 4 })),
    [trail, t],
  );
  const circles = useMemo<AppleMaps.Circle[]>(
    () => (chosen ? [{ id: "size", center: { latitude: chosen.lat, longitude: chosen.lon }, radius: chosen.radius, color: `${t.accent}22`, lineColor: t.accent, lineWidth: 1 }] : []),
    [chosen, t],
  );

  const put = async (at: { lat: number; lon: number }) => {
    const p = placing;
    setPlacing(null);
    if (!p) return;
    if (p.what === "new") return setEditing({ place: null, at });
    setProblem("");
    try {
      await midna.client.editPlace(p.id, { lat: at.lat, lon: at.lon });
      await refresh();
      setSelected(p.id);
    } catch (err) {
      setProblem((err as Error).message);
    }
  };

  const putHere = async () => {
    try {
      const fix = await here();
      await put({ lat: fix.lat, lon: fix.lon });
    } catch (err) {
      setPlacing(null);
      setProblem((err as Error).message);
    }
  };

  const centre = async () => {
    const fix = await here().catch(() => null);
    const at = fix ?? state?.latest;
    if (at) await map.current?.setCameraPosition({ coordinates: { latitude: at.lat, longitude: at.lon }, zoom: 16 });
  };

  if (Platform.OS !== "ios")
    return (
      <View style={[s.root, s.away, { paddingTop: head, paddingBottom: foot, backgroundColor: t.ground }]}>
        <Text style={[s.awayText, { color: t.inkSoft }]}>The map is on the iPhone app.</Text>
      </View>
    );

  return (
    <View testID="map" style={s.root}>
      {camera ? (
        <AppleMaps.View
          ref={map}
          style={StyleSheet.absoluteFill}
          cameraPosition={camera}
          markers={markers}
          polylines={polylines}
          circles={circles}
          properties={{ isMyLocationEnabled: true, selectionEnabled: true }}
          uiSettings={{ compassEnabled: false, myLocationButtonEnabled: false, scaleBarEnabled: false, togglePitchEnabled: false }}
          onMarkerClick={(m) => {
            if (placing) return;
            setSelected(m.id ? Number(m.id) : null);
          }}
          onMapClick={({ coordinates }) => {
            if (placing && coordinates.latitude !== undefined && coordinates.longitude !== undefined) void put({ lat: coordinates.latitude, lon: coordinates.longitude });
            else setSelected(null);
          }}
        />
      ) : null}

      {/* Under the bar, at the right: back to where you are, and a new place. */}
      <View style={[s.side, { top: head + 8 }]}>
        <CircleButton testID="map-here" icon="location.fill" label="Where I am" onPress={() => void centre()} />
        <CircleButton testID="map-add" icon="plus" label="New place" onPress={() => (setSelected(null), setPlacing({ what: "new" }))} />
      </View>

      <Floating visible={placing !== null} foot={foot}>
        <Text style={[s.cardTitle, { color: t.ink }]}>{placing?.what === "move" ? `Move ${places.find((p) => placing.what === "move" && p.id === placing.id)?.name ?? "it"}` : "New place"}</Text>
        <Text style={[s.line, { color: t.inkSoft }]}>Tap the map where it is.</Text>
        <View style={s.actions}>
          <Button small kind="primary" label="Where I Am" onPress={() => void putHere()} testID="map-put-here" />
          <Button small label="Cancel" onPress={() => setPlacing(null)} />
        </View>
      </Floating>

      <Floating visible={chosen !== null && placing === null} foot={foot}>
        {chosen ? <PlaceCard place={chosen} here={state?.place?.id === chosen.id} t={t} onEdit={() => setEditing({ place: chosen, at: chosen })} onMove={() => setPlacing({ what: "move", id: chosen.id })} /> : null}
      </Floating>

      {problem ? (
        <View style={[s.problem, { top: head + 8 }]}>
          <Glass style={s.problemGlass}>
            <Problem text={problem} />
            <Button small label="OK" onPress={() => setProblem("")} />
          </Glass>
        </View>
      ) : null}

      <PlaceEditor
        midna={midna}
        editing={editing}
        onClose={() => setEditing(null)}
        onSaved={(p) => {
          setEditing(null);
          void refresh().then(() => setSelected(p?.id ?? null));
        }}
      />
    </View>
  );
}

/** What floats over the foot of the map, above the tab bar: comes up and goes down, never snaps. */
function Floating({ visible, foot, children }: { visible: boolean; foot: number; children: ReactNode }) {
  const shown = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const [mounted, setMounted] = useState(visible);
  const [kept, setKept] = useState<ReactNode>(children);
  useEffect(() => {
    if (visible) {
      setMounted(true);
      setKept(children);
    }
  }, [visible, children]);
  useEffect(() => {
    Animated.timing(shown, { toValue: visible ? 1 : 0, duration: visible ? 260 : 200, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(({ finished }) => {
      if (finished && !visible) setMounted(false);
    });
  }, [visible, shown]);
  if (!mounted) return null;
  return (
    <Animated.View
      pointerEvents={visible ? "box-none" : "none"}
      style={[s.floating, { bottom: foot, opacity: shown, transform: [{ translateY: shown.interpolate({ inputRange: [0, 1], outputRange: [24, 0] }) }] }]}
    >
      <Glass style={s.card}>{visible ? children : kept}</Glass>
    </Animated.View>
  );
}

/** A place, as midna knows it: what kind, who saved it and why, what to do there, its hours and address. */
function PlaceCard({ place: p, here, t, onEdit, onMove }: { place: Place; here: boolean; t: Theme; onEdit: () => void; onMove: () => void }) {
  const meta = [p.category ? CATEGORY_LABEL[p.category] : null, here ? "You're here" : null, p.watched === false ? null : "Arrivals on", p.added_by === "midna" ? "Saved by midna" : null].filter(Boolean).join(" · ");
  return (
    <View testID={`map-place-${p.id}`} style={s.cardBody}>
      <Text style={[s.cardTitle, { color: t.ink }]}>{p.name}</Text>
      {meta ? <Text style={[s.meta, { color: t.inkSoft }]}>{meta}</Text> : null}
      {p.notes ? <Text style={[s.line, { color: t.ink }]}>{p.notes}</Text> : null}
      {p.remind ? <Text style={[s.line, { color: t.ink }]}>To do here: {p.remind}</Text> : null}
      {p.hours ? <Text style={[s.line, { color: t.inkSoft }]}>{p.hours}</Text> : null}
      {p.address ? <Text selectable style={[s.line, { color: t.inkSoft }]}>{p.address}</Text> : null}
      <View style={s.actions}>
        <Button small label="Edit" onPress={onEdit} testID="map-edit" />
        <Button small label="Move" onPress={onMove} testID="map-move" />
      </View>
    </View>
  );
}

/** A new place, or a change to one, in a sheet: its name, kind, size, whether the phone watches it, notes and an errand. */
function PlaceEditor({ midna, editing, onClose, onSaved }: { midna: Midna; editing: Editing | null; onClose: () => void; onSaved: (p: Place | null) => void }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const place = editing?.place ?? null;
  const [name, setName] = useState("");
  const [kind, setKind] = useState<PlaceCategory | null>(null);
  const [size, setSize] = useState(50);
  const [watched, setWatched] = useState(false);
  const [notes, setNotes] = useState("");
  const [remind, setRemind] = useState("");
  const [list, setList] = useState<"kind" | "size" | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    if (!editing) return;
    const p = editing.place;
    setName(p?.name ?? "");
    setKind(p?.category ?? null);
    setSize(Math.round(p?.radius ?? 50));
    setWatched(p ? p.watched !== false : false);
    setNotes(p?.notes ?? "");
    setRemind(p?.remind ?? "");
    setList(null);
    setProblem("");
  }, [editing]);

  const save = async () => {
    if (!editing) return;
    const n = name.trim();
    if (!n) return setProblem("A place needs a name.");
    setBusy(true);
    setProblem("");
    try {
      const fields = { name: n, radius: size, category: kind, watched, notes: notes.trim() || null, remind: remind.trim() || null };
      const saved = place ? await midna.client.editPlace(place.id, fields) : await midna.client.savePlace({ ...fields, lat: editing.at.lat, lon: editing.at.lon } satisfies PlaceSave);
      onSaved(saved);
    } catch (err) {
      setProblem((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = () =>
    place &&
    Alert.alert(`Delete ${place.name}?`, "It goes from the map, and the phone stops watching it. Where you've been there stays on midna.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          try {
            await midna.client.deletePlace(place.id);
            onSaved(null);
          } catch (err) {
            setProblem((err as Error).message);
          }
        },
      },
    ]);

  return (
    <Modal visible={editing !== null} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[s.root, { backgroundColor: t.ground }]}>
        {list ? (
          <>
            <SheetBar title={list === "kind" ? "Kind" : "Size"} onBack={() => setList(null)} onDone={() => setList(null)} />
            <ScrollView contentContainerStyle={[s.sheet, { paddingBottom: insets.bottom + 32 }]}>
              <Group>
                {list === "kind"
                  ? [null, ...PLACE_CATEGORIES].map((k, n) => (
                      <Row
                        key={k ?? "none"}
                        label={k ? CATEGORY_LABEL[k] : "None"}
                        first={n === 0}
                        checked={kind === k}
                        onPress={() => {
                          setKind(k);
                          // A new place takes its kind's size.
                          if (!place && k) setSize(CATEGORY_RADIUS[k]);
                          setList(null);
                        }}
                      />
                    ))
                  : [...new Set([...SIZES, size])].sort((a, b) => a - b).map((m, n) => (
                      <Row key={m} label={`${m} m`} first={n === 0} checked={size === m} onPress={() => (setSize(m), setList(null))} />
                    ))}
              </Group>
              {list === "size" ? <GroupNote>How near counts as being there. Keep it to the building, so the place next door isn't taken for it.</GroupNote> : null}
            </ScrollView>
          </>
        ) : (
          <>
            <SheetBar title={place ? "Edit Place" : "New Place"} testID="place-done" onDone={() => void (busy ? null : save())} />
            <ScrollView contentContainerStyle={[s.sheet, { paddingBottom: insets.bottom + 32 }]} keyboardShouldPersistTaps="handled">
              <Field label="Name" value={name} onChangeText={setName} placeholder="Gym" testID="place-name" />
              <Group>
                <Row label="Kind" value={kind ? CATEGORY_LABEL[kind] : "None"} first chevron onPress={() => setList("kind")} />
                <Row label="Size" value={`${size} m`} chevron onPress={() => setList("size")} />
                <ToggleRow label="Arrivals" note="midna hears when you arrive and leave" value={watched} onChange={setWatched} testID="place-watch" />
              </Group>
              <Field label="Notes" value={notes} onChangeText={setNotes} multiline style={s.multi} />
              <Field label="To do here" value={remind} onChangeText={setRemind} placeholder="Buy an HDMI cable" />
              <Problem text={problem} />
              {place ? (
                <Group>
                  <Row label="Delete Place" tone="danger" first onPress={remove} testID="place-delete" />
                </Group>
              ) : null}
            </ScrollView>
          </>
        )}
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  root: { flex: 1 },
  away: { alignItems: "center", justifyContent: "center" },
  awayText: face(16),
  side: { position: "absolute", right: 16, gap: 12 },
  floating: { position: "absolute", left: 12, right: 12 },
  card: { borderRadius: 28, padding: 20, overflow: "hidden" },
  cardBody: { gap: 6 },
  cardTitle: face(21, "bold", 26),
  meta: face(14, "regular", 20),
  line: face(16, "regular", 22),
  actions: { flexDirection: "row", gap: 8, marginTop: 10 },
  problem: { position: "absolute", left: 16, right: 76 },
  problemGlass: { borderRadius: 20, padding: 16, gap: 10, overflow: "hidden" },
  sheet: { padding: 16, gap: 32 },
  multi: { height: 96, paddingTop: 14, textAlignVertical: "top" },
});
