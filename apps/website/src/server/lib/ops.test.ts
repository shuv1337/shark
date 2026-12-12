import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = ":memory:";

const { clip, ERROR_ALERT_INTERVAL_MS, notifyOps, opsSink, reportServerError, resetOpsThrottle } =
  await import("./ops");
const { utf8ByteLength, webhookRequestSchema } = await import("@hark/contracts");
const { redactedRequestPath } = await import("./access-log");

const OPS_URL = "https://ops.example.test/hooks/whk_synthetic_ops_token";
const realPost = opsSink.post;
const START = Date.parse("2026-12-01T12:00:00.000Z");

type Post = typeof opsSink.post;

function stubPost(impl?: Post) {
  const post = vi.fn<Post>(impl ?? (async () => ({ ok: true })));
  opsSink.post = post;
  return post;
}

function sentBodies(post: ReturnType<typeof stubPost>) {
  return post.mock.calls.map(([, options]) => JSON.parse(options.body) as Record<string, string>);
}

/** Lets the fire-and-forget alert run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  resetOpsThrottle();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  opsSink.url = undefined;
  opsSink.post = realPost;
});

describe("ops alerts", () => {
  it("is off in tests by default and sends nothing without a URL", async () => {
    expect(opsSink.url).toBeUndefined();
    const post = stubPost();
    expect(await notifyOps({ title: "t", body: "b" })).toBe(false);
    reportServerError("GET /api/x 500", new Error("boom"));
    await settle();
    expect(post).not.toHaveBeenCalled();
  });

  it("posts through the outbound helper with a bounded timeout and fitted fields", async () => {
    opsSink.url = OPS_URL;
    const post = stubPost();
    expect(
      await notifyOps({ title: "x".repeat(200), body: "é".repeat(9000), summary: "s".repeat(900) }),
    ).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, options] = post.mock.calls[0] ?? [];
    expect(url).toBe(OPS_URL);
    expect(options?.timeoutMs).toBe(5000);
    expect(options?.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(options?.body ?? "{}") as Record<string, string>;
    expect(body.project).toBe("SHark ops");
    expect(body.title).toHaveLength(80);
    expect(body.summary).toHaveLength(500);
    expect(body.body?.length).toBeLessThanOrEqual(8000);
    expect(Buffer.byteLength(body.body ?? "", "utf8")).toBeLessThanOrEqual(16_384);
  });

  it("clips to whole code points within both the UTF-16 and UTF-8 limits", () => {
    expect(clip("ab😀cd", 3)).toBe("ab");
    expect(clip("ab😀cd", 4)).toBe("ab😀");
    expect(clip("😀😀😀", 10, 9)).toBe("😀😀");
    expect(clip("é".repeat(10), 100, 5)).toBe("éé");
    for (const sample of [clip("😀".repeat(5000), 8000, 16_384), clip("x😀".repeat(5000), 79)]) {
      expect(sample).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(() => encodeURIComponent(sample)).not.toThrow();
    }
  });

  it("sends payloads the webhook schema accepts, even for emoji-heavy text", async () => {
    opsSink.url = OPS_URL;
    const post = stubPost();
    const cases = [
      { title: "😀".repeat(100), body: "😀".repeat(9000), summary: "😀".repeat(600) },
      { title: `${"x".repeat(79)}😀`, body: `${"a".repeat(7999)}😀tail`, summary: "s" },
      { title: "t", body: "🧪é".repeat(6000) },
    ];
    for (const message of cases) await notifyOps(message);
    expect(post).toHaveBeenCalledTimes(cases.length);
    for (const body of sentBodies(post)) {
      const parsed = webhookRequestSchema.safeParse(body);
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
      expect(body.title?.length).toBeLessThanOrEqual(80);
      expect(body.body?.length).toBeLessThanOrEqual(8000);
      expect(utf8ByteLength(body.body ?? "")).toBeLessThanOrEqual(16_384);
      for (const value of [body.title, body.body, body.summary]) {
        if (value) expect(() => encodeURIComponent(value)).not.toThrow();
      }
    }
  });

  it("alerts on the first error, holds later ones for ten minutes, then reports the count", async () => {
    opsSink.url = OPS_URL;
    const post = stubPost();

    reportServerError("GET /api/a 500", new Error("first"));
    await settle();
    expect(post).toHaveBeenCalledTimes(1);

    vi.setSystemTime(START + 60_000);
    reportServerError("GET /api/b 500", new Error("second"));
    vi.setSystemTime(START + ERROR_ALERT_INTERVAL_MS - 1);
    reportServerError("GET /api/c 500", new Error("third"));
    await settle();
    expect(post).toHaveBeenCalledTimes(1);

    vi.setSystemTime(START + ERROR_ALERT_INTERVAL_MS);
    reportServerError("GET /api/d 500", new Error("fourth"));
    await settle();
    expect(post).toHaveBeenCalledTimes(2);
    const [first, next] = sentBodies(post);
    expect(first?.title).toBe("SHark server error");
    expect(first?.body).not.toContain("more since the last alert");
    expect(next?.body).toContain("GET /api/d 500");
    expect(next?.body).toContain("Plus 2 more since the last alert.");

    vi.setSystemTime(START + 2 * ERROR_ALERT_INTERVAL_MS);
    reportServerError("GET /api/e 500", new Error("fifth"));
    await settle();
    expect(sentBodies(post)[2]?.body).not.toContain("more since the last alert");
  });

  it("sends a redacted location and only a fixed error class", async () => {
    opsSink.url = OPS_URL;
    const post = stubPost();
    const secret = `hark_${"s".repeat(43)}`;
    const where = `POST ${redactedRequestPath("/hooks/whk_secretvalue123/events")} 500`;
    reportServerError(where, new TypeError(`query failed with params ${secret}`));
    await settle();
    const [alert] = sentBodies(post);
    const serialized = JSON.stringify(alert);
    expect(alert?.body).toContain("POST /hooks/:token/events 500");
    expect(alert?.body).toContain("TypeError");
    expect(serialized).not.toContain("whk_secretvalue123");
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("query failed");
    expect(serialized).not.toContain("Details are in");
    expect(redactedRequestPath("/conversation/v1/opaque-reference-value")).toBe(
      "/conversation/v1/:reference",
    );
  });

  it("never throws when the webhook fails, and never logs the URL", async () => {
    opsSink.url = OPS_URL;
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });

    stubPost(async () => ({ ok: false, error: "HTTP 500" }));
    expect(await notifyOps({ title: "t", body: "b" })).toBe(false);

    stubPost(async () => {
      throw new Error(`connect failed for ${OPS_URL}`);
    });
    expect(await notifyOps({ title: "t", body: "b" })).toBe(false);
    expect(() => reportServerError("On-call worker", new Error("boom"))).not.toThrow();
    await settle();

    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).not.toContain("whk_synthetic_ops_token");
  });
});
