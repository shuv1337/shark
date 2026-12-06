import * as Device from "expo-device";
import { Redirect } from "expo-router";
import { NativeTabs } from "expo-router/unstable-native-tabs";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, useColorScheme, View } from "react-native";
import { KeyboardShortcuts } from "../../src/components/keyboard-shortcuts";
import { PagesAccessory } from "../../src/components/pages-accessory";
import { setDirectoryUser, useDirectory, useDirectoryRefresh } from "../../src/lib/app-directory";
import { useSession } from "../../src/lib/auth";
import { readSecure } from "../../src/lib/device-storage";
import { previewViewer } from "../../src/lib/inbox-preview";
import { DEVICE_ID_KEY } from "../../src/lib/interactions";
import { pagesNeedingResponse } from "../../src/lib/teams";
import { Text } from "../../src/ui/text";
import { colors, paletteForScheme, radius, space } from "../../src/ui/tokens";

const simulatorPreview = __DEV__ && !Device.isDevice;

function countLabel(count: number): string | undefined {
  if (count <= 0) return undefined;
  return count > 99 ? "99+" : String(count);
}

/**
 * The signed-in app shell. Native tabs mount every tab at once, so nothing
 * renders until the session and this device's registration are known.
 */
export default function TabsLayout() {
  const { data: session, isPending } = useSession();
  const [deviceId, setDeviceId] = useState<string | undefined>();
  const [storageError, setStorageError] = useState(false);
  const signedOut = useRef(false);

  const loadDeviceId = useCallback(() => {
    setStorageError(false);
    void readSecure(DEVICE_ID_KEY)
      .then((value) => setDeviceId(value ?? (simulatorPreview ? "preview-device" : "")))
      .catch(() => {
        // Keep deviceId undefined so a transient Keychain error never sends a
        // registered device back to Set Up.
        setStorageError(true);
      });
  }, []);

  useEffect(() => {
    loadDeviceId();
  }, [loadDeviceId]);

  const sessionKnown = simulatorPreview || Boolean(session) || !isPending;
  if (!simulatorPreview && sessionKnown && !session) signedOut.current = true;

  useEffect(() => {
    if (signedOut.current) setDirectoryUser(null);
  });

  if (signedOut.current) return <Redirect href="/" />;
  if (storageError) {
    return (
      <View style={styles.errorWrap}>
        <Text align="center" variant="title3">
          Couldn’t read device registration
        </Text>
        <Text align="center" color="secondaryLabel" style={styles.errorMessage} variant="body">
          Unlock this device and try again.
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={loadDeviceId}
          style={({ pressed }) => [styles.retryButton, pressed && styles.retryPressed]}
        >
          <Text color="onAccent" variant="headline" weight="600">
            Try Again
          </Text>
        </Pressable>
      </View>
    );
  }
  if (!sessionKnown || deviceId === undefined) {
    return <View style={styles.blank} />;
  }
  if (deviceId === "") return <Redirect href="/home" />;

  const userId = session?.user.id ?? (simulatorPreview ? previewViewer.userId : null);
  setDirectoryUser(userId, { notify: false });
  return <SignedInTabs key={userId ?? "signed-out"} userId={userId} />;
}

function SignedInTabs({ userId }: { userId: string | null }) {
  useDirectoryRefresh(userId);
  const colorScheme = useColorScheme();
  const activePalette = paletteForScheme(colorScheme);
  const directory = useDirectory();
  const inboxCount = (directory?.unread ?? 0) + (directory?.waiting ?? 0);
  const pages = directory?.oncall ? pagesNeedingResponse(directory.oncall.pages) : [];

  return (
    <>
      <KeyboardShortcuts />
      <NativeTabs
        minimizeBehavior="onScrollDown"
        sidebarAdaptable
        tintColor={activePalette.accent}
        unstable_nativeProps={{ ios: { bottomAccessoryHidden: pages.length === 0 } }}
      >
        <NativeTabs.BottomAccessory>
          <PagesAccessory pages={pages} />
        </NativeTabs.BottomAccessory>
        <NativeTabs.Trigger name="(inbox)">
          <NativeTabs.Trigger.Icon sf={{ default: "tray", selected: "tray.fill" }} />
          <NativeTabs.Trigger.Label>Inbox</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Badge hidden={inboxCount === 0}>
            {countLabel(inboxCount)}
          </NativeTabs.Trigger.Badge>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="(apps)">
          <NativeTabs.Trigger.Icon
            sf={{ default: "square.grid.2x2", selected: "square.grid.2x2.fill" }}
          />
          <NativeTabs.Trigger.Label>Apps</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="(teams)">
          <NativeTabs.Trigger.Icon sf={{ default: "person.2", selected: "person.2.fill" }} />
          <NativeTabs.Trigger.Label>Teams</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Badge hidden={pages.length === 0}>
            {countLabel(pages.length)}
          </NativeTabs.Trigger.Badge>
        </NativeTabs.Trigger>
      </NativeTabs>
    </>
  );
}

const styles = StyleSheet.create({
  blank: {
    flex: 1,
    backgroundColor: colors.background,
  },
  errorWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: space.s,
    paddingHorizontal: space.xl,
    backgroundColor: colors.background,
  },
  errorMessage: {
    maxWidth: 320,
  },
  retryButton: {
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
  retryPressed: {
    backgroundColor: colors.accentPressed,
  },
});
