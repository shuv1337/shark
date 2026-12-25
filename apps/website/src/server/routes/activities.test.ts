import { and, eq, inArray } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";

const authState = vi.hoisted(() => ({ userId: "activity_user_1" as string | null }));
const apnsCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
type HeldPushResult = { status: number; reason: string | null; accepted: boolean };
const apnsState = vi.hoisted(() => ({
  rejectEvent: null as string | null,
  rejection: { status: 503, reason: "Unavailable" as string | null },
  duringPush: null as ((input: Record<string, unknown>) => Promise<void>) | null,
  holds: [] as Array<{
    event: string;
    activityId?: string;
    token?: string;
    enter: () => void;
    result: Promise<HeldPushResult>;
  }>,
}));
const billingState = vi.hoisted(() => ({ pro: true, serviceRate: 1000, accountRate: 1000 }));

vi.mock("../auth", () => ({
  auth: {
    handler: () => new Response("not used"),
    api: {
      getSession: async () =>
        authState.userId
          ? {
              user: {
                id: authState.userId,
                name: "Activity User",
                email: "activity@example.com",
                image: null,
              },
            }
          : null,
    },
  },
}));

vi.mock("../lib/billing", () => ({
  getBilling: async () => ({
    plan: billingState.pro ? "pro" : "free",
    features: { deviceRouting: billingState.pro },
    limits: {
      devices: billingState.pro ? null : 1,
      servicePerMinute: billingState.serviceRate,
      accountPerMinute: billingState.accountRate,
    },
  }),
  checkNotificationAllowance: async () => true,
  trackNotification: async () => undefined,
  hasAutumn: () => false,
  clearBillingCache: () => undefined,
  createCheckout: async () => "https://example.test",
  createBillingPortal: async () => "https://example.test",
}));

vi.mock("../lib/apns", () => ({
  isInvalidApnsTokenReason: (reason: string | null) => reason === "Unregistered",
  sendLiveActivityPush: async (
    token: string,
    environment: string,
    input: Record<string, unknown>,
    priority: number,
  ) => {
    apnsCalls.push({ token, environment, input, priority });
    const props = input.props as { activityId?: string } | undefined;
    const held = apnsState.holds.findIndex(
      (hold) =>
        hold.event === input.event &&
        (hold.activityId === undefined || hold.activityId === props?.activityId) &&
        (hold.token === undefined || hold.token === token),
    );
    if (held >= 0) {
      const [hold] = apnsState.holds.splice(held, 1);
      if (hold) {
        hold.enter();
        const result = await hold.result;
        return { ...result, apnsId: result.accepted ? `held-${apnsCalls.length}` : null };
      }
    }
    if (apnsState.duringPush) await apnsState.duringPush(input);
    if (input.event === apnsState.rejectEvent) {
      return { ...apnsState.rejection, apnsId: null, accepted: false };
    }
    return { status: 200, apnsId: `apns-${apnsCalls.length}`, reason: null, accepted: true };
  },
}));

let app: typeof import("../app")["app"];
let db: typeof import("../db")["db"];
let schema: typeof import("../db/schema");
let encryptLiveActivityToken: typeof import("../lib/token")["encryptLiveActivityToken"];
let decryptLiveActivityToken: typeof import("../lib/token")["decryptLiveActivityToken"];
let hashApiToken: typeof import("../lib/token")["hashApiToken"];

const WRITE_SECRET = `hark_${"l".repeat(43)}`;
const READ_SECRET = `hark_${"m".repeat(43)}`;
const OTHER_SECRET = `hark_${"n".repeat(43)}`;

beforeAll(async () => {
  ({ app } = await import("../app"));
  ({ db } = await import("../db"));
  schema = await import("../db/schema");
  ({ decryptLiveActivityToken, encryptLiveActivityToken, hashApiToken } = await import(
    "../lib/token"
  ));
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  const now = new Date();
  await db.insert(schema.user).values([
    {
      id: "activity_user_1",
      name: "Activity User",
      email: "activity@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "activity_user_2",
      name: "Other Activity User",
      email: "other-activity@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await db.insert(schema.device).values([
    {
      id: "activity_dev_1",
      userId: "activity_user_1",
      expoPushToken: "ExponentPushToken[activity-1]",
      platform: "ios",
      active: true,
      liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("aa".repeat(32)),
      liveActivityTokenEnvironment: "sandbox",
      liveActivitySchemaVersion: 1,
      liveActivityTokenUpdatedAt: now,
      createdAt: now,
      lastSeenAt: now,
    },
    {
      id: "activity_dev_2",
      userId: "activity_user_1",
      expoPushToken: "ExponentPushToken[activity-2]",
      apnsToken: "apns-activity-2",
      platform: "ios",
      active: true,
      liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("bb".repeat(32)),
      liveActivityTokenEnvironment: "sandbox",
      liveActivitySchemaVersion: 1,
      liveActivityTokenUpdatedAt: now,
      createdAt: now,
      lastSeenAt: new Date(now.getTime() - 1000),
    },
    {
      id: "activity_dev_foreign",
      userId: "activity_user_2",
      expoPushToken: "ExponentPushToken[activity-foreign]",
      platform: "ios",
      active: true,
      liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("cc".repeat(32)),
      liveActivityTokenEnvironment: "sandbox",
      liveActivitySchemaVersion: 1,
      liveActivityTokenUpdatedAt: now,
      createdAt: now,
      lastSeenAt: now,
    },
  ]);
  await db.insert(schema.apiToken).values([
    {
      id: "activity_tok_write",
      userId: "activity_user_1",
      name: "Activity write",
      tokenHash: hashApiToken(WRITE_SECRET),
      prefix: WRITE_SECRET.slice(0, 13),
      scopes: ["activities:read", "activities:write"],
      createdAt: now,
    },
    {
      id: "activity_tok_read",
      userId: "activity_user_1",
      name: "Activity read",
      tokenHash: hashApiToken(READ_SECRET),
      prefix: READ_SECRET.slice(0, 13),
      scopes: ["activities:read"],
      createdAt: now,
    },
    {
      id: "activity_tok_other",
      userId: "activity_user_1",
      name: "Other requester",
      tokenHash: hashApiToken(OTHER_SECRET),
      prefix: OTHER_SECRET.slice(0, 13),
      scopes: ["activities:read", "activities:write"],
      createdAt: now,
    },
  ]);
});

beforeEach(async () => {
  authState.userId = "activity_user_1";
  billingState.pro = true;
  billingState.serviceRate = 1000;
  billingState.accountRate = 1000;
  apnsCalls.length = 0;
  apnsState.rejectEvent = null;
  apnsState.rejection = { status: 503, reason: "Unavailable" };
  apnsState.duringPush = null;
  apnsState.holds.length = 0;
  await db.delete(schema.liveActivity);
  const { eq } = await import("drizzle-orm");
  await db
    .update(schema.device)
    .set({
      userId: "activity_user_1",
      active: true,
      liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("aa".repeat(32)),
      liveActivityTokenEnvironment: "sandbox",
      liveActivitySchemaVersion: 1,
    })
    .where(eq(schema.device.id, "activity_dev_1"));
  await db
    .update(schema.device)
    .set({
      userId: "activity_user_1",
      active: true,
      liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("bb".repeat(32)),
      liveActivityTokenEnvironment: "sandbox",
      liveActivitySchemaVersion: 1,
    })
    .where(eq(schema.device.id, "activity_dev_2"));
});

function agent(path: string, token = WRITE_SECRET, init?: RequestInit) {
  return app.request(`/api/agent/activities${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...init?.headers,
    },
  });
}

async function start(
  body: Record<string, unknown> = { title: "Release", status: "Starting" },
  idempotency?: string,
) {
  return agent("", WRITE_SECRET, {
    method: "POST",
    headers: idempotency ? { "Idempotency-Key": idempotency } : undefined,
    body: JSON.stringify(body),
  });
}

async function registerUpdateToken(
  activityId: string | undefined,
  nativeActivityId: string | undefined,
  updateToken: string,
  deviceId = "activity_dev_1",
) {
  return app.request("/api/devices/live-activity/update-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      deviceId,
      ...(activityId ? { activityId } : {}),
      ...(nativeActivityId ? { nativeActivityId } : {}),
      updateToken,
      environment: "sandbox",
      schemaVersion: 1,
    }),
  });
}

describe("Live Activity agent routes", () => {
  it("requires write scope and requester ownership", async () => {
    const denied = await agent("", READ_SECRET, {
      method: "POST",
      body: JSON.stringify({ title: "No", status: "No" }),
    });
    expect(denied.status).toBe(403);
    const created = await start();
    const body = (await created.json()) as { activity: { id: string } };
    expect((await agent(`/${body.activity.id}`, OTHER_SECRET)).status).toBe(404);
  });

  it("starts with exact expo-widgets content and is idempotent", async () => {
    const first = await start(
      {
        title: "Release",
        status: "Building",
        progress: 0.2,
        key: "release-main",
        accentColor: "#FF9F0A",
        style: "ring",
      },
      "start-release",
    );
    expect(first.status).toBe(201);
    const body = (await first.json()) as { activity: { id: string }; accepted: number };
    expect(body.accepted).toBe(2);
    expect(apnsCalls).toHaveLength(2);
    expect(apnsCalls[0]).toMatchObject({
      environment: "sandbox",
      priority: 10,
      input: {
        event: "start",
        props: {
          activityId: body.activity.id,
          title: "Release",
          status: "Building",
          progress: 0.2,
          accentColor: "#FF9F0A",
          style: "ring",
        },
      },
    });
    const replay = await start(
      {
        title: "Release",
        status: "Building",
        progress: 0.2,
        key: "release-main",
        accentColor: "#FF9F0A",
        style: "ring",
      },
      "start-release",
    );
    expect(await replay.json()).toMatchObject({
      idempotent: true,
      activity: { id: body.activity.id },
    });
    expect(apnsCalls).toHaveLength(2);
    expect((await start({ title: "Changed", status: "Building" }, "start-release")).status).toBe(
      409,
    );
  });

  it("applies Free device caps and makes targeted routing Pro-only", async () => {
    billingState.pro = false;
    expect(await (await start({ title: "Free", status: "Start" })).json()).toMatchObject({
      accepted: 1,
    });
    expect(apnsCalls).toHaveLength(1);
    const targeted = await start({
      title: "Free",
      status: "Start",
      deviceIds: ["activity_dev_2"],
    });
    expect(targeted.status).toBe(402);
    billingState.pro = true;
    const foreign = await start({
      title: "Pro",
      status: "Start",
      deviceIds: ["activity_dev_foreign"],
    });
    expect(foreign.status).toBe(400);
  });

  it("enforces requester rate limits", async () => {
    billingState.serviceRate = 0;
    const response = await start();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(await response.json()).toMatchObject({ error: "Requester rate limit exceeded" });
  });

  it("admits exactly the requester limit of concurrent starts", async () => {
    await db
      .update(schema.device)
      .set({ active: false })
      .where(eq(schema.device.userId, "activity_user_1"));
    billingState.serviceRate = 3;
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        start({ title: `Run ${index}`, status: "Starting" }),
      ),
    );
    const admitted = responses.filter((response) => response.status === 201);
    const limited = responses.filter((response) => response.status === 429);
    expect(admitted).toHaveLength(3);
    expect(limited).toHaveLength(9);
    for (const response of limited) {
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(await response.json()).toMatchObject({
        error: "Requester rate limit exceeded",
        retryAfterSeconds: 60,
      });
    }
    expect(db.select().from(schema.liveActivity).all()).toHaveLength(3);
    expect(db.select().from(schema.liveActivityOperation).all()).toHaveLength(3);
  });

  it("admits exactly the requester limit of concurrent updates and ends", async () => {
    await db
      .update(schema.device)
      .set({ active: false })
      .where(eq(schema.device.userId, "activity_user_1"));
    const ids: string[] = [];
    for (let index = 0; index < 24; index += 1) {
      const response = await start({ title: `Run ${index}`, status: "Starting" });
      ids.push(((await response.json()) as { activity: { id: string } }).activity.id);
    }
    // Make every activity mutable and empty the window so only the
    // concurrent mutations below count.
    await db.update(schema.liveActivity).set({ status: "active" });
    await db.delete(schema.liveActivityOperation);
    billingState.serviceRate = 3;

    const updates = await Promise.all(
      ids.slice(0, 12).map((id) =>
        agent(`/${id}`, WRITE_SECRET, {
          method: "PATCH",
          body: JSON.stringify({ status: "Next" }),
        }),
      ),
    );
    expect(updates.filter((response) => response.status === 200)).toHaveLength(3);
    const limitedUpdates = updates.filter((response) => response.status === 429);
    expect(limitedUpdates).toHaveLength(9);
    for (const response of limitedUpdates) {
      expect(response.headers.get("Retry-After")).toBe("60");
    }
    expect(
      db
        .select()
        .from(schema.liveActivity)
        .all()
        .filter((row) => row.sequence === 1),
    ).toHaveLength(3);

    await db.delete(schema.liveActivityOperation);
    const ends = await Promise.all(
      ids.slice(12).map((id) => agent(`/${id}/end`, WRITE_SECRET, { method: "POST", body: "{}" })),
    );
    expect(ends.filter((response) => response.status === 200)).toHaveLength(3);
    expect(ends.filter((response) => response.status === 429)).toHaveLength(9);
    expect(
      db
        .select()
        .from(schema.liveActivity)
        .all()
        .filter((row) => row.status === "ended"),
    ).toHaveLength(3);
    expect(db.select().from(schema.liveActivityOperation).all()).toHaveLength(3);
  });

  it("refuses a replace start over the limit without ending the blocker", async () => {
    const first = await start({
      title: "Old run",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const firstBody = (await first.json()) as { activity: { id: string } };
    apnsCalls.length = 0;
    billingState.serviceRate = 1;
    const refused = await start({
      title: "New run",
      status: "Starting",
      replace: true,
      deviceIds: ["activity_dev_1"],
    });
    expect(refused.status).toBe(429);
    expect(apnsCalls).toHaveLength(0);
    expect(
      db
        .select()
        .from(schema.liveActivity)
        .where(eq(schema.liveActivity.id, firstBody.activity.id))
        .get(),
    ).toMatchObject({ status: "active" });
    expect(
      db
        .select()
        .from(schema.liveActivityDelivery)
        .where(eq(schema.liveActivityDelivery.activityId, firstBody.activity.id))
        .get(),
    ).toMatchObject({ status: "accepted" });
  });

  it("registers encrypted tokens only for an owned device and activity", async () => {
    const token = "dd".repeat(32);
    const registered = await app.request("/api/devices/live-activity/push-to-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: "activity_dev_1",
        pushToStartToken: token,
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
    expect(registered.status).toBe(200);
    const { eq } = await import("drizzle-orm");
    const [stored] = await db
      .select({ token: schema.device.liveActivityPushToStartTokenCiphertext })
      .from(schema.device)
      .where(eq(schema.device.id, "activity_dev_1"));
    expect(stored?.token).not.toContain(token);
    expect(decryptLiveActivityToken(stored?.token ?? "")).toBe(token);

    authState.userId = "activity_user_2";
    const foreign = await app.request("/api/devices/live-activity/push-to-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: "activity_dev_1",
        pushToStartToken: token,
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
    expect(foreign.status).toBe(404);
  });

  it("registers an update token then rejects stale sequences", async () => {
    const created = await start({
      title: "Sequence",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    const startBody = (await created.json()) as { activity: { id: string; sequence: number } };
    const registration = await app.request("/api/devices/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: "activity_dev_1",
        activityId: startBody.activity.id,
        nativeActivityId: "native-1",
        updateToken: "ee".repeat(32),
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
    expect(registration.status).toBe(200);

    apnsCalls.length = 0;
    const updated = await agent(`/${startBody.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      headers: { "Idempotency-Key": "sequence-update" },
      body: JSON.stringify({
        status: "Testing",
        progress: 0.5,
        accentColor: "#64D2FF",
        ifSequence: 0,
      }),
    });
    expect(await updated.json()).toMatchObject({
      accepted: 1,
      activity: {
        sequence: 1,
        props: { status: "Testing", progress: 0.5, accentColor: "#64D2FF" },
      },
    });
    expect(apnsCalls[0]).toMatchObject({ token: "ee".repeat(32), priority: 10 });

    const stale = await agent(`/${startBody.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Late", ifSequence: 0 }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "Sequence conflict" });
  });

  it("rotates the token for an already associated native activity", async () => {
    const created = await start({
      title: "Rotation",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    expect(
      (await registerUpdateToken(body.activity.id, "native-rotation", "12".repeat(32))).status,
    ).toBe(200);

    const rotated = await registerUpdateToken(undefined, "native-rotation", "34".repeat(32));
    expect(rotated.status).toBe(200);
    expect(await rotated.json()).toMatchObject({ activityId: body.activity.id });

    const { eq } = await import("drizzle-orm");
    const delivery = db
      .select({ token: schema.liveActivityDelivery.updateTokenCiphertext })
      .from(schema.liveActivityDelivery)
      .where(eq(schema.liveActivityDelivery.activityId, body.activity.id))
      .get();
    expect(decryptLiveActivityToken(delivery?.token ?? "")).toBe("34".repeat(32));
  });

  it("rejects a second active SHark activity on the same device", async () => {
    const first = await start({
      title: "Associated",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    const firstBody = (await first.json()) as { activity: { id: string } };
    const second = await start({
      title: "Pending",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      code: "ACTIVE_ACTIVITY_CONFLICT",
      activityId: firstBody.activity.id,
      ownedByRequester: true,
    });
  });

  it("reports cross-token occupancy without widening token-scoped access", async () => {
    const first = await start({
      title: "Private run",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const { activity } = (await first.json()) as { activity: { id: string } };
    apnsCalls.length = 0;
    const listed = await agent("", OTHER_SECRET);
    expect(await listed.json()).toMatchObject({ activities: [] });
    const second = await agent("", OTHER_SECRET, {
      method: "POST",
      body: JSON.stringify({ title: "Other", status: "Running", deviceIds: ["activity_dev_1"] }),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: "A Live Activity is already active on a target device",
      code: "ACTIVE_ACTIVITY_CONFLICT",
      activityId: activity.id,
      ownedByRequester: false,
      recovery: "wait_or_explicitly_replace",
    });
    expect((await agent(`/${activity.id}`, OTHER_SECRET)).status).toBe(404);
    expect(
      (
        await agent(`/${activity.id}`, OTHER_SECRET, {
          method: "PATCH",
          body: JSON.stringify({ status: "Changed" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await agent(`/${activity.id}/end`, OTHER_SECRET, { method: "POST", body: "{}" })).status,
    ).toBe(404);
    expect(apnsCalls).toHaveLength(0);
  });

  it("replaces the blocking activity when replace is true", async () => {
    const first = await start({
      title: "Old run",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const firstBody = (await first.json()) as { activity: { id: string } };
    expect(
      (await registerUpdateToken(firstBody.activity.id, "native-replaced", "ba".repeat(32))).status,
    ).toBe(200);

    apnsCalls.length = 0;
    const second = await start({
      title: "New run",
      status: "Starting",
      replace: true,
      deviceIds: ["activity_dev_1"],
    });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { activity: { id: string } };
    expect(secondBody).toMatchObject({ accepted: 1, replaced: 1 });

    expect(apnsCalls).toHaveLength(2);
    expect(apnsCalls[0]).toMatchObject({
      token: "ba".repeat(32),
      priority: 10,
      input: { event: "end", props: { activityId: firstBody.activity.id, title: "Old run" } },
    });
    expect(apnsCalls[1]).toMatchObject({
      input: { event: "start", props: { activityId: secondBody.activity.id } },
    });

    const { eq } = await import("drizzle-orm");
    const oldActivity = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, firstBody.activity.id))
      .get();
    expect(oldActivity).toMatchObject({ status: "ended" });
    expect(oldActivity?.endedAt).not.toBeNull();
    const oldDelivery = db
      .select()
      .from(schema.liveActivityDelivery)
      .where(eq(schema.liveActivityDelivery.activityId, firstBody.activity.id))
      .get();
    expect(oldDelivery).toMatchObject({ status: "ended", lastEvent: "end" });
  });

  it("does not revive a delivery that a newer activity replaced mid-push", async () => {
    const first = await start({
      title: "Old run",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    expect(first.status).toBe(201);
    const { activity } = (await first.json()) as { activity: { id: string } };
    const registered = await registerUpdateToken(activity.id, "native-racing", "cd".repeat(32));
    expect(registered.status).toBe(200);

    const oldDelivery = () =>
      db
        .select()
        .from(schema.liveActivityDelivery)
        .where(eq(schema.liveActivityDelivery.activityId, activity.id))
        .get();
    let replacement: Response | undefined;
    let endedAt: Date | null | undefined;
    apnsState.duringPush = async (input) => {
      if (input.event !== "update") return;
      apnsState.duringPush = null;
      replacement = await start({
        title: "New run",
        status: "Starting",
        replace: true,
        deviceIds: ["activity_dev_1"],
      });
      endedAt = oldDelivery()?.endedAt;
    };

    const response = await agent(`/${activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Still running" }),
    });

    expect(replacement?.status).toBe(201);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      accepted: 1,
      activity: { status: "ended", sequence: 2 },
    });
    expect(endedAt).toBeInstanceOf(Date);
    // The replacement's end marker owns the delivery; the late update only adds its attempt.
    expect(oldDelivery()).toMatchObject({
      status: "ended",
      endedAt,
      lastEvent: "end",
      lastSequence: 2,
    });
    expect(
      db.select().from(schema.liveActivity).where(eq(schema.liveActivity.id, activity.id)).get(),
    ).toMatchObject({ status: "ended", sequence: 2 });
    expect(
      db
        .select()
        .from(schema.liveActivityDeliveryAttempt)
        .where(
          and(
            eq(schema.liveActivityDeliveryAttempt.activityId, activity.id),
            eq(schema.liveActivityDeliveryAttempt.event, "update"),
          ),
        )
        .all(),
    ).toMatchObject([{ apnsStatus: 200 }]);
  });

  it("ends a blocker from its current row when an update lands after the replace plan", async () => {
    const { endReplaced, findBlockingDeliveries, planReplacement } = await import("./activities");
    const first = await start({
      title: "Old run",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const { activity } = (await first.json()) as { activity: { id: string } };
    const plan = await planReplacement(
      await findBlockingDeliveries(["activity_dev_1"], new Date()),
    );
    expect(plan.map((item) => item.activity.id)).toEqual([activity.id]);

    const updated = await agent(`/${activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Still running" }),
    });
    expect(updated.status).toBe(200);
    const fresh = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, activity.id))
      .get();
    expect(fresh?.sequence).toBeGreaterThan(plan[0]?.activity.sequence ?? 0);

    const ended = db.transaction((tx) => endReplaced(tx, plan, new Date()));
    expect(ended).toHaveLength(1);
    expect(ended[0]?.ending.sequence).toBe((fresh?.sequence ?? 0) + 1);
    expect(ended[0]?.ending.props.status).toBe("Still running");
    expect(
      db.select().from(schema.liveActivity).where(eq(schema.liveActivity.id, activity.id)).get(),
    ).toMatchObject({ status: "ended", sequence: (fresh?.sequence ?? 0) + 1 });
  });

  it("rolls back a replace start and returns 409 when the blocker cannot be ended", async () => {
    const { sql } = await import("drizzle-orm");
    const first = await start({
      title: "Old run",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const { activity } = (await first.json()) as { activity: { id: string } };
    // Simulates the compare-and-swap matching no row.
    db.run(
      sql.raw(`create temp trigger skip_activity_end before update on live_activity
        when new.status = 'ended' begin select raise(ignore); end`),
    );
    try {
      const second = await start({
        title: "New run",
        status: "Starting",
        replace: true,
        deviceIds: ["activity_dev_1"],
      });
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({
        code: "ACTIVE_ACTIVITY_CONFLICT",
        activityId: activity.id,
      });
    } finally {
      db.run(sql.raw("drop trigger skip_activity_end"));
    }
    expect(
      db.select().from(schema.liveActivity).where(eq(schema.liveActivity.id, activity.id)).get(),
    ).toMatchObject({ status: "active" });
    expect(
      db
        .select()
        .from(schema.liveActivityDelivery)
        .where(eq(schema.liveActivityDelivery.activityId, activity.id))
        .get()?.status,
    ).not.toBe("ended");
    expect(db.select().from(schema.liveActivity).all()).toHaveLength(1);
  });

  it("reuses a key after the keyed activity ends", async () => {
    const first = await start({
      title: "Keyed",
      status: "Running",
      key: "deploy",
      deviceIds: ["activity_dev_1"],
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { activity: { id: string } };
    expect(
      (
        await agent("/deploy/end", WRITE_SECRET, {
          method: "POST",
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200);

    const second = await start({
      title: "Keyed again",
      status: "Running",
      key: "deploy",
      deviceIds: ["activity_dev_1"],
    });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { activity: { id: string } };
    expect(secondBody.activity.id).not.toBe(firstBody.activity.id);

    const read = await agent("/deploy");
    expect(await read.json()).toMatchObject({ activity: { id: secondBody.activity.id } });
  });

  it("uses strictly increasing APNs timestamps for same-second updates", async () => {
    const created = await start({
      title: "Timestamp",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(body.activity.id, "native-timestamp", "9a".repeat(32));
    apnsCalls.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-23T12:34:56.000Z"));
    try {
      await agent(`/${body.activity.id}`, WRITE_SECRET, {
        method: "PATCH",
        body: JSON.stringify({ status: "First" }),
      });
      await agent(`/${body.activity.id}`, WRITE_SECRET, {
        method: "PATCH",
        body: JSON.stringify({ status: "Second" }),
      });
    } finally {
      vi.useRealTimers();
    }
    const timestamps = apnsCalls.map((call) => (call.input as { timestamp: number }).timestamp);
    expect(timestamps).toHaveLength(2);
    expect(timestamps[1]).toBe((timestamps[0] ?? 0) + 1);
  });

  it("keeps a zero-acceptance update retryable and the device occupied", async () => {
    const created = await start({
      title: "No update token",
      status: "Starting",
      deviceIds: ["activity_dev_2"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    const response = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Cannot deliver" }),
    });
    expect(await response.json()).toMatchObject({
      accepted: 0,
      failed: 1,
      activity: { status: "active" },
    });
    const conflicting = await start({
      title: "Still occupied",
      status: "Starting",
      deviceIds: ["activity_dev_2"],
    });
    expect(conflicting.status).toBe(409);
  });

  it("ends terminally with optimistic sequencing", async () => {
    const created = await start({ title: "End", status: "Running", deviceIds: ["activity_dev_1"] });
    const body = (await created.json()) as { activity: { id: string } };
    await app.request("/api/devices/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: "activity_dev_1",
        activityId: body.activity.id,
        updateToken: "ff".repeat(32),
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({ status: "Complete", progress: 1, ifSequence: 0 }),
    });
    expect(await ended.json()).toMatchObject({
      accepted: 1,
      activity: { status: "ended", sequence: 1, props: { status: "Complete", progress: 1 } },
    });
    expect(apnsCalls.at(-1)).toMatchObject({ priority: 10, input: { event: "end" } });
    const duplicateEnd = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(duplicateEnd.status).toBe(409);
    expect(await duplicateEnd.json()).toMatchObject({
      error: "Live Activity is already terminal (ended)",
      status: "ended",
      endedAt: expect.any(String),
      expiresAt: expect.any(String),
      diagnostic: "rejected state: ended",
      activity: { status: "ended", endedAt: expect.any(String), expiresAt: expect.any(String) },
    });
    const update = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Still running" }),
    });
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({
      error: "Live Activity is already terminal (ended)",
      status: "ended",
      diagnostic: "rejected state: ended",
      activity: { status: "ended" },
    });
  });

  it("releases the device lock when an end push is rejected", async () => {
    const created = await start({
      title: "Dismissed",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(body.activity.id, "native-dismissed", "cd".repeat(32));
    apnsState.rejectEvent = "end";
    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const endedBody = (await ended.json()) as { updateTokenPending?: boolean };
    expect(endedBody).toMatchObject({
      accepted: 0,
      failed: 1,
      activity: { status: "ended" },
    });
    expect(endedBody.updateTokenPending).toBeUndefined();
    apnsState.rejectEvent = null;
    const replacement = await start({
      title: "Replacement",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    expect(replacement.status).toBe(201);
  });

  it("replays an ended activity when its update token registers late", async () => {
    const created = await start({
      title: "Late terminal token",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };

    apnsCalls.length = 0;
    const payload = { status: "Complete", progress: 1, dismissAfterSeconds: 30 };
    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      headers: { "Idempotency-Key": "late-end" },
      body: JSON.stringify(payload),
    });
    expect(await ended.json()).toMatchObject({
      accepted: 0,
      failed: 1,
      activity: { status: "ended", props: { status: "Complete", progress: 1 } },
      message: "MissingUpdateToken",
      updateTokenPending: true,
    });
    const replay = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      headers: { "Idempotency-Key": "late-end" },
      body: JSON.stringify(payload),
    });
    expect(await replay.json()).toMatchObject({
      accepted: 0,
      failed: 1,
      idempotent: true,
      message: "MissingUpdateToken",
      updateTokenPending: true,
      activity: { status: "ended" },
    });

    const registered = await app.request("/api/devices/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: "activity_dev_1",
        activityId: body.activity.id,
        nativeActivityId: "native-late-terminal",
        updateToken: "ef".repeat(32),
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({
      activityId: body.activity.id,
      deviceId: "activity_dev_1",
      replayedTerminal: true,
    });
    expect(apnsCalls.at(-1)).toMatchObject({
      token: "ef".repeat(32),
      environment: "sandbox",
      input: {
        event: "end",
        props: { status: "Complete", progress: 1 },
      },
    });

    const { eq } = await import("drizzle-orm");
    const activity = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, body.activity.id))
      .get();
    const delivery = db
      .select()
      .from(schema.liveActivityDelivery)
      .where(eq(schema.liveActivityDelivery.activityId, body.activity.id))
      .get();
    const operation = db
      .select()
      .from(schema.liveActivityOperation)
      .where(eq(schema.liveActivityOperation.activityId, body.activity.id))
      .orderBy(schema.liveActivityOperation.sequence)
      .all()
      .at(-1);
    expect(activity).toMatchObject({ status: "ended", acceptedCount: 1, failedCount: 0 });
    expect(delivery).toMatchObject({
      status: "ended",
      lastEvent: "end",
      lastApnsStatus: 200,
      lastApnsReason: null,
    });
    expect(operation).toMatchObject({ event: "end", acceptedCount: 1, failedCount: 0 });
    const settled = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      headers: { "Idempotency-Key": "late-end" },
      body: JSON.stringify(payload),
    });
    const settledBody = (await settled.json()) as { updateTokenPending?: boolean };
    expect(settledBody).toMatchObject({
      accepted: 1,
      failed: 0,
      idempotent: true,
      activity: { status: "ended" },
    });
    expect(settledBody.updateTokenPending).toBeUndefined();
  });

  it("revokes Live Activity capability atomically when device ownership changes", async () => {
    const created = await start({
      title: "Transferred",
      status: "Running",
      deviceIds: ["activity_dev_2"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(
      body.activity.id,
      "native-transfer",
      "ab".repeat(32),
      "activity_dev_2",
    );

    authState.userId = "activity_user_2";
    const transfer = await app.request("/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expoPushToken: "ExponentPushToken[activity-2]",
        apnsToken: "apns-activity-2",
        platform: "ios",
        deviceName: "Transferred phone",
      }),
    });
    expect(transfer.status).toBe(201);
    authState.userId = "activity_user_1";

    const { eq } = await import("drizzle-orm");
    const transferredDevice = db
      .select()
      .from(schema.device)
      .where(eq(schema.device.id, "activity_dev_2"))
      .get();
    const transferredDelivery = db
      .select()
      .from(schema.liveActivityDelivery)
      .where(eq(schema.liveActivityDelivery.activityId, body.activity.id))
      .get();
    expect(transferredDevice).toMatchObject({
      userId: "activity_user_2",
      liveActivityPushToStartTokenCiphertext: null,
      liveActivityTokenEnvironment: null,
      liveActivitySchemaVersion: null,
      liveActivityTokenUpdatedAt: null,
    });
    expect(transferredDelivery).toMatchObject({
      status: "failed",
      updateTokenCiphertext: null,
      updateTokenUpdatedAt: null,
      lastApnsReason: "OwnerChanged",
    });

    apnsCalls.length = 0;
    const update = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      headers: { "Idempotency-Key": "transferred-update" },
      body: JSON.stringify({ status: "Must not dispatch" }),
    });
    const updateBody = (await update.json()) as { updateTokenPending?: boolean };
    expect(updateBody).toMatchObject({
      accepted: 0,
      failed: 0,
      activity: { status: "failed" },
    });
    expect(updateBody.updateTokenPending).toBeUndefined();
    const updateReplay = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      headers: { "Idempotency-Key": "transferred-update" },
      body: JSON.stringify({ status: "Must not dispatch" }),
    });
    const updateReplayBody = (await updateReplay.json()) as { updateTokenPending?: boolean };
    expect(updateReplayBody).toMatchObject({ accepted: 0, failed: 0, idempotent: true });
    expect(updateReplayBody.updateTokenPending).toBeUndefined();
    expect(apnsCalls).toHaveLength(0);
  });

  it("does not fan an end out to a delivery revoked by an ownership change", async () => {
    const created = await start({
      title: "Transferred end",
      status: "Running",
      deviceIds: ["activity_dev_2"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(
      body.activity.id,
      "native-transfer-end",
      "ab".repeat(32),
      "activity_dev_2",
    );

    authState.userId = "activity_user_2";
    const transfer = await app.request("/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expoPushToken: "ExponentPushToken[activity-2]",
        apnsToken: "apns-activity-2",
        platform: "ios",
        deviceName: "Transferred phone",
      }),
    });
    expect(transfer.status).toBe(201);
    authState.userId = "activity_user_1";

    apnsCalls.length = 0;
    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      headers: { "Idempotency-Key": "transferred-end" },
      body: JSON.stringify({ status: "Stopped" }),
    });
    expect(ended.status).toBe(200);
    const endedBody = (await ended.json()) as { message?: string; updateTokenPending?: boolean };
    expect(endedBody).toMatchObject({ accepted: 0, failed: 0, activity: { status: "ended" } });
    expect(endedBody.message).toBeUndefined();
    expect(endedBody.updateTokenPending).toBeUndefined();
    const replay = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      headers: { "Idempotency-Key": "transferred-end" },
      body: JSON.stringify({ status: "Stopped" }),
    });
    const replayBody = (await replay.json()) as { updateTokenPending?: boolean };
    expect(replayBody).toMatchObject({ accepted: 0, failed: 0, idempotent: true });
    expect(replayBody.updateTokenPending).toBeUndefined();
    expect(apnsCalls).toHaveLength(0);
    const delivery = db
      .select()
      .from(schema.liveActivityDelivery)
      .where(eq(schema.liveActivityDelivery.activityId, body.activity.id))
      .get();
    expect(delivery).toMatchObject({
      status: "failed",
      updateTokenCiphertext: null,
      lastApnsReason: "OwnerChanged",
    });
  });

  it("does not treat an already-failed delivery with no update token as token-pending", async () => {
    for (const event of ["update", "end"] as const) {
      const created = await start({
        title: `Already failed ${event}`,
        status: "Running",
        deviceIds: ["activity_dev_1"],
      });
      const body = (await created.json()) as { activity: { id: string } };
      await db
        .update(schema.liveActivityDelivery)
        .set({
          status: "failed",
          updateTokenCiphertext: null,
          updateTokenUpdatedAt: null,
          lastApnsReason: "OwnerChanged",
        })
        .where(eq(schema.liveActivityDelivery.activityId, body.activity.id));

      apnsCalls.length = 0;
      const request = (key: string) =>
        event === "update"
          ? agent(`/${body.activity.id}`, WRITE_SECRET, {
              method: "PATCH",
              headers: { "Idempotency-Key": key },
              body: JSON.stringify({ status: "Must not dispatch" }),
            })
          : agent(`/${body.activity.id}/end`, WRITE_SECRET, {
              method: "POST",
              headers: { "Idempotency-Key": key },
              body: JSON.stringify({ status: "Stopped" }),
            });
      const response = await request(`failed-only-${event}`);
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        message?: string;
        updateTokenPending?: boolean;
      };
      expect(payload).toMatchObject({
        accepted: 0,
        failed: 0,
        activity: { status: event === "end" ? "ended" : "failed" },
      });
      expect(payload.message).toBeUndefined();
      expect(payload.updateTokenPending).toBeUndefined();
      expect(apnsCalls).toHaveLength(0);

      const replayBody = (await (await request(`failed-only-${event}`)).json()) as {
        updateTokenPending?: boolean;
      };
      expect(replayBody).toMatchObject({ accepted: 0, failed: 0, idempotent: true });
      expect(replayBody.updateTokenPending).toBeUndefined();
      expect(
        db
          .select()
          .from(schema.liveActivityDelivery)
          .where(eq(schema.liveActivityDelivery.activityId, body.activity.id))
          .get(),
      ).toMatchObject({
        status: "failed",
        updateTokenCiphertext: null,
        lastApnsReason: "OwnerChanged",
      });
    }
  });

  it("acknowledges a stored update that is waiting on the update token", async () => {
    const created = await start({
      title: "Pending update",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string; sequence: number } };
    const payload = { status: "Testing", progress: 0.4 };
    const updated = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      headers: { "Idempotency-Key": "pending-update" },
      body: JSON.stringify(payload),
    });
    expect(await updated.json()).toMatchObject({
      accepted: 0,
      failed: 1,
      message: "MissingUpdateToken",
      updateTokenPending: true,
      activity: {
        status: "active",
        sequence: body.activity.sequence + 1,
        props: payload,
      },
    });
    const replay = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      headers: { "Idempotency-Key": "pending-update" },
      body: JSON.stringify(payload),
    });
    expect(await replay.json()).toMatchObject({
      accepted: 0,
      failed: 1,
      idempotent: true,
      message: "MissingUpdateToken",
      updateTokenPending: true,
      activity: { props: payload },
    });
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]).toMatchObject({ input: { event: "start" } });
  });

  it("keeps updating and ending an activity left partial by MissingUpdateToken", async () => {
    const created = await start({
      title: "Partial",
      status: "Starting",
      deviceIds: ["activity_dev_1", "activity_dev_2"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(
      body.activity.id,
      "native-partial",
      "ab".repeat(32),
      "activity_dev_1",
    );

    const first = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Halfway", progress: 0.4 }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { updateTokenPending?: boolean };
    expect(firstBody).toMatchObject({
      accepted: 1,
      failed: 1,
      message: "MissingUpdateToken",
      activity: { status: "partial", props: { status: "Halfway", progress: 0.4 } },
    });
    expect(firstBody.updateTokenPending).toBeUndefined();

    const second = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Still going", progress: 0.6 }),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      accepted: 1,
      failed: 1,
      activity: { status: "partial", props: { status: "Still going", progress: 0.6 } },
    });

    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({ status: "Stopped" }),
    });
    expect(ended.status).toBe(200);
    expect(await ended.json()).toMatchObject({
      activity: { status: "ended", props: { status: "Stopped" } },
    });
  });

  it("lets a partial activity return to active when only a failed delivery remains", async () => {
    const created = await start({
      title: "Recover",
      status: "Starting",
      deviceIds: ["activity_dev_1", "activity_dev_2"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(
      body.activity.id,
      "native-recover",
      "cd".repeat(32),
      "activity_dev_1",
    );
    await db
      .update(schema.liveActivity)
      .set({ status: "partial" })
      .where(eq(schema.liveActivity.id, body.activity.id));
    await db
      .update(schema.liveActivityDelivery)
      .set({ status: "failed", updateTokenCiphertext: null })
      .where(
        and(
          eq(schema.liveActivityDelivery.activityId, body.activity.id),
          eq(schema.liveActivityDelivery.deviceId, "activity_dev_2"),
        ),
      );

    const updated = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Recovered" }),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      accepted: 1,
      failed: 0,
      activity: { status: "active", props: { status: "Recovered" } },
    });

    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({ status: "Done" }),
    });
    expect(ended.status).toBe(200);
    expect(await ended.json()).toMatchObject({ activity: { status: "ended" } });
  });

  it("sets updateTokenPending when a partial activity has only MissingUpdateToken failures", async () => {
    const created = await start({
      title: "Partial token",
      status: "Starting",
      deviceIds: ["activity_dev_1", "activity_dev_2"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(
      body.activity.id,
      "native-partial-token",
      "ab".repeat(32),
      "activity_dev_1",
    );

    const mixed = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Halfway" }),
    });
    const mixedBody = (await mixed.json()) as { updateTokenPending?: boolean };
    expect(mixedBody).toMatchObject({
      accepted: 1,
      failed: 1,
      message: "MissingUpdateToken",
      activity: { status: "partial" },
    });
    expect(mixedBody.updateTokenPending).toBeUndefined();

    await db
      .update(schema.liveActivityDelivery)
      .set({ status: "failed" })
      .where(
        and(
          eq(schema.liveActivityDelivery.activityId, body.activity.id),
          eq(schema.liveActivityDelivery.deviceId, "activity_dev_1"),
        ),
      );

    const waiting = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Still waiting" }),
    });
    expect(await waiting.json()).toMatchObject({
      accepted: 0,
      failed: 1,
      message: "MissingUpdateToken",
      updateTokenPending: true,
      activity: { status: "partial", props: { status: "Still waiting" } },
    });

    await registerUpdateToken(
      body.activity.id,
      "native-partial-token-2",
      "ef".repeat(32),
      "activity_dev_2",
    );
    apnsState.rejectEvent = "update";
    const rejected = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Rejected" }),
    });
    const rejectedBody = (await rejected.json()) as { updateTokenPending?: boolean };
    expect(rejectedBody).toMatchObject({
      accepted: 0,
      failed: 1,
      message: "Unavailable",
      activity: { status: "partial" },
    });
    expect(rejectedBody.updateTokenPending).toBeUndefined();
  });

  it("omits updateTokenPending when a sibling push is rejected without a reason", async () => {
    const created = await start({
      title: "Reasonless rejection",
      status: "Starting",
      deviceIds: ["activity_dev_1", "activity_dev_2"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(
      body.activity.id,
      "native-reasonless",
      "ab".repeat(32),
      "activity_dev_1",
    );
    apnsState.rejection = { status: 500, reason: null };

    for (const { event, request } of [
      {
        event: "update",
        request: (key: string) =>
          agent(`/${body.activity.id}`, WRITE_SECRET, {
            method: "PATCH",
            headers: { "Idempotency-Key": key },
            body: JSON.stringify({ status: "Rejected" }),
          }),
      },
      {
        event: "end",
        request: (key: string) =>
          agent(`/${body.activity.id}/end`, WRITE_SECRET, {
            method: "POST",
            headers: { "Idempotency-Key": key },
            body: JSON.stringify({ status: "Stopped" }),
          }),
      },
    ]) {
      apnsState.rejectEvent = event;
      const first = await request(`reasonless-${event}`);
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { updateTokenPending?: boolean };
      expect(firstBody).toMatchObject({ accepted: 0, failed: 2, message: "MissingUpdateToken" });
      expect(firstBody.updateTokenPending).toBeUndefined();
      const replay = await request(`reasonless-${event}`);
      const replayBody = (await replay.json()) as { updateTokenPending?: boolean };
      expect(replayBody).toMatchObject({ accepted: 0, failed: 2, idempotent: true });
      expect(replayBody.updateTokenPending).toBeUndefined();
    }
  });

  it("keeps reporting an update token APNs invalidated until a new one registers", async () => {
    const created = await start({
      title: "Invalidated token",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    const update = (status: string, key?: string) =>
      agent(`/${body.activity.id}`, WRITE_SECRET, {
        method: "PATCH",
        headers: key ? { "Idempotency-Key": key } : undefined,
        body: JSON.stringify({ status }),
      });

    expect(await (await update("Before the token")).json()).toMatchObject({
      accepted: 0,
      failed: 1,
      message: "MissingUpdateToken",
      updateTokenPending: true,
    });

    await registerUpdateToken(body.activity.id, "native-invalidated", "12".repeat(32));
    apnsState.rejectEvent = "update";
    apnsState.rejection = { status: 410, reason: "Unregistered" };
    const rejectedBody = (await (await update("Dismissed")).json()) as {
      updateTokenPending?: boolean;
    };
    expect(rejectedBody).toMatchObject({ accepted: 0, failed: 1, message: "Unregistered" });
    expect(rejectedBody.updateTokenPending).toBeUndefined();

    apnsState.rejectEvent = null;
    apnsCalls.length = 0;
    const laterBody = (await (await update("Still dismissed", "invalidated-update")).json()) as {
      updateTokenPending?: boolean;
    };
    expect(laterBody).toMatchObject({
      accepted: 0,
      failed: 1,
      message: "Unregistered",
      activity: { status: "active" },
    });
    expect(laterBody.updateTokenPending).toBeUndefined();
    const replayBody = (await (await update("Still dismissed", "invalidated-update")).json()) as {
      updateTokenPending?: boolean;
    };
    expect(replayBody).toMatchObject({ accepted: 0, failed: 1, idempotent: true });
    expect(replayBody.updateTokenPending).toBeUndefined();
    expect(apnsCalls).toHaveLength(0);

    expect(
      (await registerUpdateToken(undefined, "native-invalidated", "34".repeat(32))).status,
    ).toBe(200);
    expect(await (await update("Back")).json()).toMatchObject({
      accepted: 1,
      failed: 0,
      activity: { status: "active" },
    });
    expect(apnsCalls.at(-1)).toMatchObject({ token: "34".repeat(32), input: { event: "update" } });

    apnsState.rejectEvent = "update";
    await update("Dismissed again");
    apnsState.rejectEvent = null;
    apnsCalls.length = 0;
    const end = () =>
      agent(`/${body.activity.id}/end`, WRITE_SECRET, {
        method: "POST",
        headers: { "Idempotency-Key": "invalidated-end" },
        body: JSON.stringify({ status: "Complete" }),
      });
    const endedBody = (await (await end()).json()) as { updateTokenPending?: boolean };
    expect(endedBody).toMatchObject({
      accepted: 0,
      failed: 1,
      message: "Unregistered",
      activity: { status: "ended" },
    });
    expect(endedBody.updateTokenPending).toBeUndefined();
    const endReplayBody = (await (await end()).json()) as { updateTokenPending?: boolean };
    expect(endReplayBody).toMatchObject({ accepted: 0, failed: 1, idempotent: true });
    expect(endReplayBody.updateTokenPending).toBeUndefined();
    expect(apnsCalls).toHaveLength(0);

    // The stored end never reached APNs, so a rotated token still replays it.
    const rotated = await registerUpdateToken(undefined, "native-invalidated", "56".repeat(32));
    expect(rotated.status).toBe(200);
    expect(await rotated.json()).toMatchObject({ replayedTerminal: true });
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]).toMatchObject({
      token: "56".repeat(32),
      input: { event: "end", props: { status: "Complete" } },
    });
  });

  it("does not replay an end that APNs itself rejected as unregistered", async () => {
    const created = await start({
      title: "Rejected end",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    await registerUpdateToken(body.activity.id, "native-rejected-end", "12".repeat(32));
    apnsState.rejectEvent = "end";
    apnsState.rejection = { status: 410, reason: "Unregistered" };
    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({ status: "Complete" }),
    });
    const endedBody = (await ended.json()) as { updateTokenPending?: boolean };
    expect(endedBody).toMatchObject({ accepted: 0, failed: 1, message: "Unregistered" });
    expect(endedBody.updateTokenPending).toBeUndefined();

    apnsState.rejectEvent = null;
    apnsCalls.length = 0;
    const late = await registerUpdateToken(undefined, "native-rejected-end", "34".repeat(32));
    expect(late.status).toBe(404);
    expect(apnsCalls).toHaveLength(0);
  });

  it("names the rejected update field and the terminal state", async () => {
    const created = await start({
      title: "Diagnose",
      status: "Starting",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    const invalid = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ progress: "0.7", activity: { status: "partial" } }),
    });
    expect(invalid.status).toBe(400);
    const invalidBody = (await invalid.json()) as {
      error: string;
      diagnostic: string;
      issues: unknown;
    };
    expect(invalidBody.error).toBe("Invalid Live Activity update");
    expect(invalidBody.diagnostic).toContain("rejected field progress");
    expect(invalidBody.diagnostic).toContain("rejected field activity: unrecognized");
    expect(invalidBody.issues).toEqual(expect.any(Array));

    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(ended.status).toBe(200);
    const again = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Later" }),
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({
      error: "Live Activity is already terminal (ended)",
      status: "ended",
      diagnostic: "rejected state: ended",
      endedAt: expect.any(String),
      expiresAt: expect.any(String),
    });
  });

  it("names the lifecycle status when a progress update hits a terminal activity", async () => {
    const created = await start({
      title: "Commit",
      status: "Running",
      key: "commit-main",
      deviceIds: ["activity_dev_1"],
    });
    const body = (await created.json()) as { activity: { id: string } };
    const ended = await agent(`/${body.activity.id}/end`, WRITE_SECRET, {
      method: "POST",
      body: JSON.stringify({ status: "Complete" }),
    });
    expect(ended.status).toBe(200);
    const update = await agent(`/${body.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Pushing", progress: 0.4 }),
    });
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({
      error: "Live Activity is already terminal (ended)",
      status: "ended",
      activity: { id: body.activity.id, status: "ended" },
    });

    const failedStart = await start({
      title: "Push",
      status: "Running",
      key: "push-main",
      deviceIds: ["activity_dev_1"],
    });
    const failedBody = (await failedStart.json()) as { activity: { id: string } };
    await db
      .update(schema.liveActivity)
      .set({ status: "failed" })
      .where(eq(schema.liveActivity.id, failedBody.activity.id));
    const failedUpdate = await agent(`/${failedBody.activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Pushing", progress: 0.6 }),
    });
    expect(failedUpdate.status).toBe(409);
    expect(await failedUpdate.json()).toMatchObject({
      error: "Live Activity is already terminal (failed)",
      status: "failed",
      activity: { id: failedBody.activity.id, status: "failed" },
    });
  });

  it("names expiry when a progress update arrives after expiresAt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-13T12:00:00.000Z"));
    try {
      const created = await start({
        title: "Commit",
        status: "Running",
        key: "commit-expiry",
        deviceIds: ["activity_dev_1"],
        expiresInSeconds: 60,
      });
      expect(created.status).toBe(201);
      const body = (await created.json()) as { activity: { id: string } };
      vi.setSystemTime(new Date("2026-08-13T12:02:00.000Z"));
      const update = await agent(`/${body.activity.id}`, WRITE_SECRET, {
        method: "PATCH",
        body: JSON.stringify({ status: "Pushing", progress: 0.8 }),
      });
      expect(update.status).toBe(409);
      expect(await update.json()).toMatchObject({
        error: "Live Activity is already terminal (expired)",
        status: "expired",
        endedAt: expect.any(String),
        expiresAt: "2026-08-13T12:01:00.000Z",
        activity: { id: body.activity.id, status: "expired" },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Live Activity late push results (#174)", () => {
  const D1 = "activity_dev_1";
  const D2 = "activity_dev_2";
  const PUSH_TO_START = { [D1]: "aa".repeat(32), [D2]: "bb".repeat(32) } as const;
  const OK: HeldPushResult = { status: 200, reason: null, accepted: true };
  const UNAVAILABLE: HeldPushResult = { status: 503, reason: "Unavailable", accepted: false };
  const GONE: HeldPushResult = { status: 410, reason: "Unregistered", accepted: false };
  const LIVE = ["starting", "active", "partial"];

  /** Holds the first matching APNs push until released; resolves `entered` once it is in flight. */
  function holdPush(event: string, match: { activityId?: string; token?: string } = {}) {
    let enter = () => {};
    let release: (result: HeldPushResult) => void = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const result = new Promise<HeldPushResult>((resolve) => {
      release = resolve;
    });
    apnsState.holds.push({ event, ...match, enter, result });
    return { entered, release };
  }

  async function startedId(response: Response | Promise<Response>): Promise<string> {
    const resolved = await response;
    expect(resolved.status).toBe(201);
    return ((await resolved.json()) as { activity: { id: string } }).activity.id;
  }

  function heldActivityId(): string {
    const input = apnsCalls.at(-1)?.input as { props?: { activityId?: string } } | undefined;
    const props = input?.props;
    if (!props?.activityId) throw new Error("Expected a held push");
    return props.activityId;
  }

  function activityRow(id: string) {
    return db.select().from(schema.liveActivity).where(eq(schema.liveActivity.id, id)).get();
  }

  function deliveryRow(activityId: string, deviceId = D1) {
    const row = db
      .select()
      .from(schema.liveActivityDelivery)
      .where(
        and(
          eq(schema.liveActivityDelivery.activityId, activityId),
          eq(schema.liveActivityDelivery.deviceId, deviceId),
        ),
      )
      .get();
    if (!row) throw new Error(`Expected a delivery for ${activityId} on ${deviceId}`);
    return row;
  }

  function plain(ciphertext: string | null | undefined): string | null {
    return ciphertext ? decryptLiveActivityToken(ciphertext) : null;
  }

  function devicePushToStart(deviceId = D1): string | null {
    const row = db.select().from(schema.device).where(eq(schema.device.id, deviceId)).get();
    return plain(row?.liveActivityPushToStartTokenCiphertext);
  }

  function operation(activityId: string, event: string) {
    return db
      .select()
      .from(schema.liveActivityOperation)
      .where(
        and(
          eq(schema.liveActivityOperation.activityId, activityId),
          eq(schema.liveActivityOperation.event, event),
        ),
      )
      .get();
  }

  function attempts(activityId: string, event: string) {
    return db
      .select()
      .from(schema.liveActivityDeliveryAttempt)
      .where(
        and(
          eq(schema.liveActivityDeliveryAttempt.activityId, activityId),
          eq(schema.liveActivityDeliveryAttempt.event, event),
        ),
      )
      .all();
  }

  /** The signed background route the expo-widgets patch calls with `tokenRegistrationToken`. */
  function registerInBackground(deliveryId: string, nativeActivityId: string, updateToken: string) {
    const call = apnsCalls.find(
      (item) =>
        (item.input as { attributes?: { deliveryId?: string } }).attributes?.deliveryId ===
        deliveryId,
    );
    const input = call?.input as { attributes?: { tokenRegistrationToken?: string } } | undefined;
    const registrationToken = input?.attributes?.tokenRegistrationToken;
    if (!registrationToken) throw new Error(`Expected a start push for ${deliveryId}`);
    return app.request("/api/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deliveryId,
        registrationToken,
        nativeActivityId,
        updateToken,
      }),
    });
  }

  /** A first binding as the native registrar makes it, through the signed background route. */
  async function bind(
    activityId: string,
    nativeActivityId: string,
    updateToken: string,
    deviceId = D1,
  ) {
    const delivery = deliveryRow(activityId, deviceId);
    const response = await registerInBackground(delivery.id, nativeActivityId, updateToken);
    expect(response.status).toBe(200);
  }

  function registerPushToStart(token: string, deviceId = D1) {
    return app.request("/api/devices/live-activity/push-to-start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId,
        pushToStartToken: token,
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
  }

  async function unregisterFirstDevice() {
    const device = db.select().from(schema.device).where(eq(schema.device.id, D1)).get();
    if (!device) throw new Error("Missing fixture device");
    const response = await app.request("/api/devices", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expoPushToken: device.expoPushToken }),
    });
    expect(response.status).toBe(200);
    expect(db.select().from(schema.device).where(eq(schema.device.id, D1)).get()).toBeUndefined();
    return () => db.insert(schema.device).values(device).run();
  }

  it("skips a device removed during a held start and settles the surviving sibling", async () => {
    const held = holdPush("start", { token: PUSH_TO_START[D1] });
    const request = () =>
      start({ title: "Unregister", status: "Starting", deviceIds: [D1, D2] }, "held-remove");
    const pending = request();
    await held.entered;
    const restore = await unregisterFirstDevice();
    try {
      held.release(OK);
      const response = await pending;
      expect(response.status).toBe(201);
      const body = await response.json();
      expect(body).toMatchObject({ accepted: 1, failed: 0, activity: { status: "active" } });
      expect(attempts(body.activity.id, "start")).toHaveLength(1);
      expect(await (await request()).json()).toMatchObject({
        idempotent: true,
        accepted: 1,
        activity: { status: "active" },
      });
      expect(apnsCalls).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("retains an accepted end after unregister when a sibling replays", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1, D2] }));
    await bind(a, "native-accepted", "aa".repeat(32));
    const end = () =>
      agent(`/${a}/end`, WRITE_SECRET, {
        method: "POST",
        body: "{}",
        headers: { "Idempotency-Key": "delete-after-end" },
      });
    expect(await (await end()).json()).toMatchObject({ accepted: 1, failed: 1 });
    const restore = await unregisterFirstDevice();
    try {
      await bind(a, "native-sibling", "bb".repeat(32), D2);
      expect(operation(a, "end")).toMatchObject({ acceptedCount: 2, failedCount: 0 });
      expect(activityRow(a)).toMatchObject({ acceptedCount: 2, failedCount: 0 });
      expect(attempts(a, "end")).toHaveLength(3);
      expect(await (await end()).json()).toMatchObject({
        idempotent: true,
        accepted: 2,
        failed: 0,
      });
      expect(apnsCalls).toHaveLength(4);
    } finally {
      restore();
    }
  });

  it("ignores a stale replay rejection after a late PATCH clears the uploaded token and its replacement succeeds", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    const old = "a7".repeat(32);
    const rotated = "b7".repeat(32);
    await bind(a, "native-replay", old);
    const patch = (status: string) =>
      agent(`/${a}`, WRITE_SECRET, { method: "PATCH", body: JSON.stringify({ status }) });
    const heldPatch = holdPush("update", { token: old });
    const patching = patch("slow");
    await heldPatch.entered;
    apnsState.rejectEvent = "update";
    apnsState.rejection = GONE;
    expect((await patch("rejected")).status).toBe(200);
    apnsState.rejectEvent = null;
    expect(deliveryRow(a).updateTokenCiphertext).toBeNull();
    const end = () =>
      agent(`/${a}/end`, WRITE_SECRET, {
        method: "POST",
        body: "{}",
        headers: { "Idempotency-Key": "rotate-end" },
      });
    expect(await (await end()).json()).toMatchObject({ failed: 1 });
    const heldReplay = holdPush("end", { token: old });
    const first = registerUpdateToken(undefined, "native-replay", old);
    await heldReplay.entered;
    heldPatch.release(GONE);
    expect((await patching).status).toBe(200);
    expect(deliveryRow(a).updateTokenCiphertext).toBeNull();
    const second = await registerUpdateToken(undefined, "native-replay", rotated);
    expect(await second.json()).toMatchObject({ replayedTerminal: true });
    heldReplay.release(GONE);
    expect((await first).status).toBe(200);
    expect(operation(a, "end")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    expect(activityRow(a)).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    expect(deliveryRow(a)).toMatchObject({
      lastEvent: "end",
      lastApnsStatus: 200,
      lastApnsReason: null,
    });
    expect(plain(deliveryRow(a).updateTokenCiphertext)).toBe(rotated);
    expect(await (await end()).json()).toMatchObject({ idempotent: true, accepted: 1, failed: 0 });
    expect(attempts(a, "end")).toHaveLength(2);
  });

  it("lets the signed registrar correct a unique stale pin without allowing a session rebind or stealing a pin", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    db.update(schema.liveActivity)
      .set({ expiresAt: new Date(0) })
      .where(eq(schema.liveActivity.id, a))
      .run();
    const b = await startedId(start({ title: "B", status: "Starting", deviceIds: [D1] }));
    const token = "ac".repeat(32);
    db.update(schema.liveActivityDelivery)
      .set({
        nativeActivityId: "expired-a",
        updateTokenCiphertext: encryptLiveActivityToken(token),
        status: "active",
      })
      .where(eq(schema.liveActivityDelivery.activityId, b))
      .run();
    expect((await registerUpdateToken(b, "real-b", token)).status).toBe(404);
    await bind(b, "real-b", "bd".repeat(32));
    expect((await registerUpdateToken(undefined, "expired-a", token)).status).toBe(404);
    expect((await registerUpdateToken(b, "expired-a", token)).status).toBe(404);
    db.update(schema.liveActivityDelivery)
      .set({ nativeActivityId: "taken" })
      .where(eq(schema.liveActivityDelivery.activityId, a))
      .run();
    expect((await registerInBackground(deliveryRow(b).id, "taken", token)).status).toBe(404);
    expect(deliveryRow(b).nativeActivityId).toBe("real-b");
    expect(plain(deliveryRow(b).updateTokenCiphertext)).toBe("bd".repeat(32));
  });

  async function interruptTerminalRegistration(deviceId: string = D1) {
    const a = await startedId(
      start({ title: "Interrupted", status: "Running", deviceIds: [deviceId] }),
    );
    const end = () =>
      agent(`/${a}/end`, WRITE_SECRET, {
        method: "POST",
        body: "{}",
        headers: { "Idempotency-Key": `interrupted-end-${deviceId}` },
      });
    expect(await (await end()).json()).toMatchObject({ failed: 1, updateTokenPending: true });
    const { registerDeliveryToken } = await import("./live-activity-registration");
    const input = {
      deviceId,
      activityId: a,
      nativeActivityId: "native-interrupted",
      updateToken: "ca".repeat(32),
      environment: "sandbox",
      schemaVersion: 1,
    } as const;
    const registered = db.transaction((tx) =>
      registerDeliveryToken(tx, { kind: "session", userId: "activity_user_1", input }),
    );
    expect(registered).toMatchObject({ replayTerminal: true });
    return { a, end, input, deliveryId: deliveryRow(a, deviceId).id };
  }

  it.each(["registration", "startup", "idempotent end"])(
    "recovers a committed registration before dispatch via %s",
    async (path) => {
      const { a, end, input } = await interruptTerminalRegistration();
      if (path === "registration") {
        const retry = await registerUpdateToken(
          undefined,
          input.nativeActivityId,
          input.updateToken,
        );
        expect(await retry.json()).toMatchObject({ replayedTerminal: true });
      } else if (path === "startup") {
        const { recoverLiveActivities } = await import("./activities");
        await recoverLiveActivities();
        await recoverLiveActivities();
      } else {
        expect(await (await end()).json()).toMatchObject({
          idempotent: true,
          accepted: 1,
          failed: 0,
        });
      }
      expect(apnsCalls).toHaveLength(2);
      expect(deliveryRow(a)).toMatchObject({ lastApnsStatus: 200, status: "ended" });
      expect(await (await end()).json()).toMatchObject({
        idempotent: true,
        accepted: 1,
        failed: 0,
      });
      expect(attempts(a, "end")).toHaveLength(2);
    },
  );

  it.each(["lar_abandoned", null])(
    "recovers a prior process's replay claim %s once",
    async (claim) => {
      const { a, deliveryId } = await interruptTerminalRegistration();
      db.update(schema.liveActivityDelivery)
        .set({ endReplayClaim: claim })
        .where(eq(schema.liveActivityDelivery.id, deliveryId))
        .run();
      const { recoverLiveActivities } = await import("./activities");
      await recoverLiveActivities();
      await recoverLiveActivities();
      expect(deliveryRow(a)).toMatchObject({ endReplayClaim: null, lastApnsStatus: 200 });
      expect(operation(a, "end")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
      expect(apnsCalls).toHaveLength(2);
    },
  );

  it("leaves an expired committed registration unsent at startup and on retries", async () => {
    const { a, end, deliveryId, input } = await interruptTerminalRegistration();
    db.update(schema.liveActivity)
      .set({ expiresAt: new Date(0) })
      .where(eq(schema.liveActivity.id, a))
      .run();
    const { recoverLiveActivities } = await import("./activities");
    await recoverLiveActivities();
    expect(
      (await registerInBackground(deliveryId, input.nativeActivityId, input.updateToken)).status,
    ).toBe(404);
    expect(await (await end()).json()).toMatchObject({ idempotent: true, accepted: 0, failed: 1 });
    expect(apnsCalls).toHaveLength(1);
  });

  it("lets only one registration dispatch a committed end while the other retries", async () => {
    const { a, deliveryId, input } = await interruptTerminalRegistration();
    const held = holdPush("end", { token: input.updateToken });
    const first = registerInBackground(deliveryId, input.nativeActivityId, input.updateToken);
    await held.entered;
    const second = await registerUpdateToken(undefined, input.nativeActivityId, input.updateToken);
    const owner = deliveryRow(a).endReplayClaim;
    held.release(OK);
    expect(await (await first).json()).toMatchObject({ replayedTerminal: true });
    expect(second.status).toBe(404);
    expect(owner).toMatch(/^lar_/);
    expect(deliveryRow(a).endReplayClaim).toBeNull();
    expect(apnsCalls).toHaveLength(2);
  });

  it("skips replay after allowlist removal and recovers on a later admitted retry", async () => {
    const { a, end } = await interruptTerminalRegistration();
    const { env } = await import("../env");
    const { recoverLiveActivities } = await import("./activities");
    const previous = [...env.ALLOWED_EMAILS];
    env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, "other@example.test");
    try {
      await recoverLiveActivities();
      expect(apnsCalls).toHaveLength(1);
      expect(deliveryRow(a).endReplayClaim).toBe("pending");
    } finally {
      env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, ...previous);
    }
    expect(await (await end()).json()).toMatchObject({ idempotent: true, accepted: 1, failed: 0 });
    expect(apnsCalls).toHaveLength(2);
  });

  it("continues startup after one replay fails and leaves only that delivery pending", async () => {
    const onD1 = await interruptTerminalRegistration(D1);
    const onD2 = await interruptTerminalRegistration(D2);
    const { sqlite } = await import("../db");
    const { recoverLiveActivities } = await import("./activities");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // Abort whichever replay is dispatched first, independent of SQLite scan order.
    let firstId: string | undefined;
    apnsState.duringPush = async (input) => {
      if (firstId) {
        sqlite.exec("DROP TRIGGER abort_first_replay");
        return;
      }
      firstId = (input.props as { activityId: string }).activityId;
      sqlite.exec(`CREATE TEMP TRIGGER abort_first_replay BEFORE UPDATE OF accepted_count ON live_activity_operation
        WHEN NEW.event = 'end' BEGIN SELECT RAISE(ABORT, 'sensitive fixture message'); END;`);
    };
    try {
      await recoverLiveActivities();
      expect(error.mock.calls).toEqual([["[live-activity] End replay failed", "Error"]]);
    } finally {
      apnsState.duringPush = null;
      sqlite.exec("DROP TRIGGER IF EXISTS abort_first_replay");
      error.mockRestore();
    }
    const failed = firstId === onD1.a ? onD1 : onD2;
    const sent = failed === onD1 ? onD2 : onD1;
    expect(apnsCalls).toHaveLength(4);
    expect(deliveryRow(failed.a, failed.input.deviceId).endReplayClaim).toBe("pending");
    expect(operation(failed.a, "end")).toMatchObject({ acceptedCount: 0, failedCount: 1 });
    expect(deliveryRow(sent.a, sent.input.deviceId).endReplayClaim).toBeNull();
    expect(operation(sent.a, "end")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    await recoverLiveActivities();
    expect(apnsCalls).toHaveLength(5);
    expect(operation(failed.a, "end")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    expect(attempts(sent.a, "end")).toHaveLength(2);
  });

  it("shares an in-progress startup without resetting the held replay's claim", async () => {
    const { a, input } = await interruptTerminalRegistration();
    const { recoverLiveActivities } = await import("./activities");
    const held = holdPush("end", { token: input.updateToken });
    const first = recoverLiveActivities();
    await held.entered;
    const claim = deliveryRow(a).endReplayClaim;
    const concurrent = recoverLiveActivities();
    const after = deliveryRow(a).endReplayClaim;
    held.release(OK);
    await Promise.all([first, concurrent]);
    expect(claim).toMatch(/^lar_/);
    expect(after).toBe(claim);
    expect(apnsCalls).toHaveLength(2);
    expect(attempts(a, "end")).toHaveLength(2);
    expect(operation(a, "end")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
  });

  it("returns a replay claim to pending if its outcome transaction is interrupted", async () => {
    const { a, end, deliveryId } = await interruptTerminalRegistration();
    const { sqlite } = await import("../db");
    const { replayLateTerminalDelivery } = await import("./activities");
    sqlite.exec(`CREATE TEMP TRIGGER interrupt_end BEFORE UPDATE OF accepted_count ON live_activity_operation
      WHEN NEW.event = 'end' BEGIN SELECT RAISE(ABORT, 'test interruption'); END;`);
    try {
      await expect(replayLateTerminalDelivery(a, deliveryId)).rejects.toThrow("test interruption");
      expect(deliveryRow(a)).toMatchObject({
        lastApnsReason: "MissingUpdateToken",
        endReplayClaim: "pending",
      });
      expect(attempts(a, "end")).toHaveLength(1);
    } finally {
      sqlite.exec("DROP TRIGGER interrupt_end");
    }
    expect(await (await end()).json()).toMatchObject({ idempotent: true, accepted: 1, failed: 0 });
    expect(apnsCalls).toHaveLength(3);
    expect(apnsCalls[2]?.input).toEqual(apnsCalls[1]?.input);
    expect(attempts(a, "end")).toHaveLength(2);
  });

  it("claims an interrupted replay only once when two dispatchers and a registration race", async () => {
    const { a, deliveryId, input } = await interruptTerminalRegistration();
    const { replayLateTerminalDelivery } = await import("./activities");
    const held = holdPush("end", { token: input.updateToken });
    const first = replayLateTerminalDelivery(a, deliveryId);
    await held.entered;
    const second = await replayLateTerminalDelivery(a, deliveryId);
    const other = await registerInBackground(deliveryId, input.nativeActivityId, input.updateToken);
    held.release(OK);
    await first;
    expect(second).toBeNull();
    expect(other.status).toBe(404);
    expect(apnsCalls).toHaveLength(2);
    expect(attempts(a, "end")).toHaveLength(2);
  });

  it("releases an orphaned pending target after a sibling PATCH made the activity partial", async () => {
    const a = await startedId(start({ title: "A", status: "Starting", deviceIds: [D1, D2] }));
    await bind(a, "native-partial", "dc".repeat(32));
    // Restore the durable state at interruption: only D1's start attempt made it to disk.
    const pending = deliveryRow(a, D2);
    db.delete(schema.liveActivityDeliveryAttempt)
      .where(eq(schema.liveActivityDeliveryAttempt.deliveryId, pending.id))
      .run();
    db.update(schema.liveActivityDelivery)
      .set({ status: "pending", lastEvent: null, lastSequence: -1, lastApnsStatus: null })
      .where(eq(schema.liveActivityDelivery.id, pending.id))
      .run();
    db.update(schema.liveActivityOperation)
      .set({ acceptedCount: 0, failedCount: 0 })
      .where(eq(schema.liveActivityOperation.activityId, a))
      .run();
    db.update(schema.liveActivity)
      .set({ status: "starting", acceptedCount: 0, failedCount: 0 })
      .where(eq(schema.liveActivity.id, a))
      .run();

    const patch = await agent(`/${a}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Running" }),
    });
    expect(await patch.json()).toMatchObject({
      activity: { status: "partial" },
      accepted: 1,
      failed: 1,
    });
    // Keep the newer PATCH totals distinct from the recovered start's 1/1.
    apnsState.rejectEvent = "update";
    const rejected = await agent(`/${a}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Still running" }),
    });
    expect(await rejected.json()).toMatchObject({
      activity: { status: "partial" },
      accepted: 0,
      failed: 2,
    });
    const afterPatch = activityRow(a);
    expect(deliveryRow(a, D2).status).toBe("pending");
    const { recoverLiveActivities } = await import("./activities");
    await recoverLiveActivities();
    await recoverLiveActivities();
    expect(deliveryRow(a, D2)).toMatchObject({
      status: "failed",
      lastApnsReason: "StartInterrupted",
    });
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
    expect(activityRow(a)).toEqual(afterPatch);
    expect(attempts(a, "start")).toHaveLength(1);
    expect(apnsCalls).toHaveLength(4);
    expect((await start({ title: "Next", status: "Starting", deviceIds: [D2] })).status).toBe(201);
  });

  async function abortHeldStart(
    held: ReturnType<typeof holdPush> | ReturnType<typeof holdPush>[],
    pending: Promise<Response>,
  ) {
    const { sqlite } = await import("../db");
    sqlite.exec(`CREATE TEMP TRIGGER abort_late_start AFTER INSERT ON live_activity_delivery_attempt
      WHEN NEW.event = 'start' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const push of Array.isArray(held) ? held : [held]) push.release(OK);
      expect((await pending).status).toBe(500);
    } finally {
      error.mockRestore();
      sqlite.exec("DROP TRIGGER abort_late_start");
    }
  }

  it("replays the start totals when D2's attempt aborts after a newer PATCH", async () => {
    const held = holdPush("start", { token: PUSH_TO_START[D2] });
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "patched-start");
    const pending = request();
    await held.entered;
    const a = heldActivityId();
    await bind(a, "native-patched", "dc".repeat(32));
    const patch = (status: string) =>
      agent(`/${a}`, WRITE_SECRET, { method: "PATCH", body: JSON.stringify({ status }) });
    expect(await (await patch("Running")).json()).toMatchObject({ accepted: 1, failed: 1 });
    apnsState.rejectEvent = "update";
    expect(await (await patch("Still running")).json()).toMatchObject({ accepted: 0, failed: 2 });
    const afterPatch = activityRow(a);
    expect(attempts(a, "start")).toHaveLength(1);
    await abortHeldStart(held, pending);
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
    expect(deliveryRow(a, D2)).toMatchObject({
      status: "failed",
      lastApnsReason: "StartInterrupted",
    });
    expect(await (await request()).json()).toMatchObject({
      idempotent: true,
      accepted: 1,
      failed: 1,
      activity: {
        id: a,
        sequence: 2,
        status: "partial",
        props: { status: "Still running" },
        accepted: 0,
        failed: 2,
      },
    });
    expect(activityRow(a)).toEqual(afterPatch);
    expect(attempts(a, "start")).toHaveLength(1);
    expect(apnsCalls).toHaveLength(4);
  });

  it("counts a signed registration once when its start attempt aborts", async () => {
    const { recoverLiveActivities } = await import("./activities");
    const held = holdPush("start");
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1] }, "registered-start");
    const pending = request();
    await held.entered;
    const a = heldActivityId();
    await bind(a, "native-registered", "da".repeat(32));
    const registered = deliveryRow(a);
    expect(registered.status).toBe("active");
    // Registration removed the last pending marker, but the sender still owns the start.
    const inFlight = await request();
    const beforeAbort = operation(a, "start");
    await abortHeldStart(held, pending);
    expect(inFlight.status).toBe(202);
    expect(beforeAbort).toMatchObject({ acceptedCount: 0, failedCount: 0 });
    expect(attempts(a, "start")).toHaveLength(0);
    const expected = { acceptedCount: 1, failedCount: 0 };
    expect(operation(a, "start")).toMatchObject(expected);
    expect(activityRow(a)).toMatchObject({ status: "active", ...expected });
    const replay = {
      idempotent: true,
      accepted: 1,
      failed: 0,
      activity: { id: a, status: "active", accepted: 1, failed: 0 },
    };
    expect(await (await request()).json()).toMatchObject(replay);
    await recoverLiveActivities();
    await recoverLiveActivities();
    expect(await (await request()).json()).toMatchObject(replay);
    expect(operation(a, "start")).toMatchObject(expected);
    expect(deliveryRow(a)).toEqual(registered);
    expect(apnsCalls).toHaveLength(1);
  });

  it.each(["present", "unregistered"])(
    "counts a retained start attempt and a surviving registration with D1 %s",
    async (device) => {
      const { sqlite } = await import("../db");
      const { recoverLiveActivities } = await import("./activities");
      const held = holdPush("start", { token: PUSH_TO_START[D2] });
      const request = () =>
        start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "registered-patch");
      const pending = request();
      await held.entered;
      const a = heldActivityId();
      await bind(a, "native-first", "dc".repeat(32));
      await bind(a, "native-second", "dd".repeat(32), D2);
      const patch = await agent(`/${a}`, WRITE_SECRET, {
        method: "PATCH",
        body: JSON.stringify({ status: "Running" }),
      });
      expect(await patch.json()).toMatchObject({ activity: { status: "active", sequence: 1 } });
      const afterPatch = activityRow(a);
      // Interrupt the owner's settlement too, leaving startup to recover the operation.
      sqlite.exec(`CREATE TEMP TRIGGER abort_settlement BEFORE UPDATE OF accepted_count ON live_activity_operation
      WHEN NEW.event = 'start' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
      try {
        await abortHeldStart(held, pending);
      } finally {
        sqlite.exec("DROP TRIGGER abort_settlement");
      }
      const restore = device === "unregistered" ? await unregisterFirstDevice() : undefined;
      try {
        // Reproduce both historical checkpoints before the registration repair.
        db.update(schema.liveActivityOperation)
          .set({ acceptedCount: device === "unregistered" ? 1 : 0 })
          .where(
            and(
              eq(schema.liveActivityOperation.activityId, a),
              eq(schema.liveActivityOperation.event, "start"),
            ),
          )
          .run();
        expect(attempts(a, "start")).toHaveLength(1);
        for (let pass = 0; pass < 3; pass++) {
          await recoverLiveActivities();
          expect(operation(a, "start")).toMatchObject({ acceptedCount: 2, failedCount: 0 });
          expect(await (await request()).json()).toMatchObject({
            idempotent: true,
            accepted: 2,
            failed: 0,
          });
        }
        expect(activityRow(a)).toEqual(afterPatch);
        expect(apnsCalls).toHaveLength(4);
      } finally {
        restore?.();
      }
    },
  );

  it.each(["explicit end", "partial replacement"])(
    "keeps signed registration evidence after %s precedes a start rollback",
    async (terminal) => {
      const { recoverLiveActivities } = await import("./activities");
      const deviceIds = terminal === "explicit end" ? [D2] : [D1, D2];
      const held = holdPush("start", { token: PUSH_TO_START[D2] });
      const request = () => start({ title: "A", status: "Starting", deviceIds }, "late-start");
      const pending = request();
      await held.entered;
      const a = heldActivityId();
      await bind(a, "native-early", "bc".repeat(32), D2);
      if (terminal === "explicit end") {
        expect(
          (await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" })).status,
        ).toBe(200);
      } else {
        await startedId(start({ title: "B", status: "Starting", deviceIds: [D2], replace: true }));
      }
      const before = activityRow(a);
      const delivery = deliveryRow(a, D2);
      expect(delivery).toMatchObject({ status: "ended", nativeActivityId: "native-early" });
      const calls = apnsCalls.length;
      await abortHeldStart(held, pending);
      for (let pass = 0; pass < 2; pass++) {
        await recoverLiveActivities();
        expect(await (await request()).json()).toMatchObject({
          idempotent: true,
          accepted: deviceIds.length,
          failed: 0,
        });
      }
      expect(operation(a, "start")).toMatchObject({
        acceptedCount: deviceIds.length,
        failedCount: 0,
      });
      if (terminal === "explicit end") expect(activityRow(a)).toEqual(before);
      expect(deliveryRow(a, D2)).toEqual(delivery);
      expect(apnsCalls).toHaveLength(calls);
    },
  );

  it("settles an unregistered replaced target only once after a start rollback", async () => {
    const { sqlite } = await import("../db");
    const { recoverLiveActivities } = await import("./activities");
    const held = holdPush("start", { token: PUSH_TO_START[D2] });
    const pending = start({ title: "A", status: "Starting", deviceIds: [D1, D2] });
    await held.entered;
    const a = heldActivityId();
    await startedId(start({ title: "B", status: "Starting", deviceIds: [D2], replace: true }));
    const terminal = deliveryRow(a, D2);
    await abortHeldStart(held, pending);
    await recoverLiveActivities();
    const changes = sqlite.prepare("SELECT total_changes() AS n").get();
    await recoverLiveActivities();
    expect(sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
    expect(deliveryRow(a, D2)).toEqual(terminal);
    expect(apnsCalls).toHaveLength(3);
  });

  it("repairs an aborted start count write from a durable receipt on immediate retry", async () => {
    const { sqlite } = await import("../db");
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1] }, "count-rollback");
    sqlite.exec(`CREATE TEMP TRIGGER abort_counts BEFORE UPDATE OF accepted_count ON live_activity_operation
      WHEN NEW.event = 'start' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await request()).status).toBe(500);
    } finally {
      error.mockRestore();
      sqlite.exec("DROP TRIGGER abort_counts");
    }
    const a = heldActivityId();
    expect(attempts(a, "start")).toMatchObject([{ apnsStatus: 200 }]);
    expect(await (await request()).json()).toMatchObject({
      idempotent: true,
      accepted: 1,
      failed: 0,
      activity: { status: "active", accepted: 1, failed: 0 },
    });
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    expect(apnsCalls).toHaveLength(1);
  });

  async function abandonStart(request: () => Promise<Response>, abortBothReceipts = false) {
    const { sqlite } = await import("../db");
    sqlite.exec(`CREATE TEMP TRIGGER abort_second_receipt BEFORE INSERT ON live_activity_delivery_attempt
      WHEN NEW.event = 'start' AND (${Number(abortBothReceipts)} OR NEW.delivery_id IN
      (SELECT id FROM live_activity_delivery WHERE device_id = 'activity_dev_2'))
      BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;
      CREATE TEMP TRIGGER abort_totals BEFORE UPDATE OF accepted_count ON live_activity_operation
      WHEN NEW.event = 'start' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await request()).status).toBe(500);
    } finally {
      error.mockRestore();
      sqlite.exec("DROP TRIGGER abort_second_receipt; DROP TRIGGER abort_totals");
    }
    const a = heldActivityId();
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 0, failedCount: 0 });
    expect(deliveryRow(a, D2).status).toBe("pending");
    return a;
  }

  it("repairs totals without marking a pending sibling after its receipt and settlement fail", async () => {
    const { recoverLiveActivities } = await import("./activities");
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "abandoned-start");
    const a = await abandonStart(request);
    const pending = deliveryRow(a, D2);
    expect(attempts(a, "start")).toMatchObject([
      { deliveryId: deliveryRow(a).id, apnsStatus: 200 },
    ]);
    for (let pass = 0; pass < 3; pass++) {
      const retry = await request();
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({
        idempotent: true,
        accepted: 1,
        failed: 1,
        activity: { id: a, status: "starting", accepted: 1, failed: 1 },
      });
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
      expect(deliveryRow(a, D2)).toEqual(pending);
    }
    await recoverLiveActivities();
    expect(deliveryRow(a, D2)).toMatchObject({
      status: "failed",
      lastApnsReason: "StartInterrupted",
    });
    expect(activityRow(a)).toMatchObject({ status: "partial", acceptedCount: 1, failedCount: 1 });
    expect(attempts(a, "start")).toHaveLength(1);
    expect(apnsCalls).toHaveLength(2);
  });

  it("uses the transactional activity status when a start expires after lookup", async () => {
    const { replayStart } = await import("./activities");
    const a = await abandonStart(() =>
      start({ title: "A", status: "Starting", deviceIds: [D2] }, "stale-lookup"),
    );
    const stale = activityRow(a);
    if (!stale) throw new Error("Missing start");
    expect(stale.status).toBe("starting");
    const expired = db
      .update(schema.liveActivity)
      .set({ status: "expired", endedAt: new Date() })
      .where(eq(schema.liveActivity.id, a))
      .returning()
      .get();
    expect(replayStart(stale)).toMatchObject({
      status: 200,
      row: expired,
      counts: { accepted: 0, failed: 1 },
    });
    expect(deliveryRow(a, D2).status).toBe("pending");
    expect(attempts(a, "start")).toHaveLength(0);
    expect(apnsCalls).toHaveLength(1);
  });

  it("accepts a signed registration after retry when the receipt and settlement both failed", async () => {
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "pending-registration");
    const a = await abandonStart(request);
    expect(await (await request()).json()).toMatchObject({ accepted: 1, failed: 1 });
    await bind(a, "native-after-retry", "ab".repeat(32), D2);
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 2, failedCount: 0 });
    expect(activityRow(a)).toMatchObject({ status: "active", acceptedCount: 2, failedCount: 0 });
    expect(await (await request()).json()).toMatchObject({
      accepted: 2,
      failed: 0,
      activity: { status: "active", accepted: 2, failed: 0 },
    });
    expect(attempts(a, "start")).toHaveLength(1);
    expect(apnsCalls).toHaveLength(2);
  });

  it.each(["operation", "activity"])(
    "keeps a signed token when the %s count repair fails inside registration",
    async (failedWrite) => {
      const { sqlite } = await import("../db");
      const { recoverLiveActivities } = await import("./activities");
      const a = await abandonStart(() =>
        start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "registration-fault"),
      );
      const register = () =>
        registerInBackground(deliveryRow(a, D2).id, "native-fault", "be".repeat(32));
      const table = failedWrite === "operation" ? "live_activity_operation" : "live_activity";
      sqlite.exec(`CREATE TEMP TRIGGER abort_registration_counts BEFORE UPDATE OF accepted_count ON ${table}
        BEGIN SELECT RAISE(ABORT, 'private fixture message'); END;`);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await register()).status).toBe(200);
        expect(log.mock.calls).toEqual([
          ["[live-activity] Registration count repair failed", "Error"],
        ]);
        expect(operation(a, "start")).toMatchObject({ acceptedCount: 0, failedCount: 0 });
        expect(deliveryRow(a, D2)).toMatchObject({
          status: "active",
          nativeActivityId: "native-fault",
        });
        expect(plain(deliveryRow(a, D2).updateTokenCiphertext)).toBe("be".repeat(32));
      } finally {
        log.mockRestore();
        sqlite.exec("DROP TRIGGER abort_registration_counts");
      }
      await recoverLiveActivities();
      expect((await register()).status).toBe(200);
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 2, failedCount: 0 });
      expect(activityRow(a)).toMatchObject({ status: "active", acceptedCount: 2, failedCount: 0 });
      expect(attempts(a, "start")).toHaveLength(1);
      expect(apnsCalls).toHaveLength(2);
    },
  );

  async function endBeforeStartRollback(deviceIds = [D1]) {
    const holds = deviceIds.map(() => holdPush("start"));
    const pending = start({ title: "A", status: "Starting", deviceIds }, "interrupted-then-ended");
    await Promise.all(holds.map((held) => held.entered));
    const a = heldActivityId();
    const end = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    expect(await end.json()).toMatchObject({ failed: deviceIds.length, updateTokenPending: true });
    await abortHeldStart(holds, pending);
    expect(operation(a, "start")).toMatchObject({
      acceptedCount: 0,
      failedCount: deviceIds.length,
    });
    return a;
  }

  async function abortStartRepair<T>(register: () => T | Promise<T>) {
    const { sqlite } = await import("../db");
    sqlite.exec(`CREATE TEMP TRIGGER abort_registration_counts BEFORE UPDATE OF accepted_count ON live_activity_operation
      WHEN NEW.event = 'start' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await register();
      expect(log.mock.calls).toEqual([
        ["[live-activity] Registration count repair failed", "Error"],
      ]);
      return result;
    } finally {
      log.mockRestore();
      sqlite.exec("DROP TRIGGER abort_registration_counts");
    }
  }

  it("commits the pending END claim even when registration count repair aborts", async () => {
    const { recoverLiveActivities } = await import("./activities");
    const { registerDeliveryToken } = await import("./live-activity-registration");
    const a = await endBeforeStartRollback();
    await abortStartRepair(() => {
      const result = db.transaction((tx) =>
        registerDeliveryToken(tx, {
          kind: "session",
          userId: "activity_user_1",
          input: {
            activityId: a,
            deviceId: D1,
            nativeActivityId: "native-end",
            updateToken: "bc".repeat(32),
            environment: "sandbox",
            schemaVersion: 1,
          },
        }),
      );
      expect(result?.replayTerminal).toBe(true);
      expect(deliveryRow(a)).toMatchObject({ status: "ended", endReplayClaim: "pending" });
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 0, failedCount: 1 });
    });
    await recoverLiveActivities();
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    expect(operation(a, "end")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    expect(deliveryRow(a).endReplayClaim).toBeNull();
    expect(apnsCalls).toHaveLength(2);
  });

  it("preserves the first registration after unregister when the second END replays", async () => {
    const { recoverLiveActivities, replayStart } = await import("./activities");
    const a = await endBeforeStartRollback([D1, D2]);
    await bind(a, "native-first", "ab".repeat(32));
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
    const restore = await unregisterFirstDevice();
    try {
      await bind(a, "native-second", "cd".repeat(32), D2);
      const expected = { acceptedCount: 2, failedCount: 0 };
      expect(operation(a, "end")).toMatchObject(expected);
      expect(operation(a, "start")).toMatchObject(expected);
      await recoverLiveActivities();
      expect(replayStart({ id: a }).counts).toEqual({ accepted: 2, failed: 0 });
      expect(attempts(a, "start")).toHaveLength(0);
      expect(attempts(a, "end")).toHaveLength(4);
      expect(apnsCalls).toHaveLength(4);
    } finally {
      restore();
    }
  });

  it.each(
    ["during END replay", "after a transport error"].flatMap((timing) =>
      ["neither", D1, D2].map((abort) => ({ timing, abort })),
    ),
  )(
    "counts both receiptless starts when D1 unregisters $timing (abort repair on $abort)",
    async ({ timing, abort }) => {
      const { sqlite } = await import("../db");
      const { recoverLiveActivities, replayStart } = await import("./activities");
      const a = await endBeforeStartRollback([D1, D2]);
      const first = deliveryRow(a).id;
      const replay = timing === "during END replay" ? holdPush("end") : null;
      if (!replay) {
        apnsState.duringPush = async () => {
          throw new Error("SyntheticTransportError");
        };
      }
      const registerFirst = () => registerInBackground(first, "native-first", "ab".repeat(32));
      const registering = abort === D1 ? abortStartRepair(registerFirst) : registerFirst();
      let restore: (() => void) | undefined;
      try {
        if (replay) await replay.entered;
        else await registering;
        apnsState.duringPush = null;
        expect(deliveryRow(a).nativeActivityId).toBe("native-first");
        expect(operation(a, "start")).toMatchObject(
          abort === D1
            ? { acceptedCount: 0, failedCount: 2 }
            : { acceptedCount: 1, failedCount: 1 },
        );
        restore = await unregisterFirstDevice();
        replay?.release(OK);
        const registered = await registering;
        expect(registered.status).toBe(200);
        expect(await registered.json()).toMatchObject({ replayedTerminal: !replay });
        const ends = attempts(a, "end").filter((attempt) => attempt.deliveryId === first);
        expect(ends.map((attempt) => attempt.apnsReason)).toEqual(
          replay ? ["MissingUpdateToken"] : ["MissingUpdateToken", "SyntheticTransportError"],
        );
        expect(ends.every((attempt) => attempt.apnsStatus === null)).toBe(true);

        const registerSecond = () => bind(a, "native-second", "cd".repeat(32), D2);
        if (abort === D2) await abortStartRepair(registerSecond);
        else await registerSecond();
        expect(deliveryRow(a, D2)).toMatchObject({
          nativeActivityId: "native-second",
          endReplayClaim: null,
        });
        const terminal = activityRow(a);
        expect(operation(a, "end")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
        if (abort === D2) {
          expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
          if (replay) await recoverLiveActivities();
          else expect(replayStart({ id: a }).counts).toEqual({ accepted: 2, failed: 0 });
        }
        expect(operation(a, "start")).toMatchObject({ acceptedCount: 2, failedCount: 0 });
        const changes = sqlite.prepare("SELECT total_changes() AS n");
        const settled = changes.get();
        for (let pass = 0; pass < 4; pass++) {
          await recoverLiveActivities();
          expect(replayStart({ id: a }).counts).toEqual({ accepted: 2, failed: 0 });
          expect(changes.get()).toEqual(settled);
        }
        expect(activityRow(a)).toEqual(terminal);
        expect(attempts(a, "start")).toHaveLength(0);
        expect(attempts(a, "end")).toHaveLength(replay ? 3 : 4);
        expect(apnsCalls).toHaveLength(4);
      } finally {
        apnsState.duringPush = null;
        replay?.release(OK);
        await registering;
        restore?.();
      }
    },
  );

  it("recovers a live START when both repairs abort and D1 unregisters", async () => {
    const { sqlite } = await import("../db");
    const { recoverLiveActivities, replayStart } = await import("./activities");
    const a = await abandonStart(
      () => start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "live-fault"),
      true,
    );
    expect(replayStart({ id: a }).counts).toEqual({ accepted: 0, failed: 2 });
    await abortStartRepair(() => bind(a, "native-first", "ab".repeat(32)));
    expect(deliveryRow(a).nativeActivityId).toBe("native-first");
    const restore = await unregisterFirstDevice();
    try {
      await abortStartRepair(() => bind(a, "native-second", "cd".repeat(32), D2));
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 0, failedCount: 2 });
      const delivery = deliveryRow(a, D2);
      expect(delivery).toMatchObject({ status: "active", nativeActivityId: "native-second" });
      await recoverLiveActivities();
      expect(activityRow(a)).toMatchObject({ status: "active", acceptedCount: 2, failedCount: 0 });
      const changes = sqlite.prepare("SELECT total_changes() AS n");
      const settled = changes.get();
      await recoverLiveActivities();
      expect(replayStart({ id: a }).counts).toEqual({ accepted: 2, failed: 0 });
      expect(changes.get()).toEqual(settled);
      expect(deliveryRow(a, D2)).toEqual(delivery);
      expect(attempts(a, "start")).toHaveLength(0);
      expect(apnsCalls).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("keeps real 200 and 410 START receipts alongside an interrupted registration after unregister", async () => {
    const { sqlite } = await import("../db");
    const { recoverLiveActivities, replayStart } = await import("./activities");
    const third = "activity_dev_3";
    const now = new Date();
    db.insert(schema.device)
      .values({
        id: third,
        userId: "activity_user_1",
        expoPushToken: "ExponentPushToken[activity-3]",
        platform: "ios",
        active: true,
        liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("ee".repeat(32)),
        liveActivityTokenEnvironment: "sandbox",
        liveActivitySchemaVersion: 1,
        createdAt: now,
        lastSeenAt: now,
      })
      .run();
    let restore: (() => void) | undefined;
    try {
      const interrupted = holdPush("start", { token: PUSH_TO_START[D1] });
      const rejected = holdPush("start", { token: PUSH_TO_START[D2] });
      const pending = start({ title: "Mixed", status: "Starting", deviceIds: [D1, D2, third] });
      await Promise.all([interrupted.entered, rejected.entered]);
      const a = heldActivityId();
      const end = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
      expect(end.status).toBe(200);
      rejected.release(GONE);
      await bind(a, "native-rejected", "cd".repeat(32), D2);
      await bind(a, "native-accepted", "ef".repeat(32), third);
      const receipts = attempts(a, "start");
      expect(receipts).toHaveLength(2);
      expect(receipts).toContainEqual(
        expect.objectContaining({ deliveryId: deliveryRow(a, third).id, apnsStatus: 200 }),
      );
      expect(receipts).toContainEqual(
        expect.objectContaining({ deliveryId: deliveryRow(a, D2).id, apnsStatus: 410 }),
      );
      await abortHeldStart(interrupted, pending);
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 2 });
      apnsState.duringPush = async () => {
        throw new Error("SyntheticTransportError");
      };
      await abortStartRepair(() => bind(a, "native-first", "ab".repeat(32)));
      restore = await unregisterFirstDevice();
      const terminal = activityRow(a);
      const ends = attempts(a, "end");
      await recoverLiveActivities();
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 2, failedCount: 1 });
      const changes = sqlite.prepare("SELECT total_changes() AS n");
      const settled = changes.get();
      await recoverLiveActivities();
      expect(replayStart({ id: a }).counts).toEqual({ accepted: 2, failed: 1 });
      expect(changes.get()).toEqual(settled);
      expect(activityRow(a)).toEqual(terminal);
      expect(attempts(a, "start")).toEqual(receipts);
      expect(attempts(a, "end")).toEqual(ends);
      expect(apnsCalls).toHaveLength(6);
    } finally {
      apnsState.duringPush = null;
      restore?.();
      db.delete(schema.device).where(eq(schema.device.id, third)).run();
    }
  });

  it("does not credit an unregistered sibling when a pending END registration repeats", async () => {
    const { registerDeliveryToken } = await import("./live-activity-registration");
    const a = await endBeforeStartRollback([D1, D2]);
    const restore = await unregisterFirstDevice();
    try {
      const registered = db.transaction((tx) =>
        registerDeliveryToken(tx, {
          kind: "session",
          userId: "activity_user_1",
          input: {
            activityId: a,
            deviceId: D2,
            updateToken: "cd".repeat(32),
            environment: "sandbox",
            schemaVersion: 1,
          },
        }),
      );
      expect(registered?.replayTerminal).toBe(true);
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
      await bind(a, "native-second", "cd".repeat(32), D2);
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
      expect(attempts(a, "start")).toHaveLength(0);
      expect(apnsCalls).toHaveLength(3);
    } finally {
      restore();
    }
  });

  it("never drops a counted accept when unregister removes the only registration evidence", async () => {
    const { recoverLiveActivities, replayStart } = await import("./activities");
    const a = await abandonStart(
      () => start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "both-interrupted"),
      true,
    );
    await bind(a, "native-first", "ab".repeat(32));
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
    const restore = await unregisterFirstDevice();
    try {
      expect(replayStart({ id: a }).counts).toEqual({ accepted: 1, failed: 1 });
      await recoverLiveActivities();
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
      expect(attempts(a, "start")).toHaveLength(0);
      expect(apnsCalls).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it.each(["startup", "retry"])(
    "repairs a pre-upgrade terminal registration once on %s",
    async (path) => {
      const { sqlite } = await import("../db");
      const { recoverLiveActivities, replayStart } = await import("./activities");
      const a = await endBeforeStartRollback();
      await bind(a, "native-legacy", "ae".repeat(32));
      const terminal = activityRow(a);
      const delivery = deliveryRow(a);
      // #193 left the start's inferred failure behind after the end had succeeded.
      db.update(schema.liveActivityOperation)
        .set({ acceptedCount: 0, failedCount: 1 })
        .where(
          and(
            eq(schema.liveActivityOperation.activityId, a),
            eq(schema.liveActivityOperation.event, "start"),
          ),
        )
        .run();
      if (path === "startup") await recoverLiveActivities();
      else expect(replayStart({ id: a }).counts).toEqual({ accepted: 1, failed: 0 });
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
      const changes = sqlite.prepare("SELECT total_changes() AS n").get();
      await recoverLiveActivities();
      expect(replayStart({ id: a }).counts).toEqual({ accepted: 1, failed: 0 });
      expect(sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      expect(activityRow(a)).toEqual(terminal);
      expect(deliveryRow(a)).toEqual(delivery);
      expect(attempts(a, "start")).toHaveLength(0);
      expect(apnsCalls).toHaveLength(2);
    },
  );

  it("reports the original start error when dispatch reconciliation also fails", async () => {
    const ops = await import("../lib/ops");
    const held = holdPush("start");
    const pending = start({ title: "A", status: "Starting", deviceIds: [D1] });
    await held.entered;
    const original = new TypeError("original receipt failure");
    const transaction = vi
      .spyOn(db, "transaction")
      .mockImplementationOnce(() => {
        throw original;
      })
      .mockImplementationOnce(() => {
        throw new RangeError("private repair failure");
      });
    const report = vi.spyOn(ops, "reportServerError").mockImplementation(() => {});
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      held.release(OK);
      expect((await pending).status).toBe(500);
      expect(report.mock.calls[0]?.[1]).toBe(original);
      expect(log.mock.calls).toEqual([
        ["[live-activity] Start reconciliation failed", "RangeError"],
        ["[http] Request failed", "TypeError"],
      ]);
    } finally {
      transaction.mockRestore();
      report.mockRestore();
      log.mockRestore();
    }
    expect(apnsCalls).toHaveLength(1);
  });

  it("rechecks the agent idempotency key when a concurrent start occupies the device", async () => {
    const billing = await import("../lib/billing");
    const held = holdPush("start");
    const request = () => start({ title: "A", status: "Starting", deviceIds: [D1] }, "agent-twin");
    let first: Promise<Response> | undefined;
    const gate = vi
      .spyOn(billing, "checkNotificationAllowance")
      .mockImplementationOnce(async () => {
        first = request();
        await held.entered;
        return true;
      });
    try {
      const twin = await request();
      expect(twin.status).toBe(202);
      expect(await twin.json()).toMatchObject({
        idempotent: true,
        activity: { id: heldActivityId() },
      });
    } finally {
      gate.mockRestore();
      held.release(OK);
      await first;
    }
    expect(apnsCalls).toHaveLength(1);
  });

  it("reclassifies a missing start receipt once when signed registration follows END and rollback", async () => {
    const { recoverLiveActivities } = await import("./activities");
    const held = holdPush("start");
    const request = () => start({ title: "A", status: "Starting", deviceIds: [D1] }, "ended-start");
    const pending = request();
    await held.entered;
    const a = heldActivityId();
    const end = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    expect(await end.json()).toMatchObject({ failed: 1, updateTokenPending: true });
    await abortHeldStart(held, pending);
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 0, failedCount: 1 });
    const terminal = activityRow(a);
    const replay = holdPush("end");
    const register = () => registerInBackground(deliveryRow(a).id, "native-late", "de".repeat(32));
    const registering = register();
    await replay.entered;
    try {
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
      expect(activityRow(a)).toEqual(terminal);
      const claimed = deliveryRow(a);
      expect(claimed.endReplayClaim).toBeTruthy();
      expect((await register()).status).toBe(404);
      expect(await (await request()).json()).toMatchObject({ accepted: 1, failed: 0 });
      expect(deliveryRow(a)).toEqual(claimed);
    } finally {
      replay.release(OK);
      await registering;
    }
    expect(await (await registering).json()).toMatchObject({ replayedTerminal: true });
    const ended = activityRow(a);
    expect(ended).toMatchObject({ status: "ended", sequence: 1, acceptedCount: 1, failedCount: 0 });
    for (let pass = 0; pass < 2; pass++) {
      await recoverLiveActivities();
      expect(await (await request()).json()).toMatchObject({
        idempotent: true,
        accepted: 1,
        failed: 0,
      });
    }
    expect(activityRow(a)).toEqual(ended);
    expect(deliveryRow(a)).toMatchObject({ status: "ended", endReplayClaim: null });
    expect(attempts(a, "start")).toHaveLength(0);
    expect(attempts(a, "end")).toHaveLength(2);
    expect(apnsCalls).toHaveLength(2);
  });

  it("keeps a real start rejection when signed registration follows END", async () => {
    const held = holdPush("start");
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1] }, "rejected-start");
    const pending = request();
    await held.entered;
    const a = heldActivityId();
    const end = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    expect(await end.json()).toMatchObject({ updateTokenPending: true });
    held.release(UNAVAILABLE);
    expect((await pending).status).toBe(201);
    await bind(a, "native-rejected", "de".repeat(32));
    expect(attempts(a, "start")).toMatchObject([{ apnsStatus: 503 }]);
    expect(await (await request()).json()).toMatchObject({
      accepted: 0,
      failed: 1,
      activity: { status: "ended", accepted: 1, failed: 0 },
    });
    expect(apnsCalls).toHaveLength(2);
  });

  it("settles an unsent replacement start when recording the old end throws", async () => {
    const { sqlite } = await import("../db");
    const a = await startedId(start({ title: "A", status: "Starting", deviceIds: [D1] }));
    await bind(a, "native-replaced", "db".repeat(32));
    const request = () =>
      start({ title: "B", status: "Starting", deviceIds: [D1], replace: true }, "replacement");
    sqlite.exec(`CREATE TEMP TRIGGER abort_replacement_end BEFORE UPDATE OF last_apns_status ON live_activity_delivery
      WHEN OLD.last_event = 'end' AND NEW.last_apns_status = 200
      BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await request()).status).toBe(500);
    } finally {
      error.mockRestore();
      sqlite.exec("DROP TRIGGER abort_replacement_end");
    }
    const b = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.idempotencyKey, "replacement"))
      .get();
    if (!b) throw new Error("Missing replacement start");
    expect(b).toMatchObject({ status: "failed", acceptedCount: 0, failedCount: 1 });
    expect(activityRow(a)?.status).toBe("ended");
    expect(deliveryRow(b.id)).toMatchObject({
      status: "failed",
      lastApnsReason: "StartInterrupted",
    });
    expect(operation(b.id, "start")).toMatchObject({ acceptedCount: 0, failedCount: 1 });
    expect(await (await request()).json()).toMatchObject({
      idempotent: true,
      accepted: 0,
      failed: 1,
    });
    expect(attempts(b.id, "start")).toHaveLength(0);
    expect(apnsCalls).toMatchObject([{ input: { event: "start" } }, { input: { event: "end" } }]);
  });

  it("reports processing and only committed counts while a sibling start is in flight", async () => {
    const held = holdPush("start", { token: PUSH_TO_START[D2] });
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "in-flight");
    const pending = request();
    await held.entered;
    const a = heldActivityId();
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const retry = await request();
      expect(retry.status).toBe(202);
      expect(await retry.json()).toMatchObject({
        idempotent: true,
        message: "The original request is still processing.",
        accepted: 1,
        failed: 0,
        activity: { id: a, status: "starting" },
      });
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
      expect(deliveryRow(a, D2).status).toBe("pending");
    } finally {
      held.release(OK);
      await pending;
    }
    expect((await request()).status).toBe(200);
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 2, failedCount: 0 });
    expect(apnsCalls).toHaveLength(2);
  });

  it("settles an aborted start attempt before an idempotent retry and releases the device", async () => {
    const { sqlite } = await import("../db");
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1] }, "aborted-start");
    sqlite.exec(`CREATE TEMP TRIGGER abort_start BEFORE INSERT ON live_activity_delivery_attempt
      WHEN NEW.event = 'start' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await request()).status).toBe(500);
    } finally {
      error.mockRestore();
      sqlite.exec("DROP TRIGGER abort_start");
    }
    const a = heldActivityId();
    expect(await (await request()).json()).toMatchObject({
      idempotent: true,
      accepted: 0,
      failed: 1,
      activity: { id: a, status: "failed" },
    });
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 0, failedCount: 1 });
    expect(deliveryRow(a)).toMatchObject({ status: "failed", lastApnsReason: "StartInterrupted" });
    expect(attempts(a, "start")).toHaveLength(0);
    expect(apnsCalls).toHaveLength(1);
    expect((await start({ title: "Next", status: "Starting", deviceIds: [D1] })).status).toBe(201);
  });

  it("waits for outstanding start sends after an attempt abort and leaves a live retry alone", async () => {
    const { sqlite } = await import("../db");
    const held = holdPush("start", { token: PUSH_TO_START[D2] });
    const request = () =>
      start({ title: "A", status: "Starting", deviceIds: [D1, D2] }, "held-abort");
    sqlite.exec(`CREATE TEMP TRIGGER abort_first_start BEFORE INSERT ON live_activity_delivery_attempt
      WHEN NEW.event = 'start' AND NEW.delivery_id IN
      (SELECT id FROM live_activity_delivery WHERE device_id = 'activity_dev_1')
      BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let returned = false;
    const pending = request().then((response) => {
      returned = true;
      return response;
    });
    try {
      await held.entered;
      const a = heldActivityId();
      // Drain D1's SQLite failure and all resulting microtasks while D2 is held at APNs.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const early = returned;
      const retry = await (await request()).json();
      const before = deliveryRow(a, D2).status;
      held.release(OK);
      expect((await pending).status).toBe(500);
      expect(early).toBe(false);
      expect(retry).toMatchObject({ idempotent: true, activity: { status: "starting" } });
      expect(before).toBe("pending");
      expect(deliveryRow(a, D1).status).toBe("failed");
      expect(deliveryRow(a, D2).status).toBe("accepted");
      expect(await (await request()).json()).toMatchObject({
        idempotent: true,
        accepted: 1,
        failed: 1,
        activity: { status: "partial" },
      });
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
      expect(apnsCalls).toHaveLength(2);
    } finally {
      held.release(OK);
      await pending;
      error.mockRestore();
      sqlite.exec("DROP TRIGGER abort_first_start");
    }
  });

  it("reconciles interrupted starts at startup without resending or overwriting PATCH counts", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1, D2] }));
    const patch = await agent(`/${a}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Queued" }),
    });
    expect(await patch.json()).toMatchObject({ failed: 2 });
    db.update(schema.liveActivity)
      .set({ status: "starting" })
      .where(eq(schema.liveActivity.id, a))
      .run();
    db.update(schema.liveActivityDelivery)
      .set({ status: "pending" })
      .where(eq(schema.liveActivityDelivery.id, deliveryRow(a, D2).id))
      .run();
    db.delete(schema.liveActivityDeliveryAttempt)
      .where(
        and(
          eq(schema.liveActivityDeliveryAttempt.deliveryId, deliveryRow(a, D2).id),
          eq(schema.liveActivityDeliveryAttempt.event, "start"),
        ),
      )
      .run();
    const { recoverLiveActivities } = await import("./activities");
    await recoverLiveActivities();
    expect(activityRow(a)).toMatchObject({
      status: "partial",
      sequence: 1,
      acceptedCount: 0,
      failedCount: 2,
    });
    expect(deliveryRow(a, D2).status).toBe("failed");
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 1 });
    expect(apnsCalls).toHaveLength(2);
  });

  it("1: pins a known native activity to its own delivery after a partial or full replacement", async () => {
    for (const full of [false, true]) {
      await db.delete(schema.liveActivity);
      const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1, D2] }));
      await bind(a, "native-a1", "a1".repeat(32), D1);
      await bind(a, "native-a2", "a2".repeat(32), D2);
      const b = await startedId(
        start({
          title: "B",
          status: "Starting",
          replace: true,
          deviceIds: full ? [D1, D2] : [D1],
        }),
      );
      expect(activityRow(a)?.status).toBe(full ? "ended" : "active");

      const stale = await registerUpdateToken(undefined, "native-a1", "a3".repeat(32), D1);
      expect(stale.status).toBe(404);
      expect(deliveryRow(b)).toMatchObject({
        status: "accepted",
        nativeActivityId: null,
        updateTokenCiphertext: null,
      });
      expect(deliveryRow(a)).toMatchObject({ status: "ended", updateTokenCiphertext: null });

      if (!full) {
        const rotated = await registerUpdateToken(undefined, "native-a2", "a4".repeat(32), D2);
        expect(rotated.status).toBe(200);
        expect(plain(deliveryRow(a, D2).updateTokenCiphertext)).toBe("a4".repeat(32));
      }
      const unknown = await registerUpdateToken(undefined, "native-b1", "b1".repeat(32), D1);
      expect(unknown.status).toBe(404);
      expect(deliveryRow(b)).toMatchObject({ nativeActivityId: null, updateTokenCiphertext: null });
      await bind(b, "native-b1", "b1".repeat(32));
      expect(deliveryRow(b)).toMatchObject({ status: "active", nativeActivityId: "native-b1" });
      const rotated = await registerUpdateToken(undefined, "native-b1", "b2".repeat(32), D1);
      expect(rotated.status).toBe(200);
      expect(await rotated.json()).toMatchObject({ activityId: b });
      expect(plain(deliveryRow(b).updateTokenCiphertext)).toBe("b2".repeat(32));
    }
  });

  it("R1 foreground: never first-associates an unknown native activity or an upload naming neither ID", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    const callsBefore = apnsCalls.length;
    expect((await registerUpdateToken(undefined, "native-lone", "c5".repeat(32))).status).toBe(404);
    expect((await registerUpdateToken(undefined, undefined, "c6".repeat(32))).status).toBe(400);
    expect(apnsCalls).toHaveLength(callsBefore);
    expect(deliveryRow(a)).toMatchObject({
      status: "accepted",
      nativeActivityId: null,
      updateTokenCiphertext: null,
    });
  });

  it("R1 foreground: an upload naming its server activity binds only that activity's delivery", async () => {
    const z = await startedId(start({ title: "Z", status: "Running", deviceIds: [D1] }));
    await bind(z, "native-z", "d1".repeat(32));
    const endedZ = await agent(`/${z}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    expect(await endedZ.json()).toMatchObject({ accepted: 1 });
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));

    const stolen = await registerUpdateToken(a, "native-z", "d2".repeat(32));
    expect(stolen.status).toBe(404);
    expect(deliveryRow(a)).toMatchObject({ nativeActivityId: null, updateTokenCiphertext: null });
    expect(plain(deliveryRow(z).updateTokenCiphertext)).toBe("d1".repeat(32));

    expect(
      (await registerInBackground(deliveryRow(a).id, "native-z", "d2".repeat(32))).status,
    ).toBe(404);
    const named = await registerUpdateToken(a, "native-a", "d3".repeat(32));
    expect(named.status).toBe(200);
    expect(await named.json()).toMatchObject({ activityId: a });
    expect(deliveryRow(a)).toMatchObject({ status: "active", nativeActivityId: "native-a" });

    const other = await registerUpdateToken(a, "native-other", "d4".repeat(32));
    expect(other.status).toBe(404);
    expect(deliveryRow(a).nativeActivityId).toBe("native-a");
    expect(plain(deliveryRow(a).updateTokenCiphertext)).toBe("d3".repeat(32));
    expect((await registerUpdateToken(a, undefined, "d5".repeat(32))).status).toBe(200);
    expect(deliveryRow(a).nativeActivityId).toBe("native-a");
    expect(plain(deliveryRow(a).updateTokenCiphertext)).toBe("d5".repeat(32));
  });

  it("2: refuses a replaced start's delayed first upload while an older unsent end waits", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    const endedA = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    expect(await endedA.json()).toMatchObject({ accepted: 0, failed: 1, updateTokenPending: true });
    const b = await startedId(start({ title: "B", status: "Starting", deviceIds: [D1] }));
    const c = await startedId(
      start({ title: "C", status: "Starting", replace: true, deviceIds: [D1] }),
    );
    expect(activityRow(b)?.status).toBe("ended");
    await bind(c, "native-c1", "c1".repeat(32));

    const untouched = deliveryRow(a);
    const callsBefore = apnsCalls.length;
    for (const nativeActivityId of ["native-b1", undefined]) {
      const late = await registerUpdateToken(undefined, nativeActivityId, "b1".repeat(32));
      expect(late.status).toBe(nativeActivityId ? 404 : 400);
    }
    expect(apnsCalls).toHaveLength(callsBefore);
    expect(deliveryRow(a)).toEqual(untouched);
    expect(deliveryRow(b)).toMatchObject({ nativeActivityId: null, updateTokenCiphertext: null });
    expect(deliveryRow(c)).toMatchObject({ status: "active", nativeActivityId: "native-c1" });
    expect(plain(deliveryRow(c).updateTokenCiphertext)).toBe("c1".repeat(32));
  });

  it.each([
    { name: "410", result: GONE },
    { name: "503", result: UNAVAILABLE },
  ])(
    "2: after a replaced start's late $name, its successor binds only through the signed route",
    async ({ result }) => {
      const held = holdPush("start", { token: PUSH_TO_START[D1] });
      const pendingA = start({ title: "A", status: "Starting", deviceIds: [D1] });
      await held.entered;
      const a = heldActivityId();
      const b = await startedId(
        start({ title: "B", status: "Starting", replace: true, deviceIds: [D1] }),
      );
      held.release(result);
      expect((await pendingA).status).toBe(201);
      expect(attempts(a, "start")).toMatchObject([{ apnsStatus: result.status }]);

      const first = await registerUpdateToken(undefined, "native-b8", "b8".repeat(32));
      expect(first.status).toBe(404);
      expect(deliveryRow(a)).toMatchObject({ nativeActivityId: null, updateTokenCiphertext: null });
      expect(deliveryRow(b)).toMatchObject({ nativeActivityId: null, updateTokenCiphertext: null });
      await bind(b, "native-b8", "b8".repeat(32));
      expect(deliveryRow(b).nativeActivityId).toBe("native-b8");
    },
  );

  it("rejects duplicate device pins even when just one delivery is still live", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    await bind(a, "duplicate", "a1".repeat(32));
    const b = await startedId(
      start({ title: "B", status: "Starting", replace: true, deviceIds: [D1, D2] }),
    );
    await bind(b, "duplicate", "b2".repeat(32), D2);
    const duplicate = deliveryRow(b);
    db.update(schema.liveActivityDelivery)
      .set({
        nativeActivityId: "duplicate",
        updateTokenCiphertext: encryptLiveActivityToken("b1".repeat(32)),
        updateTokenUpdatedAt: new Date(),
      })
      .where(eq(schema.liveActivityDelivery.id, duplicate.id))
      .run();
    const before = [deliveryRow(a), deliveryRow(b), deliveryRow(b, D2)];
    const token = "cc".repeat(32);
    expect((await registerUpdateToken(undefined, "duplicate", token)).status).toBe(404);
    expect((await registerUpdateToken(b, "duplicate", token)).status).toBe(404);
    expect((await registerInBackground(duplicate.id, "duplicate", token)).status).toBe(404);
    expect([deliveryRow(a), deliveryRow(b), deliveryRow(b, D2)]).toEqual(before);
    const { clearDuplicateLiveActivityPins } = await import("../db/migrate");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      clearDuplicateLiveActivityPins();
      expect(info.mock.calls).toEqual([["[live-activity] Cleared duplicate pins", { count: 2 }]]);
    } finally {
      info.mockRestore();
    }
    for (const row of [deliveryRow(a), deliveryRow(b)]) {
      expect(row).toMatchObject({
        nativeActivityId: null,
        updateTokenCiphertext: null,
        updateTokenUpdatedAt: null,
      });
    }
    expect(deliveryRow(b, D2)).toEqual(before[2]);
    expect((await registerUpdateToken(undefined, "duplicate", token)).status).toBe(404);
    await bind(b, "duplicate", token);
    const repaired = deliveryRow(b);
    clearDuplicateLiveActivityPins();
    expect(deliveryRow(b)).toEqual(repaired);
    expect(plain(repaired.updateTokenCiphertext)).toBe(token);
  });

  it.each(["live", "unsent end"])(
    "refuses an expired, unswept %s at the expiry boundary",
    async (state) => {
      const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
      if (state === "live") await bind(a, "native-expired", "e1".repeat(32));
      else await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
      const before = deliveryRow(a);
      const activity = activityRow(a);
      if (!activity) throw new Error("Missing activity");
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(activity.expiresAt);
        const calls = apnsCalls.length;
        const token = "e2".repeat(32);
        expect((await registerUpdateToken(a, "native-expired", token)).status).toBe(404);
        expect((await registerUpdateToken(undefined, "native-expired", token)).status).toBe(404);
        expect((await registerInBackground(before.id, "native-expired", token)).status).toBe(404);
        expect(deliveryRow(a)).toEqual(before);
        expect(apnsCalls).toHaveLength(calls);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("dispatches the admitted end even when successor cleanup commits before dispatch", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1, D2] }));
    await bind(a, "native-admitted", "ad".repeat(32));
    const { findBlockingDeliveries } = await import("./activities");
    const transaction = db.transaction.bind(db);
    let cleanup: ReturnType<typeof findBlockingDeliveries> | undefined;
    const hook = vi.spyOn(db, "transaction").mockImplementationOnce((run, config) => {
      const value = transaction(run, config);
      cleanup = findBlockingDeliveries([D1, D2], new Date());
      return value;
    });
    try {
      const ended = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
      expect(await cleanup).toEqual([]);
      expect(await ended.json()).toMatchObject({ accepted: 1, failed: 1 });
    } finally {
      hook.mockRestore();
    }
    expect(attempts(a, "end")).toHaveLength(2);
    expect(deliveryRow(a)).toMatchObject({ lastEvent: "end", lastApnsStatus: 200 });
    expect(deliveryRow(a, D2)).toMatchObject({
      lastEvent: "end",
      lastApnsReason: "MissingUpdateToken",
    });
    await bind(a, "native-admitted-2", "ae".repeat(32), D2);
    expect(operation(a, "end")).toMatchObject({ acceptedCount: 2, failedCount: 0 });
  });

  it.each([
    { name: "success", replay: OK, accepted: 2 },
    { name: "failure", replay: UNAVAILABLE, accepted: 1 },
  ])(
    "counts one result per delivery when replay $name precedes original end completion",
    async ({ replay, accepted }) => {
      const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1, D2] }));
      const token = "fa".repeat(32);
      await bind(a, "native-held", "fb".repeat(32), D2);
      const original = holdPush("end", { token: "fb".repeat(32) });
      const late = holdPush("end", { token });
      const end = () =>
        agent(`/${a}/end`, WRITE_SECRET, {
          method: "POST",
          body: "{}",
          headers: { "Idempotency-Key": "end-replay-first" },
        });
      const ending = end();
      await original.entered;
      const registration = registerInBackground(deliveryRow(a).id, "native-late", token);
      await late.entered;
      expect((await registerUpdateToken(undefined, "native-late", token)).status).toBe(404);
      late.release(replay);
      expect(await (await registration).json()).toMatchObject({ replayedTerminal: true });
      original.release(OK);
      const expected = { accepted, failed: 2 - accepted };
      const body = await (await ending).json();
      expect(body).toMatchObject({ ...expected, activity: expected });
      expect(body).not.toHaveProperty("updateTokenPending");
      if (replay.accepted) expect(body).not.toHaveProperty("message");
      else expect(body).toMatchObject({ message: "Unavailable" });
      const counts = { acceptedCount: accepted, failedCount: 2 - accepted };
      expect(activityRow(a)).toMatchObject(counts);
      expect(operation(a, "end")).toMatchObject(counts);
      expect(await (await end()).json()).toMatchObject({
        ...expected,
        activity: expected,
        idempotent: true,
      });
      expect(attempts(a, "end")).toHaveLength(3);
    },
  );

  it("3: absorbs a replaced start's late result without reviving it or reclaiming its key", async () => {
    const held = holdPush("start", { token: PUSH_TO_START[D1] });
    const pendingA = start({ title: "A", status: "Starting", key: "race-key", deviceIds: [D1] });
    await held.entered;
    const a = heldActivityId();
    const b = await startedId(
      start({ title: "B", status: "Starting", key: "race-key", replace: true, deviceIds: [D1] }),
    );

    held.release(OK);
    const responseA = await pendingA;
    expect(responseA.status).toBe(201);
    expect(await responseA.json()).toMatchObject({
      accepted: 1,
      failed: 0,
      activity: { id: a, status: "ended" },
    });
    expect(activityRow(a)).toMatchObject({ status: "ended", sequence: 1 });
    expect(
      db
        .select({ id: schema.liveActivity.id })
        .from(schema.liveActivity)
        .where(
          and(eq(schema.liveActivity.key, "race-key"), inArray(schema.liveActivity.status, LIVE)),
        )
        .all(),
    ).toEqual([{ id: b }]);
    expect(deliveryRow(a)).toMatchObject({ status: "ended", lastEvent: "end", lastSequence: 1 });
    expect(attempts(a, "start")).toMatchObject([{ apnsStatus: 200 }]);
    expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
  });

  it("3: keeps an activity that expired mid-start expired when the start lands", async () => {
    const held = holdPush("start", { token: PUSH_TO_START[D1] });
    const pending = start({ title: "A", status: "Starting", deviceIds: [D1] });
    await held.entered;
    const a = heldActivityId();
    await db
      .update(schema.liveActivity)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.liveActivity.id, a));
    expect(await (await agent(`/${a}`)).json()).toMatchObject({ activity: { status: "expired" } });

    held.release(OK);
    const started = await pending;
    expect(started.status).toBe(201);
    expect(await started.json()).toMatchObject({ accepted: 1, activity: { status: "expired" } });
    expect(activityRow(a)).toMatchObject({ status: "expired", sequence: 0 });
  });

  it.each([
    { outcome: "all-failed", results: [UNAVAILABLE, UNAVAILABLE], status: "failed" },
    { outcome: "all-accepted", results: [OK, OK], status: "active" },
    { outcome: "mixed", results: [OK, UNAVAILABLE], status: "partial" },
  ])(
    "4: settles a $outcome start that lands after a token-pending PATCH",
    async ({ results, status }) => {
      const holds = [
        holdPush("start", { token: PUSH_TO_START[D1] }),
        holdPush("start", { token: PUSH_TO_START[D2] }),
      ];
      const pending = start({
        title: "Start",
        status: "Starting",
        key: "pending-key",
        deviceIds: [D1, D2],
      });
      await Promise.all(holds.map((hold) => hold.entered));
      const a = heldActivityId();

      const patched = await agent("/pending-key", WRITE_SECRET, {
        method: "PATCH",
        body: JSON.stringify({ status: "Patched" }),
      });
      expect(patched.status).toBe(200);
      expect(await patched.json()).toMatchObject({
        accepted: 0,
        failed: 2,
        updateTokenPending: true,
        activity: { status: "starting", sequence: 1 },
      });

      holds.forEach((hold, index) => {
        hold.release(results[index] ?? OK);
      });
      const accepted = results.filter((result) => result.accepted).length;
      const started = await pending;
      expect(started.status).toBe(201);
      expect(await started.json()).toMatchObject({
        accepted,
        failed: 2 - accepted,
        activity: { status, sequence: 1 },
      });
      expect(activityRow(a)).toMatchObject({
        status,
        sequence: 1,
        acceptedCount: 0,
        failedCount: 2,
        props: { status: "Patched" },
      });
      expect(deliveryRow(a)).toMatchObject({ lastEvent: "update", lastSequence: 1 });
      expect(operation(a, "start")).toMatchObject({
        acceptedCount: accepted,
        failedCount: 2 - accepted,
      });
      if (status === "failed") {
        const again = await start({
          title: "Again",
          status: "Starting",
          key: "pending-key",
          deviceIds: [D1, D2],
        });
        expect(again.status).toBe(201);
      }
    },
  );

  it("4: never restores starting when the start lands before a PATCH's dispatch completes", async () => {
    const heldStart = holdPush("start", { token: PUSH_TO_START[D1] });
    const pending = start({
      title: "Start",
      status: "Starting",
      key: "reverse-key",
      deviceIds: [D1],
    });
    await heldStart.entered;
    const a = heldActivityId();
    await bind(a, "native-reverse", "ab".repeat(32));
    const heldUpdate = holdPush("update", { activityId: a });
    const patch = agent("/reverse-key", WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Patched" }),
    });
    await heldUpdate.entered;

    heldStart.release(OK);
    expect((await pending).status).toBe(201);
    expect(activityRow(a)?.status).toBe("active");

    heldUpdate.release(UNAVAILABLE);
    const patched = await patch;
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      accepted: 0,
      failed: 1,
      activity: { status: "active", sequence: 1 },
    });
    expect(activityRow(a)).toMatchObject({
      status: "active",
      sequence: 1,
      props: { status: "Patched" },
    });
  });

  it.each([
    { name: "accepted", result: OK },
    { name: "410", result: GONE },
  ])(
    "5: keeps an explicit end's $name outcome after a successor cleans up its delivery",
    async ({ result }) => {
      // Distinct clock readings, so an end that overwrote the cleanup's time would show.
      const base = Date.now();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(base);
        const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
        await bind(a, "native-end-a", "e1".repeat(32));
        const held = holdPush("end", { activityId: a });
        const ending = agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
        await held.entered;

        vi.setSystemTime(base + 60_000);
        const b = await startedId(start({ title: "B", status: "Starting", deviceIds: [D1] }));
        expect(deliveryRow(a).endedAt?.getTime()).toBe(base + 60_000);
        await bind(b, "native-end-b", "e2".repeat(32));

        vi.setSystemTime(base + 120_000);
        held.release(result);
        const ended = await ending;
        expect(ended.status).toBe(200);
        expect(await ended.json()).toMatchObject({
          accepted: result.accepted ? 1 : 0,
          failed: result.accepted ? 0 : 1,
          activity: { status: "ended" },
        });
        expect(deliveryRow(a).endedAt?.getTime()).toBe(base + 60_000);
        expect(deliveryRow(a)).toMatchObject({
          status: "ended",
          lastEvent: "end",
          lastSequence: 1,
          lastApnsStatus: result.status,
          lastApnsReason: result.reason,
          lastAttemptAt: new Date(base + 120_000),
        });
        expect(plain(deliveryRow(a).updateTokenCiphertext)).toBe(
          result.accepted ? "e1".repeat(32) : null,
        );
        expect(deliveryRow(b)).toMatchObject({
          status: "active",
          nativeActivityId: "native-end-b",
        });
        expect(plain(deliveryRow(b).updateTokenCiphertext)).toBe("e2".repeat(32));
        expect(activityRow(b)?.status).toBe("active");
        expect(activityRow(a)).toMatchObject({
          status: "ended",
          acceptedCount: result.accepted ? 1 : 0,
          failedCount: result.accepted ? 0 : 1,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { name: "503", result: UNAVAILABLE },
    { name: "transport failure", result: { status: 0, reason: "Timeout", accepted: false } },
  ])(
    "5: a late $name start after registration leaves a held explicit end its outcome",
    async ({ result }) => {
      const heldStart = holdPush("start", { token: PUSH_TO_START[D1] });
      const pending = start({ title: "A", status: "Starting", deviceIds: [D1] });
      await heldStart.entered;
      const a = heldActivityId();
      await bind(a, "native-late-fail", "f5".repeat(32));
      expect(deliveryRow(a).status).toBe("active");
      const heldEnd = holdPush("end", { activityId: a });
      const ending = agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
      await heldEnd.entered;

      heldStart.release(result);
      expect((await pending).status).toBe(201);
      expect(attempts(a, "start")).toMatchObject([{ apnsStatus: result.status || null }]);

      heldEnd.release(OK);
      const ended = await ending;
      expect(ended.status).toBe(200);
      expect(await ended.json()).toMatchObject({
        accepted: 1,
        failed: 0,
        activity: { status: "ended" },
      });
      expect(deliveryRow(a)).toMatchObject({
        status: "ended",
        lastEvent: "end",
        lastSequence: 1,
        lastApnsStatus: 200,
      });
      expect(deliveryRow(a).endedAt).toBeInstanceOf(Date);
      expect(activityRow(a)).toMatchObject({ status: "ended", acceptedCount: 1, failedCount: 0 });
    },
  );

  it("5: a replacement planned before an explicit end frees the device without its own end", async () => {
    const { endReplaced, findBlockingDeliveries, planReplacement } = await import("./activities");
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    await bind(a, "native-planned", "e5".repeat(32));
    const plan = await planReplacement(await findBlockingDeliveries([D1], new Date()));
    const held = holdPush("end", { activityId: a });
    const ending = agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    await held.entered;

    expect(db.transaction((tx) => endReplaced(tx, plan, new Date()))).toEqual([]);
    expect(activityRow(a)).toMatchObject({ status: "ended", sequence: 1 });
    expect(deliveryRow(a)).toMatchObject({ status: "ended", lastEvent: "start", lastSequence: 0 });
    expect(plain(deliveryRow(a).updateTokenCiphertext)).toBe("e5".repeat(32));

    held.release(OK);
    expect(await (await ending).json()).toMatchObject({ accepted: 1, failed: 0 });
    expect(deliveryRow(a)).toMatchObject({
      lastEvent: "end",
      lastSequence: 1,
      lastApnsStatus: 200,
    });
  });

  it("5: still replays an unsent end with a rotated token after a successor starts", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    await bind(a, "native-unsent", "e3".repeat(32));
    apnsState.rejectEvent = "update";
    apnsState.rejection = { status: 410, reason: "Unregistered" };
    const patched = await agent(`/${a}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Invalidated" }),
    });
    expect(patched.status).toBe(200);
    apnsState.rejectEvent = null;
    expect(deliveryRow(a).updateTokenCiphertext).toBeNull();
    const ended = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    expect(await ended.json()).toMatchObject({ accepted: 0, failed: 1 });

    const b = await startedId(start({ title: "B", status: "Starting", deviceIds: [D1] }));
    const rotated = await registerUpdateToken(undefined, "native-unsent", "e4".repeat(32));
    expect(rotated.status).toBe(200);
    expect(await rotated.json()).toMatchObject({ activityId: a, replayedTerminal: true });
    expect(apnsCalls.at(-1)).toMatchObject({ token: "e4".repeat(32), input: { event: "end" } });
    expect(deliveryRow(b)).toMatchObject({ status: "accepted", nativeActivityId: null });
  });

  it("6: keeps an explicit end's marker when a held PATCH result lands afterwards", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    await bind(a, "native-patch", "f1".repeat(32));
    const held = holdPush("update", { activityId: a });
    const patch = agent(`/${a}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Late" }),
    });
    await held.entered;
    const ended = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
    expect(await ended.json()).toMatchObject({ accepted: 1, activity: { status: "ended" } });
    const marker = deliveryRow(a);
    expect(marker).toMatchObject({
      status: "ended",
      lastEvent: "end",
      lastSequence: 2,
      lastApnsStatus: 200,
    });

    held.release(OK);
    const patched = await patch;
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      accepted: 1,
      activity: { status: "ended", sequence: 2 },
    });
    expect(deliveryRow(a)).toMatchObject({
      status: "ended",
      lastEvent: "end",
      lastSequence: 2,
      lastApnsId: marker.lastApnsId,
      endedAt: marker.endedAt,
    });
    expect(attempts(a, "update")).toMatchObject([{ sequence: 1, apnsStatus: 200 }]);
    expect(activityRow(a)).toMatchObject({ status: "ended", sequence: 2 });
  });

  it("6: a replacement's end marker carries no stale outcome until its own push returns", async () => {
    const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
    await bind(a, "native-replaced", "f6".repeat(32));
    expect(deliveryRow(a)).toMatchObject({ lastEvent: "start", lastApnsStatus: 200 });
    const held = holdPush("end", { activityId: a });
    const pendingB = start({ title: "B", status: "Starting", replace: true, deviceIds: [D1] });
    await held.entered;

    expect(deliveryRow(a)).toMatchObject({
      status: "ended",
      lastEvent: "end",
      lastSequence: 1,
      lastApnsStatus: null,
      lastApnsReason: null,
      lastApnsId: null,
    });

    held.release(GONE);
    expect((await pendingB).status).toBe(201);
    expect(deliveryRow(a)).toMatchObject({
      lastEvent: "end",
      lastSequence: 1,
      lastApnsStatus: 410,
      lastApnsReason: "Unregistered",
      lastApnsId: null,
    });
  });

  it.each([
    { name: "a rotated token survives", next: "f3".repeat(32), cleared: false },
    { name: "a re-upload of the same token is cleared", next: "f2".repeat(32), cleared: true },
  ])(
    "7: a held update rejection clears only the token it sent: $name",
    async ({ next, cleared }) => {
      const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1] }));
      await bind(a, "native-reject", "f2".repeat(32));
      const held = holdPush("update", { activityId: a });
      const patch = agent(`/${a}`, WRITE_SECRET, {
        method: "PATCH",
        body: JSON.stringify({ status: "Rejected" }),
      });
      await held.entered;
      expect((await registerUpdateToken(undefined, "native-reject", next)).status).toBe(200);

      held.release(GONE);
      expect((await patch).status).toBe(200);
      expect(plain(deliveryRow(a).updateTokenCiphertext)).toBe(cleared ? null : next);
    },
  );

  it.each([
    { name: "a rotated token survives", next: "dd".repeat(32), cleared: false },
    { name: "a re-upload of the same token is cleared", next: "aa".repeat(32), cleared: true },
  ])(
    "7: a held start rejection clears only the push-to-start token it sent: $name",
    async ({ next, cleared }) => {
      const held = holdPush("start", { token: PUSH_TO_START[D1] });
      const pending = start({ title: "A", status: "Starting", deviceIds: [D1] });
      await held.entered;
      expect((await registerPushToStart(next)).status).toBe(200);

      held.release(GONE);
      expect((await pending).status).toBe(201);
      expect(devicePushToStart()).toBe(cleared ? null : next);
    },
  );

  it("7: a rejected start after replacement clears the device credential, not the successor's token", async () => {
    const held = holdPush("start", { token: PUSH_TO_START[D1] });
    const pendingA = start({ title: "A", status: "Starting", deviceIds: [D1] });
    await held.entered;
    const a = heldActivityId();
    const b = await startedId(
      start({ title: "B", status: "Starting", replace: true, deviceIds: [D1] }),
    );
    expect(
      (await registerInBackground(deliveryRow(b).id, "native-successor", "f4".repeat(32))).status,
    ).toBe(200);

    held.release(GONE);
    expect((await pendingA).status).toBe(201);
    expect(devicePushToStart()).toBeNull();
    expect(deliveryRow(b).status).toBe("active");
    expect(plain(deliveryRow(b).updateTokenCiphertext)).toBe("f4".repeat(32));
    expect(activityRow(a)?.status).toBe("ended");
  });

  it("8: keeps a resolved interaction's Live Activity ended when its start lands late", async () => {
    const { resolveInteractionLiveActivity, startInteractionLiveActivity } = await import(
      "./activities"
    );
    const now = new Date();
    await db
      .update(schema.device)
      .set({ liveActivityInteractionVersion: 1 })
      .where(eq(schema.device.id, D1));
    const interactionRow = db
      .insert(schema.interaction)
      .values({
        id: `activity_interaction_${Date.now()}`,
        userId: "activity_user_1",
        requesterTokenId: "activity_tok_write",
        title: "Deploy",
        prompt: "Ship it?",
        kind: "approval",
        presentation: "live_activity",
        choices: ["approve", "deny"],
        actionDigest: "digest-174",
        expiresAt: new Date(now.getTime() + 600_000),
        createdAt: now,
      })
      .returning()
      .get();
    try {
      const target = db.select().from(schema.device).where(eq(schema.device.id, D1)).get();
      if (!target) throw new Error("Expected the target device");
      const held = holdPush("start", { token: PUSH_TO_START[D1] });
      const starting = startInteractionLiveActivity(interactionRow, [target]);
      await held.entered;
      const a = heldActivityId();

      const resolved = db
        .update(schema.interaction)
        .set({ status: "approved", respondedAt: new Date() })
        .where(eq(schema.interaction.id, interactionRow.id))
        .returning()
        .get();
      if (!resolved) throw new Error("Expected the resolved interaction");
      await resolveInteractionLiveActivity(resolved);
      expect(activityRow(a)).toMatchObject({ status: "ended", sequence: 1 });

      held.release(OK);
      expect(await starting).toMatchObject({ activityId: a, accepted: 1, failed: 0 });
      expect(activityRow(a)).toMatchObject({
        status: "ended",
        sequence: 1,
        acceptedCount: 0,
        failedCount: 1,
      });
      expect(operation(a, "end")).toMatchObject({ acceptedCount: 0, failedCount: 1 });
      expect(operation(a, "start")).toMatchObject({ acceptedCount: 1, failedCount: 0 });
      expect(deliveryRow(a)).toMatchObject({ status: "ended", lastEvent: "end", lastSequence: 1 });
    } finally {
      await db
        .update(schema.device)
        .set({ liveActivityInteractionVersion: null })
        .where(eq(schema.device.id, D1));
      await db
        .delete(schema.liveActivity)
        .where(eq(schema.liveActivity.interactionId, interactionRow.id));
      await db.delete(schema.interaction).where(eq(schema.interaction.id, interactionRow.id));
    }
  });

  it.each([{ route: "signed background" }, { route: "signed-in" }])(
    "9: an implicitly replaced delivery cannot replay another device's later explicit end ($route registration)",
    async ({ route }) => {
      const a = await startedId(start({ title: "A", status: "Running", deviceIds: [D1, D2] }));
      const replacedDelivery = deliveryRow(a, D1);
      const b = await startedId(
        start({ title: "B", status: "Starting", replace: true, deviceIds: [D1] }),
      );
      expect(activityRow(a)?.status).toBe("active");
      const ended = await agent(`/${a}/end`, WRITE_SECRET, { method: "POST", body: "{}" });
      expect(await ended.json()).toMatchObject({
        accepted: 0,
        failed: 1,
        updateTokenPending: true,
      });
      // The replacement's marker and the explicit end share one numeric sequence.
      expect(activityRow(a)?.sequence).toBe(1);
      expect(deliveryRow(a, D1)).toMatchObject({
        status: "ended",
        lastEvent: "end",
        lastSequence: 1,
        lastApnsReason: "MissingUpdateToken",
      });
      await bind(b, "native-b9", "b9".repeat(32));

      const callsBefore = apnsCalls.length;
      const registered =
        route === "signed background"
          ? await registerInBackground(replacedDelivery.id, "native-a9", "a9".repeat(32))
          : await registerUpdateToken(undefined, "native-a9", "a9".repeat(32), D1);
      expect(registered.status).toBe(404);
      expect(deliveryRow(a, D1)).toEqual(
        expect.objectContaining({
          nativeActivityId: null,
          updateTokenCiphertext: null,
        }),
      );
      expect(apnsCalls).toHaveLength(callsBefore);
      expect(attempts(a, "end")).toHaveLength(1);
      expect(operation(a, "end")).toMatchObject({ acceptedCount: 0, failedCount: 1 });
      expect(activityRow(a)).toMatchObject({ acceptedCount: 0, failedCount: 1 });
    },
  );
});
