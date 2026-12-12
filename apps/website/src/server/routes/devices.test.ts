import { createHash } from "node:crypto";
import type { DeviceRegisterResponse } from "@hark/contracts";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";

const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const session = vi.hoisted(() => ({ userId: "welcome_user" as string | null }));

vi.mock("../auth", () => ({
  auth: {
    handler: () => new Response("not used"),
    api: {
      getSession: async () =>
        session.userId && {
          user: {
            id: session.userId,
            name: "Welcome User",
            email: "welcome@example.com",
            image: null,
          },
        },
    },
  },
}));

vi.mock("../lib/billing", () => ({
  getBilling: async () => ({
    configured: true,
    plan: "pro",
    priceMonthly: 8,
    features: { deviceRouting: true },
    limits: {
      devices: null,
      notificationsPerMonth: 100_000,
      servicePerMinute: 300,
      accountPerMinute: 1500,
    },
    usage: { notificationsRemaining: 100_000 },
  }),
  checkNotificationAllowance: async () => true,
  trackNotification: async () => undefined,
  hasAutumn: () => false,
  clearBillingCache: () => undefined,
  createCheckout: async () => "https://example.com/checkout",
  createBillingPortal: async () => "https://example.com/portal",
}));

vi.mock("expo-server-sdk", () => {
  class Expo {
    // biome-ignore lint/complexity/noUselessConstructor: mock parity with the SDK
    constructor(_options?: unknown) {}
    chunkPushNotifications(messages: Array<Record<string, unknown>>) {
      return [messages];
    }
    async sendPushNotificationsAsync(chunk: Array<Record<string, unknown>>) {
      sent.push(...chunk);
      return chunk.map(() => ({ status: "ok", id: "ticket" }));
    }
  }
  return { Expo, default: Expo };
});

let app: typeof import("../app")["app"];
let db: typeof import("../db")["db"];
let schema: typeof import("../db/schema");

beforeAll(async () => {
  ({ app } = await import("../app"));
  ({ db } = await import("../db"));
  schema = await import("../db/schema");
  const { runMigrations } = await import("../db/migrate");
  runMigrations();
  const now = new Date();
  await db.insert(schema.user).values({
    id: "welcome_user",
    name: "Welcome User",
    email: "welcome@example.com",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
});

beforeEach(async () => {
  session.userId = "welcome_user";
  vi.useFakeTimers();
  sent.length = 0;
  await db.delete(schema.device);
  await db
    .update(schema.user)
    .set({ welcomeNotificationSentAt: null })
    .where(eq(schema.user.id, "welcome_user"));
});

afterEach(() => {
  vi.useRealTimers();
});

async function register(expoPushToken: string, extra: Record<string, unknown> = {}) {
  return app.request("/api/devices", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expoPushToken, platform: "ios", deviceName: "iPhone", ...extra }),
  });
}

describe("POST /api/devices onboarding", () => {
  it("sends the welcome once for the account's first registered phone", async () => {
    const firstRequest = register("ExponentPushToken[welcome-a]");
    await vi.advanceTimersByTimeAsync(4_000);
    const first = await firstRequest;
    expect(first.status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: "ExponentPushToken[welcome-a]",
      title: "SHark",
      body: "SHark is ready to receive your private webhooks.",
      data: {
        sourceName: "SHark",
        url: "https://shark.shuv.dev",
      },
    });

    const refresh = await register("ExponentPushToken[welcome-a]");
    const secondPhone = await register("ExponentPushToken[welcome-b]");
    expect(refresh.status).toBe(201);
    expect(secondPhone.status).toBe(201);
    expect(sent).toHaveLength(1);

    const [account] = await db.select().from(schema.user);
    expect(account?.welcomeNotificationSentAt).toBeInstanceOf(Date);
  });

  it("moves a phone to another account only with the stored APNs token", async () => {
    const now = new Date();
    await db.insert(schema.user).values({
      id: "other_user",
      name: "Other",
      email: "other@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.device).values({
      id: "dev_taken",
      userId: "other_user",
      expoPushToken: "ExponentPushToken[taken]",
      apnsToken: "apns-held",
      platform: "ios",
      active: true,
      createdAt: now,
      lastSeenAt: new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000),
    });

    const stale = await register("ExponentPushToken[taken]");
    expect(stale.status).toBe(409);
    const wrong = await register("ExponentPushToken[taken]", { apnsToken: "apns-other" });
    expect(wrong.status).toBe(409);
    const proved = await register("ExponentPushToken[taken]", { apnsToken: "apns-held" });
    expect(proved.status).toBe(201);
    const [row] = await db
      .select()
      .from(schema.device)
      .where(eq(schema.device.expoPushToken, "ExponentPushToken[taken]"));
    expect(row?.userId).toBe("welcome_user");
  });

  it("claims an APNs-less row only after Expo reports it unregistered", async () => {
    const now = new Date();
    await db
      .insert(schema.user)
      .values({
        id: "other_user",
        name: "Other",
        email: "other@example.com",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    await db.insert(schema.device).values({
      id: "dev_plain",
      userId: "other_user",
      expoPushToken: "ExponentPushToken[plain]",
      apnsToken: null,
      platform: "ios",
      active: true,
      createdAt: now,
      lastSeenAt: now,
    });
    expect((await register("ExponentPushToken[plain]")).status).toBe(409);
    await db.update(schema.device).set({ active: false }).where(eq(schema.device.id, "dev_plain"));
    expect((await register("ExponentPushToken[plain]")).status).toBe(201);
  });

  it("rejects a cross-site device registration", async () => {
    const response = await app.request("/api/devices", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({
        expoPushToken: "ExponentPushToken[csrf]",
        platform: "ios",
      }),
    });
    expect(response.status).toBe(403);
  });
});

describe("POST /api/devices/unregister", () => {
  const expoPushToken = "ExponentPushToken[proof]";
  const apnsToken = "synthetic-apns";
  async function registerProof(token = expoPushToken) {
    const response = await register(token, { apnsToken });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { device, unregisterSecret }: Required<DeviceRegisterResponse> = await response.json();
    expect(unregisterSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    return { deviceId: device.id, unregisterSecret };
  }
  function unregister(body: object, headers: Record<string, string> = {}) {
    return app.request("/api/devices/unregister", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }
  function legacyUnregister() {
    return app.request("/api/devices", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expoPushToken }),
    });
  }

  it("stores only a digest, keeps listings private and accepts the exact proof without a session", async () => {
    const proof = await registerProof();
    const hash = createHash("sha256").update(proof.unregisterSecret).digest("hex");
    const row = db.select().from(schema.device).get();
    expect(row?.unregisterSecretHash).toBe(hash);
    expect(JSON.stringify(row)).not.toContain(proof.unregisterSecret);
    const list = await (await app.request("/api/devices")).text();
    expect(list).not.toContain("unregister");
    expect(list).not.toContain(proof.unregisterSecret);
    expect(list).not.toContain(hash);
    session.userId = null;
    expect((await legacyUnregister()).status).toBe(401);
    expect((await register(expoPushToken)).status).toBe(401);
    expect((await unregister({ expoPushToken })).status).toBe(400);
    expect((await unregister({ deviceId: proof.deviceId })).status).toBe(400);
    for (const invalid of [
      { ...proof, unregisterSecret: "x".repeat(43) },
      { ...proof, deviceId: "other" },
    ]) {
      expect(await (await unregister(invalid)).json()).toEqual({ ok: true });
      expect(db.select().from(schema.device).get()?.id).toBe(proof.deviceId);
    }
    for (let i = 0; i < 2; i++) {
      const response = await unregister(proof);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(db.select().from(schema.device).get()).toBeUndefined();
    }
    const events = db.select().from(schema.analyticsEvent).all();
    expect(JSON.stringify(events)).not.toContain(proof.unregisterSecret);
    expect(
      events.filter(
        (event) => event.deviceId === proof.deviceId && event.name === "device_unregistered",
      ),
    ).toHaveLength(1);
  });

  it("cannot apply A's proof to live registration B", async () => {
    const a = await registerProof();
    const b = await registerProof("ExponentPushToken[second]");
    session.userId = null;
    const mixed = { deviceId: b.deviceId, unregisterSecret: a.unregisterSecret };
    expect((await unregister(mixed)).status).toBe(200);
    expect(db.select().from(schema.device).all()).toHaveLength(2);
    expect((await unregister(a)).status).toBe(200);
    expect(db.select({ id: schema.device.id }).from(schema.device).all()).toEqual([
      { id: b.deviceId },
    ]);
    expect((await unregister(b)).status).toBe(200);
    expect(db.select().from(schema.device).all()).toHaveLength(0);
  });

  it("lets the signing-out owner remove a rotation whose response was lost", async () => {
    const previous = await registerProof();
    const lost = await register(expoPushToken, { apnsToken });
    expect(lost.status).toBe(201);
    await lost.body?.cancel();
    expect((await unregister(previous)).status).toBe(200);
    expect(db.select().from(schema.device).get()?.active).toBe(true);
    session.userId = "different_user";
    expect((await legacyUnregister()).status).toBe(200);
    expect(db.select().from(schema.device).get()?.userId).toBe("welcome_user");
    session.userId = "welcome_user";
    expect((await legacyUnregister()).status).toBe(200);
    expect(db.select().from(schema.device).get()).toBeUndefined();
  });

  it("rotates on every refresh and transfer, even for retries with the new owner's cookie", async () => {
    const now = new Date();
    await db.insert(schema.user).values({
      id: "new_owner",
      name: "New owner",
      email: "new@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    const previous = [];
    for (const userId of ["welcome_user", "welcome_user", "new_owner", "welcome_user"]) {
      session.userId = userId;
      const current = await registerProof();
      for (const stale of previous) {
        expect(current.deviceId).toBe(stale.deviceId);
        expect(current.unregisterSecret).not.toBe(stale.unregisterSecret);
        expect(await (await unregister(stale)).json()).toEqual({ ok: true });
        expect(db.select().from(schema.device).get()?.userId).toBe(userId);
      }
      previous.push(current);
    }
    expect((await unregister(previous[previous.length - 1] ?? {})).status).toBe(200);
    expect(db.select().from(schema.device).get()).toBeUndefined();
  });

  it("leaves a legacy row alone without proof and keeps the signed-in DELETE working", async () => {
    const proof = await registerProof();
    await db.update(schema.device).set({ unregisterSecretHash: null });
    expect((await unregister(proof)).status).toBe(200);
    expect(db.select().from(schema.device).get()?.id).toBe(proof.deviceId);
    expect((await legacyUnregister()).status).toBe(200);
    expect(db.select().from(schema.device).get()).toBeUndefined();
  });

  it("bounds the body and rate limits requests by trusted client, including malformed proofs", async () => {
    const { env } = await import("../env");
    const prior = env.TRUSTED_FORWARDED_FOR_HOPS;
    env.TRUSTED_FORWARDED_FOR_HOPS = 1;
    try {
      const client = { "x-forwarded-for": "192.0.2.10" };
      expect((await unregister({ garbage: "x".repeat(1024) }, client)).status).toBe(413);
      for (let i = 0; i < 30; i++) {
        expect((await unregister({}, client)).status).toBe(400);
      }
      expect((await unregister({}, client)).status).toBe(429);
      expect((await unregister({}, { "x-forwarded-for": "192.0.2.11" })).status).toBe(400);
      vi.advanceTimersByTime(60_000);
      expect((await unregister({}, client)).status).toBe(400);
    } finally {
      env.TRUSTED_FORWARDED_FOR_HOPS = prior;
    }
  });
});
