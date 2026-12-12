import { type DeviceUnregisterProof, deviceUnregisterProofSchema } from "@hark/contracts";
import * as AppleAuthentication from "expo-apple-authentication";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { Alert } from "react-native";
import { ApiError, api } from "./api";
import { clearDirectoryForSignOut, getDirectoryGeneration } from "./app-directory";
import { authClient, clearLocalAuthSession, getCookie } from "./auth";
import {
  APNS_TOKEN_KEY,
  EXPO_TOKEN_KEY,
  REGISTRATION_IN_FLIGHT_KEY,
  readSecure,
  UNREGISTER_PROOF_KEY,
} from "./device-storage";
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
import { claimUnregisterRetries, recordUnregisterResult } from "./pending-unregister";
import { PENDING_JOIN_CODE_KEY } from "./teams";
import { clearCachedApps } from "./web-apps";
import { clearAllWebsiteData } from "./website-data";

export { APNS_TOKEN_KEY, EXPO_TOKEN_KEY };

/**
 * Non-user-scoped SecureStore key persisted when `clearDevice()` has failed
 * steps (or throws) during sign-out or account deletion, so the next launch
 * or pre-sign-in check reruns local cleanup before any signed-in consumers start.
 */
export const CLEANUP_INCOMPLETE_KEY = "hark.device.cleanupIncomplete.v1";

/** Maximum failed retry attempts for `CLEANUP_INCOMPLETE_KEY` before giving up and clearing the marker. */
export const MAX_CLEANUP_RETRY_ATTEMPTS = 3;

/** Upper bound on launch/pre-sign-in `clearDevice()` retry before keeping the marker and proceeding. */
export const CLEANUP_TIMEOUT_MS = 5_000;

/** Upper bound on sign-out device unregistration before finishing sign-out. */
export const UNREGISTER_TIMEOUT_MS = 5_000;

/** User-facing guidance when Better Auth rejects `deleteUser()` with `SESSION_EXPIRED`. */
export const DELETE_ACCOUNT_REAUTH_MESSAGE =
  "For security, sign out and sign in again, then delete your account.";
const DELETE_ACCOUNT_RETRY_MESSAGE =
  "Couldn’t confirm account deletion. Check your connection and try again.";

export interface CleanupIncompleteRecord {
  failedSteps: string[];
  attempts: number;
  markedAt: number;
}

export interface ClearDeviceResult {
  ok: boolean;
  failedSteps: string[];
}

class OperationTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationTimeoutError";
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new OperationTimeoutError(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function parseStoredProof(raw: string | null): DeviceUnregisterProof | null {
  if (raw === null) return null;
  try {
    return deviceUnregisterProofSchema.parse(JSON.parse(raw));
  } catch {
    console.warn("Discarding an invalid device unregister proof.");
    return null;
  }
}

async function tryUnregisterProof(
  proof: DeviceUnregisterProof,
  timeoutMs = UNREGISTER_TIMEOUT_MS,
): Promise<"done" | "retry"> {
  try {
    await withTimeout(api.unregisterWithProof(proof), timeoutMs, "Device unregistration timed out");
    return "done";
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429
    )
      return "done";
    return "retry";
  }
}

export async function retryPendingUnregister(): Promise<void> {
  const claimed = await claimUnregisterRetries();
  await Promise.all(
    claimed.map(async ({ proof, final }) => {
      const outcome = await tryUnregisterProof(proof);
      if (outcome === "done" || final) await recordUnregisterResult(proof, "done");
    }),
  );
}

async function unregisterOnSignOut(
  proof: DeviceUnregisterProof | null,
  tokens: string[],
  cookie: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const canDelete = tokens.length > 0 && !!cookie;
  const budget = canDelete ? timeoutMs / 2 : timeoutMs;
  const current = registration;
  const [outcome] = await Promise.all([
    proof ? tryUnregisterProof(proof, budget) : null,
    canDelete && registration
      ? withTimeout(registration.result, budget, "Registration timed out").catch(() => {})
      : null,
  ]);
  const requests = canDelete
    ? tokens.flatMap((expoPushToken) => {
        const remove = () => api.unregisterDevice({ expoPushToken }, cookie);
        if (!current || current !== registration) return [remove()];
        const settled = Promise.allSettled([current.result]);
        const repeat = withTimeout(settled, deadline - Date.now(), "Timed out").then(() => {
          if (Date.now() < deadline) return remove();
        });
        return [remove(), repeat];
      })
    : [];
  const persist = proof && outcome ? recordUnregisterResult(proof, outcome) : undefined;
  await withTimeout(
    Promise.allSettled([...requests, persist]),
    Math.max(0, deadline - Date.now()),
    "Device unregistration timed out",
  ).catch(() => {});
}

async function markCleanupIncomplete(failedSteps: string[], attempts = 0): Promise<void> {
  const payload: CleanupIncompleteRecord = {
    failedSteps,
    attempts,
    markedAt: Date.now(),
  };
  await SecureStore.setItemAsync(CLEANUP_INCOMPLETE_KEY, JSON.stringify(payload)).catch(() => {});
}

function parseCleanupIncomplete(raw: string): CleanupIncompleteRecord {
  try {
    const parsed = JSON.parse(raw) as Partial<CleanupIncompleteRecord> | null;
    if (parsed && typeof parsed === "object") {
      const failedSteps = Array.isArray(parsed.failedSteps)
        ? parsed.failedSteps.filter((step): step is string => typeof step === "string")
        : [];
      const attempts =
        typeof parsed.attempts === "number" &&
        Number.isFinite(parsed.attempts) &&
        parsed.attempts >= 0
          ? Math.floor(parsed.attempts)
          : 0;
      const markedAt =
        typeof parsed.markedAt === "number" && Number.isFinite(parsed.markedAt)
          ? parsed.markedAt
          : 0;
      return { failedSteps, attempts, markedAt };
    }
  } catch {
    // Fall through to default record so a corrupted marker still triggers cleanup.
  }
  return { failedSteps: ["unknown"], attempts: 0, markedAt: 0 };
}

/**
 * Unconditionally removes `CLEANUP_INCOMPLETE_KEY` (e.g. once a new sign-in
 * is confirmed so a later launch never runs cleanup against the newer session).
 */
export async function clearCleanupIncompleteMarker(): Promise<void> {
  await SecureStore.deleteItemAsync(CLEANUP_INCOMPLETE_KEY).catch(() => {});
}

/**
 * Reruns local device cleanup on launch or before a new sign-in when a previous
 * sign-out or account deletion recorded incomplete local cleanup.
 *
 * - Races `clearDevice()` against `timeoutMs` (default 5 s) so a hung native
 *   step never blocks launch indefinitely.
 * - Tracks failed attempts in the marker payload; after `MAX_CLEANUP_RETRY_ATTEMPTS`
 *   (3) failed attempts, logs and deletes the marker.
 * - Clears the marker immediately when all `clearDevice()` steps succeed.
 */
export async function runPendingLocalCleanup(
  options: { timeoutMs?: number; clearLocalDevice?: () => Promise<ClearDeviceResult> } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? CLEANUP_TIMEOUT_MS;
  const clearLocal = options.clearLocalDevice ?? clearDevice;

  let raw: string | null;
  try {
    raw = await readSecure(CLEANUP_INCOMPLETE_KEY);
  } catch (error) {
    console.warn("Could not read cleanup-incomplete marker:", error);
    return false;
  }
  if (!raw) return true;

  const record = parseCleanupIncomplete(raw);
  if (record.attempts >= MAX_CLEANUP_RETRY_ATTEMPTS) {
    console.warn("Giving up on incomplete local device cleanup after failed attempts:", record);
    await clearCleanupIncompleteMarker();
    return false;
  }

  let failedSteps: string[] | null = null;
  try {
    const result = await withTimeout(clearLocal(), timeoutMs, "Local device cleanup timed out");
    if (result.ok) {
      await SecureStore.deleteItemAsync(CLEANUP_INCOMPLETE_KEY);
      return true;
    }
    failedSteps = result.failedSteps.length > 0 ? result.failedSteps : ["clearDevice"];
  } catch (error) {
    if (error instanceof OperationTimeoutError) {
      console.warn("Pending local device cleanup timed out:", error.message);
      failedSteps = ["timeout"];
    } else {
      console.warn("Pending local device cleanup failed:", error);
      failedSteps = ["clearDevice"];
    }
  }

  const nextAttempts = record.attempts + 1;
  if (nextAttempts >= MAX_CLEANUP_RETRY_ATTEMPTS) {
    console.warn("Giving up on incomplete local device cleanup after 3 failed attempts:", {
      attempts: nextAttempts,
      failedSteps,
    });
    await clearCleanupIncompleteMarker();
    return false;
  }

  await markCleanupIncomplete(failedSteps, nextAttempts);
  return false;
}

let registration: { generation: number; result: Promise<boolean> } | undefined;

export function registerThisDevice(): Promise<boolean> {
  const generation = getDirectoryGeneration();
  if (registration?.generation === generation) return registration.result;
  const result = registerForGeneration(generation).finally(() => {
    if (registration?.result === result) registration = undefined;
  });
  registration = { generation, result };
  return result;
}

async function registerForGeneration(generation: number): Promise<boolean> {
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
  if (generation !== getDirectoryGeneration()) return false;

  await SecureStore.setItemAsync(REGISTRATION_IN_FLIGHT_KEY, expoToken);
  if (generation !== getDirectoryGeneration()) return false;
  const registered = await api.registerDevice({
    expoPushToken: expoToken,
    ...(apns ? { apnsToken: apns } : {}),
    platform: "ios",
    deviceName: Device.deviceName ?? undefined,
    interactionSchemaVersion: 1,
    ...(!isPad ? { liveActivityInteractionVersion: 1 as const } : {}),
  });

  const proof = registered.unregisterSecret
    ? { deviceId: registered.device.id, unregisterSecret: registered.unregisterSecret }
    : null;
  if (generation !== getDirectoryGeneration()) {
    if (proof) {
      void tryUnregisterProof(proof)
        .then((outcome) => recordUnregisterResult(proof, outcome))
        .catch(() => {});
    }
    return false;
  }

  await Promise.all([
    SecureStore.setItemAsync(EXPO_TOKEN_KEY, expoToken),
    SecureStore.setItemAsync(DEVICE_ID_KEY, registered.device.id),
    proof
      ? SecureStore.setItemAsync(UNREGISTER_PROOF_KEY, JSON.stringify(proof))
      : SecureStore.deleteItemAsync(UNREGISTER_PROOF_KEY),
    apns
      ? SecureStore.setItemAsync(APNS_TOKEN_KEY, apns)
      : SecureStore.deleteItemAsync(APNS_TOKEN_KEY),
  ]);

  if (generation !== getDirectoryGeneration()) return false;
  await SecureStore.deleteItemAsync(REGISTRATION_IN_FLIGHT_KEY);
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
 * aborts the rest; logs `failedSteps`, always returns a structured result, and
 * is safe to retry. Deliberately preserves `CLEANUP_INCOMPLETE_KEY` (not
 * user-scoped; cleared only by `runPendingLocalCleanup()` once all steps pass).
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
    ["deleteInFlightRegistration", () => SecureStore.deleteItemAsync(REGISTRATION_IN_FLIGHT_KEY)],
    ["deleteUnregisterProof", () => SecureStore.deleteItemAsync(UNREGISTER_PROOF_KEY)],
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

  if (failedSteps.length > 0) {
    console.warn("Local device cleanup failed steps:", failedSteps);
  }

  return { ok: failedSteps.length === 0, failedSteps };
}

/**
 * Signs out this device. If reading the push token from Keychain fails on a
 * physical device, keeps the token intact and shows a retryable error rather
 * than skipping unregistration and deleting local state (issue #180).
 *
 * Runs bounded unregistration and local cleanup (persisting
 * `CLEANUP_INCOMPLETE_KEY` if any step fails or throws), then always attempts
 * `authClient.signOut()` and surfaces an error if ending the session itself
 * fails.
 */
export async function signOut(
  options: {
    unregisterTimeoutMs?: number;
    clearLocalDevice?: () => Promise<ClearDeviceResult>;
  } = {},
): Promise<boolean> {
  const unregisterTimeoutMs = options.unregisterTimeoutMs ?? UNREGISTER_TIMEOUT_MS;
  const clearLocal = options.clearLocalDevice ?? clearDevice;
  let tokens: string[];
  let proof: DeviceUnregisterProof | null;
  let cookie: string;
  try {
    cookie = getCookie();
    const [raw, confirmed, unconfirmed] = await Promise.all([
      readSecure(UNREGISTER_PROOF_KEY),
      readSecure(EXPO_TOKEN_KEY),
      readSecure(REGISTRATION_IN_FLIGHT_KEY),
    ]);
    proof = parseStoredProof(raw);
    tokens = [...new Set([confirmed, unconfirmed].filter((value): value is string => !!value))];
  } catch (error) {
    alertFailure("Couldn’t Sign Out", error);
    return false;
  }

  const unregistration = unregisterOnSignOut(proof, tokens, cookie, unregisterTimeoutMs);

  try {
    const cleanup = await clearLocal();
    if (!cleanup.ok) {
      await markCleanupIncomplete(cleanup.failedSteps);
    }
  } catch (error) {
    console.warn("Local device cleanup threw during sign-out:", error);
    await markCleanupIncomplete(["clearDevice"]);
  }

  await unregistration;
  let signOutError: unknown = null;
  try {
    const result = await authClient.signOut();
    if (result && typeof result === "object" && "error" in result && result.error) {
      const err = result.error as { message?: unknown };
      signOutError = new Error(
        typeof err.message === "string" && err.message
          ? err.message
          : "Could not end your session.",
      );
    }
  } catch (error) {
    signOutError = error;
  }

  if (signOutError) {
    alertFailure("Couldn’t Sign Out", signOutError);
    return false;
  }

  leaveAppTo("/");
  return true;
}

/** True when Better Auth rejected `deleteUser()` because the session exceeded `freshAge`. */
export function isDeleteAccountSessionExpired(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown; status?: unknown };
  if (typeof record.status === "number" && record.status >= 500) return false;
  if (typeof record.code === "string" && record.code.toUpperCase() === "SESSION_EXPIRED") {
    return true;
  }
  if (typeof record.message === "string" && /session[_\s-]*expired/i.test(record.message)) {
    return true;
  }
  return false;
}

async function requestAccountDeletion(): Promise<boolean> {
  const result = await authClient.deleteUser().catch((error: unknown) => {
    if (!isDeleteAccountSessionExpired(error)) throw new Error(DELETE_ACCOUNT_RETRY_MESSAGE);
    return null;
  });
  if (result) {
    if (!result.error) return true;
    if (result.error.status >= 500) throw new Error(DELETE_ACCOUNT_RETRY_MESSAGE);
    if (!isDeleteAccountSessionExpired(result.error)) {
      throw new Error(result.error.message ?? DELETE_ACCOUNT_RETRY_MESSAGE);
    }
  }

  try {
    const { nonce } = await api.appleDeleteChallenge();
    if (!nonce) throw new Error("Missing Apple deletion challenge");
    const { identityToken } = await AppleAuthentication.signInAsync({ nonce });
    if (!identityToken) throw new Error("Missing Apple identity token");
    const deletion = await api.deleteWithApple({ nonce, identityToken });
    if (deletion.success !== true) throw new Error("Deletion was not confirmed");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ERR_REQUEST_CANCELED"
    ) {
      return false;
    }
    if (
      isDeleteAccountSessionExpired(error) ||
      (error instanceof ApiError && (error.status === 401 || error.status === 403))
    ) {
      throw new Error(DELETE_ACCOUNT_REAUTH_MESSAGE);
    }
    throw new Error(DELETE_ACCOUNT_RETRY_MESSAGE);
  }
  await clearLocalAuthSession().catch(() => {});
  return true;
}

/**
 * Permanently deletes the account (upstream 0450441 ordering): never
 * unregisters the device's push token before `authClient.deleteUser()`.
 * Device rows already cascade on user deletion (`ON DELETE CASCADE`);
 * unregistering first silently broke notifications whenever deletion failed.
 * Once deletion succeeds, runs cleanup best-effort and ALWAYS calls
 * `leaveAppTo("/")`.
 */
export async function deleteAccount(): Promise<boolean> {
  try {
    if (!(await requestAccountDeletion())) return false;
  } catch (error) {
    alertFailure("Couldn’t Delete Account", error);
    return false;
  }

  try {
    const cleanup = await clearDevice();
    if (!cleanup.ok) {
      await markCleanupIncomplete(cleanup.failedSteps);
    }
  } catch (error) {
    console.warn("Local device cleanup threw during account deletion:", error);
    await markCleanupIncomplete(["clearDevice"]);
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
