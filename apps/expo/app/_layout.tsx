import {
  Inter_400Regular,
  Inter_500Medium,
  Inter_600SemiBold,
  useFonts,
} from "@expo-google-fonts/inter";
import * as Notifications from "expo-notifications";
import { Stack, ThemeProvider, usePathname, useRootNavigationState } from "expo-router";
import * as SecureStore from "expo-secure-store";
import * as SplashScreen from "expo-splash-screen";
import { useCallback, useEffect, useRef } from "react";
import { AppState, useColorScheme } from "react-native";
import { useSession } from "../src/lib/auth";
import { inboxIdFromNotificationData } from "../src/lib/inbox";
import {
  flushInteractionResponses,
  flushPageAcknowledgements,
  handleNotificationResponse,
  registerInteractionCategories,
  setNotificationNavigation,
} from "../src/lib/interactions";
import { startLiveActivityTokenSync } from "../src/lib/live-activities";
import {
  goTo,
  rootTransitionEnded,
  setCurrentPath,
  useNavigationForLinks,
} from "../src/lib/navigation";
import { setNotificationDetail } from "../src/lib/notification-detail";
import { createNotificationResponseHandler } from "../src/lib/notification-response-handler";
import {
  dismissNotificationsForEvent,
  withdrawalEventId,
} from "../src/lib/notification-withdrawals";
import { PENDING_JOIN_CODE_KEY } from "../src/lib/teams";
import { webAppFromNotificationData } from "../src/lib/web-apps";
import {
  colors,
  navigationThemeForScheme,
  sheetOptionsForScheme,
  stackScreenOptionsForScheme,
} from "../src/ui/tokens";

void SplashScreen.preventAutoHideAsync();

setNotificationNavigation({ open: goTo });

void registerInteractionCategories().catch((error) => {
  console.warn("Could not register notification actions", error);
});

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const eventId = withdrawalEventId(notification.request.content.data);
    if (eventId) {
      await dismissNotificationsForEvent(eventId);
      return {
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      };
    }
    return {
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    };
  },
});

export default function RootLayout() {
  const { data: session } = useSession();
  const pathname = usePathname();
  const colorScheme = useColorScheme();
  const responseHandler = useRef<ReturnType<typeof createNotificationResponseHandler> | null>(null);
  if (!responseHandler.current) {
    responseHandler.current = createNotificationResponseHandler(async (response) => {
      const data = response.notification.request.content.data;
      const inboxId = inboxIdFromNotificationData(data);
      const webApp = webAppFromNotificationData(data);
      await handleNotificationResponse(response, (detail) => {
        // App notifications open inside SHark, signed in; the web view only
        // honors `url` when it belongs to the app origin.
        if (webApp) {
          goTo({
            pathname: "/web/[id]",
            params: { id: webApp.appId, ...(webApp.url ? { url: webApp.url } : {}) },
          });
          return;
        }
        if (inboxId) {
          goTo({ pathname: "/inbox-detail", params: { id: inboxId } });
          return;
        }
        setNotificationDetail(detail);
        goTo("/notification-detail");
      });
    });
  }

  const handleResponse = useCallback((response: Notifications.NotificationResponse) => {
    void responseHandler.current?.(response).catch(() => {});
  }, []);

  const [fontsLoaded, fontError] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
  });

  const navigatorReady = fontsLoaded || Boolean(fontError);
  useNavigationForLinks();

  useEffect(() => {
    if (navigatorReady) void SplashScreen.hideAsync();
  }, [navigatorReady]);

  useEffect(() => {
    void flushInteractionResponses();
    void flushPageAcknowledgements();

    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      handleResponse(response);
    });
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void flushInteractionResponses();
        void flushPageAcknowledgements();
      }
    });
    const retryTimer = setInterval(() => {
      void flushInteractionResponses();
      void flushPageAcknowledgements();
    }, 30_000);
    return () => {
      subscription.remove();
      appState.remove();
      clearInterval(retryTimer);
    };
  }, [handleResponse]);

  useEffect(() => {
    setCurrentPath(pathname);
  }, [pathname]);

  useEffect(() => {
    if (!session) return;
    return startLiveActivityTokenSync();
  }, [session]);

  // An invite opened while signed out resumes once sign-in completes.
  const signedIn = Boolean(session);
  useEffect(() => {
    if (!signedIn) return;
    void SecureStore.getItemAsync(PENDING_JOIN_CODE_KEY).then(async (code) => {
      if (!code) return;
      await SecureStore.deleteItemAsync(PENDING_JOIN_CODE_KEY);
      setTimeout(() => {
        try {
          goTo({ pathname: "/join/[code]", params: { code } });
        } catch {
          // The invite link can be opened again.
        }
      }, 600);
    });
  }, [signedIn]);

  if (!navigatorReady) return null;

  const navigationTheme = navigationThemeForScheme(colorScheme);
  const stackOptions = stackScreenOptionsForScheme(colorScheme);
  const sheetOptions = sheetOptionsForScheme(colorScheme);

  return (
    <ThemeProvider value={navigationTheme}>
      <LaunchNotificationResponse onResponse={handleResponse} />
      <Stack
        screenListeners={{
          transitionEnd: (event) => rootTransitionEnded(event.target, event.data.closing),
        }}
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="home" options={{ ...stackOptions, headerShown: true, title: "" }} />
        <Stack.Screen name="(tabs)" options={{ gestureEnabled: false, animation: "none" }} />
        <Stack.Screen name="web/[id]" />
        <Stack.Screen name="apps/[id]" options={sheetOptions} />
        <Stack.Screen name="pages/[id]" options={{ ...sheetOptions, presentation: "pageSheet" }} />
        <Stack.Screen name="join/[code]" options={sheetOptions} />
        <Stack.Screen
          name="settings"
          options={{ presentation: "formSheet", sheetAllowedDetents: [1], headerShown: false }}
        />
        <Stack.Screen name="la-lab" />
      </Stack>
    </ThemeProvider>
  );
}

type StackState = { index?: number; routes?: { name: string; state?: unknown }[] } | undefined;

function rootReady(stack: StackState): boolean {
  const top = stack?.routes?.[stack.index ?? 0];
  if (!top) return false;
  return top.name !== "(tabs)" || Boolean(top.state);
}

/**
 * Cold launch from a notification tap, delivered through the root layout's
 * shared `createNotificationResponseHandler` once the Stack and tabs are
 * mounted (preventing duplicate cold/warm handling and double tab stacks).
 */
function LaunchNotificationResponse({
  onResponse,
}: {
  onResponse: (response: Notifications.NotificationResponse) => void;
}) {
  const { data: session, isPending } = useSession();
  const pathname = usePathname();
  const stack = useRootNavigationState()?.routes?.[0]?.state as StackState;
  const pending = useRef<Notifications.NotificationResponse | null | undefined>(undefined);
  if (pending.current === undefined) {
    pending.current = Notifications.getLastNotificationResponse() ?? null;
    if (pending.current) void Notifications.clearLastNotificationResponseAsync();
  }
  const signedOut = !isPending && !session;
  const ready = signedOut || (pathname !== "/" && pathname !== "/home" && rootReady(stack));
  useEffect(() => {
    const response = pending.current;
    if (!ready || !response) return;
    pending.current = null;
    onResponse(response);
  }, [onResponse, ready]);
  return null;
}
