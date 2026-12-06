import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { Alert } from "react-native";
import { ApiError, api } from "./api";
import { clearDirectoryForSignOut, getDirectoryGeneration } from "./app-directory";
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
 * Non-user-scoped SecureStore key holding a failed/timed-out sign-out or
 * torn-down registration unregister to retry on next registration or launch.
 */
export const PENDING_UNREGISTER_KEY = "hark.device.pendingUnregister.v1";

/** Upper bound on sign-out / teardown device unregistration before falling back to pending retry. */
export const UNREGISTER_TIMEOUT_MS = 5_000;

/** User-facing guidance when Better Auth rejects `deleteUser()` with `SESSION_EXPIRED`. */
export const DELETE_ACCOUNT_REAUTH_MESSAGE =
  "For security, sign out and sign in again, then delete your account.";

export interface PendingUnregisterRecord {
  deviceId: string | null;
  expoPushToken: string;
}

export interface ClearDeviceResult {
  ok: boolean;
  failedSteps: string[];
}

class UnregisterTimeoutError extends Error {
  constructor() {
    super("Device unregistration timed out");
    this.name = "UnregisterTimeoutError";
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new UnregisterTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function unregisterWithTimeout(
  expoPushToken: string,
  timeoutMs = UNREGISTER_TIMEOUT_MS,
): Promise<void> {
  await withTimeout(api.unregisterDevice({ expoPushToken }), timeoutMs);
}

async function savePendingUnregister(record: PendingUnregisterRecord): Promise<void> {
  await SecureStore.setItemAsync(PENDING_UNREGISTER_KEY, JSON.stringify(record)).catch(() => {});
}

async function clearPendingUnregister(): Promise<void> {
  await SecureStore.deleteItemAsync(PENDING_UNREGISTER_KEY).catch(() => {});
}

function parsePendingUnregister(raw: string | null): PendingUnregisterRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingUnregisterRecord> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.expoPushToken !== "string" ||
      parsed.expoPushToken.length === 0
    ) {
      return null;
    }
    return {
      deviceId: typeof parsed.deviceId === "string" ? parsed.deviceId : null,
      expoPushToken: parsed.expoPushToken,
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort retry of any device unregistration that failed or timed out on a
 * previous sign-out or torn-down registration. Clears the record on success or
 * HTTP 404; leaves it in place on transient errors for the next attempt.
 */
export async function flushPendingUnregister(timeoutMs = UNREGISTER_TIMEOUT_MS): Promise<boolean> {
  let raw: string | null;
  try {
    raw = await readSecure(PENDING_UNREGISTER_KEY);
  } catch {
    return false;
  }
  if (!raw) return true;
  const record = parsePendingUnregister(raw);
  if (!record) {
    await clearPendingUnregister();
    return true;
  }
  try {
    await unregisterWithTimeout(record.expoPushToken, timeoutMs);
    await clearPendingUnregister();
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      await clearPendingUnregister();
      return true;
    }
    return false;
  }
}

/**
 * Registers this device for pushes (or refreshes its registration): retries any
 * pending unregistration first, fetches push tokens and registers notification
 * actions, then stores what the server returned. Captures the account
 * generation before the POST: if sign-out or an account switch happened while
 * registration was in flight, does not write Keychain or start Live Activity
 * sync and best-effort unregisters the just-created device.
 */
export async function registerThisDevice(
  options: { unregisterTimeoutMs?: number } = {},
): Promise<boolean> {
  const generation = getDirectoryGeneration();
  const unregisterTimeoutMs = options.unregisterTimeoutMs ?? UNREGISTER_TIMEOUT_MS;

  if (!Device.isDevice) {
    throw new Error(`Push notifications require a physical ${deviceNoun}.`);
  }

  await flushPendingUnregister(unregisterTimeoutMs).catch(() => {});
  if (generation !== getDirectoryGeneration()) return false;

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
  if (generation !== getDirectoryGeneration()) return false;

  const registered = await api.registerDevice({
    expoPushToken: expoToken,
    ...(apns ? { apnsToken: apns } : {}),
    platform: "ios",
    deviceName: Device.deviceName ?? undefined,
    interactionSchemaVersion: 1,
    ...(!isPad ? { liveActivityInteractionVersion: 1 as const } : {}),
  });

  // Account exited or switched while POST /api/devices was in flight: do not
  // persist tokens or start Live Activity sync; best-effort unregister it.
  if (generation !== getDirectoryGeneration()) {
    try {
      await unregisterWithTimeout(expoToken, unregisterTimeoutMs);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        await savePendingUnregister({ deviceId: registered.device.id, expoPushToken: expoToken });
      }
    }
    return false;
  }

  await Promise.all([
    SecureStore.setItemAsync(EXPO_TOKEN_KEY, expoToken),
    SecureStore.setItemAsync(DEVICE_ID_KEY, registered.device.id),
    apns
      ? SecureStore.setItemAsync(APNS_TOKEN_KEY, apns)
      : SecureStore.deleteItemAsync(APNS_TOKEN_KEY),
  ]);

  if (generation !== getDirectoryGeneration()) return false;

  void flushInteractionResponses().catch(() => {});
  refreshLiveActivityTokenSync(registered.device.id);
  return true;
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
 *
 * Uses `Promise.allSettled` across independent steps so one failure never
 * aborts the rest; always returns a structured result and is safe to retry.
 * Deliberately preserves `PENDING_UNREGISTER_KEY` (not user-scoped).
 */
export async function clearDevice(): Promise<ClearDeviceResult> {
  const failedSteps: string[] = [];

  const syncSteps: Array<[string, () => void]> = [
    ["clearDirectoryForSignOut", clearDirectoryForSignOut],
    ["resetInboxCache", resetInboxCache],
    ["resetNotificationReadQueue", resetNotificationReadQueue],
    ["clearCachedApps", clearCachedApps],
    ["clearNotificationDetail", clearNotificationDetail],
    ["clearPendingNotificationTaps", clearPendingNotificationTaps],
  ];
  for (const [name, fn] of syncSteps) {
    try {
      fn();
    } catch {
      failedSteps.push(name);
    }
  }

  const asyncSteps: Array<[string, () => Promise<unknown>]> = [
    ["deleteExpoToken", () => SecureStore.deleteItemAsync(EXPO_TOKEN_KEY)],
    ["deleteApnsToken", () => SecureStore.deleteItemAsync(APNS_TOKEN_KEY)],
    ["deleteDeviceId", () => SecureStore.deleteItemAsync(DEVICE_ID_KEY)],
    ["deletePendingJoinCode", () => SecureStore.deleteItemAsync(PENDING_JOIN_CODE_KEY)],
    ["clearInteractionResponses", () => clearInteractionResponses()],
    ["clearLastNotificationResponse", () => Notifications.clearLastNotificationResponseAsync()],
    ["dismissAllNotifications", () => Notifications.dismissAllNotificationsAsync()],
    ["clearAllWebsiteData", () => clearAllWebsiteData()],
  ];

  const settled = await Promise.allSettled(asyncSteps.map(([, fn]) => fn()));
  settled.forEach((outcome, index) => {
    if (outcome.status === "rejected") {
      const name = asyncSteps[index]?.[0] ?? `step_${index}`;
      failedSteps.push(name);
    }
  });

  return { ok: failedSteps.length === 0, failedSteps };
}

/**
 * Signs out this device. If reading the push token from Keychain fails on a
 * physical device, keeps the token intact and shows a retryable error rather
 * than skipping unregistration and deleting local state (issue #180).
 *
 * Races `unregisterDevice` with `UNREGISTER_TIMEOUT_MS`; if it fails or times
 * out, persists a non-user-scoped pending-unregister record for retry on the
 * next registration or launch and finishes sign-out.
 */
export async function signOut(options: { unregisterTimeoutMs?: number } = {}): Promise<boolean> {
  const unregisterTimeoutMs = options.unregisterTimeoutMs ?? UNREGISTER_TIMEOUT_MS;
  let expoPushToken: string | null;
  try {
    expoPushToken = await readSecure(EXPO_TOKEN_KEY);
  } catch (error) {
    alertFailure("Couldn’t Sign Out", error);
    return false;
  }

  const deviceId = await readSecure(DEVICE_ID_KEY).catch(() => null);

  if (expoPushToken) {
    try {
      await unregisterWithTimeout(expoPushToken, unregisterTimeoutMs);
      await clearPendingUnregister();
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        await clearPendingUnregister();
      } else {
        await savePendingUnregister({ deviceId, expoPushToken });
      }
    }
  }

  await clearDevice();
  await authClient.signOut().catch(() => {});
  leaveAppTo("/");
  return true;
}

/** True when Better Auth rejected `deleteUser()` because the session exceeded `freshAge`. */
export function isDeleteAccountSessionExpired(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  if (typeof record.code === "string" && record.code.toUpperCase() === "SESSION_EXPIRED") {
    return true;
  }
  if (typeof record.message === "string" && /session[_\s-]*expired/i.test(record.message)) {
    return true;
  }
  return false;
}

/**
 * Permanently deletes the account (upstream 0450441 ordering): never
 * unregisters the device's push token before `authClient.deleteUser()`.
 * Device rows already cascade on user deletion (`ON DELETE CASCADE`);
 * unregistering first silently broke notifications whenever deletion failed.
 * Once `deleteUser()` succeeds, runs cleanup best-effort and ALWAYS calls
 * `leaveAppTo("/")`.
 */
export async function deleteAccount(): Promise<boolean> {
  try {
    const result = await authClient.deleteUser();
    if (result.error) {
      if (isDeleteAccountSessionExpired(result.error)) {
        throw new Error(DELETE_ACCOUNT_REAUTH_MESSAGE);
      }
      throw new Error(result.error.message ?? "Account deletion was not completed.");
    }
  } catch (error) {
    const mapped = isDeleteAccountSessionExpired(error)
      ? new Error(DELETE_ACCOUNT_REAUTH_MESSAGE)
      : error;
    alertFailure("Couldn’t Delete Account", mapped);
    return false;
  }

  try {
    await clearDevice();
    await clearPendingUnregister();
  } catch {
    // Cleanup is best-effort once the server has deleted the user.
  } finally {
    leaveAppTo("/");
  }
  return true;
}

/**
 * Asks "Sign Out?" and signs out this device. `onSigningOut` runs once the
 * person confirms so the screen can show progress; `onFailed` runs on BOTH
 * `false` and unexpected rejections so "Signing Out…" is never stuck.
 */
export function confirmSignOut(onSigningOut?: () => void, onFailed?: () => void): void {
  Alert.alert("Sign Out?", `This ${deviceNoun} will stop receiving notifications.`, [
    { text: "Cancel", style: "cancel" },
    {
      text: "Sign Out",
      style: "destructive",
      onPress: () => {
        onSigningOut?.();
        void Promise.resolve()
          .then(() => signOut())
          .then(
            (ok) => {
              if (!ok) onFailed?.();
            },
            (error: unknown) => {
              alertFailure("Couldn’t Sign Out", error);
              onFailed?.();
            },
          );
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
          void Promise.resolve()
            .then(() => deleteAccount())
            .then(
              (ok) => {
                if (!ok) onFailed?.();
              },
              (error: unknown) => {
                alertFailure("Couldn’t Delete Account", error);
                onFailed?.();
              },
            );
        },
      },
    ],
  );
}
