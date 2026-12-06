import { useEffect, useState } from "react";
import { Image, StyleSheet, View } from "react-native";
import { fallbackTint } from "../lib/web-apps";
import { Text } from "../ui/text";
import { colors } from "../ui/tokens";

/**
 * Rounded app tile: the registered icon, or a deterministic letter tile.
 * The corner is the Home Screen's continuous curve at `size * 0.225`; the
 * letter uses the system font and keeps its size at every text size.
 */
export function AppIcon({
  name,
  iconUrl,
  size,
}: {
  name: string;
  iconUrl: string | null;
  size: number;
}) {
  const [failed, setFailed] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset error state when the icon URL changes.
  useEffect(() => {
    setFailed(false);
  }, [iconUrl]);

  const frame = { width: size, height: size, borderRadius: size * 0.225 };
  if (iconUrl && !failed) {
    return (
      <Image
        accessibilityIgnoresInvertColors
        onError={() => setFailed(true)}
        source={{ uri: iconUrl }}
        style={[styles.tile, frame]}
      />
    );
  }
  const tint = fallbackTint(name);
  return (
    <View style={[styles.tile, styles.fallback, frame, { backgroundColor: tint.background }]}>
      <Text
        allowFontScaling={false}
        style={{
          color: tint.foreground,
          fontSize: Math.round(size * 0.4),
          lineHeight: Math.round(size * 0.5),
        }}
        weight="600"
      >
        {Array.from(name.trim())[0]?.toUpperCase() ?? "?"}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    flexShrink: 0,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.separator,
  },
  fallback: {
    alignItems: "center",
    justifyContent: "center",
  },
});
