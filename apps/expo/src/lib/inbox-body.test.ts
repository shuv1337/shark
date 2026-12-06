import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn(async () => undefined) },
  Alert: { alert: vi.fn() },
}));
vi.mock("./navigation", () => ({
  goTo: vi.fn(),
}));

import {
  compositeIdForPushEvent,
  internalDestinationForUrl,
  isHttpUrl,
  isSelfUrl,
  linkDestinationLabel,
  linkifyBody,
  openBodyLink,
  openExternalLink,
  openTopLevelDestination,
} from "./inbox-body";

describe("linkifyBody", () => {
  it("returns plain text untouched", () => {
    expect(linkifyBody("No links here.")).toEqual([{ text: "No links here." }]);
  });

  it("splits http(s) links out of surrounding text", () => {
    const segments = linkifyBody("Release notes: https://example.com/releases/2 and more.");
    expect(segments).toEqual([
      { text: "Release notes: " },
      { text: "https://example.com/releases/2", url: "https://example.com/releases/2" },
      { text: " and more." },
    ]);
  });

  it("drops trailing sentence punctuation from links", () => {
    const segments = linkifyBody("See https://example.com/a. Then stop.");
    expect(segments[1]).toEqual({ text: "https://example.com/a", url: "https://example.com/a" });
  });

  it("leaves app schemes and dangerous destinations as plain text", () => {
    const custom = linkifyBody("Open example-app://incidents/42 now");
    expect(custom).toEqual([{ text: "Open example-app://incidents/42 now" }]);

    for (const body of [
      "run javascript://alert(1) now",
      "read file:///etc/passwd now",
      "data URL data://text/html,x here",
      "blob blob://https://example.com/id",
    ]) {
      const segments = linkifyBody(body);
      expect(
        segments.every((segment) => segment.url === undefined),
        body,
      ).toBe(true);
    }
  });

  it("handles multiline bodies with several links", () => {
    const segments = linkifyBody("a https://one.example\nb https://two.example\nc");
    expect(segments.filter((segment) => segment.url)).toHaveLength(2);
    expect(segments.map((segment) => segment.text).join("")).toBe(
      "a https://one.example\nb https://two.example\nc",
    );
  });
});

describe("openExternalLink, openBodyLink, and openTopLevelDestination", () => {
  const sshuvPrefix = "https://app.example.test/conversation/v1/";
  const sshuvUrl = `${sshuvPrefix}synthetic_reference_1234567890`;

  it.each([
    ["openBodyLink", openBodyLink],
    ["openTopLevelDestination", openTopLevelDestination],
  ])("%s confirms http(s) links by default (cancel blocks, confirm opens)", async (_name, open) => {
    const openUrl = vi.fn(async () => undefined);
    const cancel = vi.fn(async () => false);
    expect(await open("https://example.com/x", { openUrl, confirm: cancel })).toBe(false);
    expect(cancel).toHaveBeenCalledWith("https://example.com/x", "example.com");
    expect(openUrl).not.toHaveBeenCalled();

    const approve = vi.fn(async () => true);
    expect(await open("https://example.com/x", { openUrl, confirm: approve })).toBe(true);
    expect(approve).toHaveBeenCalledWith("https://example.com/x", "example.com");
    expect(openUrl).toHaveBeenCalledWith("https://example.com/x");
  });

  it.each([
    ["openBodyLink", openBodyLink],
    ["openTopLevelDestination", openTopLevelDestination],
  ])(
    "%s exempts validated SSHuv destinations while prompting for near-match SSHuv URLs",
    async (_name, open) => {
      const openUrl = vi.fn(async () => undefined);
      const confirm = vi.fn(async () => false);
      expect(await open(sshuvUrl, { openUrl, confirm }, { sshuvLinkPrefix: sshuvPrefix })).toBe(
        true,
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(openUrl).toHaveBeenCalledWith(sshuvUrl);

      for (const nearMatch of [
        `${sshuvUrl}?extra=1`,
        `${sshuvUrl}#frag`,
        sshuvUrl.replace("/v1/", "/v2/"),
        sshuvUrl.replace("app.example.test", "evil.example.test"),
        `${sshuvPrefix}shortref`,
      ]) {
        confirm.mockClear();
        openUrl.mockClear();
        expect(
          await open(nearMatch, { openUrl, confirm }, { sshuvLinkPrefix: sshuvPrefix }),
          nearMatch,
        ).toBe(false);
        expect(confirm, nearMatch).toHaveBeenCalledTimes(1);
        expect(openUrl, nearMatch).not.toHaveBeenCalled();
      }
    },
  );

  it("allows explicit confirmHttp: false only when callers opt out for static app links", async () => {
    const openUrl = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => false);
    expect(
      await openExternalLink(
        "https://shark.shuv.dev/docs",
        { openUrl, confirm },
        { confirmHttp: false },
      ),
    ).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith("https://shark.shuv.dev/docs");
  });

  it("drops links back into SHark or the Expo dev launcher without asking", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const openUrl = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => true);
    for (const url of [
      "shark://web/app_12345678",
      "hark://join/abc",
      "dev.shuv.shark://x",
      "exp+shark://expo-development-client/?url=http://10.0.0.1:8081",
      "exp://10.0.0.1:8081",
      "exps://example.com",
      "https://expo-development-client/?url=x",
    ]) {
      expect(isSelfUrl(url), url).toBe(true);
      expect(await openExternalLink(url, { openUrl, confirm }), url).toBe(false);
    }
    expect(openUrl).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("rejects non-http(s) and dangerous schemes at tap time", async () => {
    const openUrl = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => true);
    for (const url of [
      "example-app://x",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,x",
      "blob:https://example.com/id",
      "about:blank",
      "not a url",
    ]) {
      expect(await openBodyLink(url, { openUrl, confirm }), url).toBe(false);
      expect(await openTopLevelDestination(url, { openUrl, confirm }), url).toBe(false);
    }
    expect(openUrl).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("dispatches recognized internal shark:// and hark:// join/oncall links via openTopLevelDestination while blocking arbitrary self-links", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const openUrl = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => true);
    const openInternal = vi.fn();

    expect(internalDestinationForUrl("shark://join/TEAM2026")).toEqual({
      pathname: "/join/[code]",
      params: { code: "TEAM2026" },
    });
    expect(internalDestinationForUrl("hark://oncall?team=team_ops")).toEqual({
      pathname: "/oncall",
      params: { team: "team_ops" },
    });
    expect(internalDestinationForUrl("https://evil.example/join/TEAM2026")).toBeNull();

    expect(
      await openTopLevelDestination("shark://join/TEAM2026", { openUrl, confirm, openInternal }),
    ).toBe(true);
    expect(
      await openTopLevelDestination("hark://join/LEGACY99", { openUrl, confirm, openInternal }),
    ).toBe(true);
    expect(
      await openTopLevelDestination("shark://oncall?team=team_ops", {
        openUrl,
        confirm,
        openInternal,
      }),
    ).toBe(true);
    expect(await openTopLevelDestination("hark://oncall", { openUrl, confirm, openInternal })).toBe(
      true,
    );
    expect(openInternal.mock.calls.map(([dest]) => dest)).toEqual([
      { pathname: "/join/[code]", params: { code: "TEAM2026" } },
      { pathname: "/join/[code]", params: { code: "LEGACY99" } },
      { pathname: "/oncall", params: { team: "team_ops" } },
      { pathname: "/oncall", params: {} },
    ]);
    expect(openUrl).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();

    // Arbitrary self-links remain blocked.
    for (const blocked of [
      "shark://settings",
      "shark://web/app_12345678",
      "hark://inbox",
      "dev.shuv.shark://x",
      "exp://10.0.0.1:8081",
    ]) {
      expect(
        await openTopLevelDestination(blocked, { openUrl, confirm, openInternal }),
        blocked,
      ).toBe(false);
    }
    expect(openInternal).toHaveBeenCalledTimes(4);
    expect(openUrl).not.toHaveBeenCalled();

    // External HTTPS links (including /join/ paths on external hosts) still confirm with "Open Link?".
    expect(
      await openTopLevelDestination("https://evil.example/join/TEAM2026", {
        openUrl,
        confirm,
        openInternal,
      }),
    ).toBe(true);
    expect(confirm).toHaveBeenCalledWith("https://evil.example/join/TEAM2026", "evil.example");
    expect(openUrl).toHaveBeenCalledWith("https://evil.example/join/TEAM2026");
    warn.mockRestore();
  });

  it("linkifies and dispatches allowlisted shark:// and hark:// join/oncall body links while keeping other self-links plain/blocked", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const openUrl = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => true);
    const openInternal = vi.fn();

    const body =
      "Join shark://join/PREVIEW1, legacy hark://join/TEAM99, override shark://oncall?team=ops, ignore shark://settings and hark://web/app_1, docs https://example.com/runbook.";
    const segments = linkifyBody(body);
    const emittedUrls = segments.filter((segment) => segment.url).map((segment) => segment.url);

    expect(emittedUrls).toEqual([
      "shark://join/PREVIEW1",
      "hark://join/TEAM99",
      "shark://oncall?team=ops",
      "https://example.com/runbook",
    ]);

    // Dispatch every emitted link through `openBodyLink`: internal links route in-app,
    // external links prompt with "Open Link?".
    for (const url of emittedUrls) {
      if (!url) continue;
      expect(await openBodyLink(url, { openUrl, confirm, openInternal }), url).toBe(true);
    }
    expect(openInternal.mock.calls.map(([dest]) => dest)).toEqual([
      { pathname: "/join/[code]", params: { code: "PREVIEW1" } },
      { pathname: "/join/[code]", params: { code: "TEAM99" } },
      { pathname: "/oncall", params: { team: "ops" } },
    ]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith("https://example.com/runbook", "example.com");
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith("https://example.com/runbook");

    // Arbitrary self-links remain blocked even if passed directly to `openBodyLink`.
    expect(await openBodyLink("shark://settings", { openUrl, confirm, openInternal })).toBe(false);
    expect(await openBodyLink("hark://web/app_1", { openUrl, confirm, openInternal })).toBe(false);
    expect(openInternal).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});

describe("linkDestinationLabel", () => {
  it("uses the host for web links and scheme plus host otherwise", () => {
    expect(linkDestinationLabel("https://ci.example.com:8443/builds/1")).toBe(
      "ci.example.com:8443",
    );
    expect(linkDestinationLabel("example-app://incidents/42")).toBe("example-app://incidents");
    expect(linkDestinationLabel("mailto:me@example.com")).toBe("mailto:");
    expect(linkDestinationLabel("nope")).toBeNull();
  });
});

describe("isHttpUrl", () => {
  it("accepts only http and https", () => {
    expect(isHttpUrl("https://example.com")).toBe(true);
    expect(isHttpUrl("http://example.com")).toBe(true);
    expect(isHttpUrl("example-app://x")).toBe(false);
    expect(isHttpUrl("nope")).toBe(false);
  });
});

describe("compositeIdForPushEvent", () => {
  it("maps agent notification IDs and webhook event IDs to their origins", () => {
    expect(compositeIdForPushEvent("anot_abc123")).toBe("notification:anot_abc123");
    expect(compositeIdForPushEvent("evt_abc123")).toBe("event:evt_abc123");
    expect(compositeIdForPushEvent("hark-welcome-1")).toBe("event:hark-welcome-1");
  });
});
