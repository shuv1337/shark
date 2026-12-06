import { expoClient } from "@better-auth/expo/client";
import type { BetterAuthClientPlugin } from "better-auth";
import { createAuthClient } from "better-auth/react";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { resolveApiUrl } from "./api-url";

/**
 * In development point this at your machine's LAN address so the device or
 * simulator can reach the Hono API, e.g. EXPO_PUBLIC_API_URL=http://192.168.1.20:8787
 */
export const API_URL = resolveApiUrl(
  process.env.EXPO_PUBLIC_API_URL,
  typeof __DEV__ !== "undefined" && __DEV__,
);

export interface AuthStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

/**
 * Read-only discard storage used exclusively in unsigned simulator preview
 * builds where Keychain entitlements are unavailable. Credential writes are
 * never retained in memory or on disk.
 */
export const previewDiscardStorage: AuthStorage = {
  getItem: () => null,
  setItem: () => {},
};

const KEYCHAIN_PROBE_KEY = "hark.auth.keychainProbe";

export function isUnsignedSimulatorPreview(
  probe: () => string | null = () => SecureStore.getItem(KEYCHAIN_PROBE_KEY),
): boolean {
  if (typeof __DEV__ === "undefined" || !__DEV__ || Device.isDevice) return false;
  try {
    probe();
    return false;
  } catch {
    return true;
  }
}

export function resolveAuthStorage(probe?: () => string | null): {
  storage: AuthStorage;
  anonymousPreview: boolean;
} {
  if (isUnsignedSimulatorPreview(probe)) {
    return { storage: previewDiscardStorage, anonymousPreview: true };
  }
  return { storage: SecureStore, anonymousPreview: false };
}

const { storage, anonymousPreview } = resolveAuthStorage();

export const AUTH_STORAGE_PREFIX = "hark";
/** Storage keys used by `@better-auth/expo` (`expoClient` in `@better-auth/expo/dist/client.js`). */
export const AUTH_COOKIE_STORAGE_KEY = `${AUTH_STORAGE_PREFIX}_cookie`;
export const AUTH_SESSION_DATA_STORAGE_KEY = `${AUTH_STORAGE_PREFIX}_session_data`;
/** Chunk marker written by `@better-auth/expo`'s `storageAdapter` for oversized values (`\x01ba-chunks:<count>`). */
const BETTER_AUTH_CHUNK_MARKER = `${String.fromCharCode(1)}ba-chunks:`;

// The cast works around a known @better-auth/expo type mismatch against
// better-auth's BetterAuthClientPlugin (see better-auth #2031); the plugin is
// correct at runtime.
const expoPlugin = expoClient({
  scheme: "shark",
  storagePrefix: AUTH_STORAGE_PREFIX,
  storage,
}) as unknown as BetterAuthClientPlugin;

export const authClient = createAuthClient({
  baseURL: API_URL,
  plugins: [expoPlugin],
});

async function deleteExpoAuthStorageEntry(key: string): Promise<void> {
  const raw = await SecureStore.getItemAsync(key).catch(() => null);
  if (raw?.startsWith(BETTER_AUTH_CHUNK_MARKER)) {
    const count = Number(raw.slice(BETTER_AUTH_CHUNK_MARKER.length));
    if (Number.isInteger(count) && count > 0) {
      await Promise.allSettled(
        Array.from({ length: count }, (_, index) => SecureStore.deleteItemAsync(`${key}.${index}`)),
      );
    }
  }
  await SecureStore.deleteItemAsync(key).catch(() => {});
}

/**
 * Force-clears Better Auth's local Expo client state when a server sign-out
 * request fails during provisional-session rollback: deletes the client's
 * stored cookie and session-cache keys (including any chunked entries) in
 * SecureStore and resets the Better Auth session atom to `null`.
 */
export async function clearLocalAuthSession(): Promise<void> {
  if (!anonymousPreview) {
    await Promise.allSettled([
      deleteExpoAuthStorageEntry(AUTH_COOKIE_STORAGE_KEY),
      deleteExpoAuthStorageEntry(AUTH_SESSION_DATA_STORAGE_KEY),
    ]);
  }
  const sessionAtom = (
    authClient as unknown as {
      $store?: {
        atoms?: {
          session?: {
            get: () => Record<string, unknown>;
            set: (value: Record<string, unknown>) => void;
          };
        };
      };
    }
  ).$store?.atoms?.session;
  if (
    sessionAtom &&
    typeof sessionAtom.get === "function" &&
    typeof sessionAtom.set === "function"
  ) {
    sessionAtom.set({
      ...sessionAtom.get(),
      data: null,
      error: null,
      isPending: false,
    });
  }
}

/** Session cookie header value managed by the Better Auth Expo plugin. */
export function getCookie(): string {
  if (anonymousPreview) return "";
  return (authClient as unknown as { getCookie: () => string }).getCookie();
}

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
}

const ANONYMOUS_PREVIEW_SESSION: { data: { user: SessionUser } | null; isPending: boolean } = {
  data: null,
  isPending: false,
};

/** Typed wrapper around useSession (plugin cast above erases inference). */
export const useSession: () => { data: { user: SessionUser } | null; isPending: boolean } =
  anonymousPreview
    ? () => ANONYMOUS_PREVIEW_SESSION
    : () =>
        authClient.useSession() as unknown as {
          data: { user: SessionUser } | null;
          isPending: boolean;
        };
