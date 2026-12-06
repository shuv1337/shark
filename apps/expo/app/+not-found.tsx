import { SymbolView } from "expo-symbols";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { backOr } from "../src/lib/navigation";
import { Text } from "../src/ui/text";
import { colors, radius, space } from "../src/ui/tokens";

/**
 * Fallback for a link SHark has no screen for (an old or mistyped shark:// or
 * hark:// link).
 */
export default function NotFound() {
  return (
    <ScrollView
      alwaysBounceVertical={false}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      style={styles.screen}
    >
      <View style={styles.card}>
        <SymbolView name="link" size={32} tintColor={colors.tertiaryLabel} />
        <Text align="center" style={styles.title} variant="title3">
          Link Not Found
        </Text>
        <Text align="center" color="secondaryLabel" style={styles.message} variant="body">
          SHark doesn’t have a page for this link.
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => backOr("/")}
          style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
        >
          <Text color="onAccent" variant="headline" weight="600">
            Go Back
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    flexGrow: 1,
    justifyContent: "center",
    paddingHorizontal: space.xl,
    paddingVertical: space.xxxl,
  },
  card: {
    alignItems: "center",
    gap: space.s,
  },
  title: {
    marginTop: space.xs,
  },
  message: {
    maxWidth: 320,
  },
  button: {
    marginTop: space.m,
    minHeight: 50,
    minWidth: 160,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space.xl,
    borderRadius: radius.capsule(50),
    borderCurve: "continuous",
    backgroundColor: colors.accent,
  },
  buttonPressed: {
    backgroundColor: colors.accentPressed,
  },
});
