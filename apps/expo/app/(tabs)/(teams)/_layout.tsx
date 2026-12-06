import { Stack } from "expo-router";
import { useColorScheme } from "react-native";
import { stackScreenOptionsForScheme } from "../../../src/ui/tokens";

export const unstable_settings = { initialRouteName: "teams/index" };

/** Teams tab: Teams, Team detail, and On Call. */
export default function TeamsLayout() {
  const colorScheme = useColorScheme();
  return (
    <Stack screenOptions={stackScreenOptionsForScheme(colorScheme)}>
      <Stack.Screen
        name="teams/index"
        options={{ title: "Teams", headerLargeTitleEnabled: true }}
      />
      <Stack.Screen name="teams/[id]" options={{ title: "" }} />
      <Stack.Screen name="oncall" options={{ title: "On Call" }} />
    </Stack>
  );
}
