import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as string[],
  secureStore: new Map<string, string>(),
  secureReadErrorKeys: new Set<string>(),
  isDevice: true,
  isPad: false,
  permissionGranted: true,
  expoPushToken: "ExponentPushToken[synthetic-123]",
  apnsToken: "synthetic-apns-token",
  deleteUserResult: { data: { success: true }, error: null } as {
    data?: unknown;
    error: { message?: string } | null;
  },
  deleteUserThrows: null as Error | null,
  unregisterError: null as Error | null,
  registerDeviceCalls: [] as unknown[],
  unregisterDeviceCalls: [] as unknown[],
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
  api: {
    registerDevice: async (input: unknown) => {
      state.calls.push("api.registerDevice");
      state.registerDeviceCalls.push(input);
      return { device: { id: "dev_synthetic_1" } };
    },
    unregisterDevice: async (input: unknown) => {
      state.calls.push("api.unregisterDevice");
      state.unregisterDeviceCalls.push(input);
      if (state.unregisterError) throw state.unregisterError;
      return { ok: true as const };
    },
  },
}));

vi.mock("./app-directory", () => ({
  clearDirectoryForSignOut: () => {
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
  confirmDeleteAccount,
  confirmSignOut,
  deleteAccount,
  EXPO_TOKEN_KEY,
  isDeviceSetUp,
  registerThisDevice,
  signOut,
} from "./account";

const DEVICE_ID_KEY = "hark.device.serverId";
const PENDING_JOIN_CODE_KEY = "hark.team.pendingJoinCode";

afterEach(() => {
  state.calls.length = 0;
  state.secureStore.clear();
  state.secureReadErrorKeys.clear();
  state.isDevice = true;
  state.isPad = false;
  state.permissionGranted = true;
  state.deleteUserResult = { data: { success: true }, error: null };
  state.deleteUserThrows = null;
  state.unregisterError = null;
  state.registerDeviceCalls.length = 0;
  state.unregisterDeviceCalls.length = 0;
  state.alerts.length = 0;
  state.alertFailures.length = 0;
  state.badgeCounts.length = 0;
  state.liveActivityRefreshes.length = 0;
});

describe("account Delete Account ordering (upstream 0450441)", () => {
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

  it("preserves push token, device registration, caches, and notifications when deleteUser returns an error", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[keep-me]");
    state.secureStore.set(DEVICE_ID_KEY, "dev_keep");
    state.deleteUserResult = { error: { message: "Recent sign-in required" } };

    const ok = await deleteAccount();
    expect(ok).toBe(false);

    expect(state.unregisterDeviceCalls).toEqual([]);
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe("ExponentPushToken[keep-me]");
    expect(state.secureStore.get(DEVICE_ID_KEY)).toBe("dev_keep");
    expect(state.calls).not.toContain("clearDirectoryForSignOut");
    expect(state.calls).not.toContain("clearInteractionResponses");
    expect(state.calls).not.toContain("dismissAllNotificationsAsync");
    expect(state.calls).not.toContain("leaveAppTo:/");
    expect(state.alertFailures).toHaveLength(1);
    expect(state.alertFailures[0]?.title).toBe("Couldn’t Delete Account");
  });

  it("preserves push token and device registration when deleteUser throws", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[keep-me]");
    state.deleteUserThrows = new Error("network down");

    const ok = await deleteAccount();
    expect(ok).toBe(false);

    expect(state.unregisterDeviceCalls).toEqual([]);
    expect(state.secureStore.get(EXPO_TOKEN_KEY)).toBe("ExponentPushToken[keep-me]");
    expect(state.calls).not.toContain("leaveAppTo:/");
    expect(state.alertFailures[0]?.title).toBe("Couldn’t Delete Account");
  });
});

describe("account Sign Out (issue #180)", () => {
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

  it("unregisters the device, clears caches, pending taps, delivered notifications, and signs out in order", async () => {
    state.secureStore.set(EXPO_TOKEN_KEY, "ExponentPushToken[active]");
    state.secureStore.set(APNS_TOKEN_KEY, "apns-active");
    state.secureStore.set(DEVICE_ID_KEY, "dev_active");

    const ok = await signOut();
    expect(ok).toBe(true);

    expect(state.unregisterDeviceCalls).toEqual([{ expoPushToken: "ExponentPushToken[active]" }]);
    expect(state.badgeCounts).toEqual([]);

    const unregIdx = state.calls.indexOf("api.unregisterDevice");
    const dirIdx = state.calls.indexOf("clearDirectoryForSignOut");
    const tapsIdx = state.calls.indexOf("clearPendingNotificationTaps");
    const dismissIdx = state.calls.indexOf("dismissAllNotificationsAsync");
    const authOutIdx = state.calls.indexOf("authClient.signOut");
    const leaveIdx = state.calls.indexOf("leaveAppTo:/");

    expect(unregIdx).toBeGreaterThan(-1);
    expect(dirIdx).toBeGreaterThan(unregIdx);
    expect(tapsIdx).toBeGreaterThan(unregIdx);
    expect(dismissIdx).toBeGreaterThan(unregIdx);
    expect(authOutIdx).toBeGreaterThan(dismissIdx);
    expect(leaveIdx).toBeGreaterThan(authOutIdx);
    expect(state.secureStore.size).toBe(0);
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

describe("account registration and setup check", () => {
  it("registers device with liveActivityInteractionVersion: 1 on iPhone and refreshes Live Activity sync", async () => {
    await registerThisDevice();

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
