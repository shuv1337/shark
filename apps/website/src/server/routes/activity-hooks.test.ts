import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";

const authState = vi.hoisted(() => ({ userId: "hook_activity_user" as string | null }));
const apnsCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
type HeldPushResult = { status: number; reason: string | null; accepted: boolean };
const apnsState = vi.hoisted(() => ({
  rejection: null as { status: number; reason: string | null } | null,
  holds: [] as Array<{
    event: string;
    activityId?: string;
    enter: () => void;
    result: Promise<HeldPushResult>;
  }>,
}));
const billingState = vi.hoisted(() => ({ pro: true, serviceRate: 1000 }));

vi.mock("../auth", () => ({
  auth: {
    handler: () => new Response("not used"),
    api: {
      getSession: async () =>
        authState.userId
          ? {
              user: {
                id: authState.userId,
                name: "Hook Activity User",
                email: "hook-activity@example.com",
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
      accountPerMinute: 1000,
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
  isInvalidApnsTokenReason: () => false,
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
        (hold.activityId === undefined || hold.activityId === props?.activityId),
    );
    if (held >= 0) {
      const [hold] = apnsState.holds.splice(held, 1);
      if (hold) {
        hold.enter();
        const result = await hold.result;
        return { ...result, apnsId: result.accepted ? `hook-held-${apnsCalls.length}` : null };
      }
    }
    if (apnsState.rejection) return { ...apnsState.rejection, apnsId: null, accepted: false };
    return { status: 200, apnsId: `hook-apns-${apnsCalls.length}`, reason: null, accepted: true };
  },
}));

let app: typeof import("../app")["app"];
let db: typeof import("../db")["db"];
let schema: typeof import("../db/schema");
let encryptLiveActivityToken: typeof import("../lib/token")["encryptLiveActivityToken"];
let hashWebhookToken: typeof import("../lib/token")["hashWebhookToken"];

const TOKEN = "whk_live-activity-abcdefghijklmnop";
const OTHER_TOKEN = "whk_live-activity-other-abcdefghij";

beforeAll(async () => {
  ({ app } = await import("../app"));
  ({ db } = await import("../db"));
  schema = await import("../db/schema");
  ({ encryptLiveActivityToken, hashWebhookToken } = await import("../lib/token"));
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  const now = new Date();
  await db.insert(schema.user).values({
    id: "hook_activity_user",
    name: "Hook Activity User",
    email: "hook-activity@example.com",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.service).values([
    {
      id: "hook_activity_service",
      userId: "hook_activity_user",
      title: "Deployments",
      tokenHash: hashWebhookToken(TOKEN),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "hook_activity_other_service",
      userId: "hook_activity_user",
      title: "Other",
      tokenHash: hashWebhookToken(OTHER_TOKEN),
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await db.insert(schema.device).values({
    id: "hook_activity_device",
    userId: "hook_activity_user",
    expoPushToken: "ExponentPushToken[hook-activity]",
    platform: "ios",
    active: true,
    liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("aa".repeat(32)),
    liveActivityTokenEnvironment: "sandbox",
    liveActivitySchemaVersion: 1,
    liveActivityTokenUpdatedAt: now,
    createdAt: now,
    lastSeenAt: now,
  });
});

beforeEach(async () => {
  authState.userId = "hook_activity_user";
  apnsCalls.length = 0;
  apnsState.rejection = null;
  apnsState.holds.length = 0;
  billingState.pro = true;
  billingState.serviceRate = 1000;
  await db.delete(schema.liveActivity);
  await db
    .update(schema.device)
    .set({ active: true })
    .where(eq(schema.device.id, "hook_activity_device"));
});

function activityRequest(
  token: string,
  path: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
  idempotencyKey?: string,
) {
  return app.request(`/hooks/${token}/live-activities${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function start(token = TOKEN, idempotencyKey?: string) {
  return activityRequest(
    token,
    "",
    "POST",
    {
      title: "Deploy #184",
      status: "Building",
      progress: 0,
      symbol: "build",
      accentColor: "#FF9F0A",
      deviceIds: ["hook_activity_device"],
    },
    idempotencyKey,
  );
}

describe("Live Activity webhook routes", () => {
  it("makes an existing activity webhook unknown after allowlist removal", async () => {
    const { env } = await import("../env");
    const previous = [...env.ALLOWED_EMAILS];
    env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, "somebody-else@example.com");
    try {
      expect((await start()).status).toBe(404);
      expect(apnsCalls).toHaveLength(0);
    } finally {
      env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, ...previous);
    }
  });

  it("starts, updates, reads, and ends one stateful activity", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-25T12:00:00.000Z"));
    try {
      const started = await start();
      expect(started.status).toBe(201);
      const startBody = (await started.json()) as { activityId: string };
      expect(startBody).toMatchObject({
        ok: true,
        sequence: 0,
        status: "active",
        accepted: 1,
        failed: 0,
        // An omitted style stores the schema default.
        state: { accentColor: "#FF9F0A", progress: 0, style: "standard" },
        expiresAt: "2026-07-25T20:00:00.000Z",
        staleAt: "2026-07-25T16:00:00.000Z",
      });
      expect(apnsCalls.at(-1)).toMatchObject({
        environment: "sandbox",
        priority: 10,
        input: {
          event: "start",
          staleDate: 1_784_995_200,
          props: { activityId: startBody.activityId, accentColor: "#FF9F0A", style: "standard" },
          attributes: {
            tokenRegistrationURL: "http://localhost:5173/api/live-activity/update-token",
          },
        },
      });

      const updateToken = "bb".repeat(32);
      const startCall = apnsCalls.at(-1);
      if (!startCall) throw new Error("Expected a Live Activity start call");
      const attributes = (
        startCall.input as {
          attributes: { deliveryId: string; tokenRegistrationToken: string };
        }
      ).attributes;
      const wrongRegistrationToken = `${attributes.tokenRegistrationToken.slice(0, -1)}${
        attributes.tokenRegistrationToken.endsWith("A") ? "B" : "A"
      }`;
      authState.userId = null;
      const invalidRegistration = await app.request("/api/live-activity/update-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deliveryId: attributes.deliveryId,
          registrationToken: wrongRegistrationToken,
          nativeActivityId: "native-background",
          updateToken,
        }),
      });
      expect(invalidRegistration.status).toBe(404);
      const { env } = await import("../env");
      const previousAllowed = [...env.ALLOWED_EMAILS];
      env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, "somebody-else@example.com");
      try {
        expect(
          (
            await app.request("/api/live-activity/update-token", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                deliveryId: attributes.deliveryId,
                registrationToken: attributes.tokenRegistrationToken,
                nativeActivityId: "native-background",
                updateToken,
              }),
            })
          ).status,
        ).toBe(404);
      } finally {
        env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, ...previousAllowed);
      }
      expect(
        (
          await app.request("/api/live-activity/update-token", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              deliveryId: attributes.deliveryId,
              registrationToken: attributes.tokenRegistrationToken,
              nativeActivityId: "native-background",
              updateToken,
            }),
          })
        ).status,
      ).toBe(200);

      vi.setSystemTime(new Date("2026-07-25T13:00:00.000Z"));
      const updated = await activityRequest(
        TOKEN,
        `/${startBody.activityId}`,
        "PATCH",
        {
          status: "Testing",
          progress: 0.5,
          accentColor: "#64D2FF",
          style: "terminal",
          ifSequence: 0,
        },
        "deploy-update-1",
      );
      expect(await updated.json()).toMatchObject({
        ok: true,
        activityId: startBody.activityId,
        sequence: 1,
        // Updates switch the layout mid-flight, exactly like symbol or accentColor.
        state: { status: "Testing", progress: 0.5, accentColor: "#64D2FF", style: "terminal" },
        staleAt: "2026-07-25T17:00:00.000Z",
      });
      expect(apnsCalls.at(-1)).toMatchObject({
        token: updateToken,
        priority: 10,
        input: { event: "update", staleDate: 1_784_998_800 },
      });

      const read = await activityRequest(TOKEN, `/${startBody.activityId}`, "GET");
      expect(await read.json()).toMatchObject({
        ok: true,
        activityId: startBody.activityId,
        sequence: 1,
      });

      const ended = await activityRequest(TOKEN, `/${startBody.activityId}/end`, "POST", {
        status: "Deployed",
        progress: 1,
        symbol: "success",
        accentColor: "#D35C46",
        dismissAfterSeconds: 30,
        ifSequence: 1,
      });
      expect(await ended.json()).toMatchObject({
        ok: true,
        activityId: startBody.activityId,
        sequence: 2,
        status: "ended",
        // Operations that omit style leave the stored value unchanged.
        state: { status: "Deployed", progress: 1, accentColor: "#D35C46", style: "terminal" },
      });
      expect(apnsCalls.at(-1)).toMatchObject({
        priority: 10,
        input: { event: "end", dismissalDate: 1_784_984_430 },
      });
      const terminal = await activityRequest(TOKEN, `/${startBody.activityId}`, "PATCH", {
        status: "Still running",
      });
      expect(terminal.status).toBe(409);
      expect(await terminal.json()).toMatchObject({
        ok: false,
        error: "Live Activity is already terminal (ended)",
        status: "ended",
        endedAt: "2026-07-25T13:00:00.000Z",
        expiresAt: "2026-07-25T20:00:00.000Z",
        diagnostic: "rejected state: ended",
      });
      const terminalEnd = await activityRequest(TOKEN, `/${startBody.activityId}/end`, "POST", {});
      expect(terminalEnd.status).toBe(409);
      expect(await terminalEnd.json()).toMatchObject({
        ok: false,
        error: "Live Activity is already terminal (ended)",
        status: "ended",
        endedAt: "2026-07-25T13:00:00.000Z",
        expiresAt: "2026-07-25T20:00:00.000Z",
        diagnostic: "rejected state: ended",
      });
      expect(
        (
          await app.request("/api/live-activity/update-token", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              deliveryId: attributes.deliveryId,
              registrationToken: attributes.tokenRegistrationToken,
              nativeActivityId: "native-background",
              updateToken: "cc".repeat(32),
            }),
          })
        ).status,
      ).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays a terminal webhook activity after background token registration", async () => {
    const started = await start();
    const startBody = (await started.json()) as { activityId: string };
    const startCall = apnsCalls.at(-1);
    if (!startCall) throw new Error("Expected a Live Activity start call");
    const attributes = (
      startCall.input as {
        attributes: { deliveryId: string; tokenRegistrationToken: string };
      }
    ).attributes;

    apnsCalls.length = 0;
    const endPayload = { status: "Complete", progress: 1 };
    const ended = await activityRequest(
      TOKEN,
      `/${startBody.activityId}/end`,
      "POST",
      endPayload,
      "late-webhook-end",
    );
    expect(await ended.json()).toMatchObject({
      ok: true,
      status: "ended",
      accepted: 0,
      failed: 1,
      message: "MissingUpdateToken",
      updateTokenPending: true,
    });
    const replay = await activityRequest(
      TOKEN,
      `/${startBody.activityId}/end`,
      "POST",
      endPayload,
      "late-webhook-end",
    );
    expect(await replay.json()).toMatchObject({
      ok: true,
      idempotent: true,
      accepted: 0,
      failed: 1,
      message: "MissingUpdateToken",
      updateTokenPending: true,
    });

    authState.userId = null;
    const registered = await app.request("/api/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deliveryId: attributes.deliveryId,
        registrationToken: attributes.tokenRegistrationToken,
        nativeActivityId: "native-background-late",
        updateToken: "bc".repeat(32),
      }),
    });
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({ ok: true, replayedTerminal: true });
    expect(apnsCalls.at(-1)).toMatchObject({
      token: "bc".repeat(32),
      environment: "sandbox",
      input: { event: "end", props: { status: "Complete", progress: 1 } },
    });
  });

  it("resumes a committed signed registration only on a matching idempotent webhook end", async () => {
    const { activityId } = (await (await start()).json()) as { activityId: string };
    const startCall = apnsCalls[0];
    if (!startCall) throw new Error("Expected a Live Activity start call");
    const { attributes } = startCall.input as {
      attributes: { deliveryId: string; tokenRegistrationToken: string };
    };
    const end = (status = "Complete") =>
      activityRequest(TOKEN, `/${activityId}/end`, "POST", { status }, "resume-webhook");
    expect(await (await end()).json()).toMatchObject({ failed: 1, updateTokenPending: true });
    const { registerDeliveryToken } = await import("./live-activity-registration");
    const registered = db.transaction((tx) =>
      registerDeliveryToken(tx, {
        kind: "signed",
        input: {
          deliveryId: attributes.deliveryId,
          registrationToken: attributes.tokenRegistrationToken,
          nativeActivityId: "hook-native",
          updateToken: "ab".repeat(32),
        },
      }),
    );
    expect(registered?.replayTerminal).toBe(true);
    expect((await end("Different")).status).toBe(409);
    expect(apnsCalls).toHaveLength(1);
    expect(await (await end()).json()).toMatchObject({ idempotent: true, accepted: 1, failed: 0 });
    expect(await (await end()).json()).toMatchObject({ idempotent: true, accepted: 1, failed: 0 });
    expect(apnsCalls).toHaveLength(2);
  });

  it("keeps a webhook end replayable when cleanup releases its target just after admission", async () => {
    const { findBlockingDeliveries } = await import("./activities");
    const { activityId } = await (await start()).json();
    const transaction = db.transaction.bind(db);
    let cleanup: ReturnType<typeof findBlockingDeliveries> | undefined;
    const hook = vi.spyOn(db, "transaction").mockImplementationOnce((run, config) => {
      const value = transaction(run, config);
      cleanup = findBlockingDeliveries(["hook_activity_device"], new Date());
      return value;
    });
    const end = () => activityRequest(TOKEN, `/${activityId}/end`, "POST", {}, "cleanup-end");
    try {
      const ended = await end();
      expect(await cleanup).toEqual([]);
      expect(await ended.json()).toMatchObject({
        accepted: 0,
        failed: 1,
        updateTokenPending: true,
      });
    } finally {
      hook.mockRestore();
    }
    const registered = await app.request("/api/devices/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: "hook_activity_device",
        activityId,
        nativeActivityId: "native-webhook-end",
        updateToken: "bc".repeat(32),
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
    expect(await registered.json()).toMatchObject({ replayedTerminal: true });
    expect(await (await end()).json()).toMatchObject({ accepted: 1, failed: 0, idempotent: true });
    expect(apnsCalls).toHaveLength(2);
  });

  it("is idempotent and enforces one active activity per device", async () => {
    const first = await start(TOKEN, "deploy-start");
    const firstBody = (await first.json()) as { activityId: string };
    const replay = await start(TOKEN, "deploy-start");
    expect(await replay.json()).toMatchObject({
      ok: true,
      activityId: firstBody.activityId,
      idempotent: true,
    });
    expect(apnsCalls).toHaveLength(1);

    const conflict = await start();
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      ok: false,
      code: "ACTIVE_ACTIVITY_CONFLICT",
      activityId: firstBody.activityId,
    });
  });

  it("replaces the blocking activity when replace is true", async () => {
    const first = await start();
    const firstBody = (await first.json()) as { activityId: string };
    const registered = await app.request("/api/devices/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceId: "hook_activity_device",
        activityId: firstBody.activityId,
        nativeActivityId: "native-replace",
        updateToken: "dd".repeat(32),
        environment: "sandbox",
        schemaVersion: 1,
      }),
    });
    expect(registered.status).toBe(200);

    apnsCalls.length = 0;
    const second = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy #185",
      status: "Building",
      replace: true,
      deviceIds: ["hook_activity_device"],
    });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { activityId: string };
    expect(secondBody).toMatchObject({ ok: true, replaced: 1, status: "active", accepted: 1 });

    expect(apnsCalls).toHaveLength(2);
    expect(apnsCalls[0]).toMatchObject({
      token: "dd".repeat(32),
      priority: 10,
      input: { event: "end", props: { activityId: firstBody.activityId, title: "Deploy #184" } },
    });
    const endPush = apnsCalls[0];
    if (!endPush) throw new Error("Expected an implicit end push");
    expect((endPush.input as { dismissalDate?: number }).dismissalDate).toBeTypeOf("number");
    expect(apnsCalls[1]).toMatchObject({
      input: { event: "start", props: { activityId: secondBody.activityId } },
    });

    const { eq } = await import("drizzle-orm");
    const oldActivity = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, firstBody.activityId))
      .get();
    expect(oldActivity).toMatchObject({ status: "ended" });
    expect(oldActivity?.endedAt).not.toBeNull();
    const oldDelivery = db
      .select()
      .from(schema.liveActivityDelivery)
      .where(eq(schema.liveActivityDelivery.activityId, firstBody.activityId))
      .get();
    expect(oldDelivery).toMatchObject({ status: "ended", lastEvent: "end" });
  });

  it("replaces a blocker owned by another service without disclosing it", async () => {
    const foreign = await start(OTHER_TOKEN);
    const foreignBody = (await foreign.json()) as { activityId: string };

    const second = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy #185",
      status: "Building",
      replace: true,
      deviceIds: ["hook_activity_device"],
    });
    expect(second.status).toBe(201);
    const raw = await second.text();
    expect(raw).not.toContain(foreignBody.activityId);
    expect(JSON.parse(raw)).toMatchObject({ ok: true, replaced: 1, accepted: 1 });

    const { eq } = await import("drizzle-orm");
    const displaced = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, foreignBody.activityId))
      .get();
    expect(displaced).toMatchObject({ status: "ended" });
  });

  it("starts normally with replaced 0 when replace finds no conflict", async () => {
    const response = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy #186",
      status: "Building",
      replace: true,
      deviceIds: ["hook_activity_device"],
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ok: true, replaced: 0, accepted: 1 });
  });

  it("frees a key once its activity ends and lets replace displace the keyed run", async () => {
    const keyedStart = () =>
      activityRequest(TOKEN, "", "POST", {
        title: "Deploy",
        status: "Building",
        key: "deploy",
        deviceIds: ["hook_activity_device"],
      });
    const first = await keyedStart();
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { activityId: string };
    expect((await activityRequest(TOKEN, "/deploy/end", "POST", {})).status).toBe(200);

    const second = await keyedStart();
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { activityId: string };
    expect(secondBody.activityId).not.toBe(firstBody.activityId);

    const third = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy",
      status: "Building",
      key: "deploy",
      replace: true,
      deviceIds: ["hook_activity_device"],
    });
    expect(third.status).toBe(201);
    const thirdBody = (await third.json()) as { activityId: string };
    expect(thirdBody).toMatchObject({ replaced: 1 });

    const read = await activityRequest(TOKEN, "/deploy", "GET");
    expect(await read.json()).toMatchObject({
      activityId: thirdBody.activityId,
      status: "active",
    });

    const { eq } = await import("drizzle-orm");
    const displaced = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, secondBody.activityId))
      .get();
    expect(displaced).toMatchObject({ status: "ended" });
  });

  it("takes over a key whose activity no longer occupies a device", async () => {
    const first = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy",
      status: "Building",
      key: "deploy",
      deviceIds: ["hook_activity_device"],
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { activityId: string };

    // Simulate a delivery that died (rejected push, device transfer) while
    // the activity stayed live: the device slot is free, the key is not.
    const { eq } = await import("drizzle-orm");
    await db
      .update(schema.liveActivityDelivery)
      .set({ status: "failed", updateTokenCiphertext: null })
      .where(eq(schema.liveActivityDelivery.activityId, firstBody.activityId));

    const blocked = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy",
      status: "Building",
      key: "deploy",
      deviceIds: ["hook_activity_device"],
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: "ACTIVE_ACTIVITY_CONFLICT",
      activityId: firstBody.activityId,
    });

    const replaceStart = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy",
      status: "Building",
      key: "deploy",
      replace: true,
      deviceIds: ["hook_activity_device"],
    });
    expect(replaceStart.status).toBe(201);
    const replaceBody = (await replaceStart.json()) as { activityId: string };
    expect(replaceBody).toMatchObject({ ok: true, replaced: 1, accepted: 1 });

    const displaced = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, firstBody.activityId))
      .get();
    expect(displaced).toMatchObject({ status: "ended" });

    const read = await activityRequest(TOKEN, "/deploy", "GET");
    expect(await read.json()).toMatchObject({
      activityId: replaceBody.activityId,
      status: "active",
    });
  });

  it("replays a replace start idempotently without ending anything twice", async () => {
    const first = await start();
    const firstBody = (await first.json()) as { activityId: string };
    const body = {
      title: "Deploy #185",
      status: "Building",
      replace: true,
      deviceIds: ["hook_activity_device"],
    };
    const initial = await activityRequest(TOKEN, "", "POST", body, "replace-once");
    expect(initial.status).toBe(201);
    const initialBody = (await initial.json()) as { activityId: string; replaced: number };
    expect(initialBody.replaced).toBe(1);

    const pushes = apnsCalls.length;
    const replay = await activityRequest(TOKEN, "", "POST", body, "replace-once");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      ok: true,
      activityId: initialBody.activityId,
      idempotent: true,
    });
    expect(apnsCalls).toHaveLength(pushes);

    const { eq } = await import("drizzle-orm");
    const current = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, initialBody.activityId))
      .get();
    expect(current).toMatchObject({ status: "active" });
    const displaced = db
      .select()
      .from(schema.liveActivity)
      .where(eq(schema.liveActivity.id, firstBody.activityId))
      .get();
    expect(displaced).toMatchObject({ status: "ended" });
  });

  it("admits exactly the service limit of concurrent starts", async () => {
    await db
      .update(schema.device)
      .set({ active: false })
      .where(eq(schema.device.id, "hook_activity_device"));
    billingState.serviceRate = 3;
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        activityRequest(TOKEN, "", "POST", { title: `Deploy ${index}`, status: "Queued" }),
      ),
    );
    expect(responses.filter((response) => response.status === 201)).toHaveLength(3);
    const limited = responses.filter((response) => response.status === 429);
    expect(limited).toHaveLength(9);
    for (const response of limited) {
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(await response.json()).toMatchObject({
        ok: false,
        error: "Service rate limit exceeded",
        retryAfterSeconds: 60,
      });
    }
    expect(db.select().from(schema.liveActivity).all()).toHaveLength(3);
    expect(db.select().from(schema.liveActivityOperation).all()).toHaveLength(3);
  });

  it("admits exactly the service limit of concurrent updates and ends", async () => {
    await db
      .update(schema.device)
      .set({ active: false })
      .where(eq(schema.device.id, "hook_activity_device"));
    const ids: string[] = [];
    for (let index = 0; index < 24; index += 1) {
      const response = await activityRequest(TOKEN, "", "POST", {
        title: `Deploy ${index}`,
        status: "Queued",
      });
      ids.push(((await response.json()) as { activityId: string }).activityId);
    }
    // Make every activity mutable and empty the window so only the
    // concurrent mutations below count.
    await db.update(schema.liveActivity).set({ status: "active" });
    await db.delete(schema.liveActivityOperation);
    billingState.serviceRate = 3;

    const updates = await Promise.all(
      ids.slice(0, 12).map((id) => activityRequest(TOKEN, `/${id}`, "PATCH", { status: "Next" })),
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
      ids.slice(12).map((id) => activityRequest(TOKEN, `/${id}/end`, "POST", {})),
    );
    expect(ends.filter((response) => response.status === 200)).toHaveLength(3);
    expect(ends.filter((response) => response.status === 429)).toHaveLength(9);
    expect(db.select().from(schema.liveActivityOperation).all()).toHaveLength(3);
  });

  it("refuses a replace start over the limit without ending the blocker", async () => {
    const first = (await (await start()).json()) as { activityId: string };
    apnsCalls.length = 0;
    billingState.serviceRate = 1;
    const refused = await activityRequest(TOKEN, "", "POST", {
      title: "Deploy #185",
      status: "Building",
      replace: true,
      deviceIds: ["hook_activity_device"],
    });
    expect(refused.status).toBe(429);
    expect(apnsCalls).toHaveLength(0);
    expect(
      db
        .select()
        .from(schema.liveActivity)
        .where(eq(schema.liveActivity.id, first.activityId))
        .get(),
    ).toMatchObject({ status: "active" });
  });

  it("requires Pro to start a Live Activity", async () => {
    billingState.pro = false;
    const response = await start();
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "Live Activities are unavailable",
    });
    expect(apnsCalls).toHaveLength(0);
  });

  it("keeps webhook services isolated", async () => {
    expect((await start("whk_unknown")).status).toBe(404);
    const created = await start();
    const body = (await created.json()) as { activityId: string };
    expect((await activityRequest(OTHER_TOKEN, `/${body.activityId}`, "GET")).status).toBe(404);
    expect(
      (
        await activityRequest(OTHER_TOKEN, `/${body.activityId}`, "PATCH", {
          status: "Hijacked",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await activityRequest(OTHER_TOKEN, `/${body.activityId}/end`, "POST", {
          status: "Hijacked",
        })
      ).status,
    ).toBe(404);
  });

  it("names the terminal status when a webhook update or end is rejected", async () => {
    const started = await start();
    const startBody = (await started.json()) as { activityId: string };
    expect(
      (
        await activityRequest(TOKEN, `/${startBody.activityId}/end`, "POST", {
          status: "Complete",
        })
      ).status,
    ).toBe(200);
    const update = await activityRequest(TOKEN, `/${startBody.activityId}`, "PATCH", {
      status: "Pushing",
      progress: 0.4,
    });
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({
      ok: false,
      error: "Live Activity is already terminal (ended)",
      status: "ended",
      endedAt: expect.any(String),
      expiresAt: expect.any(String),
      diagnostic: "rejected state: ended",
    });
    const end = await activityRequest(TOKEN, `/${startBody.activityId}/end`, "POST", {});
    expect(end.status).toBe(409);
    expect(await end.json()).toMatchObject({
      ok: false,
      error: "Live Activity is already terminal (ended)",
      status: "ended",
    });
  });

  it("names the rejected webhook field and still updates a partial activity", async () => {
    const created = await start();
    const body = (await created.json()) as { activityId: string };
    const invalid = await activityRequest(TOKEN, `/${body.activityId}`, "PATCH", {
      progress: "0.7",
      activity: { status: "partial" },
    });
    expect(invalid.status).toBe(400);
    const invalidBody = (await invalid.json()) as { diagnostic: string };
    expect(invalidBody).toMatchObject({
      ok: false,
      error: "Invalid Live Activity update",
    });
    expect(invalidBody.diagnostic).toContain("rejected field progress");
    expect(invalidBody.diagnostic).toContain("rejected field activity: unrecognized");

    await db
      .update(schema.liveActivity)
      .set({ status: "partial" })
      .where(eq(schema.liveActivity.id, body.activityId));
    const updated = await activityRequest(TOKEN, `/${body.activityId}`, "PATCH", {
      status: "Testing",
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      ok: true,
      status: "partial",
      state: { status: "Testing" },
    });

    const ended = await activityRequest(TOKEN, `/${body.activityId}/end`, "POST", {
      status: "Stopped",
    });
    expect(ended.status).toBe(200);
    const again = await activityRequest(TOKEN, `/${body.activityId}`, "PATCH", { status: "Later" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({
      ok: false,
      error: "Live Activity is already terminal (ended)",
      diagnostic: "rejected state: ended",
      status: "ended",
      endedAt: expect.any(String),
      expiresAt: expect.any(String),
    });
  });

  it("omits updateTokenPending when a sibling webhook push is rejected without a reason", async () => {
    const now = new Date();
    await db.insert(schema.device).values({
      id: "hook_activity_device_2",
      userId: "hook_activity_user",
      expoPushToken: "ExponentPushToken[hook-activity-2]",
      platform: "ios",
      active: true,
      liveActivityPushToStartTokenCiphertext: encryptLiveActivityToken("bb".repeat(32)),
      liveActivityTokenEnvironment: "sandbox",
      liveActivitySchemaVersion: 1,
      liveActivityTokenUpdatedAt: now,
      createdAt: now,
      lastSeenAt: now,
    });
    try {
      const started = await activityRequest(TOKEN, "", "POST", {
        title: "Deploy #185",
        status: "Building",
        deviceIds: ["hook_activity_device", "hook_activity_device_2"],
      });
      const startBody = (await started.json()) as { activityId: string };
      const registered = await app.request("/api/devices/live-activity/update-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deviceId: "hook_activity_device",
          activityId: startBody.activityId,
          nativeActivityId: "native-hook-reasonless",
          updateToken: "cd".repeat(32),
          environment: "sandbox",
          schemaVersion: 1,
        }),
      });
      expect(registered.status).toBe(200);

      apnsState.rejection = { status: 500, reason: null };
      for (const [path, method, key] of [
        [`/${startBody.activityId}`, "PATCH", "reasonless-hook-update"],
        [`/${startBody.activityId}/end`, "POST", "reasonless-hook-end"],
      ] as const) {
        const first = await activityRequest(TOKEN, path, method, { status: "Rejected" }, key);
        expect(first.status).toBe(200);
        const firstBody = (await first.json()) as { updateTokenPending?: boolean };
        expect(firstBody).toMatchObject({ ok: true, accepted: 0, failed: 2 });
        expect(firstBody.updateTokenPending).toBeUndefined();
        const replay = await activityRequest(TOKEN, path, method, { status: "Rejected" }, key);
        const replayBody = (await replay.json()) as { updateTokenPending?: boolean };
        expect(replayBody).toMatchObject({ ok: true, idempotent: true, accepted: 0, failed: 2 });
        expect(replayBody.updateTokenPending).toBeUndefined();
      }
    } finally {
      await db.delete(schema.liveActivity);
      await db.delete(schema.device).where(eq(schema.device.id, "hook_activity_device_2"));
    }
  });

  it("skips an already-failed webhook delivery and does not set updateTokenPending", async () => {
    const started = await start();
    const startBody = (await started.json()) as { activityId: string };
    await db
      .update(schema.liveActivityDelivery)
      .set({
        status: "failed",
        updateTokenCiphertext: null,
        updateTokenUpdatedAt: null,
        lastApnsReason: "OwnerChanged",
      })
      .where(eq(schema.liveActivityDelivery.activityId, startBody.activityId));

    apnsCalls.length = 0;
    const ended = await activityRequest(
      TOKEN,
      `/${startBody.activityId}/end`,
      "POST",
      { status: "Stopped" },
      "failed-only-hook-end",
    );
    expect(ended.status).toBe(200);
    const endedBody = (await ended.json()) as { updateTokenPending?: boolean; message?: string };
    expect(endedBody).toMatchObject({
      ok: true,
      accepted: 0,
      failed: 0,
      status: "ended",
    });
    expect(endedBody.message).toBeUndefined();
    expect(endedBody.updateTokenPending).toBeUndefined();
    const replay = await activityRequest(
      TOKEN,
      `/${startBody.activityId}/end`,
      "POST",
      { status: "Stopped" },
      "failed-only-hook-end",
    );
    const replayBody = (await replay.json()) as { updateTokenPending?: boolean };
    expect(replayBody).toMatchObject({ ok: true, idempotent: true, accepted: 0, failed: 0 });
    expect(replayBody.updateTokenPending).toBeUndefined();
    expect(apnsCalls).toHaveLength(0);
    expect(
      db
        .select()
        .from(schema.liveActivityDelivery)
        .where(eq(schema.liveActivityDelivery.activityId, startBody.activityId))
        .get(),
    ).toMatchObject({
      status: "failed",
      updateTokenCiphertext: null,
      lastApnsReason: "OwnerChanged",
    });
  });
});

describe("Live Activity webhook late push results (#174)", () => {
  const DEVICE = "hook_activity_device";
  const OK: HeldPushResult = { status: 200, reason: null, accepted: true };
  const UNAVAILABLE: HeldPushResult = { status: 503, reason: "Unavailable", accepted: false };

  function holdPush(event: string, activityId?: string) {
    let enter = () => {};
    let release: (result: HeldPushResult) => void = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const result = new Promise<HeldPushResult>((resolve) => {
      release = resolve;
    });
    apnsState.holds.push({ event, activityId, enter, result });
    return { entered, release };
  }

  function heldActivityId(): string {
    const input = apnsCalls.at(-1)?.input as { props?: { activityId?: string } } | undefined;
    const props = input?.props;
    if (!props?.activityId) throw new Error("Expected a held push");
    return props.activityId;
  }

  function startKeyed(key: string, replace = false) {
    return activityRequest(TOKEN, "", "POST", {
      title: "Deploy",
      status: "Building",
      key,
      deviceIds: [DEVICE],
      ...(replace ? { replace: true } : {}),
    });
  }

  function activityRow(id: string) {
    return db.select().from(schema.liveActivity).where(eq(schema.liveActivity.id, id)).get();
  }

  function deliveryRow(activityId: string) {
    return db
      .select()
      .from(schema.liveActivityDelivery)
      .where(eq(schema.liveActivityDelivery.activityId, activityId))
      .get();
  }

  function startOperation(activityId: string) {
    return db
      .select()
      .from(schema.liveActivityOperation)
      .where(eq(schema.liveActivityOperation.activityId, activityId))
      .all()
      .find((operation) => operation.event === "start");
  }

  it("replays the webhook start totals alongside the latest PATCH state", async () => {
    const request = () => start(TOKEN, "patched-webhook-start");
    const { activityId } = await (await request()).json();
    const patched = await activityRequest(TOKEN, `/${activityId}`, "PATCH", { status: "Patched" });
    expect(await patched.json()).toMatchObject({ accepted: 0, failed: 1 });
    const afterPatch = activityRow(activityId);
    expect(await (await request()).json()).toMatchObject({
      activityId,
      idempotent: true,
      accepted: 1,
      failed: 0,
      sequence: 1,
      state: { status: "Patched" },
    });
    expect(activityRow(activityId)).toEqual(afterPatch);
    expect(apnsCalls).toHaveLength(1);
  });

  it("repairs a webhook start count rollback on immediate retry", async () => {
    const { sqlite } = await import("../db");
    const request = () => start(TOKEN, "webhook-count-rollback");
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
    expect(await (await request()).json()).toMatchObject({
      ok: true,
      idempotent: true,
      activityId: a,
      status: "active",
      accepted: 1,
      failed: 0,
    });
    expect(startOperation(a)).toMatchObject({ acceptedCount: 1, failedCount: 0 });
    expect(apnsCalls).toHaveLength(1);
  });

  it("reports processing on a webhook retry until the original start settles", async () => {
    const held = holdPush("start");
    const request = () => start(TOKEN, "webhook-in-flight");
    const pending = request();
    await held.entered;
    const a = heldActivityId();
    try {
      const retry = await request();
      expect(retry.status).toBe(202);
      expect(await retry.json()).toMatchObject({
        ok: true,
        idempotent: true,
        activityId: a,
        status: "starting",
        message: "The original request is still processing.",
      });
      expect(deliveryRow(a)?.status).toBe("pending");
    } finally {
      held.release(OK);
      await pending;
    }
    const settled = await request();
    expect(settled.status).toBe(200);
    expect(await settled.json()).toMatchObject({ idempotent: true, accepted: 1, failed: 0 });
    expect(apnsCalls).toHaveLength(1);
  });

  it.each(["device", "key"])(
    "rechecks the webhook idempotency key when a concurrent start occupies the %s",
    async (conflict) => {
      const billing = await import("../lib/billing");
      const request = () =>
        activityRequest(
          TOKEN,
          "",
          "POST",
          { title: "Deploy", status: "Building", key: "deploy", deviceIds: [DEVICE] },
          "webhook-twin",
        );
      let id: string | undefined;
      const gate = vi
        .spyOn(billing, "checkNotificationAllowance")
        .mockImplementationOnce(async () => {
          const winner = await request();
          const { activityId } = await winner.json();
          id = activityId;
          if (conflict === "key") {
            // Unregister can release the device while leaving the activity key occupied.
            db.delete(schema.liveActivityDelivery)
              .where(eq(schema.liveActivityDelivery.activityId, activityId))
              .run();
          }
          return true;
        });
      try {
        const twin = await request();
        expect(twin.status).toBe(200);
        expect(await twin.json()).toMatchObject({
          ok: true,
          idempotent: true,
          activityId: id,
          accepted: 1,
        });
      } finally {
        gate.mockRestore();
      }
      expect(apnsCalls).toHaveLength(1);
    },
  );

  it("settles an aborted webhook start on the same key without sending again", async () => {
    const { sqlite } = await import("../db");
    const request = () => start(TOKEN, "aborted-webhook-start");
    sqlite.exec(`CREATE TEMP TRIGGER abort_webhook_start BEFORE INSERT ON live_activity_delivery_attempt
      WHEN NEW.event = 'start' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await request()).status).toBe(500);
    } finally {
      error.mockRestore();
      sqlite.exec("DROP TRIGGER abort_webhook_start");
    }
    const a = heldActivityId();
    expect(await (await request()).json()).toMatchObject({
      activityId: a,
      idempotent: true,
      status: "failed",
      accepted: 0,
      failed: 1,
    });
    expect(startOperation(a)).toMatchObject({ acceptedCount: 0, failedCount: 1 });
    expect(deliveryRow(a)).toMatchObject({ status: "failed", lastApnsReason: "StartInterrupted" });
    expect(apnsCalls).toHaveLength(1);
    expect((await start(TOKEN, "next-webhook-start")).status).toBe(201);
  });

  it("3: absorbs a replaced start's late result without reviving it or reclaiming its key", async () => {
    const held = holdPush("start");
    const pendingA = startKeyed("hook-race");
    await held.entered;
    const a = heldActivityId();
    const replaced = await startKeyed("hook-race", true);
    expect(replaced.status).toBe(201);
    const b = ((await replaced.json()) as { activityId: string }).activityId;

    held.release(OK);
    const responseA = await pendingA;
    expect(responseA.status).toBe(201);
    expect(await responseA.json()).toMatchObject({
      activityId: a,
      status: "ended",
      accepted: 1,
      failed: 0,
    });
    expect(activityRow(a)).toMatchObject({ status: "ended", sequence: 1 });
    expect(
      db
        .select({ id: schema.liveActivity.id, status: schema.liveActivity.status })
        .from(schema.liveActivity)
        .where(eq(schema.liveActivity.key, "hook-race"))
        .all()
        .filter((row) => ["starting", "active", "partial"].includes(row.status))
        .map((row) => row.id),
    ).toEqual([b]);
    expect(deliveryRow(a)).toMatchObject({ status: "ended", lastEvent: "end", lastSequence: 1 });
    expect(startOperation(a)).toMatchObject({ acceptedCount: 1, failedCount: 0 });
  });

  it.each([
    { outcome: "failed", result: UNAVAILABLE, status: "failed" },
    { outcome: "accepted", result: OK, status: "active" },
  ])(
    "4: settles a $outcome start that lands after a token-pending PATCH",
    async ({ result, status }) => {
      const held = holdPush("start");
      const pending = startKeyed("hook-pending");
      await held.entered;
      const a = heldActivityId();

      const patched = await activityRequest(TOKEN, "/hook-pending", "PATCH", { status: "Patched" });
      expect(patched.status).toBe(200);
      expect(await patched.json()).toMatchObject({
        status: "starting",
        sequence: 1,
        accepted: 0,
        failed: 1,
        updateTokenPending: true,
      });

      held.release(result);
      const started = await pending;
      expect(started.status).toBe(201);
      expect(await started.json()).toMatchObject({
        activityId: a,
        status,
        sequence: 1,
        accepted: result.accepted ? 1 : 0,
        failed: result.accepted ? 0 : 1,
      });
      expect(activityRow(a)).toMatchObject({
        status,
        sequence: 1,
        acceptedCount: 0,
        failedCount: 1,
        props: { status: "Patched" },
      });
      expect(deliveryRow(a)).toMatchObject({ lastEvent: "update", lastSequence: 1 });
      expect(startOperation(a)).toMatchObject({
        acceptedCount: result.accepted ? 1 : 0,
        failedCount: result.accepted ? 0 : 1,
      });
      if (status === "failed") {
        expect((await startKeyed("hook-pending")).status).toBe(201);
      }
    },
  );

  it("4: never restores starting when the start lands before a PATCH's dispatch completes", async () => {
    const heldStart = holdPush("start");
    const pending = startKeyed("hook-reverse");
    await heldStart.entered;
    const a = heldActivityId();
    const startInput = apnsCalls.at(-1)?.input as
      | { attributes?: { deliveryId?: string; tokenRegistrationToken?: string } }
      | undefined;
    const attributes = startInput?.attributes;
    const registered = await app.request("/api/live-activity/update-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deliveryId: attributes?.deliveryId,
        registrationToken: attributes?.tokenRegistrationToken,
        nativeActivityId: "native-hook-reverse",
        updateToken: "cd".repeat(32),
      }),
    });
    expect(registered.status).toBe(200);
    const heldUpdate = holdPush("update", a);
    const patch = activityRequest(TOKEN, "/hook-reverse", "PATCH", { status: "Patched" });
    await heldUpdate.entered;

    heldStart.release(OK);
    expect((await pending).status).toBe(201);
    expect(activityRow(a)?.status).toBe("active");

    heldUpdate.release(UNAVAILABLE);
    const patched = await patch;
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      status: "active",
      sequence: 1,
      accepted: 0,
      failed: 1,
    });
    expect(activityRow(a)).toMatchObject({
      status: "active",
      sequence: 1,
      props: { status: "Patched" },
    });
  });
});
