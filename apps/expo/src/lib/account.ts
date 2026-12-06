import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { Alert } from "react-native";
import { api } from "./api";
import { clearDirectoryForSignOut } from "./app-directory";
import { authClient } from "./auth";
import { APNS_TOKEN_KEY, EXPO_TOKEN_KEY, readSecure } from "./device-storage";
import { alertFailure } from "./haptics";
import { resetInboxCache } from "./inbox-cache";
import {
  clearInteractionResponses,
  DEVICE_ID_KEY,
  flushInteractionResponses,
  registerInteractionCategories,
} from "./interactions";
import { deviceNoun, isPad } from "./layout";
import { refreshLiveActivityTokenSync } from "./live-activities";
import { leaveAppTo } from "./navigation";
import { clearNotificationDetail } from "./notification-detail";
import { resetNotificationReadQueue } from "./notification-read-queue";
import { clearPendingNotificationTaps } from "./notification-response-handler";
import { PENDING_JOIN_CODE_KEY } from "./teams";
import { clearCachedApps } from "./web-apps";
import { clearAllWebsiteData } from "./website-data";

export { APNS_TOKEN_KEY, EXPO_TOKEN_KEY };

/**
 * Registers this device for pushes (or refreshes its registration): push
 * tokens and notification actions, then stores what the server returned.
 * Set Up runs it from its Register button; a launch of a set-up device runs
 * it in the background. Throws when it fails.
 */
export async function registerThisDevice(): Promise<void> {
  if (!Device.isDevice) {
    throw new Error(`Push notifications require a physical ${deviceNoun}.`);
  }
  const projectId =
    (Constants.expoConfig?.extra?.eas as { projectId?: string } | undefined)?.projectId ??
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  const expoToken = (
    await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined)
  ).data;

  let apns: string | null = null;
  try {
    const nativeToken = await Notifications.getDevicePushTokenAsync();
    apns = typeof nativeToken.data === "string" ? nativeToken.data : null;
  } catch {
    // APNs token is optional; delivery uses the Expo push token.
  }

  await registerInteractionCategories();
  const registered = await api.registerDevice({
    expoPushToken: expoToken,
    ...(apns ? { apnsToken: apns } : {}),
    platform: "ios",
    deviceName: Device.deviceName ?? undefined,
    interactionSchemaVersion: 1,
    ...(!isPad ? { liveActivityInteractionVersion: 1 as const } : {}),
  });

  await Promise.all([
    SecureStore.setItemAsync(EXPO_TOKEN_KEY, expoToken),
    SecureStore.setItemAsync(DEVICE_ID_KEY, registered.device.id),
    apns
      ? SecureStore.setItemAsync(APNS_TOKEN_KEY, apns)
      : SecureStore.deleteItemAsync(APNS_TOKEN_KEY),
  ]);

  void flushInteractionResponses().catch(() => {});
  refreshLiveActivityTokenSync(registered.device.id);
}

/**
 * True when this device finished Set Up: it is registered and may show
 * notifications. A signed-in launch then opens the Inbox directly.
 * Rethrows Keychain storage errors on physical devices so a locked device
 * is never mistaken for unregistered.
 */
export async function isDeviceSetUp(): Promise<boolean> {
  const [deviceId, expoToken, permission] = await Promise.all([
    readSecure(DEVICE_ID_KEY),
    readSecure(EXPO_TOKEN_KEY),
    Notifications.getPermissionsAsync(),
  ]);
  return Boolean(deviceId && expoToken) && permission.granted;
}

/**
 * Forgets the device registration, per-user caches, queued responses/reads,
 * pending notification tap/escalation state, delivered notifications, badge
 * (through the single directory badge path), and web-app sessions.
 */
export async function clearDevice(): Promise<void> {
  clearDirectoryForSignOut();
  resetInboxCache();
  resetNotificationReadQueue();
  clearCachedApps();
  clearNotificationDetail();
  clearPendingNotificationTaps();
  await Promise.all([
    SecureStore.deleteItemAsync(EXPO_TOKEN_KEY),
    SecureStore.deleteItemAsync(APNS_TOKEN_KEY),
    SecureStore.deleteItemAsync(DEVICE_ID_KEY),
    SecureStore.deleteItemAsync(PENDING_JOIN_CODE_KEY).catch(() => {}),
    clearInteractionResponses(),
    Notifications.clearLastNotificationResponseAsync().catch(() => {}),
    Notifications.dismissAllNotificationsAsync().catch(() => {}),
    clearAllWebsiteData(),
  ]);
}

/**
 * Signs out this device. If reading the push token from Keychain fails on a
 * physical device, keeps the token intact and shows a retryable error rather
 * than skipping unregistration and deleting local state (issue #180).
 */
export async function signOut(): Promise<boolean> {
  let expoPushToken: string | null;
  try {
    expoPushToken = await readSecure(EXPO_TOKEN_KEY);
  } catch (error) {
    alertFailure("Couldn’t Sign Out", error);
    return false;
  }
  try {
    if (expoPushToken) await api.unregisterDevice({ expoPushToken });
  } catch {
    // Best effort: the server also deactivates stale tokens, and offline or
    // expired sessions must still be able to sign out.
  }
  await clearDevice();
  await authClient.signOut().catch(() => {});
  leaveAppTo("/");
  return true;
}

/**
 * Permanently deletes the account (upstream 0450441 ordering): never
 * unregisters the device's push token before `authClient.deleteUser()`.
 * Device rows already cascade on user deletion (`ON DELETE CASCADE`);
 * unregistering first silently broke notifications whenever deletion failed.
 */
export async function deleteAccount(): Promise<boolean> {
  try {
    const result = await authClient.deleteUser();
    if (result.error) {
      throw new Error(result.error.message ?? "Account deletion was not completed.");
    }
    await clearDevice();
    leaveAppTo("/");
    return true;
  } catch (error) {
    alertFailure("Couldn’t Delete Account", error);
    return false;
  }
}

/**
 * Asks "Sign Out?" and signs out this device. `onSigningOut` runs once the
 * person confirms so the screen can show progress; `onFailed` runs if sign-out
 * aborts (e.g. locked Keychain) so the user can retry.
 */
export function confirmSignOut(onSigningOut?: () => void, onFailed?: () => void): void {
  Alert.alert("Sign Out?", `This ${deviceNoun} will stop receiving notifications.`, [
    { text: "Cancel", style: "cancel" },
    {
      text: "Sign Out",
      style: "destructive",
      onPress: () => {
        onSigningOut?.();
        void signOut().then((ok) => {
          if (!ok) onFailed?.();
        });
      },
    },
  ]);
}

/** Asks "Delete Account?" and permanently deletes the account. */
export function confirmDeleteAccount(onDeleting?: () => void, onFailed?: () => void): void {
  Alert.alert(
    "Delete Account?",
    "This permanently deletes your services, activity history and registered devices. This can’t be undone.",
    [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete Account",
        style: "destructive",
        onPress: () => {
          onDeleting?.();
          void deleteAccount().then((ok) => {
            if (!ok) onFailed?.();
          });
        },
      },
    ],
  );
}
