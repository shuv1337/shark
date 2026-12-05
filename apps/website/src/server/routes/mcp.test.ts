import {
  API_TOKEN_SCOPES,
  type ApiTokenDto,
  OAUTH_API_SCOPES,
  OAUTH_DEFAULT_SCOPES,
} from "@hark/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";

const authState = vi.hoisted(() => ({ userId: "user_a" as string | null }));

vi.mock("../auth", () => ({
  auth: {
    handler: () => new Response("not used"),
    api: {
      getSession: async () =>
        authState.userId
          ? {
              user: {
                id: authState.userId,
                name: authState.userId,
                email: `${authState.userId}@example.com`,
                image: null,
              },
            }
          : null,
    },
  },
}));

vi.mock("expo-server-sdk", () => {
  class Expo {
    chunkPushNotifications(messages: Array<Record<string, unknown>>) {
      return [messages];
    }
    async sendPushNotificationsAsync(messages: Array<Record<string, unknown>>) {
      return messages.map(() => ({ status: "ok", id: "ticket" }));
    }
  }
  return { Expo, default: Expo };
});

let app: typeof import("../app")["app"];
let db: typeof import("../db")["db"];
let schema: typeof import("../db/schema");
let tools: typeof import("../lib/mcp-tools");
let openApi: typeof import("./agent-openapi");

const FULL = "hark_mat_FullAccessTokenFullAccessTokenFullAc";
const NO_TEAMS = "hark_mat_NoTeamsTokenNoTeamsTokenNoTeamsToke";
const EXPIRED = "hark_mat_ExpiredTokenExpiredTokenExpiredToke";
const OTHER_CLIENT = "hark_mat_OtherClientTokenOtherClientTokenOth";

afterEach(() => {
  authState.userId = "user_a";
});

async function fetchViaApp(input: string | URL | Request, init?: RequestInit) {
  return app.request(input instanceof Request ? input : input.toString(), init);
}

async function connect(token: string) {
  const client = new Client({ name: "test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost:5173/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: fetchViaApp,
  });
  await client.connect(transport);
  return client;
}

function json(result: unknown): Record<string, unknown> {
  const content = (result as CallToolResult).content;
  const last = content[content.length - 1];
  if (last?.type !== "text") throw new Error("Expected text content");
  return JSON.parse(last.text) as Record<string, unknown>;
}

function text(result: unknown): string {
  return (result as CallToolResult).content
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("\n");
}

beforeAll(async () => {
  ({ app } = await import("../app"));
  ({ db } = await import("../db"));
  schema = await import("../db/schema");
  tools = await import("../lib/mcp-tools");
  openApi = await import("./agent-openapi");
  const { runMigrations } = await import("../db/migrate");
  const { hashOAuthToken, OAUTH_ACCESS_TOKEN_PREFIX } = await import("../lib/oauth");
  runMigrations();

  const now = new Date();
  await db.insert(schema.user).values(
    ["user_a", "user_b"].map((id) => ({
      id,
      name: id,
      email: `${id}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })),
  );
  const client = (clientId: string, name: string) => ({
    id: `oc_${clientId}`,
    clientId,
    name,
    redirectUris: JSON.stringify(["http://127.0.0.1:33418/callback"]),
    scopes: JSON.stringify([...API_TOKEN_SCOPES, "offline_access"]),
    tokenEndpointAuthMethod: "none",
    public: true,
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(schema.oauthClient)
    .values([client("claude", "Claude Code"), client("cursor", "Cursor")]);
  const access = (
    id: string,
    secret: string,
    clientId: string,
    scopes: readonly string[],
    expiresAt = new Date(now.getTime() + 3_600_000),
  ) => ({
    id,
    token: hashOAuthToken(secret.slice(OAUTH_ACCESS_TOKEN_PREFIX.length)),
    clientId,
    userId: "user_a",
    scopes: JSON.stringify(scopes),
    createdAt: now,
    expiresAt,
  });
  await db.insert(schema.oauthAccessToken).values([
    access("at_full", FULL, "claude", [...API_TOKEN_SCOPES, "offline_access"]),
    access(
      "at_noteams",
      NO_TEAMS,
      "claude",
      API_TOKEN_SCOPES.filter((scope) => scope !== "teams:write"),
    ),
    access("at_expired", EXPIRED, "claude", API_TOKEN_SCOPES, new Date(now.getTime() - 1000)),
    access("at_other", OTHER_CLIENT, "cursor", ["teams:read"]),
  ]);
  await db.insert(schema.oauthConsent).values({
    id: "consent_claude",
    clientId: "claude",
    userId: "user_a",
    scopes: JSON.stringify(OAUTH_DEFAULT_SCOPES),
    createdAt: now,
    updatedAt: now,
  });
});

describe("MCP discovery and authentication", () => {
  it("challenges unauthenticated requests with the protected resource metadata", async () => {
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain(
      'resource_metadata="http://localhost:5173/.well-known/oauth-protected-resource/mcp"',
    );
    expect(challenge).toContain(`scope="${OAUTH_DEFAULT_SCOPES.join(" ")}"`);

    for (const token of [EXPIRED, "hark_mat_unknown", `hark_${"f".repeat(43)}`]) {
      const rejected = await app.request("/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(rejected.status).toBe(401);
      expect(rejected.headers.get("www-authenticate")).toContain('error="invalid_token"');
    }
  });

  it("rejects a valid grant once its owner leaves the allowlist", async () => {
    const { env } = await import("../env");
    const previous = [...env.ALLOWED_EMAILS];
    env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, "somebody-else@example.com");
    try {
      const rejected = await app.request("/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${FULL}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(rejected.status).toBe(401);
      expect(rejected.headers.get("www-authenticate")).toContain('error="invalid_token"');
    } finally {
      env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, ...previous);
    }
  });

  it("offboarding deletes OAuth grants so re-admission cannot revive them", async () => {
    const { env } = await import("../env");
    const { hashOAuthToken, listOAuthGrants, OAUTH_ACCESS_TOKEN_PREFIX } = await import(
      "../lib/oauth"
    );
    const { offboardPersistedAccess } = await import("../lib/offboarding");
    const { eq } = await import("drizzle-orm");
    const secret = "hark_mat_OffboardedTokenOffboardedTokenOffboa";
    const now = new Date();
    await db.insert(schema.user).values({
      id: "user_leaver",
      name: "Leaver",
      email: "user_leaver@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.oauthRefreshToken).values({
      id: "rt_leaver",
      token: hashOAuthToken("synthetic-refresh-secret"),
      clientId: "claude",
      userId: "user_leaver",
      scopes: JSON.stringify([...OAUTH_DEFAULT_SCOPES, "offline_access"]),
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await db.insert(schema.oauthAccessToken).values({
      id: "at_leaver",
      token: hashOAuthToken(secret.slice(OAUTH_ACCESS_TOKEN_PREFIX.length)),
      clientId: "claude",
      userId: "user_leaver",
      refreshId: "rt_leaver",
      scopes: JSON.stringify(OAUTH_DEFAULT_SCOPES),
      createdAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
    });
    await db.insert(schema.oauthConsent).values({
      id: "consent_leaver",
      clientId: "claude",
      userId: "user_leaver",
      scopes: JSON.stringify(OAUTH_DEFAULT_SCOPES),
      createdAt: now,
      updatedAt: now,
    });
    const mcpStatus = async () =>
      (
        await app.request("/mcp", {
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status;
    const connected = await connect(secret);
    await connected.close();

    const previous = [...env.ALLOWED_EMAILS];
    env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, "user_a@example.com");
    try {
      expect(offboardPersistedAccess("user_leaver")).toMatchObject({
        oauthTokens: 2,
        oauthConsents: 1,
      });
    } finally {
      // Re-admission: the operator puts the address back on the allowlist.
      env.ALLOWED_EMAILS.splice(0, env.ALLOWED_EMAILS.length, ...previous);
    }

    expect(await mcpStatus()).toBe(401);
    for (const table of [schema.oauthAccessToken, schema.oauthRefreshToken, schema.oauthConsent]) {
      expect(await db.select().from(table).where(eq(table.userId, "user_leaver"))).toEqual([]);
    }
    expect(
      (
        await db.select().from(schema.apiToken).where(eq(schema.apiToken.userId, "user_leaver"))
      ).every((row) => row.revokedAt !== null),
    ).toBe(true);
    expect(await listOAuthGrants("user_leaver")).toEqual([]);
  });

  it("publishes protected resource metadata at the root and path-specific URLs", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const response = await app.request(path, { headers: { origin: "https://example.com" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(await response.json()).toEqual({
        resource: "http://localhost:5173/mcp",
        authorization_servers: ["http://localhost:5173/api/auth"],
        scopes_supported: [...OAUTH_API_SCOPES, "offline_access"],
        bearer_methods_supported: ["header"],
        resource_name: "SHark",
        resource_documentation: "http://localhost:5173/docs#mcp",
      });
    }
  });
});

describe("MCP tool catalog", () => {
  it("maps every agent route to a tool (or a documented exclusion) and back", () => {
    const documented = new Set<string>(
      Object.entries(openApi.agentOperations).flatMap(([path, item]) =>
        Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`),
      ),
    );
    const covered = new Set<string>(
      tools.MCP_TOOLS.flatMap((tool) => [tool.operation, ...(tool.alsoCalls ?? [])]),
    );
    const excluded = new Set<string>(Object.keys(tools.MCP_EXCLUDED_OPERATIONS));
    expect([...documented].filter((key) => !covered.has(key) && !excluded.has(key))).toEqual([]);
    expect([...covered].filter((key) => !documented.has(key))).toEqual([]);
    expect([...excluded].filter((key) => covered.has(key) || !documented.has(key))).toEqual([]);
    expect(new Set(tools.MCP_TOOLS.map((tool) => tool.name)).size).toBe(tools.MCP_TOOLS.length);
  });

  it("lists every tool with scopes and safety annotations", async () => {
    const client = await connect(FULL);
    const { tools: listed } = await client.listTools();
    expect(listed).toHaveLength(tools.MCP_TOOLS.length);
    expect(client.getServerVersion()?.name).toBe("shark");
    expect(client.getInstructions()).toContain("Human-only boundary");
    expect(client.getInstructions()).toContain("Untrusted content");
    expect(client.getInstructions()).toContain("`feedback_submit`");

    const byName = new Map(listed.map((tool) => [tool.name, tool]));
    expect(byName.get("teams_list")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.get("teams_delete")?.annotations).toMatchObject({ destructiveHint: true });
    expect(byName.get("teams_create")?.description).toContain("`teams:write`");
    expect(byName.get("notify")?.inputSchema.required).toEqual(["body"]);
    const feedbackTool = byName.get("feedback_submit");
    expect(feedbackTool?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(feedbackTool?.description).toContain("go-ahead");
    expect(feedbackTool?.inputSchema.required).toEqual(["message"]);
    expect(Object.keys(feedbackTool?.inputSchema.properties ?? {}).sort()).toEqual([
      "context",
      "kind",
      "message",
    ]);
    expect(Object.keys(byName.get("ask")?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["prompt", "kind", "timeoutSeconds", "idempotencyKey"]),
    );
    // Human-only actions never become tools.
    for (const name of listed.map((tool) => tool.name)) {
      expect(name).not.toMatch(/respond|acknowledge|escalate|accept|checkout|portal|pass/);
    }
    await client.close();
  });
});

describe("MCP tools", () => {
  it("posts board asks, work, and notes owned by the client's grant", async () => {
    const client = await connect(FULL);
    const asked = await client.callTool({
      name: "board_ask",
      arguments: {
        key: "deploy-window",
        title: "Deploy tonight?",
        options: [{ id: "yes", label: "Yes" }],
        push: "none",
      },
    });
    expect(asked.isError, text(asked)).toBeFalsy();
    expect(json(asked)).toMatchObject({ created: true, ask: { key: "deploy-window" } });

    const waited = json(
      await client.callTool({
        name: "board_ask_wait",
        arguments: { key: "deploy-window", timeoutSeconds: 0 },
      }),
    );
    expect(waited).toMatchObject({ timedOut: true });

    const work = await client.callTool({
      name: "board_work",
      arguments: { key: "deploy", title: "Deploy", state: "in_flight" },
    });
    expect(work.isError, text(work)).toBeFalsy();
    const done = await client.callTool({ name: "board_work_done", arguments: { key: "deploy" } });
    expect(done.isError, text(done)).toBeFalsy();

    const note = await client.callTool({
      name: "board_note",
      arguments: { key: "heads-up", text: "Staging is frozen" },
    });
    expect(note.isError, text(note)).toBeFalsy();
    const cleared = await client.callTool({
      name: "board_note_clear",
      arguments: { key: "heads-up" },
    });
    expect(cleared.isError, text(cleared)).toBeFalsy();

    await client.close();
  });

  it("submits feedback with a limited grant", async () => {
    const client = await connect(NO_TEAMS);
    const sent = await client.callTool({
      name: "feedback_submit",
      arguments: { kind: "bug", message: "teams_list returned 500", context: "MCP teams_list" },
    });
    expect(sent.isError).toBeFalsy();
    expect(json(sent)).toMatchObject({ feedback: { kind: "bug" } });
    await client.close();
  });

  it("runs agent operations as the client's grant", async () => {
    const client = await connect(FULL);

    const status = json(await client.callTool({ name: "auth_status", arguments: {} }));
    expect(status).toMatchObject({
      authenticated: true,
      token: { name: "Claude Code", prefix: "oauth", scopes: [...OAUTH_API_SCOPES] },
    });

    const created = await client.callTool({ name: "teams_create", arguments: { name: "Ops" } });
    expect(created.isError).toBeFalsy();
    const team = (json(created) as { team: { id: string; role: string } }).team;
    expect(team.role).toBe("owner");

    const listed = json(await client.callTool({ name: "teams_list", arguments: {} }));
    expect(listed.teams).toEqual([expect.objectContaining({ id: team.id, name: "Ops" })]);

    const group = await client.callTool({
      name: "oncall_create",
      arguments: {
        teamId: team.id,
        name: "Primary",
        rotation: {
          memberIds: ["user_a"],
          period: "weekly",
          handoffAt: "09:00",
          timezone: "UTC",
        },
      },
    });
    expect(group.isError, text(group)).toBeFalsy();
    const groupId = (json(group) as { group: { id: string } }).group.id;

    const paged = await client.callTool({
      name: "pages_create",
      arguments: { groupId, title: "API down", dedupKey: "api" },
    });
    expect(paged.isError, text(paged)).toBeFalsy();
    const page = (json(paged) as { page: { id: string; status: string } }).page;
    expect(page.status).toBe("triggered");
    const { and, eq, isNotNull } = await import("drizzle-orm");
    const [stored] = await db
      .select({ requesterTokenId: schema.oncallPage.requesterTokenId })
      .from(schema.oncallPage)
      .where(eq(schema.oncallPage.id, page.id));
    const [grant] = await db
      .select({ id: schema.apiToken.id })
      .from(schema.apiToken)
      .where(and(eq(schema.apiToken.userId, "user_a"), isNotNull(schema.apiToken.oauthClientId)));
    expect(stored?.requesterTokenId).toBe(grant?.id);

    const resolved = await client.callTool({
      name: "pages_resolve",
      arguments: { pageId: page.id, note: "Rolled back" },
    });
    expect((json(resolved) as { page: { status: string } }).page.status).toBe("resolved");

    // Validation errors come back as tool errors with the API message.
    const invalid = await client.callTool({ name: "teams_get", arguments: { teamId: "nope" } });
    expect(invalid.isError).toBe(true);
    expect(text(invalid)).toContain("SHark API error 404");

    // Credentials returned once are flagged as secrets.
    const service = await client.callTool({
      name: "services_create",
      arguments: { title: "Deploy bot" },
    });
    expect(text(service)).toMatch(/^SECRET:/);
    expect(json(service).webhookUrl).toMatch(/\/hooks\//);
    await client.close();
  });

  it("asks and times out without an answer, then cancels", async () => {
    const client = await connect(FULL);
    const progress: string[] = [];
    const asked = await client.callTool(
      {
        name: "ask",
        arguments: { title: "Deploy", prompt: "Ship it?", kind: "approval", timeoutSeconds: 1 },
      },
      undefined,
      { onprogress: (update) => progress.push(update.message ?? "") },
    );
    expect(asked.isError, text(asked)).toBeFalsy();
    // Progress notifications reach the client over the request's SSE stream.
    expect(progress[0]).toContain("Waiting for an answer");
    const result = json(asked) as {
      interaction: { id: string; status: string };
      timedOut: boolean;
    };
    expect(result).toMatchObject({ timedOut: true, interaction: { status: "pending" } });

    const fetched = json(
      await client.callTool({
        name: "interactions_get",
        arguments: { id: result.interaction.id },
      }),
    );
    expect(fetched.interaction).toMatchObject({ id: result.interaction.id });

    const canceled = json(
      await client.callTool({
        name: "interactions_cancel",
        arguments: { id: result.interaction.id },
      }),
    );
    expect(canceled.interaction).toMatchObject({ status: "canceled" });
    await client.close();
  });

  it("returns the answer as soon as the person responds", async () => {
    const client = await connect(FULL);
    const { eq } = await import("drizzle-orm");
    const answer = (async () => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const [row] = await db
          .select()
          .from(schema.interaction)
          .where(eq(schema.interaction.title, "Answer me"));
        if (row) {
          // Stands in for the phone's response route.
          await db
            .update(schema.interaction)
            .set({ status: "approved", respondedAt: new Date() })
            .where(eq(schema.interaction.id, row.id));
          return;
        }
      }
    })();
    const startedAt = Date.now();
    const asked = await client.callTool({
      name: "ask",
      arguments: { title: "Answer me", prompt: "Ship it?", kind: "approval", timeoutSeconds: 30 },
    });
    await answer;
    expect(json(asked)).toMatchObject({ timedOut: false, interaction: { status: "approved" } });
    expect(Date.now() - startedAt).toBeLessThan(5000);
    await client.close();
  });

  it("enforces the scopes the user granted", async () => {
    const client = await connect(NO_TEAMS);
    const denied = await client.callTool({ name: "teams_create", arguments: { name: "Nope" } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("SHark API error 403");
    expect(text(denied)).toContain("`teams:write`");
    // Reads with granted scopes still work.
    expect((await client.callTool({ name: "teams_list", arguments: {} })).isError).toBeFalsy();
    await client.close();
  });

  it("shows grants as oauth tokens and revokes them with their access", async () => {
    const client = await connect(FULL);
    const listed = json(await client.callTool({ name: "tokens_list", arguments: {} })) as {
      tokens: ApiTokenDto[];
    };
    expect(listed.tokens).toEqual([
      expect.objectContaining({
        kind: "oauth",
        name: "Claude Code",
        oauthClient: { clientId: "claude", name: "Claude Code" },
        revokedAt: null,
      }),
    ]);
    await client.close();

    // The dashboard's session token list keeps OAuth grants out.
    const sessionTokens = (await (await app.request("/api/api-tokens")).json()) as {
      tokens: ApiTokenDto[];
    };
    expect(sessionTokens.tokens).toEqual([]);

    const connected = (await (await app.request("/api/oauth/clients")).json()) as {
      clients: Array<Record<string, unknown>>;
    };
    expect(connected.clients).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ clientId: "claude", name: "Claude Code", offlineAccess: true }),
        expect.objectContaining({ clientId: "cursor", scopes: ["teams:read"], tokenId: null }),
      ]),
    );

    const forged = await app.request("/api/oauth/clients/claude", {
      method: "DELETE",
      headers: { origin: "https://evil.example" },
    });
    expect(forged.status).toBe(403);
    const revoked = await app.request("/api/oauth/clients/claude", { method: "DELETE" });
    expect(revoked.status).toBe(200);
    for (const token of [FULL, NO_TEAMS]) {
      const response = await app.request("/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(401);
    }
    expect(
      ((await (await app.request("/api/oauth/clients")).json()) as { clients: unknown[] }).clients,
    ).toEqual([
      // Cursor's grant is untouched.
      expect.objectContaining({ clientId: "cursor" }),
    ]);
    expect((await app.request("/api/oauth/clients/claude", { method: "DELETE" })).status).toBe(404);

    // Another account cannot see or revoke it.
    authState.userId = "user_b";
    expect((await app.request("/api/oauth/clients/cursor", { method: "DELETE" })).status).toBe(404);
  });

  it("lets an MCP client sign itself out", async () => {
    const client = await connect(OTHER_CLIENT);
    const result = await client.callTool({ name: "auth_revoke", arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${OTHER_CLIENT}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });
});

describe("Expo authorization proxy", () => {
  const apple = `/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
    "https://appleid.apple.com/auth/authorize?client_id=dev.shuv.shark.web",
  )}&oauthState=y`;
  const open = (headers: Record<string, string> = {}) => app.request(apple, { headers });

  it("passes a header-less and top-level Apple sign-in through", async () => {
    const passes: Record<string, string>[] = [
      {},
      {
        "sec-fetch-site": "none",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    ];
    for (const headers of passes) {
      const response = await open(headers);
      const body = await response
        .clone()
        .json()
        .catch(() => null);
      const guardError =
        body && typeof body === "object" && "error" in body
          ? (body as { error?: unknown }).error
          : null;
      expect(guardError).not.toBe("Invalid authorizationURL");
      expect(guardError).not.toBe("Forbidden");
    }
  });

  it("rejects targets other than Apple and a second authorizationURL", async () => {
    for (const target of [
      "https://evil.example/auth",
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
      "javascript:alert(1)",
    ]) {
      const response = await app.request(
        `/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(target)}`,
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid authorizationURL" });
    }
    const doubled = await app.request(
      `/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
        "https://appleid.apple.com/auth/authorize",
      )}&authorizationURL=${encodeURIComponent("https://evil.example/auth")}`,
    );
    expect(doubled.status).toBe(400);
    expect(await doubled.json()).toEqual({ error: "Invalid authorizationURL" });
  });

  it("rejects cross-site loads and anything that is not a top-level page load", async () => {
    const forbidden: Record<string, string>[] = [
      {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
      { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      { "sec-fetch-site": "none", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
      { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
      { "sec-fetch-mode": "cors" },
      { "sec-fetch-dest": "script" },
    ];
    for (const headers of forbidden) {
      const response = await open(headers);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Forbidden" });
    }
  });

  it("sends no-store and framing headers on API responses", async () => {
    const health = await app.request("/api/health");
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    expect(health.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(health.headers.get("strict-transport-security")).toBe(
      "max-age=15552000; includeSubDomains",
    );
  });
});
