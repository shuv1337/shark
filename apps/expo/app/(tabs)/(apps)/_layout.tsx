import { Stack } from "expo-router";
import { useColorScheme } from "react-native";
import { stackScreenOptionsForScheme } from "../../../src/ui/tokens";

export const unstable_settings = { initialRouteName: "apps/index" };

/** Apps tab. */
export default function AppsLayout() {
  const colorScheme = useColorScheme();
  return (
    <Stack screenOptions={stackScreenOptionsForScheme(colorScheme)}>
      <Stack.Screen name="apps/index" options={{ title: "Apps", headerLargeTitleEnabled: true }} />
    </Stack>
  );
}
