import { getAppIconName } from "expo-alternate-app-icons";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { Redirect, Stack, useFocusEffect, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SymbolView } from "expo-symbols";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, StyleSheet, View } from "react-native";
import { confirmDeleteAccount, confirmSignOut } from "../../src/lib/account";
import { api } from "../../src/lib/api";
import { getDirectoryGeneration } from "../../src/lib/app-directory";
import { appIconLabel } from "../../src/lib/app-icons";
import { useSession } from "../../src/lib/auth";
import { readSecure } from "../../src/lib/device-storage";
import { previewViewer } from "../../src/lib/inbox-preview";
import { DEVICE_ID_KEY } from "../../src/lib/interactions";
import { deviceNoun, isPad } from "../../src/lib/layout";
import { backOr, leaveAppTo } from "../../src/lib/navigation";
import { spoken } from "../../src/ui/a11y";
import { Avatar } from "../../src/ui/avatar";
import {
  ActionRow,
  Cell,
  List,
  Row,
  Section,
  useBreakable,
  useLeadingAbove,
} from "../../src/ui/list";
import { Text } from "../../src/ui/text";
import { colors, metrics, space } from "../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;
const AVATAR = 56;

/**
 * Settings: the Account sheet every tab root opens. Shows who is signed in,
 * how this device is set up, the app icon, recent deliveries, sign out, and
 * account deletion.
 */
export default function SettingsScreen() {
  const router = useRouter();
  const { data: session, isPending } = useSession();
  // Signing out ends the session while this sheet slides away: keep showing
  // who was signed in so the sheet's content doesn't jump as it leaves.
  const lastUser = useRef<{ name: string; email: string; image?: string | null } | null>(null);
  if (session?.user) lastUser.current = session.user;
  const user =
    lastUser.current ?? (simulatorPreview ? { name: previewViewer.name, email: "" } : null);
  const [notificationsAllowed, setNotificationsAllowed] = useState<boolean | null>(null);
  const [registered, setRegistered] = useState<boolean | null>(null);
  const [liveActivitiesCapable, setLiveActivitiesCapable] = useState<boolean | null>(null);
  const [appIcon, setAppIcon] = useState(() => appIconLabel(getAppIconName()));
  const [signingOut, setSigningOut] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const above = useLeadingAbove();
  const breakable = useBreakable();

  const checkPermission = useCallback(() => {
    void Notifications.getPermissionsAsync().then((permission) =>
      setNotificationsAllowed(permission.granted),
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    const generation = getDirectoryGeneration();
    checkPermission();
    void Promise.all([
      readSecure(DEVICE_ID_KEY, simulatorPreview),
      simulatorPreview
        ? Promise.resolve({ devices: [] })
        : api.listDevices().catch(() => ({ devices: [] })),
    ])
      .then(([deviceId, result]) => {
        if (cancelled || generation !== getDirectoryGeneration()) return;
        setRegistered(Boolean(deviceId));
        setLiveActivitiesCapable(
          result.devices.find((registeredDevice) => registeredDevice.id === deviceId)
            ?.liveActivitiesCapable ?? false,
        );
      })
      .catch(() => {
        // Leave registration status unknown (`null`) on Keychain error so
        // Settings never misreports a registered device as unregistered.
      });
    // Back from the Settings app, where notifications may have been turned on.
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") checkPermission();
    });
    return () => {
      cancelled = true;
      appState.remove();
    };
  }, [checkPermission]);

  // Back from App Icon: show the icon chosen there.
  useFocusEffect(
    useCallback(() => {
      setAppIcon(appIconLabel(getAppIconName()));
    }, []),
  );

  if (!isPending && !session && !simulatorPreview && !lastUser.current) {
    return <Redirect href="/" />;
  }

  const liveActivities = isPad
    ? "iPhone Only"
    : liveActivitiesCapable === null
      ? undefined
      : liveActivitiesCapable
        ? "Available"
        : "Not Available";

  return (
    <>
      <StatusBar style="auto" />
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          accessibilityLabel="Close"
          icon="xmark"
          onPress={() => backOr("/inbox")}
        />
      </Stack.Toolbar>
      <List>
        {user ? (
          <Section>
            <Cell
              accessibilityLabel={spoken(user.name, user.email)}
              accessible
              minHeight={AVATAR + space.m}
              separatorInset={metrics.rowPaddingHorizontal + AVATAR + metrics.rowAccessoryGap}
              style={above ? styles.identityStacked : null}
            >
              <Avatar image={user.image} name={user.name} size={AVATAR} />
              <View style={[styles.identity, above && styles.identityFull]}>
                <Text variant="title3">{breakable(user.name)}</Text>
                {user.email ? (
                  <Text color="secondaryLabel" variant="subheadline">
                    {breakable(user.email)}
                  </Text>
                ) : null}
              </View>
            </Cell>
          </Section>
        ) : null}

        <Section title={`This ${deviceNoun}`}>
          <Row
            accessibilityHint={
              notificationsAllowed === false ? "Opens SHark in the Settings app" : undefined
            }
            onPress={notificationsAllowed === false ? () => void Linking.openSettings() : undefined}
            symbol="bell.badge"
            title="Notifications"
            trailing={
              notificationsAllowed === false ? (
                <SymbolView name="arrow.up.forward.app" size={17} tintColor={colors.placeholder} />
              ) : undefined
            }
            value={notificationsAllowed === null ? undefined : notificationsAllowed ? "On" : "Off"}
          />
          <Row
            accessibilityHint={registered === false ? `Sets up this ${deviceNoun}` : undefined}
            chevron={registered === false}
            onPress={registered === false ? () => leaveAppTo("/home") : undefined}
            symbol="antenna.radiowaves.left.and.right"
            title="Registration"
            value={registered === null ? undefined : registered ? "Registered" : "Not Registered"}
          />
          <Row
            symbol="platter.filled.bottom.iphone"
            title="Live Activities"
            value={liveActivities}
          />
        </Section>

        <Section title="Appearance">
          <Row
            chevron
            onPress={() => router.push("/settings/app-icon")}
            symbol="app.badge.checkmark"
            title="App Icon"
            value={appIcon}
          />
        </Section>

        <Section title="Activity">
          <Row
            accessibilityHint="Shows the webhooks SHark received and where they went"
            chevron
            onPress={() => router.push("/settings/deliveries")}
            symbol="paperplane"
            title="Recent Deliveries"
          />
        </Section>

        <Section>
          <ActionRow
            accessibilityState={{ busy: signingOut }}
            destructive
            disabled={signingOut || deleting}
            onPress={() =>
              confirmSignOut(
                () => setSigningOut(true),
                () => setSigningOut(false),
              )
            }
            title={signingOut ? "Signing Out…" : "Sign Out"}
          />
          <ActionRow
            accessibilityState={{ busy: deleting }}
            destructive
            disabled={signingOut || deleting}
            onPress={() =>
              confirmDeleteAccount(
                () => setDeleting(true),
                () => setDeleting(false),
              )
            }
            title={deleting ? "Deleting Account…" : "Delete Account"}
          />
        </Section>

        <Text align="center" color="tertiaryLabel" style={styles.version} variant="footnote">
          SHark {Constants.expoConfig?.version ?? ""}
        </Text>
      </List>
    </>
  );
}

const styles = StyleSheet.create({
  identity: {
    minWidth: 0,
    flex: 1,
    gap: 2,
  },
  identityStacked: {
    flexDirection: "column",
    alignItems: "flex-start",
  },
  identityFull: {
    alignSelf: "stretch",
  },
  version: {
    marginTop: metrics.sectionGap,
  },
});
