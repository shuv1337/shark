import { afterEach, describe, expect, it, vi } from "vitest";

process.env.EXPO_PUBLIC_APNS_ENVIRONMENT = "sandbox";

const state = vi.hoisted(() => ({
  generation: 1,
  deviceId: vi.fn(async (): Promise<string | null> => "dev_1"),
  retry: vi.fn(),
  nativeModule: vi.fn(),
  pushListener: null as ((event: { activityPushToStartToken: string }) => void) | null,
  instances: [] as Array<Record<string, unknown>>,
  uploads: [] as Array<Record<string, unknown>>,
  appStateListener: null as ((state: string) => void) | null,
  appStateRemove: vi.fn(),
  pushEnvironment: "development" as "development" | "production" | null,
}));

vi.mock("./app-directory", () => ({ getDirectoryGeneration: () => state.generation }));
vi.mock("expo-application", () => ({
  getIosPushNotificationServiceEnvironmentAsync: async () => state.pushEnvironment,
}));
vi.mock("expo-secure-store", () => ({ getItemAsync: state.deviceId }));
vi.mock("expo", () => ({
  requireOptionalNativeModule: state.nativeModule.mockImplementation(() => ({
    retryLiveActivityTokenRegistration: state.retry,
  })),
}));
vi.mock("expo-widgets", () => ({
  addPushToStartTokenListener: (listener: typeof state.pushListener) => {
    state.pushListener = listener;
    return { remove: vi.fn() };
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    addEventListener: (_event: string, listener: (value: string) => void) => {
      state.appStateListener = listener;
      return { remove: state.appStateRemove };
    },
  },
}));
vi.mock("../widgets/HarkAgentActivity", () => ({
  default: { getInstances: () => state.instances },
}));
vi.mock("./interactions", () => ({ DEVICE_ID_KEY: "device-id" }));
vi.mock("./api", () => ({
  api: {
    registerLiveActivityUpdateToken: async (input: Record<string, unknown>) => {
      state.uploads.push(input);
    },
    registerLiveActivityPushToStartToken: vi.fn(async () => ({ deviceId: "dev_1" })),
  },
}));

import { api } from "./api";
import {
  nativeActivityId,
  startLiveActivityTokenSync,
  syncLiveActivityTokens,
} from "./live-activities";

function instance(id: unknown, token: string, usePublicId = false) {
  return {
    ...(usePublicId ? { getId: () => id } : { nativeLiveActivity: { id } }),
    getPushToken: async () => token,
    addPushTokenListener: () => ({ remove: vi.fn() }),
  };
}

afterEach(() => {
  state.retry.mockReset();
  state.nativeModule.mockClear();
  state.deviceId.mockReset();
  state.instances = [];
  state.uploads.length = 0;
  state.pushListener = null;
  vi.mocked(api.registerLiveActivityPushToStartToken).mockClear();
  state.appStateListener = null;
  state.appStateRemove.mockClear();
  state.pushEnvironment = "development";
});

describe("Live Activity token sync", () => {
  it("uploads each initial token with its SDK 57 native activity ID", async () => {
    state.instances = [
      instance("native-a", "aa".repeat(32), true),
      instance("native-b", "bb".repeat(32), true),
    ];
    await syncLiveActivityTokens("dev_1");
    expect(state.uploads).toEqual([
      expect.objectContaining({
        environment: "sandbox",
        nativeActivityId: "native-a",
        updateToken: "aa".repeat(32),
      }),
      expect.objectContaining({
        environment: "sandbox",
        nativeActivityId: "native-b",
        updateToken: "bb".repeat(32),
      }),
    ]);
  });

  it("uses the signed production entitlement instead of the build-mode fallback", async () => {
    state.pushEnvironment = "production";
    state.instances = [instance("native-production", "ab".repeat(32))];
    await syncLiveActivityTokens("dev_1");
    expect(state.uploads).toEqual([
      expect.objectContaining({
        environment: "production",
        nativeActivityId: "native-production",
      }),
    ]);
  });

  it("skips unidentifiable uploads even for a single instance", async () => {
    state.instances = [instance(undefined, "ac".repeat(32))];
    await syncLiveActivityTokens("dev_1");
    expect(state.uploads).toEqual([]);
  });

  it("fails closed instead of guessing among multiple instances", async () => {
    const unavailable = instance(undefined, "cc".repeat(32));
    state.instances = [unavailable, instance("native-known", "dd".repeat(32))];
    await syncLiveActivityTokens("dev_1");
    expect(state.uploads).toEqual([
      expect.objectContaining({ nativeActivityId: "native-known", updateToken: "dd".repeat(32) }),
    ]);
    expect(nativeActivityId(unavailable as never)).toBeNull();
  });

  it.each(["stop", "account change", "new sync"])(
    "drops a held token and never subscribes after %s",
    async (action) => {
      const entered = Promise.withResolvers<void>();
      const token = Promise.withResolvers<string>();
      const subscribe = vi.fn(() => ({ remove: vi.fn() }));
      state.instances = [
        {
          getId: () => "native-stale",
          getPushToken: () => {
            entered.resolve();
            return token.promise;
          },
          addPushTokenListener: subscribe,
        },
      ];
      const stop = startLiveActivityTokenSync();
      await entered.promise;
      if (action === "stop") stop();
      if (action === "account change") state.generation++;
      if (action === "new sync") {
        state.instances = [];
        await syncLiveActivityTokens("dev_2");
      }
      token.resolve("cd".repeat(32));
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (action !== "stop") stop();
      expect(state.uploads).toEqual([]);
      expect(subscribe).not.toHaveBeenCalled();
    },
  );

  it("ignores a removed listener and a callback crossing an account change", async () => {
    const callbacks: Array<(event: { pushToken: string; activityId: string }) => void> = [];
    const subscribed = Promise.withResolvers<void>();
    state.instances = [
      {
        ...instance("native-old", ""),
        addPushTokenListener: (listener: (typeof callbacks)[number]) => {
          callbacks.push(listener);
          subscribed.resolve();
          return { remove: vi.fn() };
        },
      },
    ];
    const stop = startLiveActivityTokenSync();
    await subscribed.promise;
    const event = { pushToken: "fe".repeat(32), activityId: "native-old" };
    callbacks[0]?.(event);
    state.generation++;
    stop();
    callbacks[0]?.(event);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state.uploads).toEqual([]);
  });

  it("does not attach a listener if the last consumer stops during upload", async () => {
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<{ activityId: string; deviceId: string }>();
    const upload = vi.spyOn(api, "registerLiveActivityUpdateToken").mockImplementationOnce(() => {
      entered.resolve();
      return response.promise;
    });
    const subscribe = vi.fn(() => ({ remove: vi.fn() }));
    state.instances = [
      { ...instance("native-upload", "aa".repeat(32)), addPushTokenListener: subscribe },
    ];
    const stop = startLiveActivityTokenSync();
    await entered.promise;
    stop();
    response.resolve({ activityId: "activity", deviceId: "dev_1" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    upload.mockRestore();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it.each(["stop", "account change"])(
    "ignores stale push-to-start and foreground callbacks after %s",
    async (action) => {
      const stop = startLiveActivityTokenSync();
      await syncLiveActivityTokens();
      const push = state.pushListener;
      const foreground = state.appStateListener;
      if (!push || !foreground) throw new Error("Expected both listeners");
      const event = { activityPushToStartToken: "ab".repeat(32) };
      push(event);
      if (action === "stop") stop();
      else state.generation++;
      state.instances = [instance("native-wrong", "cd".repeat(32))];
      push(event);
      foreground("active");
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (action !== "stop") stop();
      expect(api.registerLiveActivityPushToStartToken).not.toHaveBeenCalled();
      expect(state.retry).not.toHaveBeenCalled();
      expect(state.uploads).toEqual([]);
    },
  );

  it("signals Swift without arguments only on active with a device, even without JS instances", async () => {
    const stop = startLiveActivityTokenSync();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      state.appStateListener?.("inactive");
      state.deviceId.mockResolvedValueOnce(null);
      state.appStateListener?.("active");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(state.nativeModule).not.toHaveBeenCalled();

      state.appStateListener?.("active");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(state.nativeModule).toHaveBeenCalledWith("ExpoWidgets");
      expect(state.retry.mock.calls).toEqual([[]]);
    } finally {
      stop();
    }
  });

  it.each(["stop", "account change", "replacement", "leaving the foreground"])(
    "drops a foreground signal waiting for device ID after %s",
    async (action) => {
      let stop = startLiveActivityTokenSync();
      const held = Promise.withResolvers<string>();
      state.deviceId.mockReturnValueOnce(held.promise);
      const foreground = state.appStateListener;
      foreground?.("active");
      if (action === "account change") state.generation++;
      else if (action === "leaving the foreground") foreground?.("background");
      else {
        stop();
        if (action === "replacement") {
          stop = startLiveActivityTokenSync();
          foreground?.("active");
        }
      }
      held.resolve("dev_1");
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (action !== "stop") stop();
      expect(state.retry).not.toHaveBeenCalled();
    },
  );

  it.each(["missing", "throws"])("keeps session uploads when the signal %s", async (mode) => {
    const stop = startLiveActivityTokenSync();
    try {
      if (mode === "missing") state.nativeModule.mockReturnValueOnce({});
      else
        state.retry.mockImplementationOnce(() => {
          throw new Error("bridge unavailable");
        });
      state.instances = [instance("native-session", "fe".repeat(32))];
      state.appStateListener?.("active");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(state.nativeModule).toHaveBeenCalledOnce();
      expect(state.uploads).toEqual([
        expect.objectContaining({ nativeActivityId: "native-session" }),
      ]);
    } finally {
      stop();
    }
  });

  it("retries the same native ID on foreground after a refused session upload", async () => {
    const upload = vi
      .spyOn(api, "registerLiveActivityUpdateToken")
      .mockRejectedValueOnce(new Error("Delivery not registered yet"));
    const updateToken = "cd".repeat(32);
    const observe = () =>
      new Promise<void>((resolve) => {
        state.instances = [
          {
            ...instance("native-retry", updateToken, true),
            addPushTokenListener: () => {
              resolve();
              return { remove: vi.fn() };
            },
          },
        ];
      });
    const initial = observe();
    const stop = startLiveActivityTokenSync();
    try {
      await initial;
      const foreground = observe();
      state.appStateListener?.("active");
      await foreground;
      expect(upload).toHaveBeenCalledTimes(2);
      expect(upload.mock.calls[1]).toEqual(upload.mock.calls[0]);
      expect(state.uploads).toEqual([
        expect.objectContaining({ nativeActivityId: "native-retry", updateToken }),
      ]);
    } finally {
      stop();
      upload.mockRestore();
    }
  });

  it("resyncs remote starts on foreground and removes the AppState listener", async () => {
    state.instances = [instance("native-initial", "ee".repeat(32))];
    const stop = startLiveActivityTokenSync();
    await vi.waitFor(() => expect(state.uploads).toHaveLength(1));

    state.instances = [instance("native-remote", "ff".repeat(32))];
    state.appStateListener?.("active");
    await vi.waitFor(() =>
      expect(state.uploads.at(-1)).toMatchObject({ nativeActivityId: "native-remote" }),
    );

    stop();
    expect(state.appStateRemove).toHaveBeenCalledOnce();
  });
});
