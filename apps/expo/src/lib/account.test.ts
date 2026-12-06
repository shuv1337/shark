import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api-error";

const state = vi.hoisted(() => ({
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
    error: { code?: string; message?: string } | null;
  },
  deleteUserThrows: null as Error | null,
  registerDeviceHandler: null as ((input: unknown) => Promise<{ device: { id: string } }>) | null,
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
  authClient: {
    signOut: async () => {
      state.calls.push("authClient.signOut");
      return { data: { success: true }, error: null };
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
  clearDevice,
  confirmDeleteAccount,
  confirmSignOut,
  DELETE_ACCOUNT_REAUTH_MESSAGE,
  deleteAccount,
  EXPO_TOKEN_KEY,
  flushPendingUnregister,
  isDeviceSetUp,
  PENDING_UNREGISTER_KEY,
  registerThisDevice,
  signOut,
} from "./account";

const DEVICE_ID_KEY = "hark.device.serverId";
const PENDING_JOIN_CODE_KEY = "hark.team.pendingJoinCode";

afterEach(() => {
  state.calls.length = 0;
  state.secureStore.clear();
  state.secureReadErrorKeys.clear();
  state.secureDeleteErrorKeys.clear();
  state.directoryGeneration = 1;
  state.isDevice = true;
  state.isPad = false;
  state.permissionGranted = true;
  state.deleteUserResult = { data: { success: true }, error: null };
  state.deleteUserThrows = null;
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

  it("still runs leaveAppTo('/') when deleteUser succeeds even if a cleanup step rejects", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[existing]");
    state.secureDeleteErrorKeys.add(EXPO_TOKEN_KEY);
    state.clearInteractionResponsesError = new Error("queue lock failed");
    state.dismissAllError = new Error("notification center unavailable");

    const ok = await deleteAccount();
    expect(ok).toBe(true);
    expect(state.calls).toContain("clearDirectoryForSignOut");
    expect(state.calls).toContain("dismissAllNotificationsAsync");
    expect(state.calls).toContain("leaveAppTo:/");
  });

  it("maps Better Auth SESSION_EXPIRED on deleteUser to re-authentication guidance without clearing local state", async () => {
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
  });
});

describe("clearDevice resilience and idempotency", () => {
  it("uses Promise.allSettled so one failing step never aborts the rest, returns structured result, and is retryable", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[a]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_a");
    state.secureStore.set(PENDING_JOIN_CODE_KEY, "JOIN1");
    state.secureDeleteErrorKeys.add(EXPO_TOKEN_KEY);
    state.dismissAllError = new Error("temporary failure");

    const first = await clearDevice();
    expect(first.ok).toBe(false);
    expect(first.failedSteps).toEqual(["deleteExpoToken", "dismissAllNotifications"]);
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
  });
});

describe("account Sign Out (issue #180 + pending unregister retry)", () => {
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

  it("persists a pending-unregister record when unregisterDevice rejects during sign-out and retries it on next registerThisDevice", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[stale-a]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_user_a");
    state.unregisterError = new Error("offline");

    const signedOut = await signOut();
    expect(signedOut).toBe(true);
    // Sign-out finished and cleared user keys while retaining the non-user-scoped pending record.
    expect(state.secureStore.has(EXPO_TOKEN_KEY)).toBe(false);
    expect(state.secureStore.has(DEVICE_ID_KEY)).toBe(false);
    expect(state.calls).toContain("leaveAppTo:/");
    expect(JSON.parse(state.secureStore.get(PENDING_UNREGISTER_KEY) ?? "null")).toEqual({
      deviceId: "dev_user_a",
      expoPushToken: "ExponentPushToken[stale-a]",
    });

    // Next registration retries the pending unregister BEFORE registering the new device,
    // and clears the pending record once it succeeds.
    state.unregisterError = null;
    state.calls.length = 0;
    state.unregisterDeviceCalls.length = 0;
    const registered = await registerThisDevice();
    expect(registered).toBe(true);
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: "ExponentPushToken[stale-a]" }]);
    expect(state.calls.indexOf("api.unregisterDevice")).toBeLessThan(
      state.calls.indexOf("api.registerDevice"),
    );
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
  });

  it("times out a hung unregisterDevice during sign-out, persists pending record, and clears it on 404 retry", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[hung]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_hung");
    state.unregisterDeviceHandler = () => new Promise<{ ok: true }>(() => {});

    const signedOut = await signOut({ unregisterTimeoutMs: 25 });
    expect(signedOut).toBe(true);
    expect(state.calls).toContain("leaveAppTo:/");
    expect(JSON.parse(state.secureStore.get(PENDING_UNREGISTER_KEY) ?? "null")).toEqual({
      deviceId: "dev_hung",
      expoPushToken: "ExponentPushToken[hung]",
    });

    // Retrying and receiving 404 clears the pending record cleanly.
    state.unregisterDeviceHandler = async () => {
      throw new ApiError("Not found", 404);
    };
    await expect(flushPendingUnregister(50)).resolves.toBe(true);
    expect(state.secureStore.has(PENDING_UNREGISTER_KEY)).toBe(false);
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

  it("drops Keychain writes and Live Activity sync and best-effort unregisters when sign-out happens while POST /api/devices is pending", async () => {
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
    // Must NOT write Keychain keys or start Live Activity sync or flush responses.
    expect(state.secureStore.has(EXPO_TOKEN_KEY)).toBe(false);
    expect(state.secureStore.has(DEVICE_ID_KEY)).toBe(false);
    expect(state.secureStore.has(APNS_TOKEN_KEY)).toBe(false);
    expect(state.liveActivityRefreshes).toEqual([]);
    expect(state.calls).not.toContain("flushInteractionResponses");
    // Must best-effort unregister the orphaned device token.
    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: state.expoPushToken }]);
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
