import { Hono } from "hono";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";
process.env.ALLOWED_EMAILS = "";
vi.mock("../auth", () => ({ auth: { api: {} } }));

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-12-01T12:00:00.000Z");
const OPS_URL = "https://ops.example.test/hooks/whk_synthetic_ops_token";

/** Display names are chosen by whoever minted the token, so they never reach reports. */
const TOKEN_NAME = "laptop alice@example.invalid";
const OAUTH_NAME = "Claude Code (bob@example.invalid)";
const owner = `hark_${"a".repeat(43)}`;
const ownerSecond = `hark_${"b".repeat(43)}`;
const other = `hark_${"c".repeat(43)}`;
const noScopes = `hark_${"d".repeat(43)}`;

const root = new Hono();
const path = "/api/agent/feedback";
const send = (token: string | null, body: unknown, raw = false) =>
  root.request(path, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: raw ? String(body) : JSON.stringify(body),
  });

let db: typeof import("../db")["db"];
let schema: typeof import("../db/schema");
let ops: typeof import("../lib/ops");
const realPost = { current: undefined as unknown };

beforeAll(async () => {
  const { runMigrations } = await import("../db/migrate");
  ({ db } = await import("../db"));
  schema = await import("../db/schema");
  ops = await import("../lib/ops");
  realPost.current = ops.opsSink.post;
  const { hashApiToken } = await import("../lib/token");
  const { feedbackAgentRoute } = await import("./feedback");
  runMigrations();
  root.route(path, feedbackAgentRoute);
  const now = new Date(START);
  for (const id of ["owner", "other"]) {
    db.insert(schema.user)
      .values({ id, email: `${id}@example.invalid`, name: id, createdAt: now, updatedAt: now })
      .run();
  }
  for (const [id, secret, userId, name, scopes, oauthClientId] of [
    ["tok_owner", owner, "owner", "sharkctl", ["notifications:send"], null],
    ["tok_owner_2", ownerSecond, "owner", OAUTH_NAME, ["billing:read"], "client_synthetic"],
    ["tok_other", other, "other", "sharkctl", ["notifications:send"], null],
    ["tok_none", noScopes, "other", TOKEN_NAME, [], null],
  ] as const) {
    db.insert(schema.apiToken)
      .values({
        id,
        userId,
        name,
        tokenHash: hashApiToken(secret),
        prefix: secret.slice(0, 12),
        scopes: [...scopes],
        oauthClientId,
        createdAt: now,
      })
      .run();
  }
});

let post: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  db.delete(schema.feedback).run();
  post = vi.fn(async () => ({ ok: true as const }));
  ops.opsSink.post = post as unknown as typeof ops.opsSink.post;
  ops.opsSink.url = undefined;
});

afterEach(() => {
  vi.useRealTimers();
  ops.opsSink.post = realPost.current as typeof ops.opsSink.post;
  ops.opsSink.url = undefined;
});

/** Lets the fire-and-forget forward run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const rows = () => db.select().from(schema.feedback).all();

describe("POST /api/agent/feedback", () => {
  it("stores a report from any token and answers 201", async () => {
    const response = await send(noScopes, {
      kind: "feature",
      message: "  Add a dark mode  ",
      context: "sharkctl feedback",
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      feedback: { id: string; kind: string; createdAt: string };
      message: string;
    };
    expect(body.feedback).toMatchObject({
      kind: "feature",
      createdAt: new Date(START).toISOString(),
    });
    expect(body.feedback.id).toMatch(/^fb_/);
    expect(body.message).toContain("SHark operator");
    expect(rows()).toEqual([
      {
        id: body.feedback.id,
        userId: "other",
        tokenId: "tok_none",
        client: "agent token tok_none",
        kind: "feature",
        message: "Add a dark mode",
        context: "sharkctl feedback",
        createdAt: new Date(START),
      },
    ]);
  });

  it("defaults kind to bug and leaves context null", async () => {
    const response = await send(owner, { message: "notify returned 500" });
    expect(response.status).toBe(201);
    expect(rows()[0]).toMatchObject({
      kind: "bug",
      context: null,
      client: "agent token tok_owner",
    });
  });

  it("rejects bad input with 400 and stores nothing", async () => {
    for (const body of [
      { message: "x", kind: "rant" },
      { message: "" },
      { message: "   " },
      { kind: "bug" },
      { message: "x".repeat(4001) },
      { message: "ok", context: "y".repeat(4001) },
      { message: "ok", context: "" },
    ]) {
      expect((await send(owner, body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect((await send(owner, "{not json", true)).status).toBe(400);
    expect(rows()).toEqual([]);
  });

  it("refuses text that looks like a credential with 422", async () => {
    const leaked = await send(owner, {
      message: "my token fails",
      context: `HARK_TOKEN=hark_${"z".repeat(43)}`,
    });
    expect(leaked.status).toBe(422);
    expect(rows()).toEqual([]);
  });

  it("refuses credential-bearing SHark links with 422 and forwards nothing", async () => {
    ops.opsSink.url = OPS_URL;
    for (const text of [
      "open https://shark.example.test/conversation/v1/opaqueReference123 fails",
      "https://shark.example.test/join/inviteCode123 says expired",
      "shark://join/inviteCode123",
      "hark://JOIN/inviteCode123",
      "GET /api/team-invites/inviteCode123 returned 500",
      "POST https://shark.example.test/hooks/whk_syntheticWebhook123 failed",
    ]) {
      expect((await send(owner, { message: text })).status, text).toBe(422);
      expect((await send(owner, { message: "fine", context: text })).status, text).toBe(422);
    }
    await settle();
    expect(rows()).toEqual([]);
    expect(post).not.toHaveBeenCalled();

    // Ordinary paths that only look similar still go through.
    for (const text of [
      "git hook .git/hooks/pre-commit fails",
      "rejoin/retry loop in teams_list",
    ]) {
      expect((await send(other, { message: text })).status, text).toBe(201);
    }
  });

  it("requires a valid agent token", async () => {
    expect((await send(null, { message: "hi" })).status).toBe(401);
    expect((await send(`hark_${"q".repeat(43)}`, { message: "hi" })).status).toBe(401);
    expect(rows()).toEqual([]);
  });

  it("allows 5 an hour per account across tokens, then 429 rate_limited", async () => {
    for (let index = 0; index < 5; index += 1) {
      vi.setSystemTime(START + index * 60_000);
      const token = index % 2 === 0 ? owner : ownerSecond;
      expect((await send(token, { message: `report ${index}` })).status).toBe(201);
    }
    const limited = await send(ownerSecond, { message: "one too many" });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: "rate_limited" });
    // Another account has its own budget.
    expect((await send(other, { message: "separate account" })).status).toBe(201);

    // The window rolls: just over an hour after the first report, one more fits.
    vi.setSystemTime(START + HOUR + 1);
    expect((await send(owner, { message: "next hour" })).status).toBe(201);
    expect((await send(owner, { message: "still limited" })).status).toBe(429);
    expect(rows().filter((row) => row.userId === "owner")).toHaveLength(6);
  });

  it("caps an account at 20 a day even when spread across hours", async () => {
    for (let index = 0; index < 20; index += 1) {
      vi.setSystemTime(START + index * HOUR);
      expect((await send(owner, { message: `report ${index}` })).status).toBe(201);
    }
    vi.setSystemTime(START + 20 * HOUR);
    const limited = await send(owner, { message: "daily cap" });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: "rate_limited" });

    vi.setSystemTime(START + 24 * HOUR + 1);
    expect((await send(owner, { message: "a day later" })).status).toBe(201);
  });

  it("forwards to the ops webhook only when one is configured", async () => {
    expect((await send(owner, { message: "no webhook" })).status).toBe(201);
    await settle();
    expect(post).not.toHaveBeenCalled();

    ops.opsSink.url = OPS_URL;
    const response = await send(ownerSecond, {
      kind: "question",
      message: "Why does ask time out?",
      context: "MCP ask, timeoutSeconds 600",
    });
    expect(response.status).toBe(201);
    const { feedback } = (await response.json()) as { feedback: { id: string } };
    await settle();
    expect(post).toHaveBeenCalledTimes(1);
    const [url, options] = post.mock.calls[0] as [string, { body: string }];
    expect(url).toBe(OPS_URL);
    const alert = JSON.parse(options.body) as Record<string, string>;
    expect(alert).toMatchObject({
      title: "SHark question report",
      summary: "Why does ask time out?",
      project: "SHark ops",
    });
    expect(alert.body).toContain(`From owner via OAuth client tok_owner_2 (${feedback.id})`);
    expect(alert.body).toContain("Context:\nMCP ask, timeoutSeconds 600");
    expect(options.body).not.toContain("@example.invalid");
    expect(options.body).not.toContain("Claude Code");
    expect(rows().find((row) => row.id === feedback.id)?.client).toBe("OAuth client tok_owner_2");
  });

  it("still answers 201 when the forward fails", async () => {
    ops.opsSink.url = OPS_URL;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    ops.opsSink.post = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof ops.opsSink.post;
    expect((await send(owner, { message: "forward fails" })).status).toBe(201);
    await settle();
    expect(rows()).toHaveLength(1);
  });
});
