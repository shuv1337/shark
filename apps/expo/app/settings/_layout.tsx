import { Stack } from "expo-router";
import { useColorScheme } from "react-native";
import { stackScreenOptionsForScheme } from "../../src/ui/tokens";

export const unstable_settings = { initialRouteName: "index" };

/** The Settings sheet's own stack: Settings › App Icon, Recent Deliveries. */
export default function SettingsLayout() {
  const colorScheme = useColorScheme();
  return (
    <Stack screenOptions={stackScreenOptionsForScheme(colorScheme)}>
      <Stack.Screen name="index" options={{ title: "Settings" }} />
    </Stack>
  );
}
