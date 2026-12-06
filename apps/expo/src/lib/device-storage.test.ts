import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  isDevice: true,
  value: "dev_123" as string | null,
  error: undefined as Error | undefined,
}));

vi.mock("expo-device", () => ({
  get isDevice() {
    return state.isDevice;
  },
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => {
    if (state.error) throw state.error;
    return state.value;
  }),
}));

import { readSecure } from "./device-storage";

const originalDev = (globalThis as { __DEV__?: boolean }).__DEV__;

afterEach(() => {
  state.isDevice = true;
  state.value = "dev_123";
  state.error = undefined;
  (globalThis as { __DEV__?: boolean }).__DEV__ = originalDev;
});

describe("readSecure", () => {
  it("returns the stored value when SecureStore succeeds", async () => {
    state.isDevice = true;
    state.value = "dev_saved";
    await expect(readSecure("hark.device.id", false)).resolves.toBe("dev_saved");
  });

  it("returns null on SecureStore error only in __DEV__ simulator preview mode", async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    state.isDevice = false;
    state.error = new Error("Keychain entitlement missing");
    await expect(readSecure("hark.device.id", true)).resolves.toBeNull();
  });

  it("rethrows SecureStore errors on physical devices", async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    state.isDevice = true;
    state.error = new Error("Keychain locked");
    await expect(readSecure("hark.device.id", true)).rejects.toThrow("Keychain locked");
  });

  it("rethrows SecureStore errors when preview mode is disabled or in production", async () => {
    (globalThis as { __DEV__?: boolean }).__DEV__ = true;
    state.isDevice = false;
    state.error = new Error("Keychain error");
    await expect(readSecure("hark.device.id", false)).rejects.toThrow("Keychain error");

    (globalThis as { __DEV__?: boolean }).__DEV__ = false;
    await expect(readSecure("hark.device.id", true)).rejects.toThrow("Keychain error");
  });
});
