import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { isSimulatorPreview } from "./inbox-preview";

export const EXPO_TOKEN_KEY = "hark.device.expoPushToken";
export const APNS_TOKEN_KEY = "hark.device.apnsToken";
export const REGISTRATION_IN_FLIGHT_KEY = "hark.device.registrationInFlight";
export const UNREGISTER_PROOF_KEY = "hark.device.unregisterProof";
export const PENDING_UNREGISTER_KEY = "hark.device.pendingUnregister";

/**
 * Reads a SecureStore value. Returns `null` on error ONLY in unsigned
 * simulator preview mode (`__DEV__ && !Device.isDevice` with preview fixtures
 * enabled); everywhere else (including physical devices and release builds) it
 * rethrows so storage failures are never mistaken for an unregistered device.
 */
export async function readSecure(
  key: string,
  previewEnabled = isSimulatorPreview,
): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key);
  } catch (error) {
    if (typeof __DEV__ !== "undefined" && __DEV__ && !Device.isDevice && previewEnabled) {
      return null;
    }
    throw error;
  }
}
