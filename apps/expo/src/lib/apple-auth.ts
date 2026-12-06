import * as AppleAuthentication from "expo-apple-authentication";
import * as Crypto from "expo-crypto";
import { useSyncExternalStore } from "react";
import { API_URL, authClient, getCookie } from "./auth";

/**
 * Reactive module-level Apple sign-in state.
 *
 * - `inProgress` stays `true` from the start of `signInWithApple()` until AFTER
 *   `/api/apple-auth/native-token` succeeds (or rollback `authClient.signOut()`
 *   finishes), so root layout and SignInScreen never trigger signed-in routing,
 *   device registration, or Live Activity sync on a provisional session.
 * - `lastError` is persisted before rollback `authClient.signOut()` so any
 *   remount caused by session rollback still renders the failure message on
 *   `SignInScreen`.
 */
let inProgress = false;
let lastError: string | null = null;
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

export function isAppleSignInInProgress(): boolean {
  return inProgress;
}

export function getAppleSignInError(): string | null {
  return lastError;
}

export function clearAppleSignInError(): void {
  if (lastError === null) return;
  lastError = null;
  notify();
}

export function useAppleSignInInProgress(): boolean {
  return useSyncExternalStore(subscribe, () => inProgress);
}

export function useAppleSignInError(): string | null {
  return useSyncExternalStore(subscribe, () => lastError);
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
    } catch (error) {
      // Persist the error BEFORE rolling back the provisional session so
      // SignInScreen still displays it even if the root stack remounts.
      lastError = formatAppleSignInError(error);
      notify();
      await authClient.signOut().catch(() => undefined);
      throw error;
    }

    lastError = null;
    return "signed-in";
  } finally {
    inProgress = false;
    notify();
  }
}
