import * as AppleAuthentication from "expo-apple-authentication";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useSyncExternalStore } from "react";
import { API_URL, authClient, getCookie } from "./auth";
import { readSecure } from "./device-storage";

/**
 * Non-secret SecureStore marker persisted before `authClient.signIn.social`
 * and cleared only after `/api/apple-auth/native-token` succeeds or rollback
 * `authClient.signOut()` finishes. If the app crashes mid-exchange, the next
 * launch detects marker + session and rolls back the provisional session.
 */
export const APPLE_EXCHANGE_PENDING_KEY = "hark.auth.appleExchangePending.v1";

/** User-facing error shown when launch detects and rolls back an unfinished Apple sign-in. */
export const APPLE_EXCHANGE_UNFINISHED_ERROR = "Sign-in didn't finish. Try again.";

export type AppleExchangeReconcileResult = "clean" | "cleared-stale-marker" | "rolled-back";

/**
 * Reactive module-level Apple sign-in state.
 *
 * - `inProgress` stays `true` from the start of `signInWithApple()` until AFTER
 *   `/api/apple-auth/native-token` succeeds (or rollback `authClient.signOut()`
 *   finishes), so root layout, SignInScreen, and the notification tap gate
 *   never treat a provisional session as ready or trigger device registration.
 * - `exchangeCheckPending` stays `true` on launch until
 *   `reconcilePendingAppleExchange()` inspects `APPLE_EXCHANGE_PENDING_KEY` and
 *   completes any rollback.
 * - `exchangeRolledBack` stays `true` after a rollback until `useSession()`
 *   observes `null` (or a new `signInWithApple()` starts), preventing a brief
 *   render frame where a stale session hook value could trigger registration.
 * - `lastError` is persisted before rollback `authClient.signOut()` so any
 *   remount caused by session rollback still renders the failure message on
 *   `SignInScreen`.
 */
let inProgress = false;
let exchangeCheckPending = true;
let exchangeRolledBack = false;
let lastError: string | null = null;
let reconciled = false;
let lastReconcileResult: AppleExchangeReconcileResult = "clean";
let reconcilePromise: Promise<AppleExchangeReconcileResult> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function setPendingExchangeMarker(): Promise<void> {
  await SecureStore.setItemAsync(APPLE_EXCHANGE_PENDING_KEY, "1");
}

async function clearPendingExchangeMarker(): Promise<void> {
  await SecureStore.deleteItemAsync(APPLE_EXCHANGE_PENDING_KEY).catch(() => {});
}

async function signOutProvisionalSession(): Promise<boolean> {
  try {
    const result = await authClient.signOut();
    return !(result && typeof result === "object" && "error" in result && result.error);
  } catch {
    return false;
  }
}

export function isAppleSignInInProgress(): boolean {
  return inProgress;
}

export function isAppleExchangeCheckPending(): boolean {
  return exchangeCheckPending;
}

export function isAppleExchangeRolledBack(): boolean {
  return exchangeRolledBack;
}

/**
 * True whenever an Apple sign-in exchange (live or persisted launch marker) is
 * unresolved or its rollback has not yet cleared the session hook.
 */
export function isAppleExchangePending(hasSession = false): boolean {
  return inProgress || exchangeCheckPending || (exchangeRolledBack && hasSession);
}

export function clearAppleExchangeRolledBack(): void {
  if (!exchangeRolledBack) return;
  exchangeRolledBack = false;
  notify();
}

export function getAppleSignInError(): string | null {
  return lastError;
}

export function clearAppleSignInError(): void {
  if (lastError === null) return;
  lastError = null;
  notify();
}

/** Resets launch reconciliation state between unit tests. */
export function resetAppleExchangeStateForTest(): void {
  inProgress = false;
  exchangeCheckPending = true;
  exchangeRolledBack = false;
  lastError = null;
  reconciled = false;
  lastReconcileResult = "clean";
  reconcilePromise = null;
  notify();
}

export function useAppleSignInInProgress(): boolean {
  return useSyncExternalStore(subscribe, () => inProgress);
}

export function useAppleExchangeCheckPending(): boolean {
  return useSyncExternalStore(subscribe, () => exchangeCheckPending);
}

export function useAppleExchangeRolledBack(): boolean {
  return useSyncExternalStore(subscribe, () => exchangeRolledBack);
}

export function useAppleSignInError(): string | null {
  return useSyncExternalStore(subscribe, () => lastError);
}

/**
 * Runs once on launch after the auth session resolves:
 * - Marker + session -> unfinished sign-in: sets `APPLE_EXCHANGE_UNFINISHED_ERROR`,
 *   rolls back via `authClient.signOut()`, clears the marker, and suppresses the
 *   session so registration never runs.
 * - Marker without session -> clears the stale marker without error.
 * - No marker -> no-op; established sessions are unaffected.
 */
export function reconcilePendingAppleExchange(
  hasSession: boolean,
): Promise<AppleExchangeReconcileResult> {
  if (reconciled) return Promise.resolve(lastReconcileResult);
  if (reconcilePromise) return reconcilePromise;

  const task = (async (): Promise<AppleExchangeReconcileResult> => {
    let marker: string | null = null;
    try {
      marker = await readSecure(APPLE_EXCHANGE_PENDING_KEY);
    } catch (error) {
      console.warn("Could not read Apple exchange marker:", error);
      reconciled = true;
      lastReconcileResult = "clean";
      exchangeCheckPending = false;
      notify();
      return "clean";
    }

    if (!marker) {
      reconciled = true;
      lastReconcileResult = "clean";
      exchangeCheckPending = false;
      notify();
      return "clean";
    }

    if (!hasSession) {
      await clearPendingExchangeMarker();
      reconciled = true;
      lastReconcileResult = "cleared-stale-marker";
      exchangeCheckPending = false;
      notify();
      return "cleared-stale-marker";
    }

    lastError = APPLE_EXCHANGE_UNFINISHED_ERROR;
    exchangeRolledBack = true;
    notify();

    const rolledBack = await signOutProvisionalSession();
    if (rolledBack) {
      await clearPendingExchangeMarker();
    }

    reconciled = true;
    lastReconcileResult = "rolled-back";
    exchangeCheckPending = false;
    notify();
    return "rolled-back";
  })();

  reconcilePromise = task.finally(() => {
    if (reconcilePromise === task) reconcilePromise = null;
  });
  return reconcilePromise;
}

/**
 * Formats an Apple sign-in failure into user-facing copy. Native `ERR_*` codes
 * carry raw Swift exception strings and are replaced with a plain sentence.
 */
export function formatAppleSignInError(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  if (typeof code === "string" && code.startsWith("ERR_")) {
    return "Couldn’t sign in with Apple. Try again.";
  }
  if (error instanceof Error && error.message) return error.message;
  return "Couldn’t sign in with Apple. Try again.";
}

function randomHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function randomToken(): Promise<string> {
  return randomHex(await Crypto.getRandomBytesAsync(32));
}

export function isAppleSignInCancellation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ERR_REQUEST_CANCELED"
  );
}

export async function signInWithApple(): Promise<"signed-in" | "cancelled"> {
  inProgress = true;
  exchangeRolledBack = false;
  lastError = null;
  notify();

  try {
    const [nonce, state] = await Promise.all([randomToken(), randomToken()]);
    let credential: AppleAuthentication.AppleAuthenticationCredential;
    try {
      credential = await AppleAuthentication.signInAsync({
        nonce,
        state,
        requestedScopes: [
          AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
          AppleAuthentication.AppleAuthenticationScope.EMAIL,
        ],
      });
    } catch (error) {
      if (isAppleSignInCancellation(error)) return "cancelled";
      lastError = formatAppleSignInError(error);
      throw error;
    }

    if (credential.state !== state) {
      const error = new Error("Apple sign-in state did not match");
      lastError = formatAppleSignInError(error);
      throw error;
    }
    if (!credential.identityToken || !credential.authorizationCode) {
      const error = new Error("Apple did not return the credentials needed to sign in");
      lastError = formatAppleSignInError(error);
      throw error;
    }

    const firstName = credential.fullName?.givenName ?? undefined;
    const lastName = credential.fullName?.familyName ?? undefined;
    await setPendingExchangeMarker();

    let socialSucceeded = false;
    try {
      const result = await authClient.signIn.social({
        provider: "apple",
        callbackURL: "/home",
        idToken: {
          token: credential.identityToken,
          nonce,
          user:
            firstName || lastName || credential.email
              ? {
                  name: { firstName, lastName },
                  email: credential.email ?? undefined,
                }
              : undefined,
        },
      });
      if (result.error) {
        const error = new Error(result.error.message ?? "Apple sign-in failed");
        lastError = formatAppleSignInError(error);
        await clearPendingExchangeMarker();
        throw error;
      }
      socialSucceeded = true;
    } catch (error) {
      if (!socialSucceeded) {
        if (lastError === null) lastError = formatAppleSignInError(error);
        await clearPendingExchangeMarker();
      }
      throw error;
    }

    try {
      const response = await fetch(`${API_URL}/api/apple-auth/native-token`, {
        method: "POST",
        credentials: "omit",
        headers: {
          "content-type": "application/json",
          cookie: getCookie(),
        },
        body: JSON.stringify({
          authorizationCode: credential.authorizationCode,
          identityToken: credential.identityToken,
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? "Could not secure Apple account deletion access");
      }
      await clearPendingExchangeMarker();
    } catch (error) {
      // Persist the error BEFORE rolling back the provisional session so
      // SignInScreen still displays it even if the root stack remounts.
      lastError = formatAppleSignInError(error);
      exchangeRolledBack = true;
      notify();
      const rolledBack = await signOutProvisionalSession();
      if (rolledBack) {
        await clearPendingExchangeMarker();
      }
      throw error;
    }

    lastError = null;
    return "signed-in";
  } finally {
    inProgress = false;
    notify();
  }
}
