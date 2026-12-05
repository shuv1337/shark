import { liveActivityBackgroundTokenSchema } from "@hark/contracts";
import { and, eq, gt, ne } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db";
import { liveActivity, liveActivityDelivery, user } from "../db/schema";
import { isEmailAllowed } from "../lib/admission";
import { verifyLiveActivityRegistrationToken } from "../lib/live-activity-registration";
import { encryptLiveActivityToken } from "../lib/token";
import { registrableLiveActivityDelivery, replayLateTerminalDelivery } from "./activities";

export const liveActivityRegistrationRoute = new Hono().post("/update-token", async (c) => {
  const parsed = liveActivityBackgroundTokenSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Invalid Live Activity token registration" }, 400);
  }

  const now = new Date();
  const registered = db.transaction((tx) => {
    const candidate = tx
      .select({
        deliveryId: liveActivityDelivery.id,
        deviceId: liveActivityDelivery.deviceId,
        nativeActivityId: liveActivityDelivery.nativeActivityId,
        activityId: liveActivity.id,
        activityStatus: liveActivity.status,
        expiresAt: liveActivity.expiresAt,
        ownerEmail: user.email,
      })
      .from(liveActivityDelivery)
      .innerJoin(liveActivity, eq(liveActivity.id, liveActivityDelivery.activityId))
      .innerJoin(user, eq(liveActivity.userId, user.id))
      .where(
        and(
          eq(liveActivityDelivery.id, parsed.data.deliveryId),
          registrableLiveActivityDelivery(),
          gt(liveActivity.expiresAt, now),
        ),
      )
      .get();
    if (
      !candidate ||
      !isEmailAllowed(candidate.ownerEmail) ||
      !verifyLiveActivityRegistrationToken(
        parsed.data.registrationToken,
        candidate.deliveryId,
        candidate.activityId,
        candidate.expiresAt,
      )
    ) {
      return null;
    }
    // Binds an unset native ID or rotates the same one; never rebinds a delivery to a
    // different native activity, or takes a native ID another delivery on the device holds.
    if (
      candidate.nativeActivityId !== null &&
      candidate.nativeActivityId !== parsed.data.nativeActivityId
    ) {
      return null;
    }
    const claimed = tx
      .select({ id: liveActivityDelivery.id })
      .from(liveActivityDelivery)
      .where(
        and(
          eq(liveActivityDelivery.deviceId, candidate.deviceId),
          eq(liveActivityDelivery.nativeActivityId, parsed.data.nativeActivityId),
          ne(liveActivityDelivery.id, candidate.deliveryId),
        ),
      )
      .get();
    if (claimed) return null;

    tx.update(liveActivityDelivery)
      .set({
        nativeActivityId: parsed.data.nativeActivityId,
        updateTokenCiphertext: encryptLiveActivityToken(parsed.data.updateToken.toLowerCase()),
        updateTokenUpdatedAt: now,
        status: candidate.activityStatus === "ended" ? "ended" : "active",
        updatedAt: now,
      })
      .where(eq(liveActivityDelivery.id, candidate.deliveryId))
      .run();
    return {
      activityId: candidate.activityId,
      deliveryId: candidate.deliveryId,
      replayTerminal: candidate.activityStatus === "ended",
    };
  });
  if (!registered) return c.json({ error: "Live Activity delivery not found" }, 404);

  const replay = registered.replayTerminal
    ? await replayLateTerminalDelivery(registered.activityId, registered.deliveryId)
    : null;
  return c.json({
    ok: true,
    ...(registered.replayTerminal ? { replayedTerminal: replay !== null } : {}),
  });
});
