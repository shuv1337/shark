import { Stack } from "expo-router";
import { useColorScheme } from "react-native";
import { stackScreenOptionsForScheme } from "../../../src/ui/tokens";

export const unstable_settings = { initialRouteName: "inbox" };

/** Inbox tab: Inbox, History, All Activity, Project, Notification, and durable detail routes. */
export default function InboxLayout() {
  const colorScheme = useColorScheme();
  return (
    <Stack screenOptions={stackScreenOptionsForScheme(colorScheme)}>
      <Stack.Screen name="inbox" options={{ title: "Inbox", headerLargeTitleEnabled: true }} />
      <Stack.Screen name="history" options={{ title: "History" }} />
      <Stack.Screen name="activity" options={{ title: "All Activity" }} />
      <Stack.Screen
        name="inbox-detail"
        options={{ title: "Notification", fullScreenGestureEnabled: false }}
      />
      <Stack.Screen name="notification-detail" options={{ title: "Notification" }} />
      <Stack.Screen name="project/[project]" options={{ title: "Notifications" }} />
      <Stack.Screen
        name="notification/[id]"
        options={{ title: "", fullScreenGestureEnabled: false }}
      />
    </Stack>
  );
}
