import type { AppDto } from "@hark/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildBridgeScript,
  buildResolveScript,
  cacheApps,
  cachedApp,
  classifyWebExitUrl,
  classifyWebViewNavigation,
  clearCachedApps,
  evictCachedApp,
  fallbackTint,
  getCachedStripColor,
  hostOf,
  isAppOrigin,
  isDarkColor,
  isEdgeToEdgeApp,
  openWebExitLink,
  parseBridgeMessage,
  pickStripColor,
  resolveLaunchUrl,
  revokeWebApp,
  setAppCacheScope,
  setCachedStripColor,
  setEdgeToEdgeApp,
  teamSectionScrollTarget,
  webAppFromNotificationData,
  webViewSource,
} from "./web-apps";

const app = { url: "https://shark.example/board", origin: "https://shark.example" };

describe("web app helpers", () => {
  it("resolves deep links only on the app origin", () => {
    expect(resolveLaunchUrl(app, "https://shark.example/board/ask/1")).toBe(
      "https://shark.example/board/ask/1",
    );
    expect(resolveLaunchUrl(app, "https://evil.example/board")).toBe(app.url);
    expect(resolveLaunchUrl(app)).toBe(app.url);
    expect(isAppOrigin("https://shark.example:443/x", app.origin)).toBe(true);
    expect(isAppOrigin("http://shark.example/x", app.origin)).toBe(false);
  });

  it("extracts the app to open from push data", () => {
    expect(
      webAppFromNotificationData({ appId: "app_abcdefgh", url: "https://shark.example/board" }),
    ).toEqual({ appId: "app_abcdefgh", url: "https://shark.example/board" });
    expect(webAppFromNotificationData({ appId: "app_abcdefgh", url: "javascript:1" })).toEqual({
      appId: "app_abcdefgh",
    });
    expect(webAppFromNotificationData({ appId: "anot_x" })).toBeNull();
    expect(webAppFromNotificationData({ eventId: "evt_1" })).toBeNull();
    expect(webAppFromNotificationData(null)).toBeNull();
  });

  it("parses only versioned bridge messages", () => {
    expect(parseBridgeMessage(JSON.stringify({ hark: 1, type: "getToken", id: "7" }))).toEqual({
      type: "getToken",
      id: "7",
    });
    expect(parseBridgeMessage(JSON.stringify({ hark: 1, type: "close" }))).toEqual({
      type: "close",
    });
    expect(
      parseBridgeMessage(JSON.stringify({ hark: 1, type: "theme", color: "#fff", background: 1 })),
    ).toEqual({ type: "theme", color: "#fff", background: null });
    expect(parseBridgeMessage(JSON.stringify({ type: "getToken", id: "7" }))).toBeNull();
    expect(parseBridgeMessage("not json")).toBeNull();
    expect(
      parseBridgeMessage(JSON.stringify({ hark: 1, type: "getToken", id: "x".repeat(40) })),
    ).toBeNull();
  });

  it("never embeds a token in the bridge and guards the resolver by origin", () => {
    const script = buildBridgeScript(app.origin);
    expect(script).toContain(JSON.stringify(app.origin));
    expect(script).toContain("getToken");
    expect(script).not.toContain("hark_");
    const resolve = buildResolveScript(app.origin, "3", { token: "pass.jwt" });
    expect(resolve).toContain('"3"');
    expect(resolve).toContain('"pass.jwt"');
    expect(resolve).toContain(`window.location.origin !== ${JSON.stringify(app.origin)}`);
    const failed = buildResolveScript(app.origin, "4", { error: "consent_required" });
    expect(failed).toContain('"consent_required"');
    expect(failed).toContain("null");
  });

  it("reports the theme-color whose media matches, and again on an appearance change", () => {
    const run = (metas: { content: string; media?: string }[], background = "rgb(1, 2, 3)") => {
      let dark = false;
      const sent: { type: string; color: string | null; background: string | null }[] = [];
      const schemeListeners: (() => void)[] = [];
      const windowListeners: Record<string, () => void> = {};
      const window = {
        location: { origin: app.origin },
        ReactNativeWebView: { postMessage: (data: string) => sent.push(JSON.parse(data)) },
        getComputedStyle: () => ({ backgroundColor: background }),
        matchMedia: (query: string) => ({
          matches:
            query === "(prefers-color-scheme: dark)"
              ? dark
              : query === "(prefers-color-scheme: light)"
                ? !dark
                : false,
          addEventListener: (_: string, listener: () => void) => schemeListeners.push(listener),
        }),
        addEventListener: (type: string, listener: () => void) => {
          windowListeners[type] = listener;
        },
      };
      const document = {
        readyState: "complete",
        body: {},
        addEventListener: () => {},
        querySelectorAll: () =>
          metas.map((meta) => ({
            getAttribute: (name: string) =>
              name === "media" ? (meta.media ?? null) : name === "content" ? meta.content : null,
          })),
      };
      new Function("window", "document", buildBridgeScript(app.origin))(window, document);
      const colors = () => sent.filter((message) => message.type === "theme").map((m) => m.color);
      return {
        colors,
        sent,
        toggle: () => {
          dark = !dark;
          for (const listener of schemeListeners) listener();
        },
        load: () => windowListeners.load?.(),
      };
    };

    const siteMetas = [
      { content: "#FAFAF9", media: "(prefers-color-scheme: light)" },
      { content: "#0F1115", media: "(prefers-color-scheme: dark)" },
    ];
    const site = run(siteMetas);
    expect(site.colors()).toEqual(["#FAFAF9"]);
    site.toggle();
    expect(site.colors()).toEqual(["#FAFAF9", "#0F1115"]);

    expect(run([{ content: "#111111" }, ...siteMetas]).colors()).toEqual(["#111111"]);

    const unmatched = run([{ content: "#222222", media: "print" }]);
    unmatched.load();
    expect(unmatched.sent.filter((message) => message.type === "theme")).toEqual([
      { hark: 1, type: "theme", color: null, background: "rgb(1, 2, 3)" },
      { hark: 1, type: "theme", color: null, background: "rgb(1, 2, 3)" },
    ]);
  });

  it("accepts only simple colors for the status strip", () => {
    expect(pickStripColor("#0C1119", null)).toBe("#0C1119");
    expect(pickStripColor(null, "rgb(12, 17, 25)")).toBe("rgb(12, 17, 25)");
    expect(pickStripColor("rgba(0, 0, 0, 0)", "rgb(1, 2, 3)")).toBe("rgb(1, 2, 3)");
    expect(pickStripColor("url(javascript:1)", "transparent")).toBeNull();
    expect(isDarkColor("#0C1119")).toBe(true);
    expect(isDarkColor("#FAFAF9")).toBe(false);
    expect(isDarkColor("rgb(12, 17, 25)")).toBe(true);
  });

  it("tints letter tiles deterministically", () => {
    expect(fallbackTint("Sharkboard")).toEqual(fallbackTint("Sharkboard"));
    expect(fallbackTint("")).toBeDefined();
  });

  it("posts the pass to enter only for apps on SHark's own origin", () => {
    const shark = "https://shark.example";
    expect(webViewSource(`${shark}/board/ask/bask_1?x=1`, shark, shark, "p.a+ss")).toEqual({
      uri: `${shark}/apps/enter`,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Shark-Entry": "1" },
      body: "pass=p.a%2Bss&next=%2Fboard%2Fask%2Fbask_1%3Fx%3D1",
    });
    expect(webViewSource("https://other.example/", "https://other.example", shark, "pass")).toEqual(
      { uri: "https://other.example/" },
    );
    expect(webViewSource(`${shark}/board`, shark, shark, null)).toEqual({ uri: `${shark}/board` });
    expect(webViewSource(`${shark}/board`, shark, null, "pass")).toEqual({ uri: `${shark}/board` });
  });

  it("extracts host names safely and parses viewport bridge messages", () => {
    expect(hostOf("https://grafana.example.com:8443/dash")).toBe("grafana.example.com:8443");
    expect(hostOf("not a url")).toBe("not a url");
    expect(parseBridgeMessage(JSON.stringify({ hark: 1, type: "viewport", cover: true }))).toEqual({
      type: "viewport",
      cover: true,
    });
    expect(
      parseBridgeMessage(JSON.stringify({ hark: 1, type: "viewport", cover: "yes" })),
    ).toBeNull();
  });

  it("skips Apps team-section scroll unless the joined section starts below the header threshold (0450441)", () => {
    expect(teamSectionScrollTarget(100, 140)).toBeNull();
    expect(teamSectionScrollTarget(260, 140)).toBeNull();
    expect(teamSectionScrollTarget(261, 140)).toBe(121);
    expect(teamSectionScrollTarget(500, 140)).toBe(360);
  });
});

describe("per-user generation-scoped web-apps cache (issue #180)", () => {
  const makeApp = (id: string, name: string): AppDto =>
    ({
      id,
      name,
      url: `https://${id}.example.test`,
      origin: `https://${id}.example.test`,
      iconUrl: null,
      shareName: false,
      shareEmail: false,
      consentedAt: null,
      lastOpenedAt: null,
      createdBy: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      projectId: null,
      projectName: null,
      team: null,
      addedBy: null,
    }) as AppDto;

  afterEach(() => {
    setAppCacheScope(null, 0);
  });

  it("rejects cache writes when signed out or from a stale account generation", () => {
    setAppCacheScope(null, 1);
    expect(cacheApps([makeApp("app_signed_out", "Nope")], 1)).toBe(false);
    expect(cachedApp("app_signed_out")).toBeUndefined();

    // User A signs in at generation 2.
    setAppCacheScope("user_a", 2);
    expect(cacheApps([makeApp("app_a", "User A App")], 2)).toBe(true);
    expect(cachedApp("app_a")?.name).toBe("User A App");
    expect(cachedApp("app_a", 2)?.name).toBe("User A App");
    expect(cachedApp("app_a", 1)).toBeUndefined();

    // User A signs out -> generation 3, cache cleared.
    setAppCacheScope(null, 3);
    expect(cachedApp("app_a")).toBeUndefined();
    // Stale in-flight response from generation 2 cannot refill cache after sign-out.
    expect(cacheApps([makeApp("app_a_late", "Late A App")], 2)).toBe(false);
    expect(cachedApp("app_a_late")).toBeUndefined();

    // User B signs in at generation 4; User A's late response still rejected.
    setAppCacheScope("user_b", 4);
    expect(cacheApps([makeApp("app_a_very_late", "Very Late A")], 2)).toBe(false);
    expect(cachedApp("app_a_very_late")).toBeUndefined();
    expect(cacheApps([makeApp("app_b", "User B App")], 4)).toBe(true);
    expect(cachedApp("app_b")?.name).toBe("User B App");
  });

  it("clears web-view visual hints on sign-out/switch and separates light vs dark strip colors", () => {
    setAppCacheScope("user_a", 10);
    expect(setEdgeToEdgeApp("app_a", true, 10)).toBe(true);
    expect(isEdgeToEdgeApp("app_a")).toBe(true);
    expect(setCachedStripColor("app_a", "light", "#FAFAF9", 10)).toBe(true);
    expect(setCachedStripColor("app_a", "dark", "#0C1119", 10)).toBe(true);
    expect(getCachedStripColor("app_a", "light")).toBe("#FAFAF9");
    expect(getCachedStripColor("app_a", "dark")).toBe("#0C1119");

    // Stale generation write is rejected.
    expect(setCachedStripColor("app_a", "light", "#FFFFFF", 9)).toBe(false);
    expect(getCachedStripColor("app_a", "light")).toBe("#FAFAF9");

    // Sign-out clears everything.
    clearCachedApps();
    expect(isEdgeToEdgeApp("app_a")).toBe(false);
    expect(getCachedStripColor("app_a", "light")).toBeUndefined();
    expect(getCachedStripColor("app_a", "dark")).toBeUndefined();
  });

  it("evicts a single cached app and its visual hints only for the matching generation", () => {
    setAppCacheScope("user_a", 20);
    cacheApps([makeApp("app_1", "One"), makeApp("app_2", "Two")], 20);
    setEdgeToEdgeApp("app_1", true, 20);
    setCachedStripColor("app_1", "light", "#FFFFFF", 20);

    // Wrong generation does not evict.
    expect(evictCachedApp("app_1", 19)).toBe(false);
    expect(cachedApp("app_1")?.name).toBe("One");

    // Matching generation evicts only app_1 and its visual hints.
    expect(evictCachedApp("app_1", 20)).toBe(true);
    expect(cachedApp("app_1")).toBeUndefined();
    expect(isEdgeToEdgeApp("app_1")).toBe(false);
    expect(getCachedStripColor("app_1", "light")).toBeUndefined();
    expect(cachedApp("app_2")?.name).toBe("Two");
  });
});

describe("web-view in-view navigation classifier, exit link policy, and Stop Signing In", () => {
  it("allows in-view navigation ONLY for same-origin http(s) URLs and routes blob:/about:/data:/external through exit policy", async () => {
    const firstPartyOrigin = "https://shark.example.test";
    const localHttpOrigin = "http://localhost:3000";

    // Same-origin http(s) stays in-view (used by both onShouldStartLoad and onOpenWindow).
    expect(classifyWebViewNavigation("https://shark.example.test/board", firstPartyOrigin)).toBe(
      "allow-in-view",
    );
    expect(
      classifyWebViewNavigation("https://shark.example.test:443/board/ask/1", firstPartyOrigin),
    ).toBe("allow-in-view");
    expect(classifyWebViewNavigation("http://localhost:3000/app", localHttpOrigin)).toBe(
      "allow-in-view",
    );

    // Same-origin blob:, about:, data:, javascript:, file:, and scheme downgrades NEVER stay in-view.
    const blockedNonHttp = [
      "blob:https://shark.example.test/550e8400-e29b-41d4-a716-446655440000",
      "about:blank",
      "about:srcdoc",
      "data:text/html,<h1>x</h1>",
      "javascript:alert(1)",
      "file:///etc/passwd",
    ];
    for (const url of blockedNonHttp) {
      expect(classifyWebViewNavigation(url, firstPartyOrigin)).toBe("exit");
      expect(isAppOrigin(url, firstPartyOrigin)).toBe(false);
      // Routing through openWebExitLink blocks all of them without prompting or opening.
      const confirm = vi.fn(async () => true);
      const openUrl = vi.fn(async () => {});
      await expect(openWebExitLink(url, { confirm, openUrl })).resolves.toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      expect(openUrl).not.toHaveBeenCalled();
    }

    // Scheme mismatch and cross-origin https exit and confirm before opening in Safari.
    expect(classifyWebViewNavigation("http://shark.example.test/board", firstPartyOrigin)).toBe(
      "exit",
    );
    expect(classifyWebViewNavigation("https://external.example.test/docs", firstPartyOrigin)).toBe(
      "exit",
    );
    const confirmExternal = vi.fn(async () => true);
    const openExternal = vi.fn(async () => {});
    await expect(
      openWebExitLink("https://external.example.test/docs", {
        confirm: confirmExternal,
        openUrl: openExternal,
      }),
    ).resolves.toBe(true);
    expect(confirmExternal).toHaveBeenCalledWith({
      url: "https://external.example.test/docs",
      isHttp: true,
      label: "external.example.test",
    });
    expect(openExternal).toHaveBeenCalledWith("https://external.example.test/docs");
  });

  it("always confirms SSHuv links from web content (no SSHuv exemption)", async () => {
    const confirm = vi.fn(async () => false);
    const openUrl = vi.fn(async () => {});

    // Custom sshuv:// scheme asks and does not open if cancelled.
    await expect(
      openWebExitLink("sshuv://box.example.test/s1", { confirm, openUrl }),
    ).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledWith({
      url: "sshuv://box.example.test/s1",
      isHttp: false,
      label: "sshuv://box.example.test",
    });
    expect(openUrl).not.toHaveBeenCalled();

    // HTTPS SSHuv handoff URL also asks from web content.
    confirm.mockResolvedValueOnce(true);
    await expect(
      openWebExitLink("https://sshuv.example.test/connect/box", { confirm, openUrl }),
    ).resolves.toBe(true);
    expect(confirm).toHaveBeenLastCalledWith({
      url: "https://sshuv.example.test/connect/box",
      isHttp: true,
      label: "sshuv.example.test",
    });
    expect(openUrl).toHaveBeenCalledWith("https://sshuv.example.test/connect/box");
  });

  it("confirms mailto:, tel:, sms:, and external app schemes and opens them after confirmation", async () => {
    for (const [raw, expectedLabel] of [
      ["mailto:ops@example.com", "mailto:ops@example.com"],
      ["tel:+15550100", "tel:+15550100"],
      ["sms:+15550100", "sms:+15550100"],
    ] as const) {
      const confirm = vi.fn(async () => true);
      const openUrl = vi.fn(async () => {});
      await expect(openWebExitLink(raw, { confirm, openUrl })).resolves.toBe(true);
      expect(confirm).toHaveBeenCalledWith({
        url: raw,
        isHttp: false,
        label: expectedLabel,
      });
      expect(openUrl).toHaveBeenCalledWith(raw);
    }
  });

  it("blocks javascript:, data:, file:, blob:, and shark/hark self-links without confirming or opening", async () => {
    const blocked = [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "data:text/html,<h1>x</h1>",
      "file:///etc/passwd",
      "blob:https://example.com/123",
      "shark://settings",
      "hark://inbox",
      "dev.shuv.shark://apps",
      "exp+shark-shuv://expo-development-client/?url=http://127.0.0.1:8081",
      "https://expo-development-client/evil",
    ];
    for (const url of blocked) {
      expect(classifyWebExitUrl(url)).toBeNull();
      const confirm = vi.fn(async () => true);
      const openUrl = vi.fn(async () => {});
      await expect(openWebExitLink(url, { confirm, openUrl })).resolves.toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      expect(openUrl).not.toHaveBeenCalled();
    }
  });

  it("closes Stop Signing In only after revokeApp succeeds and surfaces retryable error on failure", async () => {
    setAppCacheScope("user_a", 1);
    const revokedApp = {
      id: "app_1",
      name: "Status",
      url: "https://status.example.test/",
      origin: "https://status.example.test",
      consentedAt: null,
    } as AppDto;

    // Failure: does NOT close, calls onError so user can retry.
    const onSuccessFail = vi.fn();
    const onErrorFail = vi.fn();
    const clearFail = vi.fn(async () => {});
    const refreshFail = vi.fn(async () => {});
    await expect(
      revokeWebApp({
        appId: "app_1",
        origin: "https://status.example.test",
        generation: 1,
        getGeneration: () => 1,
        isMounted: () => true,
        revokeApp: async () => {
          throw new Error("server unavailable");
        },
        clearWebsiteData: clearFail,
        refreshDirectory: refreshFail,
        onSuccess: onSuccessFail,
        onError: onErrorFail,
      }),
    ).resolves.toBe(false);
    expect(onSuccessFail).not.toHaveBeenCalled();
    expect(clearFail).not.toHaveBeenCalled();
    expect(onErrorFail).toHaveBeenCalledTimes(1);

    // Success: caches revoked app, clears website data, refreshes directory, then closes.
    const order: string[] = [];
    await expect(
      revokeWebApp({
        appId: "app_1",
        origin: "https://status.example.test",
        generation: 1,
        getGeneration: () => 1,
        isMounted: () => true,
        revokeApp: async () => {
          order.push("revokeApp");
          return { app: revokedApp };
        },
        clearWebsiteData: async () => {
          order.push("clearWebsiteData");
        },
        refreshDirectory: async () => {
          order.push("refreshDirectory");
        },
        onSuccess: () => {
          order.push("close");
        },
        onError: vi.fn(),
      }),
    ).resolves.toBe(true);
    expect(order).toEqual(["revokeApp", "clearWebsiteData", "refreshDirectory", "close"]);
    expect(cachedApp("app_1")?.consentedAt).toBeNull();
    setAppCacheScope(null, 0);
  });
});
