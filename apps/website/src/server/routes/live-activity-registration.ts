import {
  type LiveActivityBackgroundTokenInput,
  type LiveActivityUpdateTokenInput,
  liveActivityBackgroundTokenSchema,
} from "@hark/contracts";
import { and, eq, ne } from "drizzle-orm";
import { Hono } from "hono";
import { db, type Executor } from "../db";
import { liveActivity, liveActivityDelivery, user } from "../db/schema";
import { isEmailAllowed } from "../lib/admission";
import { errorClass } from "../lib/error-class";
import { verifyLiveActivityRegistrationToken } from "../lib/live-activity-registration";
import { encryptLiveActivityToken } from "../lib/token";
import {
  reconcileRegisteredStart,
  registrableLiveActivityDelivery,
  replayLateTerminalDelivery,
} from "./activities";

type Registration =
  | { kind: "signed"; input: LiveActivityBackgroundTokenInput }
  | { kind: "session"; userId: string; input: LiveActivityUpdateTokenInput };

function registrationTarget(registration: Registration) {
  if (registration.kind === "signed") {
    return eq(liveActivityDelivery.id, registration.input.deliveryId);
  }
  const { deviceId, schemaVersion, activityId, nativeActivityId } = registration.input;
  const match = activityId
    ? eq(liveActivity.id, activityId)
    : nativeActivityId && eq(liveActivityDelivery.nativeActivityId, nativeActivityId);
  if (!match) return undefined;
  return and(
    eq(liveActivityDelivery.deviceId, deviceId),
    eq(liveActivity.userId, registration.userId),
    eq(liveActivity.schemaVersion, schemaVersion),
    eq(liveActivityDelivery.schemaVersion, schemaVersion),
    match,
  );
}

export function registerDeliveryToken(tx: Executor, registration: Registration) {
  const target = registrationTarget(registration);
  if (!target) return null;
  const now = new Date();
  const { nativeActivityId, updateToken } = registration.input;
  const candidate = tx
    .select({
      deliveryId: liveActivityDelivery.id,
      deliveryStatus: liveActivityDelivery.status,
      deviceId: liveActivityDelivery.deviceId,
      nativeActivityId: liveActivityDelivery.nativeActivityId,
      updateTokenUpdatedAt: liveActivityDelivery.updateTokenUpdatedAt,
      activityId: liveActivity.id,
      activityStatus: liveActivity.status,
      expiresAt: liveActivity.expiresAt,
      ownerEmail: user.email,
    })
    .from(liveActivityDelivery)
    .innerJoin(liveActivity, eq(liveActivity.id, liveActivityDelivery.activityId))
    .innerJoin(user, eq(liveActivity.userId, user.id))
    .where(and(target, registrableLiveActivityDelivery(now)))
    .get();
  if (!candidate) return null;
  if (
    registration.kind === "signed" &&
    (!isEmailAllowed(candidate.ownerEmail) ||
      !verifyLiveActivityRegistrationToken(
        registration.input.registrationToken,
        candidate.deliveryId,
        candidate.activityId,
        candidate.expiresAt,
      ))
  ) {
    return null;
  }

  const pin = nativeActivityId ?? candidate.nativeActivityId;
  // Only the delivery-bound signature can correct a stale pin from a legacy session upload.
  if (
    registration.kind === "session" &&
    candidate.nativeActivityId !== null &&
    candidate.nativeActivityId !== pin
  )
    return null;
  if (pin) {
    const other = tx
      .select({ id: liveActivityDelivery.id })
      .from(liveActivityDelivery)
      .where(
        and(
          eq(liveActivityDelivery.deviceId, candidate.deviceId),
          eq(liveActivityDelivery.nativeActivityId, pin),
          ne(liveActivityDelivery.id, candidate.deliveryId),
        ),
      )
      .get();
    if (other) return null;
  }

  const replayTerminal = candidate.activityStatus === "ended";
  tx.update(liveActivityDelivery)
    .set({
      nativeActivityId: pin,
      endReplayClaim: replayTerminal ? "pending" : null,
      updateTokenCiphertext: encryptLiveActivityToken(updateToken.toLowerCase()),
      updateTokenUpdatedAt: now,
      ...(registration.kind === "session" ? { environment: registration.input.environment } : {}),
      status: replayTerminal ? "ended" : "active",
      updatedAt: now,
    })
    .where(eq(liveActivityDelivery.id, candidate.deliveryId))
    .run();
  if (replayTerminal || candidate.deliveryStatus === "pending") {
    // Roll back only the repair. The token and any pending END claim must survive
    // so replay or startup can use the registration even if a count write fails.
    try {
      tx.transaction((savepoint) => reconcileRegisteredStart(savepoint, now, candidate));
    } catch (error) {
      console.error("[live-activity] Registration count repair failed", errorClass(error));
    }
  }
  return {
    activityId: candidate.activityId,
    deliveryId: candidate.deliveryId,
    replayTerminal,
  };
}

export const liveActivityRegistrationRoute = new Hono().post("/update-token", async (c) => {
  const parsed = liveActivityBackgroundTokenSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Invalid Live Activity token registration" }, 400);
  }
  const registered = db.transaction((tx) =>
    registerDeliveryToken(tx, { kind: "signed", input: parsed.data }),
  );
  if (!registered) return c.json({ error: "Live Activity delivery not found" }, 404);

  const replay = registered.replayTerminal
    ? await replayLateTerminalDelivery(registered.activityId, registered.deliveryId)
    : null;
  return c.json({
    ok: true,
    ...(registered.replayTerminal ? { replayedTerminal: replay !== null } : {}),
  });
});
