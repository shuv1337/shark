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
import { useEffect, useRef, useState } from "react";
import { Alert, AppState, Platform, Settings, useColorScheme } from "react-native";
import { retryPendingUnregister, runPendingLocalCleanup } from "../src/lib/account";
import {
  flushDirectoryNotifications,
  getDirectoryGeneration,
  setDirectoryUser,
  setEffectiveAccountPending,
  useDirectoryGeneration,
} from "../src/lib/app-directory";
import {
  clearAppleExchangeRolledBack,
  reconcilePendingAppleExchange,
  retryPendingServerSignOut,
  useAppleExchangeCheckPending,
  useAppleExchangeRolledBack,
  useAppleSignInInProgress,
} from "../src/lib/apple-auth";
import { useSession } from "../src/lib/auth";
import { setHourCycle } from "../src/lib/dates";
import { readSecure } from "../src/lib/device-storage";
import { inboxIdFromNotificationData } from "../src/lib/inbox";
import { flushInboxCacheNotifications, getInboxCacheGeneration } from "../src/lib/inbox-cache";
import { notifyInboxDetailTap } from "../src/lib/inbox-detail-state";
import { isSimulatorPreview, previewViewer } from "../src/lib/inbox-preview";
import {
  flushInteractionResponses,
  flushPageAcknowledgements,
  handleNotificationResponse,
  registerInteractionCategories,
  setNotificationNavigation,
} from "../src/lib/interactions";
import { startLiveActivityTokenSync } from "../src/lib/live-activities";
import {
  cancelPendingNavigation,
  type Destination,
  destinationPath,
  goTo,
  leaveAppTo,
  nextStackEpoch,
  rootTransitionEnded,
  setCurrentPath,
  useNavigationForLinks,
} from "../src/lib/navigation";
import {
  clearNotificationDetail,
  pruneNotificationDetailForScope,
  setNotificationDetail,
} from "../src/lib/notification-detail";
import {
  createNotificationTapGate,
  handleQueueFullActionError,
  isNotificationTapGateReady,
  type NotificationTapGate,
  registerNotificationTapGateReset,
  shouldOpenNotificationDestination,
} from "../src/lib/notification-response-handler";
import {
  dismissNotificationsForEvent,
  withdrawalEventId,
} from "../src/lib/notification-withdrawals";
import {
  createPendingInviteReplayer,
  type PendingInviteReplayer,
} from "../src/lib/pending-invite-replay";
import { resolveRootEffectiveUserId } from "../src/lib/request-guard";
import { PENDING_JOIN_CODE_KEY } from "../src/lib/teams";
import { webAppFromNotificationData } from "../src/lib/web-apps";
import { useLargeText } from "../src/ui/list";
import {
  colors,
  navigationThemeForScheme,
  sheetOptionsForScheme,
  stackScreenOptionsForScheme,
} from "../src/ui/tokens";

void SplashScreen.preventAutoHideAsync();

if (Platform.OS === "ios") {
  setHourCycle(
    Settings.get("AppleICUForce24HourTime")
      ? "h23"
      : Settings.get("AppleICUForce12HourTime")
        ? "h12"
        : undefined,
  );
}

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
  const { data: session, isPending } = useSession();
  const [cleanupPending, setCleanupPending] = useState(!isSimulatorPreview);
  const appleSignInInProgress = useAppleSignInInProgress();
  const appleExchangeCheckPending = useAppleExchangeCheckPending();
  const appleExchangeRolledBack = useAppleExchangeRolledBack();

  // Rerun any incomplete local cleanup from a prior sign-out/delete BEFORE any
  // signed-in consumers (queues, directory, registration, Live Activities) start.
  useEffect(() => {
    if (isSimulatorPreview) return;
    let active = true;
    void retryPendingUnregister().catch(() => {});
    void runPendingLocalCleanup()
      .catch(() => false)
      .finally(() => {
        if (active) setCleanupPending(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Reconcile any persisted Apple exchange marker once cleanup and session load settle.
  useEffect(() => {
    if (isSimulatorPreview || cleanupPending || isPending) return;
    void reconcilePendingAppleExchange(Boolean(session));
  }, [cleanupPending, isPending, session]);

  useEffect(() => {
    if (!session && appleExchangeRolledBack) {
      clearAppleExchangeRolledBack();
    }
  }, [appleExchangeRolledBack, session]);

  const exchangePending =
    appleSignInInProgress ||
    (!isSimulatorPreview &&
      (appleExchangeCheckPending || (appleExchangeRolledBack && Boolean(session))));

  // Hold back a provisional or unchecked session until cleanup finishes and
  // Apple's native-token exchange (or launch marker recovery) settles.
  const effectiveSession = cleanupPending || exchangePending ? null : session;
  const sessionRef = useRef(effectiveSession);
  sessionRef.current = effectiveSession;
  const pathname = usePathname();
  const colorScheme = useColorScheme();
  const largeText = useLargeText();

  // Resolve the active user scope synchronously BEFORE rendering the keyed tree
  // so directory, inbox-cache, and retry-queue generations are already aligned
  // when screens mount and their first loads are never dropped by a later reset.
  const resolvedUserId: string | null | undefined = resolveRootEffectiveUserId({
    sessionUserId: session?.user.id,
    isPending,
    cleanupPending,
    appleSignInInProgress,
    appleExchangeCheckPending,
    appleExchangeRolledBack,
    isSimulatorPreview,
    previewUserId: previewViewer.userId,
  });
  if (resolvedUserId !== undefined) {
    setDirectoryUser(resolvedUserId, { notify: false });
  } else {
    setEffectiveAccountPending({ notify: false });
  }

  // Track an epoch key that bumps ONLY when a previously signed-in user leaves
  // (`A -> null`) or changes (`A -> B`), never on `null/undefined -> A`, so
  // SignInScreen stays mounted during Apple's native-token exchange.
  const lastUserId = useRef<string | null | undefined>(resolvedUserId);
  const epoch = useRef(0);
  if (resolvedUserId !== undefined) {
    epoch.current = nextStackEpoch(lastUserId.current, resolvedUserId, epoch.current);
    lastUserId.current = resolvedUserId;
  }

  const openNotificationDestination = useRef<
    (destination: Destination, isCurrent?: () => boolean) => void
  >((destination, isCurrent) => {
    const path = destinationPath(destination);
    const generation = getDirectoryGeneration();
    const shouldProceed = () =>
      (isCurrent ? isCurrent() : true) &&
      generation === getDirectoryGeneration() &&
      shouldOpenNotificationDestination(path, Boolean(sessionRef.current) || isSimulatorPreview);
    if (!shouldProceed()) return;
    goTo(destination, { shouldProceed });
  });

  useEffect(() => {
    setNotificationNavigation({ open: (dest) => openNotificationDestination.current(dest) });
    return () => setNotificationNavigation({ open: goTo });
  }, []);

  const tapGate = useRef<NotificationTapGate | null>(null);
  if (!tapGate.current) {
    tapGate.current = createNotificationTapGate({
      getGeneration: getDirectoryGeneration,
      onClear: cancelPendingNavigation,
      clearLastNotificationResponse: () => Notifications.clearLastNotificationResponseAsync(),
      onError: async (error) => {
        await handleQueueFullActionError(error, {
          isForeground: () => AppState.currentState === "active",
          alert: (title, message) => Alert.alert(title, message),
          scheduleLocalNotification: (content) =>
            Notifications.scheduleNotificationAsync({ content, trigger: null }),
        });
      },
      handle: async (response, context) => {
        const data = response.notification.request.content.data;
        const inboxId = inboxIdFromNotificationData(data);
        const webApp = webAppFromNotificationData(data);
        await handleNotificationResponse(response, (detail) => {
          if (!context.isCurrent()) return;
          // App notifications open inside SHark, signed in; the web view only
          // honors `url` when it belongs to the app origin.
          if (webApp) {
            openNotificationDestination.current(
              {
                pathname: "/web/[id]",
                params: { id: webApp.appId, ...(webApp.url ? { url: webApp.url } : {}) },
              },
              context.isCurrent,
            );
            return;
          }
          if (inboxId) {
            const signedIn = Boolean(sessionRef.current) || isSimulatorPreview;
            if (shouldOpenNotificationDestination("/inbox-detail", signedIn)) {
              notifyInboxDetailTap(inboxId);
            }
            openNotificationDestination.current(
              {
                pathname: "/inbox-detail",
                params: { id: inboxId },
              },
              context.isCurrent,
            );
            return;
          }
          const activeUserId =
            sessionRef.current?.user.id ?? (isSimulatorPreview ? previewViewer.userId : null);
          if (
            !activeUserId ||
            !shouldOpenNotificationDestination("/notification-detail", Boolean(activeUserId))
          ) {
            return;
          }
          setNotificationDetail(detail, {
            userId: activeUserId,
            generation: getInboxCacheGeneration(),
          });
          openNotificationDestination.current("/notification-detail", context.isCurrent);
        });
      },
    });
  }

  useEffect(() => {
    const gate = tapGate.current;
    if (!gate) return;
    return registerNotificationTapGateReset(() => gate.clearPending());
  }, []);

  const prevUserId = useRef<string | null | undefined>(resolvedUserId);
  useEffect(() => {
    flushDirectoryNotifications();
    flushInboxCacheNotifications();
    if (resolvedUserId === undefined) return;
    pruneNotificationDetailForScope({
      userId: resolvedUserId,
      generation: getInboxCacheGeneration(),
    });
    const previous = prevUserId.current;
    prevUserId.current = resolvedUserId;
    // Switching away from a signed-in account (sign-out or direct A->B): drop
    // any pending taps/escalations from the outgoing account, close the tap
    // gate so taps during the transition wait instead of being wiped by
    // `leaveAppTo("/")`, then clear user-A routes.
    if (previous && previous !== resolvedUserId) {
      clearNotificationDetail();
      tapGate.current?.clearPending();
      tapGate.current?.setReady(false);
      leaveAppTo("/");
    }
  }, [resolvedUserId]);

  const [fontsLoaded, fontError] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
  });

  const navigatorReady = fontsLoaded || Boolean(fontError);
  useNavigationForLinks();

  useEffect(() => {
    if (navigatorReady && !cleanupPending) void SplashScreen.hideAsync();
  }, [cleanupPending, navigatorReady]);

  useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      tapGate.current?.receiveLive(response);
    });
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void retryPendingServerSignOut().catch(() => {});
      }
    });
    return () => {
      subscription.remove();
      appState.remove();
    };
  }, []);

  useEffect(() => {
    if (cleanupPending) return;
    void flushInteractionResponses().catch(() => {});
    void flushPageAcknowledgements().catch(() => {});

    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void flushInteractionResponses().catch(() => {});
        void flushPageAcknowledgements().catch(() => {});
      }
    });
    const retryTimer = setInterval(() => {
      void flushInteractionResponses().catch(() => {});
      void flushPageAcknowledgements().catch(() => {});
    }, 30_000);
    return () => {
      appState.remove();
      clearInterval(retryTimer);
    };
  }, [cleanupPending]);

  useEffect(() => {
    setCurrentPath(pathname);
  }, [pathname]);

  useEffect(() => {
    if (!effectiveSession) return;
    return startLiveActivityTokenSync();
  }, [effectiveSession]);

  if (!navigatorReady || cleanupPending) return null;

  const navigationTheme = navigationThemeForScheme(colorScheme);
  const stackOptions = stackScreenOptionsForScheme(colorScheme);
  const sheetOptions = sheetOptionsForScheme(colorScheme);
  // Key the root stack by an epoch that bumps only on sign-out or A -> B
  // account switches, preserving SignInScreen across sign-in and cold launch.
  const stackKey = `s${epoch.current}`;

  return (
    <ThemeProvider value={navigationTheme}>
      <LaunchNotificationResponse
        cleanupPending={cleanupPending}
        exchangePending={exchangePending}
        gate={tapGate.current}
        navigatorReady={navigatorReady}
      />
      <Stack
        key={stackKey}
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
          name="reply/[id]"
          options={{
            ...sheetOptions,
            sheetAllowedDetents: [0.5, 1],
            sheetInitialDetentIndex: largeText ? 1 : 0,
            sheetGrabberVisible: true,
          }}
        />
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
 * Feeds cold-launch notification responses into the shared readiness gate and
 * replays pending invites once signed in with tabs mounted.
 */
function LaunchNotificationResponse({
  cleanupPending,
  exchangePending,
  gate,
  navigatorReady,
}: {
  cleanupPending: boolean;
  exchangePending: boolean;
  gate: NotificationTapGate;
  navigatorReady: boolean;
}) {
  const { data: session, isPending } = useSession();
  const effectiveSession = cleanupPending || exchangePending ? null : session;
  const pathname = usePathname();
  const stack = useRootNavigationState()?.routes?.[0]?.state as StackState;
  const launchRead = useRef(false);
  if (!launchRead.current) {
    launchRead.current = true;
    const initial = Notifications.getLastNotificationResponse();
    if (initial) gate.receiveLaunch(initial);
  }

  const inAppReady = navigatorReady && pathname !== "/" && pathname !== "/home" && rootReady(stack);
  const ready = isNotificationTapGateReady({
    navigatorReady,
    cleanupPending,
    sessionPending: isPending,
    exchangePending,
    hasEffectiveSession: Boolean(effectiveSession),
    isSimulatorPreview,
    inAppReady,
  });

  useEffect(() => {
    gate.setReady(ready, () => setCurrentPath(pathname));
    return () => gate.setReady(false);
  }, [gate, pathname, ready]);

  // Resume pending invites once per ready account generation.
  const directoryGeneration = useDirectoryGeneration();
  const signedInReady =
    !cleanupPending && !exchangePending && Boolean(effectiveSession) && inAppReady;
  const signedInReadyRef = useRef(signedInReady);
  signedInReadyRef.current = signedInReady;
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const inviteReplayer = useRef<PendingInviteReplayer | null>(null);
  if (!inviteReplayer.current) {
    inviteReplayer.current = createPendingInviteReplayer({
      getGeneration: getDirectoryGeneration,
      isSignedInReady: () => signedInReadyRef.current,
      readPendingCode: () => readSecure(PENDING_JOIN_CODE_KEY),
      deletePendingCode: () => SecureStore.deleteItemAsync(PENDING_JOIN_CODE_KEY),
      openJoin: (code, options) => {
        setCurrentPath(pathnameRef.current);
        goTo({ pathname: "/join/[code]", params: { code } }, options);
      },
    });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: directoryGeneration re-arms replay on account switches.
  useEffect(() => {
    if (!signedInReady) return;
    void inviteReplayer.current?.replayIfReady();
  }, [directoryGeneration, signedInReady]);

  // Retry bounded SecureStore read/delete failures when returning to foreground.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && signedInReadyRef.current) {
        void inviteReplayer.current?.replayIfReady();
      }
    });
    return () => subscription.remove();
  }, []);

  return null;
}
