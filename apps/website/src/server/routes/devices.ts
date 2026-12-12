import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type DeviceDto,
  type DeviceRegisterResponse,
  deviceRegisterSchema,
  deviceUnregisterProofSchema,
  deviceUnregisterSchema,
  LIVE_ACTIVITY_SCHEMA_VERSION,
  liveActivityPushToStartTokenSchema,
  liveActivityUpdateTokenSchema,
} from "@hark/contracts";
import { and, count, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { db } from "../db";
import {
  device,
  liveActivity,
  liveActivityDelivery,
  macosDevice,
  user as userTable,
  webPushSubscription,
} from "../db/schema";
import { track } from "../lib/analytics";
import { getBilling } from "../lib/billing";
import { newId } from "../lib/id";
import { buildWelcomePushMessages, sendPushMessages } from "../lib/push";
import { isSameOrigin } from "../lib/same-origin";
import { encryptLiveActivityToken } from "../lib/token";
import {
  type AgentEnv,
  type AuthedEnv,
  requireApiToken,
  requireAuth,
  requireScopes,
} from "../middleware";
import { replayLateTerminalDelivery, unsentTerminalDelivery } from "./activities";
import { rateLimited, requestKey } from "./device-authorization";

/**
 * Whether a registration may move a device row off another account. A push
 * token alone is not proof of holding the phone (it can leak through logs or
 * another app), so it never moves a device by itself, however long the row
 * has sat unused. The phone proves itself with the APNs token it registered
 * with. A row without one can only be taken over once Expo has reported its
 * push token as no longer registered (`active` is cleared only on a
 * `DeviceNotRegistered` ticket), since nobody else can receive pushes on it.
 */
function mayClaimDevice(
  previous: { active: boolean; apnsToken: string | null },
  apnsToken: string | undefined,
): "apns_token" | "unregistered" | null {
  if (previous.apnsToken !== null) {
    return apnsToken === previous.apnsToken ? "apns_token" : null;
  }
  return previous.active ? null : "unregistered";
}

const deviceOwnedElsewhereError =
  "This device is registered to another SHark account. Sign out of SHark there first.";

function toDto(row: typeof device.$inferSelect): DeviceDto {
  return {
    id: row.id,
    platform: "ios",
    deviceName: row.deviceName,
    active: row.active,
    liveActivitiesCapable: Boolean(row.liveActivityPushToStartTokenCiphertext),
    liveActivityTokenEnvironment:
      row.liveActivityTokenEnvironment === "sandbox" ||
      row.liveActivityTokenEnvironment === "production"
        ? row.liveActivityTokenEnvironment
        : null,
    liveActivityTokenUpdatedAt: row.liveActivityTokenUpdatedAt?.toISOString() ?? null,
    interactiveLiveActivitiesCapable: row.liveActivityInteractionVersion === 1,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

function webToDto(row: typeof webPushSubscription.$inferSelect): DeviceDto {
  return {
    id: row.id,
    platform: "web",
    deviceName: row.deviceName,
    active: row.active,
    liveActivitiesCapable: false,
    liveActivityTokenEnvironment: null,
    liveActivityTokenUpdatedAt: null,
    interactiveLiveActivitiesCapable: false,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

function macosToDto(row: typeof macosDevice.$inferSelect): DeviceDto {
  return {
    id: row.id,
    platform: "macos",
    deviceName: row.deviceName,
    active: row.active,
    liveActivitiesCapable: false,
    liveActivityTokenEnvironment: null,
    liveActivityTokenUpdatedAt: null,
    interactiveLiveActivitiesCapable: false,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

async function listDevices(userId: string): Promise<DeviceDto[]> {
  const [rows, webRows, macosRows] = await Promise.all([
    db.select().from(device).where(eq(device.userId, userId)).orderBy(desc(device.lastSeenAt)),
    db
      .select()
      .from(webPushSubscription)
      .where(eq(webPushSubscription.userId, userId))
      .orderBy(desc(webPushSubscription.lastSeenAt)),
    db
      .select()
      .from(macosDevice)
      .where(eq(macosDevice.userId, userId))
      .orderBy(desc(macosDevice.lastSeenAt)),
  ]);
  return [...rows.map(toDto), ...webRows.map(webToDto), ...macosRows.map(macosToDto)].sort(
    (a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt),
  );
}

async function removeDeviceForUser(userId: string, id: string): Promise<boolean> {
  const [removed, removedWeb, removedMacos] = await Promise.all([
    db
      .delete(device)
      .where(and(eq(device.userId, userId), eq(device.id, id)))
      .returning({ id: device.id }),
    db
      .delete(webPushSubscription)
      .where(and(eq(webPushSubscription.userId, userId), eq(webPushSubscription.id, id)))
      .returning({ id: webPushSubscription.id }),
    db
      .delete(macosDevice)
      .where(and(eq(macosDevice.userId, userId), eq(macosDevice.id, id)))
      .returning({ id: macosDevice.id }),
  ]);
  if (removed.length > 0 || removedWeb.length > 0 || removedMacos.length > 0) {
    track({
      name: "device_unregistered",
      userId: userId,
      deviceId: removed[0]?.id ?? removedWeb[0]?.id ?? removedMacos[0]?.id ?? null,
      outcome: "by_id",
      value: removed.length + removedWeb.length + removedMacos.length,
    });
  }

  return removed.length + removedWeb.length + removedMacos.length > 0;
}

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

function unregisterDigest(secret: string) {
  return createHash("sha256").update(secret).digest();
}

export const devicesRoute = new Hono<AuthedEnv>()
  .post("/unregister", bodyLimit({ maxSize: 1024 }), async (c) => {
    if (rateLimited("device-unregister", requestKey(c), 30)) {
      c.header("Retry-After", "60");
      return c.json({ error: "rate_limited" }, 429);
    }
    const proof = deviceUnregisterProofSchema.safeParse(await c.req.json().catch(() => null));
    if (!proof.success) return c.json({ error: "Invalid unregister proof" }, 400);
    const { deviceId, unregisterSecret } = proof.data;
    const digest = unregisterDigest(unregisterSecret);
    const row = db
      .select({ hash: device.unregisterSecretHash })
      .from(device)
      .where(eq(device.id, deviceId))
      .get();
    const expected = row?.hash ? Buffer.from(row.hash, "hex") : Buffer.alloc(digest.length);
    if (expected.length === digest.length && timingSafeEqual(digest, expected) && row?.hash) {
      const removed = db
        .delete(device)
        .where(and(eq(device.id, deviceId), eq(device.unregisterSecretHash, row.hash)))
        .returning({ userId: device.userId })
        .get();
      if (removed) {
        track({
          name: "device_unregistered",
          userId: removed.userId,
          deviceId,
          outcome: "by_proof",
          value: 1,
        });
      }
    }
    return c.json({ ok: true });
  })
  .use("*", requireAuth)
  .get("/", async (c) => {
    return c.json({ devices: await listDevices(c.get("user").id) });
  })
  .post("/live-activity/push-to-start", async (c) => {
    const parsed = liveActivityPushToStartTokenSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return c.json(
        { error: "Invalid push-to-start token registration", issues: parsed.error.issues },
        400,
      );
    }
    const now = new Date();
    const [registered] = await db
      .update(device)
      .set({
        liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken(
          parsed.data.pushToStartToken.toLowerCase(),
        ),
        liveActivityTokenEnvironment: parsed.data.environment,
        liveActivitySchemaVersion: parsed.data.schemaVersion,
        liveActivityTokenUpdatedAt: now,
        lastSeenAt: now,
      })
      .where(
        and(
          eq(device.id, parsed.data.deviceId),
          eq(device.userId, c.get("user").id),
          eq(device.active, true),
        ),
      )
      .returning({ id: device.id, updatedAt: device.liveActivityTokenUpdatedAt });
    if (!registered) return c.json({ error: "Device not found" }, 404);
    return c.json({ deviceId: registered.id, updatedAt: registered.updatedAt?.toISOString() });
  })
  .post("/live-activity/update-token", async (c) => {
    const parsed = liveActivityUpdateTokenSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: "Invalid Live Activity token registration", issues: parsed.error.issues },
        400,
      );
    }
    const userId = c.get("user").id;
    const result = db.transaction((tx) => {
      const registeredDevice = tx
        .select({ id: device.id })
        .from(device)
        .where(
          and(
            eq(device.id, parsed.data.deviceId),
            eq(device.userId, userId),
            eq(device.active, true),
          ),
        )
        .get();
      if (!registeredDevice) return { kind: "device-not-found" } as const;

      const activeCandidate = inArray(liveActivity.status, ["starting", "active", "partial"]);
      const lateTerminalCandidate = and(
        eq(liveActivity.status, "ended"),
        eq(liveActivityDelivery.status, "ended"),
        eq(liveActivityDelivery.lastEvent, "end"),
        unsentTerminalDelivery(),
        isNull(liveActivityDelivery.updateTokenCiphertext),
      );
      const candidateWhere = [
        eq(liveActivityDelivery.deviceId, registeredDevice.id),
        eq(liveActivity.userId, userId),
        eq(liveActivity.schemaVersion, parsed.data.schemaVersion),
        eq(liveActivityDelivery.schemaVersion, parsed.data.schemaVersion),
        or(activeCandidate, lateTerminalCandidate),
      ];
      if (parsed.data.activityId) candidateWhere.push(eq(liveActivity.id, parsed.data.activityId));
      let candidates: Array<{ id: string; activityId: string; activityStatus: string }> = [];
      if (parsed.data.nativeActivityId) {
        const exact = tx
          .select({
            id: liveActivityDelivery.id,
            activityId: liveActivityDelivery.activityId,
            activityStatus: liveActivity.status,
          })
          .from(liveActivityDelivery)
          .innerJoin(liveActivity, eq(liveActivity.id, liveActivityDelivery.activityId))
          .where(
            and(
              ...candidateWhere,
              eq(liveActivityDelivery.nativeActivityId, parsed.data.nativeActivityId),
            ),
          )
          .get();
        if (exact) candidates = [exact];
      }
      if (candidates.length === 0) {
        candidates = tx
          .select({
            id: liveActivityDelivery.id,
            activityId: liveActivityDelivery.activityId,
            activityStatus: liveActivity.status,
          })
          .from(liveActivityDelivery)
          .innerJoin(liveActivity, eq(liveActivity.id, liveActivityDelivery.activityId))
          .where(
            and(
              ...candidateWhere,
              parsed.data.nativeActivityId
                ? isNull(liveActivityDelivery.nativeActivityId)
                : isNull(liveActivityDelivery.updateTokenCiphertext),
            ),
          )
          .limit(2)
          .all();
      }
      if (candidates.length === 0) return { kind: "delivery-not-found" } as const;
      if (candidates.length > 1) return { kind: "ambiguous" } as const;
      const candidate = candidates[0];
      if (!candidate) return { kind: "delivery-not-found" } as const;
      const now = new Date();
      tx.update(liveActivityDelivery)
        .set({
          nativeActivityId: parsed.data.nativeActivityId ?? null,
          updateTokenCiphertext: encryptLiveActivityToken(parsed.data.updateToken.toLowerCase()),
          updateTokenUpdatedAt: now,
          environment: parsed.data.environment,
          schemaVersion: LIVE_ACTIVITY_SCHEMA_VERSION,
          status: candidate.activityStatus === "ended" ? "ended" : "active",
          updatedAt: now,
        })
        .where(eq(liveActivityDelivery.id, candidate.id))
        .run();
      return {
        kind: "registered",
        activityId: candidate.activityId,
        deviceId: registeredDevice.id,
        deliveryId: candidate.id,
        replayTerminal: candidate.activityStatus === "ended",
      } as const;
    });
    if (result.kind === "device-not-found") return c.json({ error: "Device not found" }, 404);
    if (result.kind === "delivery-not-found") {
      return c.json({ error: "Live Activity delivery not found" }, 404);
    }
    if (result.kind === "ambiguous") {
      return c.json(
        {
          error:
            "Activity token association is ambiguous; reopen SHark after other pending starts resolve.",
        },
        409,
      );
    }
    const replay = result.replayTerminal
      ? await replayLateTerminalDelivery(result.activityId, result.deliveryId)
      : null;
    return c.json({
      activityId: result.activityId,
      deviceId: result.deviceId,
      ...(result.replayTerminal ? { replayedTerminal: replay !== null } : {}),
    });
  })
  .post("/", async (c) => {
    const user = c.get("user");
    const parsed = deviceRegisterSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid device registration", issues: parsed.error.issues }, 400);
    }
    const [existing, activeDevices, activeWebDevices, activeMacosDevices, billing] =
      await Promise.all([
        db
          .select({
            id: device.id,
            userId: device.userId,
            active: device.active,
            apnsToken: device.apnsToken,
          })
          .from(device)
          .where(eq(device.expoPushToken, parsed.data.expoPushToken))
          .limit(1),
        db
          .select({ id: device.id })
          .from(device)
          .where(and(eq(device.userId, user.id), eq(device.active, true))),
        db
          .select({ id: webPushSubscription.id })
          .from(webPushSubscription)
          .where(
            and(eq(webPushSubscription.userId, user.id), eq(webPushSubscription.active, true)),
          ),
        db
          .select({ id: macosDevice.id })
          .from(macosDevice)
          .where(and(eq(macosDevice.userId, user.id), eq(macosDevice.active, true))),
        getBilling(user),
      ]);
    // Signing out removes the row; otherwise the phone must prove it holds the
    // device before it moves off another account (see `mayClaimDevice`).
    const previousOwner = existing[0];
    if (previousOwner && previousOwner.userId !== user.id) {
      const reason = mayClaimDevice(previousOwner, parsed.data.apnsToken);
      if (!reason) return c.json({ error: deviceOwnedElsewhereError }, 409);
      console.warn("[devices] Device moved to another account", {
        deviceId: previousOwner.id,
        fromUserId: previousOwner.userId,
        toUserId: user.id,
        reason,
      });
    }
    const isAlreadyActiveForUser = existing[0]?.userId === user.id && existing[0].active;
    if (
      !isAlreadyActiveForUser &&
      billing.limits.devices !== null &&
      activeDevices.length + activeWebDevices.length + activeMacosDevices.length >=
        billing.limits.devices
    ) {
      return c.json({ error: "This account has reached its active device limit." }, 402);
    }
    const now = new Date();
    const unregisterSecret = randomBytes(32).toString("base64url");
    const unregisterSecretHash = unregisterDigest(unregisterSecret).toString("hex");
    const registration = db.transaction((tx) => {
      const previous = tx
        .select({
          id: device.id,
          userId: device.userId,
          active: device.active,
          apnsToken: device.apnsToken,
        })
        .from(device)
        .where(eq(device.expoPushToken, parsed.data.expoPushToken))
        .get();
      // Re-checked here: the row may have changed owner since the read above.
      if (
        previous &&
        previous.userId !== user.id &&
        !mayClaimDevice(previous, parsed.data.apnsToken)
      ) {
        return { kind: "conflict" as const };
      }
      // Re-counted here, after `getBilling` resolved: concurrent registrations
      // cannot all pass the check above before any of them has inserted.
      if (billing.limits.devices !== null && !(previous?.userId === user.id && previous.active)) {
        const ios = tx
          .select({ value: count() })
          .from(device)
          .where(and(eq(device.userId, user.id), eq(device.active, true)))
          .get();
        const web = tx
          .select({ value: count() })
          .from(webPushSubscription)
          .where(and(eq(webPushSubscription.userId, user.id), eq(webPushSubscription.active, true)))
          .get();
        const macos = tx
          .select({ value: count() })
          .from(macosDevice)
          .where(and(eq(macosDevice.userId, user.id), eq(macosDevice.active, true)))
          .get();
        const active = (ios?.value ?? 0) + (web?.value ?? 0) + (macos?.value ?? 0);
        if (active >= billing.limits.devices) return { kind: "limited" as const };
      }
      const ownerChanged = Boolean(previous && previous.userId !== user.id);
      const registered = tx
        .insert(device)
        .values({
          id: newId("dev"),
          userId: user.id,
          expoPushToken: parsed.data.expoPushToken,
          unregisterSecretHash,
          apnsToken: parsed.data.apnsToken ?? null,
          platform: "ios",
          deviceName: parsed.data.deviceName ?? null,
          interactionSchemaVersion: parsed.data.interactionSchemaVersion ?? null,
          liveActivityInteractionVersion: parsed.data.liveActivityInteractionVersion ?? null,
          active: true,
          createdAt: now,
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: device.expoPushToken,
          set: {
            userId: user.id,
            unregisterSecretHash,
            apnsToken: parsed.data.apnsToken ?? null,
            deviceName: parsed.data.deviceName ?? null,
            interactionSchemaVersion: parsed.data.interactionSchemaVersion ?? null,
            liveActivityInteractionVersion: parsed.data.liveActivityInteractionVersion ?? null,
            active: true,
            lastSeenAt: now,
            ...(ownerChanged
              ? {
                  liveActivityPushToStartTokenCiphertext: null,
                  liveActivityTokenEnvironment: null,
                  liveActivitySchemaVersion: null,
                  liveActivityTokenUpdatedAt: null,
                }
              : {}),
          },
        })
        .returning()
        .get();
      if (ownerChanged && previous) {
        tx.update(liveActivityDelivery)
          .set({
            status: "failed",
            updateTokenCiphertext: null,
            updateTokenUpdatedAt: null,
            lastApnsReason: "OwnerChanged",
            updatedAt: now,
          })
          .where(
            and(
              eq(liveActivityDelivery.deviceId, previous.id),
              inArray(liveActivityDelivery.status, ["pending", "accepted", "active"]),
            ),
          )
          .run();
      }
      const welcomeClaim = tx
        .update(userTable)
        .set({ welcomeNotificationSentAt: now })
        .where(and(eq(userTable.id, user.id), isNull(userTable.welcomeNotificationSentAt)))
        .returning({ id: userTable.id })
        .get();
      return {
        kind: "registered" as const,
        row: registered,
        shouldSendWelcome: Boolean(welcomeClaim),
      };
    });
    if (registration.kind === "conflict") {
      return c.json({ error: deviceOwnedElsewhereError }, 409);
    }
    if (registration.kind === "limited") {
      return c.json({ error: "This account has reached its active device limit." }, 402);
    }
    const { row, shouldSendWelcome } = registration;
    if (!row) {
      return c.json({ error: "Failed to register device" }, 500);
    }
    track({
      name: "device_registered",
      userId: user.id,
      deviceId: row.id,
      plan: billing.plan,
      outcome: existing[0] ? "reregistered" : "created",
    });
    let responseRow = row;
    if (shouldSendWelcome) {
      const messages = buildWelcomePushMessages(parsed.data.expoPushToken);
      let sentWelcome = 0;
      for (const [index, message] of messages.entries()) {
        if (index > 0) await wait(2_000);
        const result = await sendPushMessages([message]);
        if (result.staleTokens.length > 0) {
          await db
            .update(device)
            .set({ active: false, lastSeenAt: now })
            .where(eq(device.id, row.id));
          responseRow = { ...row, active: false };
          track({
            name: "device_deactivated_stale",
            userId: user.id,
            deviceId: row.id,
            plan: billing.plan,
            outcome: "onboarding",
            value: 1,
          });
          break;
        }
        sentWelcome += result.accepted;
      }
      track({
        name: "onboarding_welcome_sent",
        userId: user.id,
        deviceId: row.id,
        plan: billing.plan,
        outcome: sentWelcome === messages.length ? "complete" : "partial",
        value: sentWelcome,
      });
    }
    return c.json(
      { device: toDto(responseRow), unregisterSecret } satisfies Required<DeviceRegisterResponse>,
      201,
    );
  })
  .delete("/:id", async (c) => {
    if (!isSameOrigin(c.req.raw)) return c.json({ error: "Invalid request origin" }, 403);
    await removeDeviceForUser(c.get("user").id, c.req.param("id"));
    return c.json({ ok: true });
  })
  .delete("/", async (c) => {
    const user = c.get("user");
    const parsed = deviceUnregisterSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", issues: parsed.error.issues }, 400);
    }
    const removed = await db
      .delete(device)
      .where(and(eq(device.userId, user.id), eq(device.expoPushToken, parsed.data.expoPushToken)))
      .returning({ id: device.id });
    if (removed.length > 0) {
      track({
        name: "device_unregistered",
        userId: user.id,
        deviceId: removed[0]?.id ?? null,
        outcome: "by_token",
        value: removed.length,
      });
    }
    return c.json({ ok: true });
  });

/**
 * Agent-token device routes, mounted at `/api/agent/devices`. Registration
 * stays phone-only: only the SHark app holds a push token to register.
 */
export const devicesAgentRoute = new Hono<AgentEnv>()
  .use("*", requireApiToken)
  .get("/", requireScopes("devices:read"), async (c) =>
    c.json({ devices: await listDevices(c.get("apiToken").userId) }),
  )
  .delete("/:id", requireScopes("devices:write"), async (c) => {
    const removed = await removeDeviceForUser(c.get("apiToken").userId, c.req.param("id"));
    if (!removed) return c.json({ error: "Device not found" }, 404);
    return c.json({ ok: true });
  });
