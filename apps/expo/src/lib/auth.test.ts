import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  isDevice: false,
  keychainThrows: true,
  pluginStorage: undefined as unknown,
  cookie: "real-cookie",
  secureStore: new Map<string, string>(),
  session: {
    data: { user: { id: "u1", name: "Test", email: "t@example.test" } } as {
      user: { id: string; name: string; email: string };
    } | null,
    error: null as unknown,
    isPending: false,
  },
}));

vi.mock("expo-device", () => ({
  get isDevice() {
    return state.isDevice;
  },
}));

const secureStoreMock = vi.hoisted(() => ({
  getItem: vi.fn((_key: string) => {
    if (state.keychainThrows) throw new Error("A required entitlement is not present");
    return null;
  }),
  setItem: vi.fn(),
  getItemAsync: vi.fn(async (key: string) => state.secureStore.get(key) ?? null),
  deleteItemAsync: vi.fn(async (key: string) => {
    state.secureStore.delete(key);
  }),
}));

vi.mock("expo-secure-store", () => secureStoreMock);

vi.mock("@better-auth/expo/client", () => ({
  expoClient: vi.fn((options: { storage: unknown }) => {
    state.pluginStorage = options.storage;
    return { id: "expo" };
  }),
}));

vi.mock("better-auth/react", () => ({
  createAuthClient: vi.fn(() => ({
    getCookie: () => state.cookie,
    useSession: () => state.session,
    $store: {
      atoms: {
        session: {
          get: () => state.session,
          set: (next: typeof state.session) => {
            state.session = next;
          },
        },
      },
    },
  })),
}));

const originalDev = (globalThis as { __DEV__?: boolean }).__DEV__;

afterEach(() => {
  state.isDevice = false;
  state.keychainThrows = true;
  state.pluginStorage = undefined;
  state.secureStore.clear();
  state.session = {
    data: { user: { id: "u1", name: "Test", email: "t@example.test" } },
    error: null,
    isPending: false,
  };
  (globalThis as { __DEV__?: boolean }).__DEV__ = originalDev;
  vi.resetModules();
});

describe("auth storage and simulator preview isolation", () => {
  it("never retains credential writes in previewDiscardStorage", async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    state.isDevice = false;
    state.keychainThrows = true;

    const auth = await import("./auth");
    expect(state.pluginStorage).toBe(auth.previewDiscardStorage);

    auth.previewDiscardStorage.setItem("hark.session_token", "synthetic-secret-token");
    expect(auth.previewDiscardStorage.getItem("hark.session_token")).toBeNull();
    expect(auth.getCookie()).toBe("");
    expect(auth.useSession()).toEqual({ data: null, isPending: false });
  });

  it("keeps real SecureStore on physical devices and signed builds even if a probe fails", async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    state.isDevice = true;
    state.keychainThrows = true;

    const auth = await import("./auth");
    expect((state.pluginStorage as { getItem: unknown }).getItem).toBe(secureStoreMock.getItem);
    expect((state.pluginStorage as { setItem: unknown }).setItem).toBe(secureStoreMock.setItem);
    const resolved = auth.resolveAuthStorage(() => {
      throw new Error("locked");
    });
    expect(resolved.anonymousPreview).toBe(false);
    expect(resolved.storage.getItem).toBe(secureStoreMock.getItem);
    expect(auth.getCookie()).toBe("real-cookie");
    expect(auth.useSession()).toEqual(state.session);
  });

  it("uses real SecureStore on signed simulators where Keychain is available", async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    state.isDevice = false;
    state.keychainThrows = false;

    const auth = await import("./auth");
    expect((state.pluginStorage as { getItem: unknown }).getItem).toBe(secureStoreMock.getItem);
    expect((state.pluginStorage as { setItem: unknown }).setItem).toBe(secureStoreMock.setItem);
    expect(auth.getCookie()).toBe("real-cookie");
  });

  it("clearLocalAuthSession deletes Better Auth Expo cookie/session entries (including chunks) and resets the session atom to null", async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = false;
    state.isDevice = true;
    state.keychainThrows = false;

    const auth = await import("./auth");
    const chunkMarker = `${String.fromCharCode(1)}ba-chunks:2`;
    state.secureStore.set(auth.AUTH_COOKIE_STORAGE_KEY, chunkMarker);
    state.secureStore.set(`${auth.AUTH_COOKIE_STORAGE_KEY}.0`, "chunk-0");
    state.secureStore.set(`${auth.AUTH_COOKIE_STORAGE_KEY}.1`, "chunk-1");
    state.secureStore.set(auth.AUTH_SESSION_DATA_STORAGE_KEY, '{"user":{"id":"u1"}}');

    await auth.clearLocalAuthSession();

    expect(state.secureStore.has(auth.AUTH_COOKIE_STORAGE_KEY)).toBe(false);
    expect(state.secureStore.has(`${auth.AUTH_COOKIE_STORAGE_KEY}.0`)).toBe(false);
    expect(state.secureStore.has(`${auth.AUTH_COOKIE_STORAGE_KEY}.1`)).toBe(false);
    expect(state.secureStore.has(auth.AUTH_SESSION_DATA_STORAGE_KEY)).toBe(false);
    expect(auth.useSession()).toEqual({ data: null, error: null, isPending: false });
  });
});
