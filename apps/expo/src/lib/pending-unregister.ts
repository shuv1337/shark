import { type DeviceUnregisterProof, deviceUnregisterProofSchema } from "@hark/contracts";
import * as SecureStore from "expo-secure-store";
import { PENDING_UNREGISTER_KEY, readSecure } from "./device-storage";

const MAX_PENDING = 4;
const MAX_RETRIES = 3;

interface Pending {
  proof: DeviceUnregisterProof;
  retries: number;
}

function decodePending(raw: string | null): Pending[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    const entries = Array.isArray(value) ? value : [{ proof: value, retries: 0 }];
    return entries.slice(-MAX_PENDING).flatMap((entry) => {
      const parsed = deviceUnregisterProofSchema.safeParse(entry?.proof);
      const retries = entry?.retries;
      return parsed.success && Number.isInteger(retries) && retries >= 0 && retries <= MAX_RETRIES
        ? [{ proof: parsed.data, retries }]
        : [];
    });
  } catch {
    return [];
  }
}

let pendingWrite = Promise.resolve();

function updatePending(change: (entries: Pending[]) => Pending[]): Promise<Pending[]> {
  const result = pendingWrite.then(async () => {
    const raw = await readSecure(PENDING_UNREGISTER_KEY);
    const entries = decodePending(raw);
    const next = change(entries);
    if (next.length) {
      await SecureStore.setItemAsync(PENDING_UNREGISTER_KEY, JSON.stringify(next));
    } else if (raw !== null) {
      await SecureStore.deleteItemAsync(PENDING_UNREGISTER_KEY);
    }
    return next;
  });
  pendingWrite = result.then(
    () => {},
    () => {},
  );
  return result;
}

export async function recordUnregisterResult(
  proof: DeviceUnregisterProof,
  outcome: "done" | "retry",
) {
  await updatePending((entries) => {
    const matches = (item: Pending) =>
      item.proof.deviceId === proof.deviceId &&
      item.proof.unregisterSecret === proof.unregisterSecret;
    if (outcome === "done") return entries.filter((item) => !matches(item));
    if (entries.some(matches)) return entries;
    return [...entries, { proof, retries: 0 }].slice(-MAX_PENDING);
  });
}

export async function claimUnregisterRetries() {
  // A final claim survives interruption until the caller records its outcome.
  const claimed = await updatePending((entries) =>
    entries.map(({ proof, retries }) => ({ proof, retries: Math.min(retries + 1, MAX_RETRIES) })),
  );
  return claimed.map(({ proof, retries }) => ({ proof, final: retries === MAX_RETRIES }));
}
