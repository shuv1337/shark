import { afterEach, describe, expect, it, vi } from "vitest";
import { isNotificationTapGateReady } from "./notification-response-handler";

const state = vi.hoisted(() => ({
  calls: [] as string[],
  secureStore: new Map<string, string>(),
  secureReadErrorKeys: new Set<string>(),
  signInSocialCalls: [] as unknown[],
  signOutCalls: 0,
  signOutThrows: null as Error | null,
  clearLocalAuthSessionCalls: 0,
  registerDeviceCalls: 0,
  sessionActive: false,
  nativeTokenStatus: 200,
  nativeTokenBody: { ok: true } as Record<string, unknown>,
  onNativeTokenFetch: null as (() => void) | null,
}));

vi.mock("expo-apple-authentication", () => ({
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
  signInAsync: async ({ state: oauthState }: { state: string }) => ({
    state: oauthState,
    identityToken: "synthetic.identity.jwt",
    authorizationCode: "synthetic.auth.code",
    fullName: { givenName: "Ada", familyName: "Lovelace" },
    email: "ada@example.test",
  }),
}));

vi.mock("expo-crypto", () => ({
  getRandomBytesAsync: async (length: number) => new Uint8Array(length).fill(0xab),
}));

vi.mock("expo-device", () => ({
  isDevice: true,
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => {
    state.calls.push(`secure.get:${key}`);
    if (state.secureReadErrorKeys.has(key)) {
      throw new Error(`Keychain read failed for ${key}`);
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

vi.mock("./account", () => ({
  runPendingLocalCleanup: async () => {
    state.calls.push("runPendingLocalCleanup");
    return true;
  },
  clearCleanupIncompleteMarker: async () => {
    state.calls.push("clearCleanupIncompleteMarker");
  },
}));

vi.mock("./auth", () => ({
  API_URL: "https://shark.example.test",
  getCookie: () => (state.sessionActive ? "better-auth.session=synthetic" : ""),
  clearLocalAuthSession: async () => {
    state.calls.push("clearLocalAuthSession");
    state.clearLocalAuthSessionCalls += 1;
    state.sessionActive = false;
  },
  authClient: {
    signIn: {
      social: async (input: unknown) => {
        state.calls.push("authClient.signIn.social");
        state.signInSocialCalls.push(input);
        state.sessionActive = true;
        return { data: { user: { id: "user_provisional" } }, error: null };
      },
    },
    signOut: async () => {
      state.calls.push("authClient.signOut");
      state.signOutCalls += 1;
      if (state.signOutThrows) throw state.signOutThrows;
      state.sessionActive = false;
      return { data: { success: true }, error: null };
    },
  },
}));

import {
  APPLE_EXCHANGE_PENDING_KEY,
  APPLE_EXCHANGE_UNFINISHED_ERROR,
  clearAppleExchangeRolledBack,
  clearAppleSignInError,
  getAppleSignInError,
  hasPendingServerSignOut,
  isAppleExchangeCheckPending,
  isAppleExchangePending,
  isAppleExchangeRolledBack,
  isAppleSignInInProgress,
  reconcilePendingAppleExchange,
  resetAppleExchangeStateForTest,
  retryPendingServerSignOut,
  signInWithApple,
} from "./apple-auth";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  state.calls.length = 0;
  state.secureStore.clear();
  state.secureReadErrorKeys.clear();
  state.signInSocialCalls.length = 0;
  state.signOutCalls = 0;
  state.signOutThrows = null;
  state.clearLocalAuthSessionCalls = 0;
  state.registerDeviceCalls = 0;
  state.sessionActive = false;
  state.nativeTokenStatus = 200;
  state.nativeTokenBody = { ok: true };
  state.onNativeTokenFetch = null;
  clearAppleSignInError();
  resetAppleExchangeStateForTest();
});

describe("Apple sign-in provisional session, persisted exchange marker, and rollback", () => {
  it("runs pending local cleanup and persists marker before signIn.social, blocks registration during provisional session, rolls back on exchange failure, clears marker, and preserves error", async () => {
    const observedSnapshots: Array<{
      phase: string;
      sessionActive: boolean;
      inProgress: boolean;
      markerPresent: boolean;
      effectiveSignedIn: boolean;
      error: string | null;
    }> = [];

    // Mirrors SignInScreen / RootLayout gating: signed-in effects only run when
    // session is active AND Apple native-token exchange is not in progress.
    const maybeStartSignedInRegistration = (phase: string) => {
      const effectiveSignedIn = state.sessionActive && !isAppleSignInInProgress();
      observedSnapshots.push({
        phase,
        sessionActive: state.sessionActive,
        inProgress: isAppleSignInInProgress(),
        markerPresent: state.secureStore.has(APPLE_EXCHANGE_PENDING_KEY),
        effectiveSignedIn,
        error: getAppleSignInError(),
      });
      if (effectiveSignedIn) state.registerDeviceCalls += 1;
    };

    state.nativeTokenStatus = 500;
    state.nativeTokenBody = { error: "Could not store Apple revocation token" };

    globalThis.fetch = vi.fn(async () => {
      // Provisional session is live while native-token exchange runs.
      maybeStartSignedInRegistration("during-exchange");
      return {
        ok: false,
        status: state.nativeTokenStatus,
        json: async () => state.nativeTokenBody,
      } as Response;
    }) as typeof fetch;

    await expect(signInWithApple()).rejects.toThrow("Could not store Apple revocation token");
    maybeStartSignedInRegistration("after-rollback");

    // Pending cleanup and exchange marker ran BEFORE authClient.signIn.social.
    expect(state.calls.indexOf("runPendingLocalCleanup")).toBeGreaterThanOrEqual(0);
    expect(state.calls.indexOf("runPendingLocalCleanup")).toBeLessThan(
      state.calls.indexOf("authClient.signIn.social"),
    );
    expect(state.calls.indexOf(`secure.set:${APPLE_EXCHANGE_PENDING_KEY}`)).toBeGreaterThanOrEqual(
      0,
    );
    expect(state.calls.indexOf(`secure.set:${APPLE_EXCHANGE_PENDING_KEY}`)).toBeLessThan(
      state.calls.indexOf("authClient.signIn.social"),
    );
    // Failed sign-in must NOT clear cleanup-incomplete marker (no confirmed newer session).
    expect(state.calls).not.toContain("clearCleanupIncompleteMarker");

    // During provisional session, marker is present and effectiveSignedIn stayed false -> no registration.
    expect(observedSnapshots[0]).toEqual({
      phase: "during-exchange",
      sessionActive: true,
      inProgress: true,
      markerPresent: true,
      effectiveSignedIn: false,
      error: null,
    });
    // Rollback sign-out ran, session & marker are cleared, no device registration ran,
    // and the module-level error store kept the message for SignInScreen.
    expect(state.signOutCalls).toBe(1);
    expect(state.registerDeviceCalls).toBe(0);
    expect(isAppleSignInInProgress()).toBe(false);
    expect(state.secureStore.has(APPLE_EXCHANGE_PENDING_KEY)).toBe(false);
    expect(getAppleSignInError()).toBe("Could not store Apple revocation token");
  });

  it("clears inProgress, exchange marker, cleanup-incomplete marker, and error only after native-token exchange succeeds", async () => {
    globalThis.fetch = vi.fn(async () => {
      expect(isAppleSignInInProgress()).toBe(true);
      expect(state.secureStore.has(APPLE_EXCHANGE_PENDING_KEY)).toBe(true);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      } as Response;
    }) as typeof fetch;

    await expect(signInWithApple()).resolves.toBe("signed-in");
    expect(isAppleSignInInProgress()).toBe(false);
    expect(state.secureStore.has(APPLE_EXCHANGE_PENDING_KEY)).toBe(false);
    expect(state.calls).toContain("clearCleanupIncompleteMarker");
    expect(getAppleSignInError()).toBeNull();
    expect(state.signOutCalls).toBe(0);
  });

  it("when rollback signOut rejects: clears local Better Auth session, releases tap gate (signed-out policy), shows sign-in button, and retries server sign-out on app-active", async () => {
    state.secureStore.set(APPLE_EXCHANGE_PENDING_KEY, "1");
    state.sessionActive = true;
    state.signOutThrows = new Error("server unreachable");

    const result = await reconcilePendingAppleExchange(true);
    expect(result).toBe("rolled-back");

    // Local session cleared via clearLocalAuthSession even though server signOut rejected.
    expect(state.signOutCalls).toBe(1);
    expect(state.clearLocalAuthSessionCalls).toBe(1);
    expect(state.sessionActive).toBe(false);
    expect(state.secureStore.has(APPLE_EXCHANGE_PENDING_KEY)).toBe(false);
    expect(isAppleExchangeRolledBack()).toBe(false);
    expect(isAppleExchangeCheckPending()).toBe(false);
    expect(isAppleExchangePending(state.sessionActive)).toBe(false);
    expect(getAppleSignInError()).toBe(APPLE_EXCHANGE_UNFINISHED_ERROR);

    // Tap gate becomes ready under signed-out policy, and SignInScreen renders the sign-in button.
    const exchangePending = isAppleExchangePending(state.sessionActive);
    expect(
      isNotificationTapGateReady({
        navigatorReady: true,
        cleanupPending: false,
        sessionPending: false,
        exchangePending,
        hasEffectiveSession: state.sessionActive,
        isSimulatorPreview: false,
        inAppReady: false,
      }),
    ).toBe(true);
    const showSignInButton = !exchangePending && !state.sessionActive;
    expect(showSignInButton).toBe(true);

    // Next app-active retries server sign-out best-effort using the captured provisional cookie.
    expect(hasPendingServerSignOut()).toBe(true);
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(retryPendingServerSignOut()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("https://shark.example.test/api/auth/sign-out", {
      method: "POST",
      credentials: "omit",
      headers: {
        "content-type": "application/json",
        cookie: "better-auth.session=synthetic",
        "expo-origin": "shark://",
      },
      body: "{}",
    });
    expect(hasPendingServerSignOut()).toBe(false);
  });

  it("on launch with pending marker + session: rolls back, clears marker, sets error, and never registers", async () => {
    state.secureStore.set(APPLE_EXCHANGE_PENDING_KEY, "1");
    state.sessionActive = true;

    // Before reconciliation finishes, exchange is pending so session is suppressed -> no registration.
    expect(isAppleExchangeCheckPending()).toBe(true);
    expect(isAppleExchangePending(true)).toBe(true);

    const result = await reconcilePendingAppleExchange(true);
    expect(result).toBe("rolled-back");
    expect(state.signOutCalls).toBe(1);
    expect(state.sessionActive).toBe(false);
    expect(state.secureStore.has(APPLE_EXCHANGE_PENDING_KEY)).toBe(false);
    expect(getAppleSignInError()).toBe(APPLE_EXCHANGE_UNFINISHED_ERROR);
    expect(isAppleExchangeCheckPending()).toBe(false);

    // Even if React's useSession() briefly still holds a truthy session for one tick,
    // isAppleExchangePending(true) remains true so registration never starts; once
    // session clears to false, gate releases cleanly.
    expect(isAppleExchangePending(true)).toBe(true);
    expect(isAppleExchangePending(false)).toBe(false);
    clearAppleExchangeRolledBack();
    expect(isAppleExchangePending(true)).toBe(false);
  });

  it("on launch with marker READ failure while a session exists: fails closed and rolls back as unfinished sign-in", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.secureReadErrorKeys.add(APPLE_EXCHANGE_PENDING_KEY);
    state.sessionActive = true;

    const result = await reconcilePendingAppleExchange(true);
    expect(result).toBe("rolled-back");
    expect(state.signOutCalls).toBe(1);
    expect(state.sessionActive).toBe(false);
    expect(getAppleSignInError()).toBe(APPLE_EXCHANGE_UNFINISHED_ERROR);
    expect(isAppleExchangeCheckPending()).toBe(false);
    expect(isAppleExchangePending(false)).toBe(false);
    warn.mockRestore();
  });

  it("on launch with pending marker and no session: clears marker without signing out or showing an error", async () => {
    state.secureStore.set(APPLE_EXCHANGE_PENDING_KEY, "1");
    state.sessionActive = false;

    const result = await reconcilePendingAppleExchange(false);
    expect(result).toBe("cleared-stale-marker");
    expect(state.signOutCalls).toBe(0);
    expect(state.secureStore.has(APPLE_EXCHANGE_PENDING_KEY)).toBe(false);
    expect(getAppleSignInError()).toBeNull();
    expect(isAppleExchangePending(false)).toBe(false);
  });

  it("on launch with established session and no marker: leaves session completely unaffected", async () => {
    state.sessionActive = true;

    const result = await reconcilePendingAppleExchange(true);
    expect(result).toBe("clean");
    expect(state.signOutCalls).toBe(0);
    expect(state.sessionActive).toBe(true);
    expect(getAppleSignInError()).toBeNull();
    expect(isAppleExchangePending(true)).toBe(false);
  });
});
