import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api-error";

const state = vi.hoisted(() => ({
  challenge: vi.fn<() => Promise<{ nonce: string }>>(),
  applePrompt: vi.fn(),
  appleDelete: vi.fn(),
  proofUnregister: vi.fn(),
  calls: [] as string[],
  secureStore: new Map<string, string>(),
  secureReadErrorKeys: new Set<string>(),
  secureDeleteErrorKeys: new Set<string>(),
  directoryGeneration: 1,
  isDevice: true,
  isPad: false,
  permissionGranted: true,
  expoPushToken: "ExponentPushToken[synthetic-123]",
  apnsToken: "synthetic-apns-token",
  deleteUserResult: { data: { success: true }, error: null } as {
    data?: unknown;
    error: { code?: string; message?: string; status?: number } | null;
  },
  deleteUserThrows: null as Error | null,
  signOutResult: { data: { success: true }, error: null } as {
    data?: unknown;
    error: { code?: string; message?: string } | null;
  },
  signOutThrows: null as Error | null,
  registerDeviceHandler: null as
    | ((input: unknown) => Promise<{ device: { id: string }; unregisterSecret?: string }>)
    | null,
  unregisterDeviceHandler: null as ((input: unknown) => Promise<{ ok: true }>) | null,
  unregisterError: null as Error | null,
  registerDeviceCalls: [] as unknown[],
  unregisterDeviceCalls: [] as unknown[],
  clearInteractionResponsesError: null as Error | null,
  dismissAllError: null as Error | null,
  leaveAppError: null as Error | null,
  alerts: [] as Array<{
    title: string;
    message?: string;
    buttons?: Array<{ text?: string; style?: string; onPress?: () => void }>;
  }>,
  alertFailures: [] as Array<{ title: string; error: unknown }>,
  badgeCounts: [] as number[],
  liveActivityRefreshes: [] as string[],
}));

vi.mock("expo-apple-authentication", () => ({
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
  signInAsync: async ({ state: oauthState, nonce }: { state?: string; nonce: string }) =>
    oauthState
      ? {
          state: oauthState,
          identityToken: "synthetic.identity.jwt",
          authorizationCode: "synthetic.auth.code",
          fullName: { givenName: "User", familyName: "B" },
          email: "user-b@example.test",
        }
      : state.applePrompt({ nonce }),
}));

vi.mock("expo-crypto", () => ({
  getRandomBytesAsync: async (length: number) => new Uint8Array(length).fill(0xcd),
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { eas: { projectId: "synthetic-eas-id" } } } },
}));

vi.mock("expo-device", () => ({
  get isDevice() {
    return state.isDevice;
  },
  deviceName: "Synthetic iPhone",
}));

vi.mock("expo-notifications", () => ({
  getExpoPushTokenAsync: async () => ({ data: state.expoPushToken }),
  getDevicePushTokenAsync: async () => ({ data: state.apnsToken }),
  getPermissionsAsync: async () => ({ granted: state.permissionGranted }),
  clearLastNotificationResponseAsync: async () => {
    state.calls.push("clearLastNotificationResponseAsync");
  },
  dismissAllNotificationsAsync: async () => {
    state.calls.push("dismissAllNotificationsAsync");
    if (state.dismissAllError) throw state.dismissAllError;
  },
  setBadgeCountAsync: async (count: number) => {
    state.badgeCounts.push(count);
    state.calls.push(`directBadge:${count}`);
    return true;
  },
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => {
    state.calls.push(`secure.get:${key}`);
    if (state.secureReadErrorKeys.has(key)) {
      throw new Error("User interaction is not allowed");
    }
    return state.secureStore.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => {
    state.calls.push(`secure.set:${key}`);
    state.secureStore.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    state.calls.push(`secure.delete:${key}`);
    if (state.secureDeleteErrorKeys.has(key)) {
      throw new Error(`delete failed for ${key}`);
    }
    state.secureStore.delete(key);
  },
}));

vi.mock("react-native", () => ({
  Alert: {
    alert: (
      title: string,
      message?: string,
      buttons?: Array<{ text?: string; style?: string; onPress?: () => void }>,
    ) => {
      state.alerts.push({ title, message, buttons });
    },
  },
  Platform: {
    OS: "ios",
    get isPad() {
      return state.isPad;
    },
  },
}));

vi.mock("./api", () => ({
  ApiError,
  api: {
    appleDeleteChallenge: state.challenge,
    deleteWithApple: state.appleDelete,
    unregisterWithProof: state.proofUnregister,
    registerDevice: async (input: unknown) => {
      state.calls.push("api.registerDevice");
      state.registerDeviceCalls.push(input);
      if (state.registerDeviceHandler) return state.registerDeviceHandler(input);
      return { device: { id: "dev_synthetic_1" } };
    },
    unregisterDevice: async (input: unknown) => {
      state.calls.push("api.unregisterDevice");
      state.unregisterDeviceCalls.push(input);
      if (state.unregisterDeviceHandler) return state.unregisterDeviceHandler(input);
      if (state.unregisterError) throw state.unregisterError;
      return { ok: true as const };
    },
  },
}));

vi.mock("./app-directory", () => ({
  getDirectoryGeneration: () => state.directoryGeneration,
  clearDirectoryForSignOut: () => {
    state.directoryGeneration += 1;
    state.calls.push("clearDirectoryForSignOut");
  },
}));

vi.mock("./auth", () => ({
  API_URL: "https://shark.example.test",
  getCookie: () => "better-auth.session=synthetic",
  clearLocalAuthSession: async () => {
    state.calls.push("clearLocalAuthSession");
  },
  authClient: {
    signIn: {
      social: async () => {
        state.calls.push("authClient.signIn.social");
        return { data: { user: { id: "user_b" } }, error: null };
      },
    },
    signOut: async () => {
      state.calls.push("authClient.signOut");
      if (state.signOutThrows) throw state.signOutThrows;
      return state.signOutResult;
    },
    deleteUser: async () => {
      state.calls.push("authClient.deleteUser");
      if (state.deleteUserThrows) throw state.deleteUserThrows;
      return state.deleteUserResult;
    },
  },
}));

vi.mock("./haptics", () => ({
  alertFailure: (title: string, error: unknown) => {
    state.calls.push(`alertFailure:${title}`);
    state.alertFailures.push({ title, error });
  },
}));

vi.mock("./inbox-cache", () => ({
  resetInboxCache: () => {
    state.calls.push("resetInboxCache");
  },
}));

vi.mock("./interactions", () => ({
  DEVICE_ID_KEY: "hark.device.serverId",
  clearInteractionResponses: async () => {
    state.calls.push("clearInteractionResponses");
    if (state.clearInteractionResponsesError) throw state.clearInteractionResponsesError;
  },
  flushInteractionResponses: async () => {
    state.calls.push("flushInteractionResponses");
  },
  registerInteractionCategories: async () => {
    state.calls.push("registerInteractionCategories");
  },
}));

vi.mock("./layout", () => ({
  get isPad() {
    return state.isPad;
  },
  get deviceNoun() {
    return state.isPad ? "iPad" : "iPhone";
  },
}));

vi.mock("./live-activities", () => ({
  refreshLiveActivityTokenSync: (deviceId: string) => {
    state.calls.push(`refreshLiveActivityTokenSync:${deviceId}`);
    state.liveActivityRefreshes.push(deviceId);
  },
}));

vi.mock("./navigation", () => ({
  leaveAppTo: (href: string) => {
    state.calls.push(`leaveAppTo:${href}`);
    if (state.leaveAppError) throw state.leaveAppError;
  },
}));

vi.mock("./notification-detail", () => ({
  clearNotificationDetail: () => {
    state.calls.push("clearNotificationDetail");
  },
}));

vi.mock("./notification-read-queue", () => ({
  resetNotificationReadQueue: () => {
    state.calls.push("resetNotificationReadQueue");
  },
}));

vi.mock("./notification-response-handler", () => ({
  clearPendingNotificationTaps: () => {
    state.calls.push("clearPendingNotificationTaps");
  },
}));

vi.mock("./teams", () => ({
  PENDING_JOIN_CODE_KEY: "hark.team.pendingJoinCode",
}));

vi.mock("./web-apps", () => ({
  clearCachedApps: () => {
    state.calls.push("clearCachedApps");
  },
}));

vi.mock("./website-data", () => ({
  clearAllWebsiteData: async () => {
    state.calls.push("clearAllWebsiteData");
  },
}));

import {
  APNS_TOKEN_KEY,
  CLEANUP_INCOMPLETE_KEY,
  clearDevice,
  confirmDeleteAccount,
  confirmSignOut,
  DELETE_ACCOUNT_REAUTH_MESSAGE,
  deleteAccount,
  EXPO_TOKEN_KEY,
  isDeviceSetUp,
  MAX_CLEANUP_RETRY_ATTEMPTS,
  registerThisDevice,
  retryPendingUnregister,
  runPendingLocalCleanup,
  signOut,
} from "./account";
import { resetAppleExchangeStateForTest, signInWithApple } from "./apple-auth";
import {
  PENDING_UNREGISTER_KEY,
  REGISTRATION_IN_FLIGHT_KEY,
  UNREGISTER_PROOF_KEY,
} from "./device-storage";

const originalFetch = globalThis.fetch;

const DEVICE_ID_KEY = "hark.device.serverId";
const PENDING_JOIN_CODE_KEY = "hark.team.pendingJoinCode";

afterEach(() => {
  vi.useRealTimers();
  state.challenge.mockReset();
  state.applePrompt.mockReset();
  state.appleDelete.mockReset();
  state.proofUnregister.mockReset();
  globalThis.fetch = originalFetch;
  resetAppleExchangeStateForTest();
  state.calls.length = 0;
  state.secureStore.clear();
  state.secureReadErrorKeys.clear();
  state.secureDeleteErrorKeys.clear();
  state.directoryGeneration = 1;
  state.isDevice = true;
  state.isPad = false;
  state.permissionGranted = true;
  state.expoPushToken = "ExponentPushToken[synthetic-123]";
  state.deleteUserResult = { data: { success: true }, error: null };
  state.deleteUserThrows = null;
  state.signOutResult = { data: { success: true }, error: null };
  state.signOutThrows = null;
  state.registerDeviceHandler = null;
  state.unregisterDeviceHandler = null;
  state.unregisterError = null;
  state.registerDeviceCalls.length = 0;
  state.unregisterDeviceCalls.length = 0;
  state.clearInteractionResponsesError = null;
  state.dismissAllError = null;
  state.leaveAppError = null;
  state.alerts.length = 0;
  state.alertFailures.length = 0;
  state.badgeCounts.length = 0;
  state.liveActivityRefreshes.length = 0;
});

describe("account Delete Account ordering (upstream 0450441) and SESSION_EXPIRED mapping", () => {
  it("calls authClient.deleteUser() first without unregistering the push token, and clears device state only after deletion succeeds", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[existing]");
    state.secureStore.set(APNS_TOKEN_KEY, "apns-existing");
    state.secureStore.set(DEVICE_ID_KEY, "dev_1");
    state.secureStore.set(PENDING_JOIN_CODE_KEY, "JOIN123");

    const ok = await deleteAccount();
    expect(ok).toBe(true);

    // Must never unregister push token before (or during) deleteUser; DB cascade owns it.
    expect(state.unregisterDeviceCalls).toEqual([]);
    expect(state.calls).not.toContain("api.unregisterDevice");

    // Must never bypass app-directory's single badge path.
    expect(state.badgeCounts).toEqual([]);

    // Exact ordering: deleteUser runs FIRST, before any cache/storage/notification clearing,
    // and leaveAppTo("/") runs LAST after clearing finishes.
    const deleteIdx = state.calls.indexOf("authClient.deleteUser");
    const dirIdx = state.calls.indexOf("clearDirectoryForSignOut");
    const inboxIdx = state.calls.indexOf("resetInboxCache");
    const readQueueIdx = state.calls.indexOf("resetNotificationReadQueue");
    const appsCacheIdx = state.calls.indexOf("clearCachedApps");
    const detailIdx = state.calls.indexOf("clearNotificationDetail");
    const tapsIdx = state.calls.indexOf("clearPendingNotificationTaps");
    const expoDelIdx = state.calls.indexOf(`secure.delete:${EXPO_TOKEN_KEY}`);
    const deviceDelIdx = state.calls.indexOf(`secure.delete:${DEVICE_ID_KEY}`);
    const pendingJoinDelIdx = state.calls.indexOf(`secure.delete:${PENDING_JOIN_CODE_KEY}`);
    const clearQueueIdx = state.calls.indexOf("clearInteractionResponses");
    const clearLastIdx = state.calls.indexOf("clearLastNotificationResponseAsync");
    const dismissAllIdx = state.calls.indexOf("dismissAllNotificationsAsync");
    const leaveIdx = state.calls.indexOf("leaveAppTo:/");

    expect(deleteIdx).toBe(0);
    expect(dirIdx).toBeGreaterThan(deleteIdx);
    expect(inboxIdx).toBeGreaterThan(deleteIdx);
    expect(readQueueIdx).toBeGreaterThan(deleteIdx);
    expect(appsCacheIdx).toBeGreaterThan(deleteIdx);
    expect(detailIdx).toBeGreaterThan(deleteIdx);
    expect(tapsIdx).toBeGreaterThan(deleteIdx);
    expect(expoDelIdx).toBeGreaterThan(deleteIdx);
    expect(deviceDelIdx).toBeGreaterThan(deleteIdx);
    expect(pendingJoinDelIdx).toBeGreaterThan(deleteIdx);
    expect(clearQueueIdx).toBeGreaterThan(deleteIdx);
    expect(clearLastIdx).toBeGreaterThan(deleteIdx);
    expect(dismissAllIdx).toBeGreaterThan(deleteIdx);
    expect(leaveIdx).toBe(state.calls.length - 1);
  });

  it("still runs leaveAppTo('/') and persists cleanup-incomplete marker when deleteUser succeeds even if a cleanup step rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[existing]");
    state.secureDeleteErrorKeys.add(EXPO_TOKEN_KEY);
    state.clearInteractionResponsesError = new Error("queue lock failed");
    state.dismissAllError = new Error("notification center unavailable");

    const ok = await deleteAccount();
    expect(ok).toBe(true);
    expect(state.calls).toContain("clearDirectoryForSignOut");
    expect(state.calls).toContain("dismissAllNotificationsAsync");
    expect(state.calls).toContain("leaveAppTo:/");
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(true);
    expect(warn).toHaveBeenCalledWith("Local device cleanup failed steps:", [
      "deleteExpoToken",
      "clearInteractionResponses",
      "dismissAllNotifications",
    ]);
    warn.mockRestore();
  });

  it.each(["SESSION_EXPIRED", undefined])("requests sign-in on 401 (%s)", async (code) => {
    state.challenge.mockRejectedValueOnce(new ApiError("Unauthorized", 401, code));
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[keep-me]");
    state.deleteUserResult = {
      error: { code: "SESSION_EXPIRED", message: "Session expired" },
    };

    const ok = await deleteAccount();
    expect(ok).toBe(false);
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe("ExponentPushToken[keep-me]");
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    expect(state.calls).not.toContain("leaveAppTo:/");
    expect(state.alertFailures).toHaveLength(1);
    expect(state.alertFailures[0]?.title).toBe("Couldn’t Delete Account");
    expect((state.alertFailures[0]?.error as Error | undefined)?.message).toBe(
      DELETE_ACCOUNT_REAUTH_MESSAGE,
    );
  });

  it("preserves push token, device registration, caches, and notifications when deleteUser returns a generic error or throws", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[keep-me]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_keep");
    state.deleteUserThrows = new Error("network down");

    const ok = await deleteAccount();
    expect(ok).toBe(false);

    expect(state.unregisterDeviceCalls).toEqual([]);
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe("ExponentPushToken[keep-me]");
    expect(state.secureStore.get(DEVICE_ID_KEY)).toBe("dev_keep");
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    expect(state.calls).not.toContain("leaveAppTo:/");
    expect(state.alertFailures[0]?.title).toBe("Couldn’t Delete Account");
    expect(String(state.alertFailures[0]?.error)).toMatch(/try again/i);
    expect(state.challenge).not.toHaveBeenCalled();
  });

  it("treats a Better Auth 5xx as retryable even when the message mentions expiration", async () => {
    state.deleteUserResult = { error: { message: "Session expired", status: 503 } };
    await expect(deleteAccount()).resolves.toBe(false);
    expect(String(state.alertFailures[0]?.error)).toMatch(/try again/i);
    expect(state.challenge).not.toHaveBeenCalled();
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
  });
});

describe("clearDevice resilience, logging, and launch cleanup recovery", () => {
  it("uses Promise.allSettled so one failing step never aborts the rest, logs failedSteps, and is retryable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[a]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_a");
    state.secureStore.set(PENDING_JOIN_CODE_KEY, "JOIN1");
    state.secureDeleteErrorKeys.add(EXPO_TOKEN_KEY);
    state.dismissAllError = new Error("temporary failure");

    const first = await clearDevice();
    expect(first.ok).toBe(false);
    expect(first.failedSteps).toEqual(["deleteExpoToken", "dismissAllNotifications"]);
    expect(warn).toHaveBeenCalledWith("Local device cleanup failed steps:", [
      "deleteExpoToken",
      "dismissAllNotifications",
    ]);
    // Independent steps still completed despite the two failures.
    expect(state.secureStore.has(DEVICE_ID_KEY)).toBe(false);
    expect(state.secureStore.has(PENDING_JOIN_CODE_KEY)).toBe(false);
    expect(state.calls).toContain("clearInteractionResponses");
    expect(state.calls).toContain("clearAllWebsiteData");

    // Retrying after errors clear succeeds cleanly.
    state.secureDeleteErrorKeys.clear();
    state.dismissAllError = null;
    const retry = await clearDevice();
    expect(retry).toEqual({ ok: true, failedSteps: [] });
    expect(state.secureStore.has(EXPO_TOKEN_KEY)).toBe(false);
    warn.mockRestore();
  });

  it("persists cleanup-incomplete marker on sign-out partial failure and clears it on launch only when all steps succeed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[partial]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_partial");
    state.dismissAllError = new Error("notification center busy");

    // Sign-out finishes and ends session, but persists cleanup-incomplete marker.
    const signedOut = await signOut();
    expect(signedOut).toBe(true);
    expect(state.calls).toContain("authClient.signOut");
    expect(state.calls).toContain("leaveAppTo:/");
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(true);

    // Next launch reruns clearDevice; while dismissAllNotifications still fails, marker stays.
    state.calls.length = 0;
    await expect(runPendingLocalCleanup()).resolves.toBe(false);
    expect(state.calls).toContain("clearDirectoryForSignOut");
    expect(state.calls).toContain("dismissAllNotificationsAsync");
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(true);

    // Subsequent launch succeeds on all steps -> marker is cleared.
    state.dismissAllError = null;
    state.calls.length = 0;
    await expect(runPendingLocalCleanup()).resolves.toBe(true);
    expect(state.calls).toContain("clearDirectoryForSignOut");
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(false);

    // Next launch with no marker is a no-op.
    state.calls.length = 0;
    await expect(runPendingLocalCleanup()).resolves.toBe(true);
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    warn.mockRestore();
  });

  it("A signs out with incomplete-cleanup marker -> B signs in without relaunch -> next launch does NOT wipe B", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[user-a]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_user_a");
    state.dismissAllError = new Error("notification center unavailable");

    // 1. User A signs out with a failing local step -> cleanup-incomplete marker persisted.
    await expect(signOut()).resolves.toBe(true);
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(true);

    // 2. Without relaunching, User B signs in with Apple while dismissAllNotifications still fails.
    state.calls.length = 0;
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ ok: true }),
        }) as Response,
    ) as typeof fetch;

    await expect(signInWithApple()).resolves.toBe("signed-in");
    // Pending cleanup ran BEFORE authClient.signIn.social.
    expect(state.calls.indexOf("clearDirectoryForSignOut")).toBeGreaterThanOrEqual(0);
    expect(state.calls.indexOf("clearDirectoryForSignOut")).toBeLessThan(
      state.calls.indexOf("authClient.signIn.social"),
    );
    // Once User B's sign-in is confirmed, cleanup-incomplete marker is cleared.
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(false);

    // 3. User B registers this device.
    state.expoPushToken = "ExponentPushToken[user-b]";
    state.registerDeviceHandler = async () => ({ device: { id: "dev_user_b" } });
    await expect(registerThisDevice()).resolves.toBe(true);
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe("ExponentPushToken[user-b]");
    expect(state.secureStore.get(DEVICE_ID_KEY)).toBe("dev_user_b");

    // 4. Next launch runs runPendingLocalCleanup -> no marker -> does NOT wipe User B.
    state.dismissAllError = null;
    state.calls.length = 0;
    await expect(runPendingLocalCleanup()).resolves.toBe(true);
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe("ExponentPushToken[user-b]");
    expect(state.secureStore.get(DEVICE_ID_KEY)).toBe("dev_user_b");
    warn.mockRestore();
  });

  it("tracks attempt count in cleanup-incomplete marker and gives up (deletes marker + logs) after 3 failed attempts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.dismissAllError = new Error("persistent failure");

    await expect(signOut()).resolves.toBe(true);
    expect(JSON.parse(state.secureStore.get(CLEANUP_INCOMPLETE_KEY) ?? "null")?.attempts).toBe(0);

    // Attempt 1 fails -> marker kept with attempts: 1.
    await expect(runPendingLocalCleanup()).resolves.toBe(false);
    expect(JSON.parse(state.secureStore.get(CLEANUP_INCOMPLETE_KEY) ?? "null")?.attempts).toBe(1);

    // Attempt 2 fails -> marker kept with attempts: 2.
    await expect(runPendingLocalCleanup()).resolves.toBe(false);
    expect(JSON.parse(state.secureStore.get(CLEANUP_INCOMPLETE_KEY) ?? "null")?.attempts).toBe(2);

    // Attempt 3 fails -> gives up, logs, and deletes the marker.
    await expect(runPendingLocalCleanup()).resolves.toBe(false);
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "Giving up on incomplete local device cleanup after 3 failed attempts:",
      expect.objectContaining({ attempts: MAX_CLEANUP_RETRY_ATTEMPTS }),
    );

    // Subsequent launch sees no marker and does not run cleanup again.
    state.calls.length = 0;
    await expect(runPendingLocalCleanup()).resolves.toBe(true);
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    warn.mockRestore();
  });

  it("races launch cleanup against timeout: hung step keeps marker, counts attempt, and lets launch proceed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.secureStore.set(
      CLEANUP_INCOMPLETE_KEY,
      JSON.stringify({ failedSteps: ["deleteExpoToken"], attempts: 0, markedAt: 1 }),
    );

    const settled = await runPendingLocalCleanup({
      timeoutMs: 25,
      clearLocalDevice: () => new Promise(() => {}),
    });

    expect(settled).toBe(false);
    const updated = JSON.parse(state.secureStore.get(CLEANUP_INCOMPLETE_KEY) ?? "null") as {
      attempts: number;
      failedSteps: string[];
    } | null;
    expect(updated?.attempts).toBe(1);
    expect(updated?.failedSteps).toEqual(["timeout"]);
    expect(warn).toHaveBeenCalledWith(
      "Pending local device cleanup timed out:",
      "Local device cleanup timed out",
    );
    warn.mockRestore();
  });
});

describe("account Sign Out (issue #180 + single best-effort unregister + logout error handling)", () => {
  it("keeps local token and surfaces a retryable error when Keychain read fails on a physical device", async () => {
    state.isDevice = true;
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[locked]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_locked");
    state.secureReadErrorKeys.add(EXPO_TOKEN_KEY);

    const ok = await signOut();
    expect(ok).toBe(false);

    expect(state.unregisterDeviceCalls).toEqual([]);
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe("ExponentPushToken[locked]");
    expect(state.secureStore.get(DEVICE_ID_KEY)).toBe("dev_locked");
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    expect(state.calls).not.toContain("authClient.signOut");
    expect(state.calls).not.toContain("leaveAppTo:/");
    expect(state.alertFailures).toHaveLength(1);
    expect(state.alertFailures[0]?.title).toBe("Couldn’t Sign Out");
  });

  it("finishes sign-out after a single best-effort unregister error or timeout without replaying DELETE on next registration", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[stale-a]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_user_a");
    state.unregisterDeviceHandler = () => new Promise<{ ok: true }>(() => {});

    const signedOut = await signOut({ unregisterTimeoutMs: 25 });
    expect(signedOut).toBe(true);
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: "ExponentPushToken[stale-a]" }]);
    expect(state.secureStore.has(EXPO_TOKEN_KEY)).toBe(false);
    expect(state.secureStore.has(DEVICE_ID_KEY)).toBe(false);
    expect(state.calls).toContain("authClient.signOut");
    expect(state.calls).toContain("leaveAppTo:/");
    // No pending-unregister key is stored or replayed under a later session.
    expect(state.secureStore.size).toBe(0);

    state.unregisterDeviceHandler = null;
    state.unregisterDeviceCalls.length = 0;
    const registered = await registerThisDevice();
    expect(registered).toBe(true);
    expect(state.unregisterDeviceCalls).toEqual([]);
  });

  it("still attempts authClient.signOut() and persists cleanup-incomplete marker if local cleanup throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[ok]");

    const ok = await signOut({
      clearLocalDevice: async () => {
        throw new Error("unexpected cleanup crash");
      },
    });
    expect(ok).toBe(true);
    expect(state.secureStore.has(CLEANUP_INCOMPLETE_KEY)).toBe(true);
    expect(state.calls).toContain("authClient.signOut");
    expect(state.calls).toContain("leaveAppTo:/");
    warn.mockRestore();
  });

  it("surfaces an error and returns false if authClient.signOut() itself fails or rejects", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[ok]");
    state.signOutResult = { error: { message: "Logout endpoint failed" } };

    await expect(signOut()).resolves.toBe(false);
    expect(state.calls).toContain("authClient.signOut");
    expect(state.calls).not.toContain("leaveAppTo:/");
    expect(state.alertFailures).toHaveLength(1);
    expect(state.alertFailures[0]?.title).toBe("Couldn’t Sign Out");
    expect((state.alertFailures[0]?.error as Error | undefined)?.message).toBe(
      "Logout endpoint failed",
    );

    // Also covers thrown rejections from authClient.signOut().
    state.alertFailures.length = 0;
    state.calls.length = 0;
    state.signOutResult = { data: { success: true }, error: null };
    state.signOutThrows = new Error("session network timeout");

    await expect(signOut()).resolves.toBe(false);
    expect(state.calls).not.toContain("leaveAppTo:/");
    expect(state.alertFailures).toHaveLength(1);
    expect((state.alertFailures[0]?.error as Error | undefined)?.message).toBe(
      "session network timeout",
    );
  });

  it("uses deviceNoun in Sign Out alert and invokes onFailed when Keychain fails so user can retry", async () => {
    state.isPad = true;
    state.secureReadErrorKeys.add(EXPO_TOKEN_KEY);
    const onSigningOut = vi.fn();
    const onFailed = vi.fn();

    confirmSignOut(onSigningOut, onFailed);
    expect(state.alerts).toHaveLength(1);
    expect(state.alerts[0]?.message).toBe("This iPad will stop receiving notifications.");

    const signOutButton = state.alerts[0]?.buttons?.find((b) => b.text === "Sign Out");
    signOutButton?.onPress?.();

    expect(onSigningOut).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
  });

  it("invokes onFailed on confirmSignOut if signOut unexpectedly rejects so Signing Out is never stuck", async () => {
    state.leaveAppError = new Error("router unavailable");
    const onSigningOut = vi.fn();
    const onFailed = vi.fn();

    confirmSignOut(onSigningOut, onFailed);
    const signOutButton = state.alerts[0]?.buttons?.find((b) => b.text === "Sign Out");
    signOutButton?.onPress?.();

    expect(onSigningOut).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
    expect(state.alertFailures).toHaveLength(1);
    expect(state.alertFailures[0]?.title).toBe("Couldn’t Sign Out");
  });

  it("invokes onFailed on confirmDeleteAccount when deleteUser fails", async () => {
    state.deleteUserResult = { error: { message: "failed" } };
    const onDeleting = vi.fn();
    const onFailed = vi.fn();

    confirmDeleteAccount(onDeleting, onFailed);
    const deleteButton = state.alerts[0]?.buttons?.find((b) => b.text === "Delete Account");
    deleteButton?.onPress?.();

    expect(onDeleting).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
  });
});

describe("account registration vs teardown and setup check", () => {
  it("registers device with liveActivityInteractionVersion: 1 on iPhone and refreshes Live Activity sync", async () => {
    const ok = await registerThisDevice();
    expect(ok).toBe(true);

    expect(state.registerDeviceCalls).toEqual([
      {
        expoPushToken: state.expoPushToken,
        apnsToken: state.apnsToken,
        platform: "ios",
        deviceName: "Synthetic iPhone",
        interactionSchemaVersion: 1,
        liveActivityInteractionVersion: 1,
      },
    ]);
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe(state.expoPushToken);
    expect(state.secureStore.get(DEVICE_ID_KEY)).toBe("dev_synthetic_1");
    expect(state.secureStore.get(APNS_TOKEN_KEY)).toBe(state.apnsToken);
    expect(state.calls).toContain("flushInteractionResponses");
    expect(state.liveActivityRefreshes).toEqual(["dev_synthetic_1"]);
  });

  it("does not publish setup keys, start Live Activity sync or replay DELETE for a late legacy registration", async () => {
    let resolveRegister!: (value: { device: { id: string } }) => void;
    state.registerDeviceHandler = () =>
      new Promise((resolve) => {
        resolveRegister = resolve;
      });

    const pendingReg = registerThisDevice();
    await vi.waitFor(() => expect(state.registerDeviceCalls).toHaveLength(1));

    // Sign-out happens while registration POST is still in flight -> bumps directory generation.
    state.directoryGeneration += 1;

    // Server returns the newly created device ID after sign-out already occurred.
    resolveRegister({ device: { id: "dev_orphan_1" } });
    const committed = await pendingReg;

    expect(committed).toBe(false);
    expect(state.secureStore.has(EXPO_TOKEN_KEY)).toBe(false);
    expect(state.secureStore.has(DEVICE_ID_KEY)).toBe(false);
    expect(state.secureStore.has(APNS_TOKEN_KEY)).toBe(false);
    expect(state.liveActivityRefreshes).toEqual([]);
    expect(state.calls).not.toContain("flushInteractionResponses");
    expect(state.unregisterDeviceCalls).toEqual([]);
    expect(state.calls).not.toContain("api.unregisterDevice");
  });

  it("isDeviceSetUp rethrows Keychain read errors on a physical device instead of reporting unregistered", async () => {
    state.isDevice = true;
    state.secureReadErrorKeys.add(DEVICE_ID_KEY);
    await expect(isDeviceSetUp()).rejects.toThrow("User interaction is not allowed");
  });

  it("isDeviceSetUp returns true only when deviceId, expoToken, and notification permission are all present", async () => {
    state.secureStore.set(DEVICE_ID_KEY, "dev_1");
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[ok]");
    state.permissionGranted = true;
    await expect(isDeviceSetUp()).resolves.toBe(true);

    state.permissionGranted = false;
    await expect(isDeviceSetUp()).resolves.toBe(false);
  });
});

const proof = { deviceId: "dev_proof", unregisterSecret: "a".repeat(43) };

describe("registration-scoped sign-out", () => {
  it("coalesces registrations and tries the latest proof before a single signed-in DELETE", async () => {
    state.registerDeviceHandler = async () => ({
      device: { id: proof.deviceId },
      unregisterSecret: "b".repeat(43),
    });
    await Promise.all([registerThisDevice(), registerThisDevice()]);
    expect(state.registerDeviceCalls).toHaveLength(1);
    state.registerDeviceHandler = async () => ({
      device: { id: proof.deviceId },
      unregisterSecret: proof.unregisterSecret,
    });
    await registerThisDevice();
    expect(state.secureStore.get(UNREGISTER_PROOF_KEY)).toBe(JSON.stringify(proof));
    expect(state.secureStore.has(REGISTRATION_IN_FLIGHT_KEY)).toBe(false);
    state.proofUnregister.mockImplementationOnce(async () => {
      state.calls.push("proof");
      return { ok: true };
    });
    await expect(signOut()).resolves.toBe(true);
    expect(state.proofUnregister).toHaveBeenCalledExactlyOnceWith(proof);
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: state.expoPushToken }]);
    expect(state.calls.indexOf("proof")).toBeLessThan(state.calls.indexOf("api.unregisterDevice"));
    expect(state.calls.indexOf("api.unregisterDevice")).toBeLessThan(
      state.calls.indexOf("authClient.signOut"),
    );
    expect(state.secureStore.size).toBe(0);
  });

  it("removes a server rotation even when its response was lost and stale proof returns OK", async () => {
    state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
    state.secureStore.set(EXPO_TOKEN_KEY, state.expoPushToken);
    let active: string | null = proof.unregisterSecret;
    state.registerDeviceHandler = async () => {
      expect(state.secureStore.get(REGISTRATION_IN_FLIGHT_KEY)).toBe(state.expoPushToken);
      active = "b".repeat(43);
      throw new Error("response lost");
    };
    await expect(registerThisDevice()).rejects.toThrow("response lost");
    expect(state.secureStore.get(REGISTRATION_IN_FLIGHT_KEY)).toBe(state.expoPushToken);
    state.proofUnregister.mockImplementationOnce(async ({ unregisterSecret }) => {
      if (active === unregisterSecret) active = null;
      return { ok: true };
    });
    let beforeDelete: string | null = null;
    state.unregisterDeviceHandler = async () => {
      beforeDelete = active;
      active = null;
      return { ok: true };
    };
    await expect(signOut()).resolves.toBe(true);
    expect(beforeDelete).toBe("b".repeat(43));
    expect(active).toBeNull();
    expect(state.proofUnregister).toHaveBeenCalledExactlyOnceWith(proof);
    await retryPendingUnregister();
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: state.expoPushToken }]);
    expect(state.secureStore.size).toBe(0);
  });

  it("uses a persisted unconfirmed token when the first response never arrived", async () => {
    state.secureStore.set(REGISTRATION_IN_FLIGHT_KEY, "unconfirmed");
    await expect(signOut()).resolves.toBe(true);
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: "unconfirmed" }]);
    expect(state.proofUnregister).not.toHaveBeenCalled();
    expect(state.secureStore.size).toBe(0);
  });

  it.each([250, 3000])("removes a registration committed at %i ms with lost reply", async (ms) => {
    vi.useFakeTimers();
    const start = Date.now();
    const deletes: number[] = [];
    let active = false;
    state.registerDeviceHandler = async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      active = true;
      throw new Error("response lost");
    };
    state.unregisterDeviceHandler = async () => {
      deletes.push(Date.now() - start);
      active = false;
      return { ok: true };
    };
    const registering = expect(registerThisDevice()).rejects.toThrow("response lost");
    await vi.advanceTimersByTimeAsync(150);
    const signingOut = signOut({
      clearLocalDevice: async () => {
        const result = await clearDevice();
        await new Promise((resolve) => setTimeout(resolve, ms));
        return result;
      },
    });
    await vi.advanceTimersByTimeAsync(ms - 1);
    await registering;
    expect(state.calls).not.toContain("authClient.signOut");
    expect(deletes).toEqual(ms === 250 ? [250] : [2650, 3000]);
    expect(state.unregisterDeviceCalls[0]).toEqual({ expoPushToken: state.expoPushToken });
    expect(active).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(signingOut).resolves.toBe(true);
  });

  it("uses both distinct tokens at sign-out and never queues a failed authenticated DELETE", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "confirmed");
    state.secureStore.set(REGISTRATION_IN_FLIGHT_KEY, "unconfirmed");
    state.unregisterError = new Error("offline");
    await expect(signOut()).resolves.toBe(true);
    await retryPendingUnregister();
    expect(state.unregisterDeviceCalls).toEqual([
      { expoPushToken: "confirmed" },
      { expoPushToken: "unconfirmed" },
    ]);
    expect(state.proofUnregister).not.toHaveBeenCalled();
    expect(state.secureStore.size).toBe(0);
  });

  it("finishes in five seconds and retries only the timed out proof after switching accounts", async () => {
    vi.useFakeTimers();
    state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
    state.secureStore.set(EXPO_TOKEN_KEY, "synthetic-expo");
    state.proofUnregister.mockImplementationOnce(() => new Promise(() => {}));
    state.unregisterDeviceHandler = () => new Promise(() => {});
    const pending = signOut();
    await vi.advanceTimersByTimeAsync(4999);
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: "synthetic-expo" }]);
    expect(state.calls).not.toContain("authClient.signOut");
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(true);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(true);
    expect(state.secureStore.has(UNREGISTER_PROOF_KEY)).toBe(false);
    const newer = { ...proof, unregisterSecret: "b".repeat(43) };
    state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(newer));
    state.proofUnregister.mockRejectedValueOnce(new Error("offline"));
    await retryPendingUnregister();
    state.proofUnregister.mockResolvedValueOnce({ ok: true });
    await retryPendingUnregister();
    await retryPendingUnregister();
    expect(state.proofUnregister.mock.calls).toEqual([[proof], [proof], [proof]]);
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: "synthetic-expo" }]);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
    expect(state.secureStore.get(UNREGISTER_PROOF_KEY)).toBe(JSON.stringify(newer));
  });

  it("unregisters a late successful registration by its own proof without writing over the next account", async () => {
    vi.useFakeTimers();
    let complete!: () => void;
    const response = new Promise<void>((resolve) => {
      complete = resolve;
    });
    let started!: () => void;
    const request = new Promise<void>((resolve) => {
      started = resolve;
    });
    state.registerDeviceHandler = async () => {
      started();
      await response;
      return { device: { id: proof.deviceId }, unregisterSecret: proof.unregisterSecret };
    };
    const registering = registerThisDevice();
    await request;
    const signingOut = signOut();
    await vi.advanceTimersByTimeAsync(4999);
    expect(state.calls).not.toContain("authClient.signOut");
    await vi.advanceTimersByTimeAsync(1);
    await signingOut;
    const newer = JSON.stringify({ ...proof, unregisterSecret: "b".repeat(43) });
    state.secureStore.set(UNREGISTER_PROOF_KEY, newer);
    state.proofUnregister.mockResolvedValue({ ok: true });
    complete();
    await expect(registering).resolves.toBe(false);
    expect(state.proofUnregister).toHaveBeenCalledExactlyOnceWith(proof);
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: state.expoPushToken }]);
    expect(state.secureStore.get(UNREGISTER_PROOF_KEY)).toBe(newer);
    expect(state.liveActivityRefreshes).toEqual([]);
  });

  it("keeps a late registration's failed proof when an older proof times out last", async () => {
    vi.useFakeTimers();
    state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
    state.secureStore.set(EXPO_TOKEN_KEY, state.expoPushToken);
    const current = { ...proof, unregisterSecret: "c".repeat(43) };
    let finish!: () => void;
    state.registerDeviceHandler = () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({ device: { id: current.deviceId }, unregisterSecret: current.unregisterSecret });
      });
    const registering = registerThisDevice();
    await vi.advanceTimersByTimeAsync(0);
    state.proofUnregister
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error("offline"));
    state.unregisterError = new Error("offline");
    const signingOut = signOut();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.proofUnregister).toHaveBeenCalledExactlyOnceWith(proof);
    finish();
    await expect(registering).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(signingOut).resolves.toBe(true);
    state.proofUnregister.mockClear().mockResolvedValue({ ok: true });
    await retryPendingUnregister();
    expect(state.proofUnregister.mock.calls).toEqual([[current], [proof]]);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
    expect(state.unregisterDeviceCalls).toHaveLength(1);
  });

  it("bounds the retry list to four distinct registrations and drops the oldest", async () => {
    state.proofUnregister.mockRejectedValue(new Error("offline"));
    const proofs = ["a", "b", "c", "d", "e", "e"].map((id) => ({
      ...proof,
      unregisterSecret: id.repeat(43),
    }));
    for (const item of proofs) {
      state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(item));
      await signOut();
    }
    state.proofUnregister.mockClear().mockResolvedValue({ ok: true });
    await retryPendingUnregister();
    expect(state.proofUnregister.mock.calls).toEqual(proofs.slice(1, 5).map((item) => [item]));
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
  });

  it.each([400, 401, 403, 404, 410, 422])(
    "discards a terminal %i on initial removal and retry",
    async (status) => {
      const failure = new ApiError("terminal", status);
      state.secureStore.set(PENDING_UNREGISTER_KEY, JSON.stringify(proof));
      state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
      state.proofUnregister.mockRejectedValueOnce(failure);
      await signOut();
      expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
      state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
      state.proofUnregister
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(failure);
      await signOut();
      expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(true);
      await retryPendingUnregister();
      await retryPendingUnregister();
      expect(state.proofUnregister).toHaveBeenCalledTimes(3);
      expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
    },
  );

  it("retains the last proof until the third retry settles", async () => {
    state.secureStore.set(PENDING_UNREGISTER_KEY, JSON.stringify([{ proof, retries: 2 }]));
    let stored: string | undefined;
    state.proofUnregister.mockImplementationOnce(async () => {
      stored = state.secureStore.get(PENDING_UNREGISTER_KEY);
      throw new Error("offline");
    });
    await retryPendingUnregister();
    expect(JSON.parse(stored ?? "[]")).toMatchObject([{ proof }]);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
    // Restore the mid-send snapshot, as on relaunch after interruption.
    state.secureStore.set(PENDING_UNREGISTER_KEY, stored ?? "[]");
    await retryPendingUnregister();
    expect(state.proofUnregister).toHaveBeenCalledTimes(2);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
  });

  it.each([408, 429, 500, 503])("stops retrying %i after three launch attempts", async (status) => {
    state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
    state.proofUnregister.mockRejectedValue(new ApiError("transient", status));
    await signOut();
    for (let i = 0; i < 5; i++) await retryPendingUnregister();
    expect(state.proofUnregister).toHaveBeenCalledTimes(4);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
    expect(state.unregisterDeviceCalls).toHaveLength(0);
  });

  it("keeps local state on a failed proof read and never falls back to push token deletion", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "synthetic-expo");
    state.secureReadErrorKeys.add(UNREGISTER_PROOF_KEY);
    await expect(signOut()).resolves.toBe(false);
    expect(state.secureStore.has(EXPO_TOKEN_KEY)).toBe(true);
    expect(state.unregisterDeviceCalls).toEqual([]);
    expect(state.calls).not.toContain("authClient.signOut");
  });

  it.each(["private-synthetic-value", '{"unregisterSecret":"private-synthetic-value"}'])(
    "warns without revealing a malformed proof, deletes it and finishes sign-out",
    async (raw) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      state.secureStore.set(UNREGISTER_PROOF_KEY, raw);
      state.secureStore.set(EXPO_TOKEN_KEY, "synthetic-expo");
      await expect(signOut()).resolves.toBe(true);
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private-synthetic-value");
      warn.mockRestore();
      expect(state.alertFailures).toEqual([]);
      expect(state.secureStore.has(UNREGISTER_PROOF_KEY)).toBe(false);
      expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: "synthetic-expo" }]);
      expect(state.proofUnregister).not.toHaveBeenCalled();
    },
  );
});

describe("Apple deletion fallback", () => {
  const nonce = "d".repeat(64);
  const identityToken = "synthetic.apple.token";

  it.each([
    ["challenge", new TypeError("network unavailable")],
    ["challenge", new ApiError("session expired", 503)],
    ["challenge", new ApiError("missing", 404)],
    ["deletion", new TypeError("network unavailable")],
    ["deletion", new ApiError("revocation failure", 502)],
  ] as const)("offers retry after a %s error without suggesting sign-out", async (step, error) => {
    state.deleteUserResult = { error: { code: "SESSION_EXPIRED" } };
    if (step === "challenge") state.challenge.mockRejectedValueOnce(error);
    else {
      state.challenge.mockResolvedValueOnce({ nonce });
      state.applePrompt.mockResolvedValueOnce({ identityToken });
      state.appleDelete.mockRejectedValueOnce(error);
    }
    await expect(deleteAccount()).resolves.toBe(false);
    const failure = String(state.alertFailures[0]?.error);
    expect(failure).toMatch(/try again/i);
    expect(failure).not.toContain(DELETE_ACCOUNT_REAUTH_MESSAGE);
    expect(state.calls).not.toContain("clearLocalAuthSession");
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
  });

  it("finishes a stale session deletion in place and only clears state after confirmation", async () => {
    state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
    state.deleteUserResult = { error: { code: "SESSION_EXPIRED" } };
    state.challenge.mockResolvedValueOnce({ nonce });
    state.applePrompt.mockResolvedValueOnce({ identityToken });
    state.appleDelete.mockImplementationOnce(async () => {
      expect(state.calls).not.toContain("clearDirectoryForSignOut");
      expect(state.calls).not.toContain("clearLocalAuthSession");
      return { success: true };
    });
    await expect(deleteAccount()).resolves.toBe(true);
    expect(state.applePrompt).toHaveBeenCalledExactlyOnceWith({ nonce });
    expect(state.appleDelete).toHaveBeenCalledExactlyOnceWith({ nonce, identityToken });
    expect(state.calls).toContain("clearLocalAuthSession");
    expect(state.calls).toContain("leaveAppTo:/");
    expect(state.calls).not.toContain("authClient.signIn.social");
    expect(state.secureStore.size).toBe(0);
    expect(state.proofUnregister).not.toHaveBeenCalled();
    expect(state.unregisterDeviceCalls).toEqual([]);
  });

  it("leaves the account untouched on cancellation", async () => {
    state.deleteUserThrows = new Error("Session expired");
    state.challenge.mockResolvedValueOnce({ nonce });
    state.applePrompt.mockRejectedValueOnce({ code: "ERR_REQUEST_CANCELED" });
    await expect(deleteAccount()).resolves.toBe(false);
    expect(state.alertFailures).toEqual([]);
    expect(state.appleDelete).not.toHaveBeenCalled();
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    expect(state.calls).not.toContain("clearLocalAuthSession");
  });

  it.each([401, 403])("keeps registration and requests sign-in on HTTP %i", async (status) => {
    state.secureStore.set(UNREGISTER_PROOF_KEY, JSON.stringify(proof));
    state.deleteUserResult = { error: { code: "SESSION_EXPIRED" } };
    state.challenge.mockResolvedValueOnce({ nonce });
    state.applePrompt.mockResolvedValueOnce({ identityToken });
    state.appleDelete.mockRejectedValueOnce(new ApiError("Not verified", status));
    await expect(deleteAccount()).resolves.toBe(false);
    expect(state.alertFailures[0]?.error).toEqual(new Error(DELETE_ACCOUNT_REAUTH_MESSAGE));
    expect(state.calls).not.toContain("clearLocalAuthSession");
    expect(state.secureStore.get(UNREGISTER_PROOF_KEY)).toBe(JSON.stringify(proof));
  });
});
