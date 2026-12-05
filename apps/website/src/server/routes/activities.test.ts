import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";

const authState = vi.hoisted(() => ({ userId: "activity_user_1" as string | null }));
const apnsCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const apnsState = vi.hoisted(() => ({
  rejectEvent: null as string | null,
  rejection: { status: 503, reason: "Unavailable" as string | null },
  duringPush: null as ((input: Record<string, unknown>) => Promise<void>) | null,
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

  it("does not revive a keyed activity or delivery that was replaced mid-push", async () => {
    const first = await start({
      title: "Old run",
      status: "Running",
      key: "racing-run",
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
    let endedDelivery: ReturnType<typeof oldDelivery>;
    apnsState.duringPush = async (input) => {
      if (input.event !== "update") return;
      apnsState.duringPush = null;
      replacement = await start({
        title: "New run",
        status: "Starting",
        key: "racing-run",
        replace: true,
        deviceIds: ["activity_dev_1"],
      });
      endedDelivery = oldDelivery();
    };

    const response = await agent(`/${activity.id}`, WRITE_SECRET, {
      method: "PATCH",
      body: JSON.stringify({ status: "Still running" }),
    });

    expect(replacement?.status).toBe(201);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      activity: { id: activity.id, status: "ended", endedAt: expect.any(String) },
    });
    expect(
      db.select().from(schema.liveActivity).where(eq(schema.liveActivity.id, activity.id)).get(),
    ).toMatchObject({ status: "ended", endedAt: expect.any(Date) });
    expect(endedDelivery).toMatchObject({ status: "ended", endedAt: expect.any(Date) });
    expect(oldDelivery()).toEqual(endedDelivery);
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

  it("does not reactivate a replaced delivery when its old token registers again", async () => {
    const first = await start({
      title: "Two devices",
      status: "Running",
      deviceIds: ["activity_dev_1", "activity_dev_2"],
    });
    expect(first.status).toBe(201);
    const { activity } = (await first.json()) as { activity: { id: string } };
    const token = "de".repeat(32);
    const initial = await registerUpdateToken(activity.id, "native-replaced-sibling", token);
    expect(initial.status).toBe(200);
    const second = await start({
      title: "One device",
      status: "Running",
      replace: true,
      deviceIds: ["activity_dev_1"],
    });
    expect(second.status).toBe(201);
    expect(await (await agent(`/${activity.id}`)).json()).toMatchObject({
      activity: { status: "active" },
    });

    const registered = await registerUpdateToken(activity.id, "native-replaced-sibling", token);
    expect(registered.status).toBe(404);
    expect(
      db
        .select()
        .from(schema.liveActivityDelivery)
        .where(
          and(
            eq(schema.liveActivityDelivery.activityId, activity.id),
            eq(schema.liveActivityDelivery.deviceId, "activity_dev_1"),
          ),
        )
        .get(),
    ).toMatchObject({ status: "ended", updateTokenCiphertext: null });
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

  it("replays a missed end after the earlier start push finishes late", async () => {
    let ended: Response | undefined;
    apnsState.duringPush = async (input) => {
      if (input.event !== "start") return;
      apnsState.duringPush = null;
      const { activityId } = input.props as { activityId: string };
      ended = await agent(`/${activityId}/end`, WRITE_SECRET, {
        method: "POST",
        body: JSON.stringify({ status: "Complete" }),
      });
    };
    const started = await start({
      title: "End before token",
      status: "Running",
      deviceIds: ["activity_dev_1"],
    });
    expect(ended?.status).toBe(200);
    expect(await ended?.json()).toMatchObject({ updateTokenPending: true });
    expect(started.status).toBe(201);
    const { activity } = (await started.json()) as { activity: { id: string; status: string } };
    expect(activity.status).toBe("ended");

    const token = "ef".repeat(32);
    const registered = await registerUpdateToken(activity.id, "native-ended-mid-start", token);
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({ replayedTerminal: true });
    expect(apnsCalls).toHaveLength(2);
    expect(apnsCalls[1]).toMatchObject({
      token,
      input: { event: "end", props: { status: "Complete" } },
    });
    expect(
      db
        .select()
        .from(schema.liveActivityDelivery)
        .where(eq(schema.liveActivityDelivery.activityId, activity.id))
        .get(),
    ).toMatchObject({
      status: "ended",
      lastEvent: "end",
      lastApnsStatus: 200,
      lastApnsReason: null,
    });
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
