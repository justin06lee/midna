import { forwardRef, useImperativeHandle } from "react";
import { View } from "react-native-web";

/** Apple Maps has no web render: a quiet stand-in area where the map would be, so the rest of the Map tab can be looked at. */
const MapView = forwardRef<unknown, { style?: unknown }>(function MapView({ style }, ref) {
  useImperativeHandle(ref, () => ({ setCameraPosition() {}, openLookAroundAsync: async () => {} }));
  return <View style={[{ flex: 1, backgroundColor: "#dfe6dc" }, style as never]} />;
});

export const AppleMaps = { View: MapView };
