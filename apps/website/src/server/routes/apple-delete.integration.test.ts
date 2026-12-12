import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";
process.env.APPLE_SIGN_IN_BUNDLE_ID = "dev.shuv.shark";

const revokeGrants = vi.hoisted(() => vi.fn(async (_userId: string) => {}));
vi.mock("../lib/apple", async (load) => ({
  ...(await load<typeof import("../lib/apple")>()),
  revokeAppleGrantsForUser: revokeGrants,
}));

const keys = await generateKeyPair("RS256");
const jwk = await exportJWK(keys.publicKey);
const fetchKeys = vi.fn(async () => Response.json({ keys: [jwk] }));
vi.mock("jose", async (load) => {
  const jose = await load<typeof import("jose")>();
  return {
    ...jose,
    createRemoteJWKSet: (url: URL) =>
      jose.createRemoteJWKSet(url, { [jose.customFetch]: fetchKeys, cacheMaxAge: 0 }),
  };
});

let app: typeof import("../app")["app"];
let auth: typeof import("../auth")["auth"];
let db: typeof import("../db")["db"];
let schema: typeof import("../db/schema");
let cookie: string;

beforeAll(async () => {
  ({ app } = await import("../app"));
  ({ auth } = await import("../auth"));
  ({ db } = await import("../db"));
  schema = await import("../db/schema");
  (await import("../db/migrate")).runMigrations();
});

async function sessionCookie() {
  const { headers } = await auth.api.createWebViewSession({
    body: { userId: "apple_owner" },
    returnHeaders: true,
  });
  return headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

beforeEach(async () => {
  revokeGrants.mockClear();
  const now = new Date();
  await db.delete(schema.user);
  await db.delete(schema.verification);
  await db.insert(schema.user).values({
    id: "apple_owner",
    email: "owner@example.test",
    name: "Owner",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.account).values({
    id: "acct_apple",
    userId: "apple_owner",
    providerId: "apple",
    accountId: "linked-subject",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.device).values({
    id: "dev_apple",
    userId: "apple_owner",
    expoPushToken: "synthetic-expo",
    createdAt: now,
    lastSeenAt: now,
  });
  cookie = await sessionCookie();
  await db.update(schema.session).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) });
});

afterEach(() => vi.useRealTimers());

function post(path: string, body: object = {}, session = cookie) {
  return app.request(`http://localhost:5173/api/${path}`, {
    method: "POST",
    headers: {
      cookie: session,
      "content-type": "application/json",
      origin: "http://localhost:5173",
    },
    body: JSON.stringify(body),
  });
}

async function challenge() {
  const response = await post("apple-auth/delete-challenge");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const { nonce } = await response.json();
  expect(nonce).toMatch(/^[a-f0-9]{64}$/);
  return nonce;
}

function sign(
  nonce: string,
  overrides: Record<string, unknown> = {},
  privateKey = keys.privateKey,
) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    nonce,
    sub: "linked-subject",
    iss: "https://appleid.apple.com",
    aud: "dev.shuv.shark",
    iat: now,
    exp: now + 600,
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256" })
    .sign(privateKey);
}

const remove = (nonce: string, identityToken: string, session = cookie) =>
  post("apple-auth/delete-account", { nonce, identityToken }, session);

describe("in-place Apple account deletion", () => {
  it("keeps the other freshness gates and deletes through Better Auth after fresh Apple proof", async () => {
    const expired = await post("auth/delete-user");
    expect(expired.status).toBe(400);
    expect(await expired.json()).toMatchObject({ code: "SESSION_EXPIRED" });
    const sessions = await app.request("/api/auth/list-sessions", { headers: { cookie } });
    const unlink = await post("auth/unlink-account", { providerId: "apple" });
    for (const response of [sessions, unlink]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });
    }
    expect(revokeGrants).not.toHaveBeenCalled();
    const nonce = await challenge();
    const response = await remove(nonce, await sign(nonce));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(revokeGrants).toHaveBeenCalledWith("apple_owner");
    expect(await db.select().from(schema.user)).toHaveLength(0);
    expect(await db.select().from(schema.session)).toHaveLength(0);
    expect(await db.select().from(schema.device)).toHaveLength(0);
    expect(await db.select().from(schema.verification)).toHaveLength(0);
  });

  it("requires a live session and binds each challenge to just that session", async () => {
    expect((await post("apple-auth/delete-challenge", {}, "")).status).toBe(401);
    const nonce = await challenge();
    const token = await sign(nonce);
    expect((await remove(nonce, token, "")).status).toBe(401);
    expect((await remove(nonce, token, await sessionCookie())).status).toBe(403);
    expect((await remove(nonce, token)).status).toBe(200);
  });

  it("does not accept a challenge as a deletion token or a JWT signed by an unrelated key", async () => {
    const nonce = await challenge();
    const direct = await post("auth/delete-user", { token: nonce });
    expect(direct.ok).toBe(false);
    const other = await generateKeyPair("RS256");
    const token = await sign(nonce, {}, other.privateKey);
    expect((await remove(nonce, token)).status).toBe(403);
    expect(revokeGrants).not.toHaveBeenCalled();
    expect(await db.select().from(schema.user)).toHaveLength(1);
  });

  it.each(["network", "timeout", "503"])("reports a retryable JWKS %s failure", async (kind) => {
    if (kind === "503") fetchKeys.mockResolvedValueOnce(new Response(null, { status: 503 }));
    else if (kind === "timeout")
      fetchKeys.mockRejectedValueOnce(new DOMException("", "TimeoutError"));
    else fetchKeys.mockRejectedValueOnce(new TypeError("fetch failed"));
    const nonce = await challenge();
    expect((await remove(nonce, await sign(nonce))).status).toBe(502);
    expect(revokeGrants).not.toHaveBeenCalled();
    expect(await db.select().from(schema.user)).toHaveLength(1);
  });

  it("refuses a valid Apple subject belonging to a second SHark user", async () => {
    const now = new Date();
    await db.insert(schema.user).values({
      id: "other_owner",
      name: "Other",
      email: "other@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.account).values({
      id: "acct_other",
      userId: "other_owner",
      providerId: "apple",
      accountId: "other-linked-subject",
      createdAt: now,
      updatedAt: now,
    });
    const nonce = await challenge();
    const token = await sign(nonce, { sub: "other-linked-subject" });
    expect((await remove(nonce, token)).status).toBe(403);
    expect(revokeGrants).not.toHaveBeenCalled();
    expect(await db.select().from(schema.user)).toHaveLength(2);
    expect(await db.select().from(schema.account)).toHaveLength(2);
    expect(await db.select().from(schema.device)).toHaveLength(1);
  });

  it.each([
    ["unlinked subject", { sub: "another-subject" }],
    ["web audience", { aud: "dev.shuv.shark.web" }],
    ["wrong issuer", { iss: "https://example.test" }],
    ["wrong nonce", { nonce: "ordinary-sign-in" }],
    ["expired token", { exp: 1 }],
    ["missing expiry", { exp: undefined }],
    ["stale token", { iat: Math.floor(Date.now() / 1000) - 310 }],
  ] as const)("refuses a signed token with %s and leaves data intact", async (_, overrides) => {
    const nonce = await challenge();
    expect((await remove(nonce, await sign(nonce, overrides))).status).toBe(403);
    expect(revokeGrants).not.toHaveBeenCalled();
    expect(await db.select().from(schema.device)).toHaveLength(1);
  });

  it("rejects replaced, malformed and expired proofs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = await challenge();
    const second = await challenge();
    expect((await remove(first, await sign(first))).status).toBe(403);
    expect((await remove(second, "malformed")).status).toBe(403);
    const last = await challenge();
    vi.setSystemTime(Date.now() + 301_000);
    expect((await remove(last, await sign(last))).status).toBe(403);
    expect(revokeGrants).not.toHaveBeenCalled();
  });

  it("consumes proof once even when revocation fails, preserving the account and device", async () => {
    revokeGrants.mockRejectedValueOnce(new Error("synthetic failure"));
    const nonce = await challenge();
    const token = await sign(nonce);
    expect((await remove(nonce, token)).status).toBe(502);
    expect((await remove(nonce, token)).status).toBe(403);
    expect(revokeGrants).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.user)).toHaveLength(1);
    expect(await db.select().from(schema.device)).toHaveLength(1);
  });
});
