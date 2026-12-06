import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn(async () => undefined) },
  Alert: { alert: vi.fn() },
}));

import {
  compositeIdForPushEvent,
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

describe("openExternalLink", () => {
  const sshuvPrefix = "https://app.example.test/conversation/v1/";
  const sshuvUrl = `${sshuvPrefix}synthetic_reference_1234567890`;

  it("opens http(s) links directly when confirmHttp is unset", async () => {
    const openUrl = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => true);
    expect(await openExternalLink("https://example.com/x", { openUrl, confirm })).toBe(true);
    expect(openUrl).toHaveBeenCalledWith("https://example.com/x");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("confirms http(s) links when confirmHttp is enabled", async () => {
    const openUrl = vi.fn(async () => undefined);
    const deny = vi.fn(async () => false);
    expect(
      await openExternalLink(
        "https://example.com/x",
        { openUrl, confirm: deny },
        { confirmHttp: true },
      ),
    ).toBe(false);
    expect(deny).toHaveBeenCalledWith("https://example.com/x", "example.com");
    expect(openUrl).not.toHaveBeenCalled();

    const approve = vi.fn(async () => true);
    expect(
      await openExternalLink(
        "https://example.com/x",
        { openUrl, confirm: approve },
        { confirmHttp: true },
      ),
    ).toBe(true);
    expect(openUrl).toHaveBeenCalledWith("https://example.com/x");
  });

  it("exempts configured SSHuv destinations from Open Link confirmation", async () => {
    const openUrl = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => false);
    expect(
      await openExternalLink(
        sshuvUrl,
        { openUrl, confirm },
        { confirmHttp: true, sshuvLinkPrefix: sshuvPrefix },
      ),
    ).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith(sshuvUrl);

    // Non-SSHuv URLs on another host or invalid paths still confirm.
    expect(
      await openExternalLink(
        `${sshuvUrl}?extra=1`,
        { openUrl, confirm },
        { confirmHttp: true, sshuvLinkPrefix: sshuvPrefix },
      ),
    ).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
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
