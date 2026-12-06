import { Stack } from "expo-router";
import { useColorScheme } from "react-native";
import { stackScreenOptionsForScheme } from "../../../src/ui/tokens";

export const unstable_settings = { initialRouteName: "inbox" };

/** Inbox tab: Inbox, Projects, Project, Notification, and durable detail routes. */
export default function InboxLayout() {
  const colorScheme = useColorScheme();
  return (
    <Stack screenOptions={stackScreenOptionsForScheme(colorScheme)}>
      <Stack.Screen name="inbox" options={{ title: "Inbox", headerLargeTitleEnabled: true }} />
      <Stack.Screen name="projects" options={{ title: "Projects" }} />
      <Stack.Screen name="inbox-detail" options={{ title: "Notification" }} />
      <Stack.Screen name="notification-detail" options={{ title: "Notification" }} />
      <Stack.Screen name="project/[project]" options={{ title: "Notifications" }} />
      <Stack.Screen name="notification/[id]" options={{ title: "" }} />
    </Stack>
  );
}
