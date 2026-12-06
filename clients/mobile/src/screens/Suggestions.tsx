import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { SuggestionKind, SuggestionsState } from "@midna/protocol";
import { useTheme } from "../theme";
import { Group, GroupNote, Problem, ToggleRow } from "../ui";
import type { Midna } from "../useMidna";

/**
 * Suggestions, in Settings: each kind midna may suggest from where you are,
 * on or off. midna's suggest tool refuses a kind that's off.
 */
export function SuggestionSettings({ midna }: { midna: Midna }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const [state, setState] = useState<SuggestionsState | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    midna.client
      .suggestions()
      .then(setState)
      .catch((err: Error & { status?: number }) => setProblem(err.status === 404 ? "This midna is too old for suggestions: update it first." : err.message));
  }, [midna.client]);

  const set = async (kind: SuggestionKind, on: boolean) => {
    if (!state) return;
    const muted = state.kinds.filter((k) => (k.kind === kind ? !on : k.muted)).map((k) => k.kind);
    // The switch moves at once; a refusal puts it back.
    setState({ ...state, kinds: state.kinds.map((k) => (k.kind === kind ? { ...k, muted: !on } : k)) });
    setProblem("");
    try {
      setState(await midna.client.setSuggestionMutes(muted));
    } catch (err) {
      setState(state);
      setProblem((err as Error).message);
    }
  };

  return (
    <ScrollView testID="suggestions" contentContainerStyle={[s.body, { paddingBottom: insets.bottom + 32 }]}>
      {state ? (
        <>
          <Group>
            {state.kinds.map((k, n) => (
              <ToggleRow key={k.kind} testID={`suggest-${k.kind}`} label={k.title} note={k.detail} value={!k.muted} first={n === 0} onChange={(on) => void set(k.kind, on)} />
            ))}
          </Group>
          <GroupNote>{`At most ${state.limits.perDay} a day, and never in quiet hours or during a block you've confirmed.`}</GroupNote>
        </>
      ) : problem ? null : (
        <View style={s.loading}>
          <ActivityIndicator color={t.inkSoft} />
        </View>
      )}
      <Problem text={problem} />
    </ScrollView>
  );
}

const s = StyleSheet.create({
  body: { padding: 16, gap: 32 },
  loading: { paddingTop: 48, alignItems: "center" },
});
