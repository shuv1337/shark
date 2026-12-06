import type * as Notifications from "expo-notifications";
import { describe, expect, it, vi } from "vitest";
import {
  createNotificationResponseHandler,
  createNotificationTapGate,
  sanitizePendingTapDestination,
} from "./notification-response-handler";

function response(actionIdentifier = "expo.modules.notifications.actions.DEFAULT") {
  return {
    actionIdentifier,
    notification: { date: 1_000, request: { identifier: "synthetic-notification" } },
  } as Notifications.NotificationResponse;
}

describe("notification response dispatch", () => {
  it("coalesces cold-launch and listener callbacks during and immediately after opening", async () => {
    let release = () => {};
    const handle = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const dispatch = createNotificationResponseHandler(handle);
    const first = dispatch(response());
    const second = dispatch(response());
    await Promise.resolve();
    expect(handle).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    await dispatch(response());
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("allows a later intentional tap on the same notification", async () => {
    let clock = 0;
    const handle = vi.fn(async () => {});
    const dispatch = createNotificationResponseHandler(handle, () => clock);
    await dispatch(response());
    clock = 6_000;
    await dispatch(response());
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("leaves inline responses to the durable reply queue", async () => {
    const handle = vi.fn(async () => {});
    const dispatch = createNotificationResponseHandler(handle);
    await dispatch(response("HARK_REPLY"));
    await dispatch(response("HARK_REPLY"));
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("does not suppress retry after failed local handling", async () => {
    const handle = vi
      .fn()
      .mockRejectedValueOnce(new Error("synthetic failure"))
      .mockResolvedValue(undefined);
    const dispatch = createNotificationResponseHandler(handle);
    await expect(dispatch(response())).rejects.toThrow("synthetic failure");
    await dispatch(response());
    expect(handle).toHaveBeenCalledTimes(2);
  });
});

describe("cold-launch notification tap gate", () => {
  it("buffers live-first cold tap until ready, updates path before drain, coalesces launch replay, and clears native last-response once after acceptance", async () => {
    const events: string[] = [];
    let currentPath = "/";
    const clearLast = vi.fn(async () => {
      events.push("clearLast");
    });
    const handle = vi.fn(async () => {
      events.push(`handle:${currentPath}`);
    });
    const gate = createNotificationTapGate({
      handle,
      clearLastNotificationResponse: clearLast,
    });

    // Live listener fires first while fonts/session/tabs are not ready and currentPath === "/".
    gate.receiveLive(response());
    // Cold-launch replay also delivers the same tap while still unready.
    gate.receiveLaunch(response());
    await Promise.resolve();
    expect(handle).not.toHaveBeenCalled();
    expect(clearLast).not.toHaveBeenCalled();

    // Tabs mount; setCurrentPath runs right before draining the queued tap.
    gate.setReady(true, () => {
      currentPath = "/inbox";
      events.push("setCurrentPath:/inbox");
    });
    await vi.waitFor(() => expect(clearLast).toHaveBeenCalledTimes(1));

    expect(handle).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["setCurrentPath:/inbox", "handle:/inbox", "clearLast"]);
  });

  it("coalesces launch-first tap followed by a duplicate live delivery into one navigation", async () => {
    const clearLast = vi.fn(async () => {});
    const handle = vi.fn(async () => {});
    const gate = createNotificationTapGate({
      handle,
      clearLastNotificationResponse: clearLast,
    });

    gate.receiveLaunch(response());
    await Promise.resolve();
    expect(handle).not.toHaveBeenCalled();
    expect(clearLast).not.toHaveBeenCalled();

    gate.setReady(true);
    await vi.waitFor(() => expect(clearLast).toHaveBeenCalledTimes(1));

    // Duplicate live delivery arrives immediately after launch acceptance.
    gate.receiveLive(response());
    await Promise.resolve();

    expect(handle).toHaveBeenCalledTimes(1);
    expect(clearLast).toHaveBeenCalledTimes(1);
  });

  it("executes non-navigating inline actions immediately without waiting for UI readiness", async () => {
    const handle = vi.fn(async () => {});
    const gate = createNotificationTapGate({ handle });
    gate.receiveLive(response("HARK_REPLY"));
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
  });
});

describe("signed-out cold tap destination sanitization", () => {
  it("accepts safe in-app destinations and rejects unsafe or external paths", () => {
    expect(sanitizePendingTapDestination("/inbox-detail?id=ibox%3Aevent%3A1")).toBe(
      "/inbox-detail?id=ibox%3Aevent%3A1",
    );
    expect(sanitizePendingTapDestination("/web/app_1?url=https%3A%2F%2Fapp.test")).toBe(
      "/web/app_1?url=https%3A%2F%2Fapp.test",
    );
    expect(sanitizePendingTapDestination("/pages/page_1?intent=escalate")).toBe(
      "/pages/page_1?intent=escalate",
    );
    expect(sanitizePendingTapDestination("/oncall?team=team_1")).toBe("/oncall?team=team_1");

    expect(sanitizePendingTapDestination("https://evil.test/phish")).toBeNull();
    expect(sanitizePendingTapDestination("//evil.test/phish")).toBeNull();
    expect(sanitizePendingTapDestination("/web/../settings")).toBeNull();
    expect(sanitizePendingTapDestination("/settings")).toBeNull();
    expect(sanitizePendingTapDestination("/home")).toBeNull();
    expect(sanitizePendingTapDestination("/")).toBeNull();
    expect(sanitizePendingTapDestination(null)).toBeNull();
  });
});
