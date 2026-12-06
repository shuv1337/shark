import type { EventDto } from "@hark/contracts";
import * as Notifications from "expo-notifications";
import { Redirect, Stack, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { type SFSymbol, SymbolView } from "expo-symbols";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, Linking, StyleSheet, View } from "react-native";
import { DeliveryRow } from "../src/components/delivery-row";
import {
  confirmDeleteAccount,
  confirmSignOut,
  EXPO_TOKEN_KEY,
  registerThisDevice,
} from "../src/lib/account";
import { api } from "../src/lib/api";
import { getDirectoryGeneration } from "../src/lib/app-directory";
import { useSession } from "../src/lib/auth";
import { readSecure } from "../src/lib/device-storage";
import { isSimulatorPreview, previewEvents } from "../src/lib/inbox-preview";
import { DEVICE_ID_KEY } from "../src/lib/interactions";
import { deviceNoun, isPad } from "../src/lib/layout";
import { spoken } from "../src/ui/a11y";
import { Button } from "../src/ui/button";
import { Cell, List, Section, useStackedRows } from "../src/ui/list";
import { Text } from "../src/ui/text";
import { colors, metrics, space } from "../src/ui/tokens";

type PermissionState = "unknown" | "undetermined" | "granted" | "denied";
type RegistrationState = "idle" | "working" | "registered" | "error";

/** Recent Deliveries refresh while Set Up is open. */
const EVENTS_POLL_MS = 10_000;
const STEP_MIN_HEIGHT = 72;
/** How far the "SHark" wordmark grows with Dynamic Type next to its fixed dot. */
const WORDMARK_MAX_SCALE = 1.4;

function permissionState(
  result: Notifications.NotificationPermissionsStatus,
): Exclude<PermissionState, "unknown"> {
  return result.granted ? "granted" : result.canAskAgain ? "undetermined" : "denied";
}

/**
 * Set Up This iPhone / iPad (replacing the old Device tab): allow
 * notifications, register the device, then open the Inbox. Recent Deliveries
 * below show webhooks arriving while you set up. Sign Out and Delete Account
 * live in the More menu.
 */
export default function SetUpScreen() {
  const { data: session, isPending } = useSession();
  const router = useRouter();

  const [permission, setPermission] = useState<PermissionState>("unknown");
  const [registration, setRegistration] = useState<RegistrationState>("idle");
  const [lastError, setLastError] = useState<string | null>(null);
  const [events, setEvents] = useState<EventDto[] | null>(
    isSimulatorPreview ? previewEvents : null,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [storageHydrated, setStorageHydrated] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const storageErrorRef = useRef(false);
  storageErrorRef.current = storageError;
  const autoRegistrationAttempted = useRef(false);
  const eventsJson = useRef("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refreshPermission = useCallback(async () => {
    const status = permissionState(await Notifications.getPermissionsAsync());
    if (mounted.current) setPermission(status);
  }, []);

  const hydrateStorage = useCallback(() => {
    const generation = getDirectoryGeneration();
    setStorageError(false);
    void Promise.all([readSecure(EXPO_TOKEN_KEY), readSecure(DEVICE_ID_KEY)])
      .then(([storedExpoToken, storedDeviceId]) => {
        if (!mounted.current || generation !== getDirectoryGeneration()) return;
        if (storedExpoToken && storedDeviceId) setRegistration("registered");
        setStorageHydrated(true);
      })
      .catch(() => {
        if (!mounted.current || generation !== getDirectoryGeneration()) return;
        setStorageError(true);
        setLastError("Couldn’t read saved device registration. Unlock this device and try again.");
        setStorageHydrated(true);
      });
  }, []);

  useEffect(() => {
    void refreshPermission();
    hydrateStorage();
    // Back from the Settings app ("Open Settings"), where notifications may
    // have been turned on, or after unlocking Keychain.
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void refreshPermission();
        if (storageErrorRef.current) hydrateStorage();
      }
    });
    return () => appState.remove();
  }, [hydrateStorage, refreshPermission]);

  const requestPermission = async () => {
    const result = await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowBadge: true, allowSound: true },
    });
    if (mounted.current) setPermission(permissionState(result));
  };

  const registerDevice = useCallback(async (preserveReadyState = false) => {
    const generation = getDirectoryGeneration();
    if (!preserveReadyState) setRegistration("working");
    setLastError(null);
    try {
      await registerThisDevice();
      if (!mounted.current || generation !== getDirectoryGeneration()) return;
      setRegistration("registered");
    } catch (err) {
      if (!mounted.current || generation !== getDirectoryGeneration()) return;
      if (!preserveReadyState) {
        setRegistration("error");
        setLastError(err instanceof Error ? err.message : "Registration failed.");
      }
    }
  }, []);

  useEffect(() => {
    if (
      !storageHydrated ||
      storageError ||
      !session ||
      permission !== "granted" ||
      autoRegistrationAttempted.current
    ) {
      return;
    }
    autoRegistrationAttempted.current = true;
    void registerDevice(registration === "registered");
  }, [storageHydrated, storageError, session, permission, registration, registerDevice]);

  const refreshEvents = useCallback(async () => {
    if (isSimulatorPreview) {
      setEvents(previewEvents);
      return;
    }
    const generation = getDirectoryGeneration();
    try {
      const activity = await api.listEvents();
      if (!mounted.current || generation !== getDirectoryGeneration()) return;
      const json = JSON.stringify(activity.events);
      if (json === eventsJson.current) return;
      eventsJson.current = json;
      setEvents(activity.events);
    } catch {
      // Keep the last successful snapshot visible while offline.
    }
  }, []);

  useEffect(() => {
    if (!session && !isSimulatorPreview) return;
    void refreshEvents();
    if (isSimulatorPreview) return;
    const interval = setInterval(() => void refreshEvents(), EVENTS_POLL_MS);
    const received = Notifications.addNotificationReceivedListener(() => {
      void refreshEvents();
    });
    return () => {
      clearInterval(interval);
      received.remove();
    };
  }, [session, refreshEvents]);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshEvents(), refreshPermission()]);
      if (storageError) hydrateStorage();
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  };

  if (!isPending && !session && !isSimulatorPreview) return <Redirect href="/" />;
  if (!isSimulatorPreview && permission === "granted" && registration === "registered") {
    return <Redirect href="/inbox" />;
  }
  // Until both are read (a few milliseconds), the steps would show the
  // wrong state: Allow for notifications that are already on.
  if (permission === "unknown" || !storageHydrated) return <View style={styles.pending} />;

  const allowed = permission === "granted";
  const registered = registration === "registered";

  return (
    <>
      <StatusBar style="auto" />
      {/* A root screen: nothing to go back to, even when something opened it with a push. */}
      <Stack.Screen options={{ headerBackVisible: false, gestureEnabled: false }} />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Menu accessibilityLabel="More" icon="ellipsis">
          <Stack.Toolbar.MenuAction
            icon="rectangle.portrait.and.arrow.right"
            onPress={() => confirmSignOut()}
          >
            Sign Out
          </Stack.Toolbar.MenuAction>
          <Stack.Toolbar.MenuAction destructive icon="trash" onPress={() => confirmDeleteAccount()}>
            Delete Account
          </Stack.Toolbar.MenuAction>
        </Stack.Toolbar.Menu>
      </Stack.Toolbar>
      <List onRefresh={() => void onRefresh()} reading refreshing={refreshing}>
        <View accessibilityLabel="SHark" accessible style={styles.wordmark}>
          <View style={styles.dot} />
          {/* The dot doesn't scale, so the wordmark grows only so far. */}
          <Text maxFontSizeMultiplier={WORDMARK_MAX_SCALE} variant="brandMark">
            SHark
          </Text>
        </View>
        <Text
          accessibilityRole="header"
          lineBreakStrategyIOS="standard"
          style={styles.headline}
          variant="brandDisplay"
        >
          Two steps and this {deviceNoun} starts receiving your webhooks.
        </Text>

        <Section
          footer={
            lastError ? (
              <Text
                accessibilityLiveRegion="polite"
                color="danger"
                lineBreakStrategyIOS="standard"
                variant="footnote"
              >
                {lastError}
              </Text>
            ) : undefined
          }
        >
          <StepRow
            action={
              allowed
                ? null
                : permission === "denied"
                  ? { title: "Open Settings", onPress: () => void Linking.openSettings() }
                  : { title: "Allow", onPress: () => void requestPermission() }
            }
            done={allowed}
            subtitle={
              permission === "denied"
                ? "Notifications are off. Turn them on for SHark in Settings."
                : "SHark shows each webhook as a communication notification with your service’s name and avatar."
            }
            symbol="bell.badge"
            title="Allow Notifications"
          />
          <StepRow
            action={
              registered
                ? null
                : {
                    title: "Register",
                    busyTitle: "Registering…",
                    busy: registration === "working",
                    disabled: !allowed,
                    onPress: () => void registerDevice(false),
                  }
            }
            blocked={!allowed}
            done={registered}
            subtitle={
              registered
                ? "Registered and ready."
                : `Links this ${deviceNoun} to your account so your services can reach it.`
            }
            symbol={isPad ? "ipad" : "iphone"}
            title={`Register This ${deviceNoun}`}
          />
        </Section>

        {isSimulatorPreview ? (
          <View style={styles.previewContinue}>
            <Button
              onPress={() => router.replace("/inbox")}
              size="large"
              title="Continue to Inbox"
              variant="prominent"
            />
          </View>
        ) : null}

        <Section
          footer={
            events?.length === 0 ? "No webhooks yet. Send one and it shows up here." : undefined
          }
          title="Recent Deliveries"
        >
          {events === null ? (
            <Cell minHeight={metrics.rowMinHeightSubtitle} style={styles.loadingCell}>
              <ActivityIndicator accessibilityLabel="Loading deliveries" />
            </Cell>
          ) : (
            events.map((event) => <DeliveryRow event={event} key={event.id} />)
          )}
        </Section>
      </List>
    </>
  );
}

interface StepAction {
  title: string;
  onPress: () => void;
  busy?: boolean;
  busyTitle?: string;
  disabled?: boolean;
}

/**
 * One setup step: its symbol (a checkmark once done), what it does, and the
 * button that does it. At accessibility text sizes the button moves under
 * the text so nothing truncates.
 */
function StepRow({
  title,
  subtitle,
  symbol,
  done,
  blocked,
  action,
}: {
  title: string;
  subtitle: string;
  symbol: SFSymbol;
  done: boolean;
  /** Waiting on the step before it: its symbol is grey. */
  blocked?: boolean;
  action: StepAction | null;
}) {
  const stacked = useStackedRows();
  const symbolView = (
    <SymbolView
      name={done ? "checkmark.circle.fill" : symbol}
      size={22}
      tintColor={blocked && !done ? colors.secondaryLabel : colors.accent}
    />
  );
  const button = action ? (
    <Button
      busy={action.busy}
      busyTitle={action.busyTitle}
      disabled={action.disabled}
      onPress={action.onPress}
      style={stacked ? styles.stackedButton : null}
      title={action.title}
      variant="prominent"
    />
  ) : null;
  return (
    <Cell
      minHeight={STEP_MIN_HEIGHT}
      separatorInset={
        metrics.rowPaddingHorizontal + metrics.rowSymbolColumn + metrics.rowAccessoryGap
      }
      style={[styles.step, stacked && styles.stepStacked]}
    >
      <View style={styles.stepSymbol}>
        {stacked ? (
          <View style={styles.symbolLine}>
            <Text accessibilityElementsHidden importantForAccessibility="no" variant="headline">
              {"\u200B"}
            </Text>
            {symbolView}
          </View>
        ) : (
          symbolView
        )}
      </View>
      <View style={styles.stepCopy}>
        <View
          accessibilityLabel={spoken(title, done ? "Done" : null, subtitle)}
          accessible
          style={styles.stepText}
        >
          <Text variant="headline">{title}</Text>
          <Text color="secondaryLabel" variant="subheadline">
            {subtitle}
          </Text>
        </View>
        {stacked ? button : null}
      </View>
      {stacked ? null : button}
    </Cell>
  );
}

const styles = StyleSheet.create({
  pending: {
    flex: 1,
    backgroundColor: colors.groupedBackground,
  },
  wordmark: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    marginTop: space.xs,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.accent,
  },
  headline: {
    marginTop: space.m,
  },
  previewContinue: {
    marginTop: space.l,
  },
  step: {
    paddingVertical: space.s,
  },
  stepStacked: {
    alignItems: "flex-start",
  },
  symbolLine: {
    flexDirection: "row",
    alignItems: "center",
  },
  stepSymbol: {
    width: metrics.rowSymbolColumn,
    alignItems: "center",
  },
  stepCopy: {
    minWidth: 0,
    flex: 1,
    gap: space.s,
  },
  stepText: {
    gap: 2,
  },
  stackedButton: {
    alignSelf: "flex-start",
  },
  loadingCell: {
    justifyContent: "center",
  },
});
