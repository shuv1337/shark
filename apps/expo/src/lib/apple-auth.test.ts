import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  signInSocialCalls: [] as unknown[],
  signOutCalls: 0,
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

vi.mock("./auth", () => ({
  API_URL: "https://shark.example.test",
  getCookie: () => (state.sessionActive ? "better-auth.session=synthetic" : ""),
  authClient: {
    signIn: {
      social: async (input: unknown) => {
        state.signInSocialCalls.push(input);
        state.sessionActive = true;
        return { data: { user: { id: "user_provisional" } }, error: null };
      },
    },
    signOut: async () => {
      state.signOutCalls += 1;
      state.sessionActive = false;
      return { data: { success: true }, error: null };
    },
  },
}));

import {
  clearAppleSignInError,
  getAppleSignInError,
  isAppleSignInInProgress,
  signInWithApple,
} from "./apple-auth";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  state.signInSocialCalls.length = 0;
  state.signOutCalls = 0;
  state.registerDeviceCalls = 0;
  state.sessionActive = false;
  state.nativeTokenStatus = 200;
  state.nativeTokenBody = { ok: true };
  state.onNativeTokenFetch = null;
  clearAppleSignInError();
});

describe("Apple sign-in provisional session and rollback error preservation", () => {
  it("keeps inProgress true during provisional session, blocks registration, rolls back on exchange failure, and preserves error across rollback sign-out", async () => {
    const observedSnapshots: Array<{
      phase: string;
      sessionActive: boolean;
      inProgress: boolean;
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

    // During provisional session, effectiveSignedIn stayed false -> no registration.
    expect(observedSnapshots[0]).toEqual({
      phase: "during-exchange",
      sessionActive: true,
      inProgress: true,
      effectiveSignedIn: false,
      error: null,
    });
    // Rollback sign-out ran, session is cleared, no device registration ran,
    // and the module-level error store kept the message for SignInScreen.
    expect(state.signOutCalls).toBe(1);
    expect(state.registerDeviceCalls).toBe(0);
    expect(isAppleSignInInProgress()).toBe(false);
    expect(getAppleSignInError()).toBe("Could not store Apple revocation token");
  });

  it("clears inProgress and error only after native-token exchange succeeds", async () => {
    globalThis.fetch = vi.fn(async () => {
      expect(isAppleSignInInProgress()).toBe(true);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      } as Response;
    }) as typeof fetch;

    await expect(signInWithApple()).resolves.toBe("signed-in");
    expect(isAppleSignInInProgress()).toBe(false);
    expect(getAppleSignInError()).toBeNull();
    expect(state.signOutCalls).toBe(0);
  });
});
