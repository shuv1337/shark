import type * as Notifications from "expo-notifications";
import { describe, expect, it, vi } from "vitest";
import { QueueFullError } from "./api-error";
import {
  clearPendingNotificationTaps,
  createNotificationResponseHandler,
  createNotificationTapGate,
  handleQueueFullActionError,
  isNotificationTapGateReady,
  QUEUE_FULL_NOTIFICATION_BODY,
  registerNotificationTapGateReset,
  shouldOpenNotificationDestination,
} from "./notification-response-handler";

function response(
  actionIdentifier = "expo.modules.notifications.actions.DEFAULT",
  identifier = "synthetic-notification",
) {
  return {
    actionIdentifier,
    notification: { date: 1_000, request: { identifier } },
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

  it("dedupes navigating actions by notification id + date + actionIdentifier", async () => {
    const handle = vi.fn(async () => {});
    const dispatch = createNotificationResponseHandler(handle);

    await dispatch(response("HARK_ESCALATE"));
    await dispatch(response("HARK_ESCALATE"));
    expect(handle).toHaveBeenCalledTimes(1);

    // A different navigating action on the same notification is not coalesced with HARK_ESCALATE.
    await dispatch(response("expo.modules.notifications.actions.DEFAULT"));
    expect(handle).toHaveBeenCalledTimes(2);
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
    for (const action of ["HARK_REPLY", "HARK_APPROVE", "HARK_DENY"]) {
      await dispatch(response(action));
      await dispatch(response(action));
    }
    expect(handle).toHaveBeenCalledTimes(6);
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

  it("dedupes HARK_ESCALATE in both live-first and launch-first delivery orders", async () => {
    // Live-first, then launch replay while unready.
    const clearLiveFirst = vi.fn(async () => {});
    const handleLiveFirst = vi.fn(async () => {});
    const liveFirstGate = createNotificationTapGate({
      handle: handleLiveFirst,
      clearLastNotificationResponse: clearLiveFirst,
    });
    liveFirstGate.receiveLive(response("HARK_ESCALATE"));
    liveFirstGate.receiveLaunch(response("HARK_ESCALATE"));
    await Promise.resolve();
    expect(handleLiveFirst).not.toHaveBeenCalled();
    liveFirstGate.setReady(true);
    await vi.waitFor(() => expect(clearLiveFirst).toHaveBeenCalledTimes(1));
    expect(handleLiveFirst).toHaveBeenCalledTimes(1);

    // Launch-first, then duplicate live delivery after ready.
    const clearLaunchFirst = vi.fn(async () => {});
    const handleLaunchFirst = vi.fn(async () => {});
    const launchFirstGate = createNotificationTapGate({
      handle: handleLaunchFirst,
      clearLastNotificationResponse: clearLaunchFirst,
    });
    launchFirstGate.receiveLaunch(response("HARK_ESCALATE"));
    await Promise.resolve();
    expect(handleLaunchFirst).not.toHaveBeenCalled();
    launchFirstGate.setReady(true);
    await vi.waitFor(() => expect(clearLaunchFirst).toHaveBeenCalledTimes(1));
    launchFirstGate.receiveLive(response("HARK_ESCALATE"));
    await Promise.resolve();
    expect(handleLaunchFirst).toHaveBeenCalledTimes(1);
  });

  it("executes non-navigating inline actions immediately without waiting for UI readiness", async () => {
    const handle = vi.fn(async () => {});
    const gate = createNotificationTapGate({ handle });
    gate.receiveLive(response("HARK_REPLY"));
    gate.receiveLive(response("HARK_APPROVE"));
    gate.receiveLive(response("HARK_DENY"));
    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(3));
  });

  it("drops signed-out notification taps without navigating (while still allowing team invites)", () => {
    expect(shouldOpenNotificationDestination("/inbox-detail?id=ibox%3Aevent%3A1", false)).toBe(
      false,
    );
    expect(shouldOpenNotificationDestination("/pages/page_1?intent=escalate", false)).toBe(false);
    expect(shouldOpenNotificationDestination("/web/app_1", false)).toBe(false);
    expect(shouldOpenNotificationDestination("/join/abc123", false)).toBe(true);
    expect(shouldOpenNotificationDestination("/inbox-detail?id=ibox%3Aevent%3A1", true)).toBe(true);
  });

  it("posts a local notification on QueueFullError for background inline reply and alerts in foreground for page ack", async () => {
    const alert = vi.fn();
    const scheduleLocalNotification = vi.fn(async () => "notif_1");
    let foreground = false;

    const gate = createNotificationTapGate({
      handle: async () => {
        throw new QueueFullError();
      },
      onError: async (error) => {
        await handleQueueFullActionError(error, {
          isForeground: () => foreground,
          alert,
          scheduleLocalNotification,
        });
      },
    });

    // Lock-screen inline Reply handled in background -> schedules local notification, no alert.
    gate.receiveLive(response("HARK_REPLY", "reply-bg"));
    await vi.waitFor(() => expect(scheduleLocalNotification).toHaveBeenCalledTimes(1));
    expect(scheduleLocalNotification).toHaveBeenCalledWith({
      title: "Not Sent",
      body: QUEUE_FULL_NOTIFICATION_BODY,
    });
    expect(alert).not.toHaveBeenCalled();

    // Background page ack hitting QueueFullError -> also schedules local notification.
    gate.receiveLive(response("HARK_ACKNOWLEDGE", "ack-bg"));
    await vi.waitFor(() => expect(scheduleLocalNotification).toHaveBeenCalledTimes(2));

    // Foreground action (Approve/Deny/Yes/No or page ack while active) -> shows app-level alert.
    foreground = true;
    gate.receiveLive(response("HARK_ACKNOWLEDGE", "ack-fg"));
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    expect(alert.mock.calls[0]?.[0]).toBe("Not Sent");
    expect(scheduleLocalNotification).toHaveBeenCalledTimes(2);
  });

  it("drops queued taps and pending HARK_ESCALATE actions on clearPending / sign-out (issue #180)", async () => {
    const handle = vi.fn(async () => {});
    const clearLast = vi.fn(async () => {});
    const gate = createNotificationTapGate({
      handle,
      clearLastNotificationResponse: clearLast,
    });
    const unregister = registerNotificationTapGateReset(() => gate.clearPending());

    // Queue both a regular tap and a HARK_ESCALATE action while unready.
    gate.receiveLaunch(response("expo.modules.notifications.actions.DEFAULT", "tap-user-a"));
    gate.receiveLive(response("HARK_ESCALATE", "escalate-user-a"));
    expect(handle).not.toHaveBeenCalled();

    // Sign-out / account deletion clears pending tap/escalation state.
    clearPendingNotificationTaps();
    expect(clearLast).toHaveBeenCalledTimes(1);

    // Later when User B becomes ready, User A's queued taps must NOT fire.
    gate.setReady(true);
    await Promise.resolve();
    expect(handle).not.toHaveBeenCalled();

    unregister();
  });

  it("invalidates a tap accepted before sign-out whose deferred afterSheets navigation resolves after sign-out", async () => {
    let generation = 1;
    let releaseSheet!: () => void;
    const sheetClosed = new Promise<void>((resolve) => {
      releaseSheet = resolve;
    });
    const onClear = vi.fn();
    const navigated: string[] = [];

    const gate = createNotificationTapGate({
      getGeneration: () => generation,
      onClear,
      handle: async (_resp, context) => {
        // Mirrors goTo(..., { shouldProceed: context.isCurrent }) waiting for sheet close.
        void sheetClosed.then(() => {
          if (!context.isCurrent()) return;
          navigated.push("/web/app_user_a");
        });
      },
    });
    gate.setReady(true);

    // Tap accepted under User A (generation 1) while a sheet is closing.
    gate.receiveLive(response("expo.modules.notifications.actions.DEFAULT", "tap-before-signout"));
    await Promise.resolve();

    // Sign-out happens before sheet finishes closing.
    generation = 2;
    gate.clearPending();
    expect(onClear).toHaveBeenCalledTimes(1);

    // Sheet finally closes -> deferred navigation sees !context.isCurrent() and drops it.
    releaseSheet();
    await Promise.resolve();
    await Promise.resolve();
    expect(navigated).toEqual([]);
  });

  it("holds taps during Apple exchange and delivers them on confirmed sign-in, or drops them by policy after rollback", async () => {
    // Success path: tap arrives while Apple exchange is in progress (effectiveSession is still null).
    let signedIn = false;
    const openedOnSuccess: string[] = [];
    const successGate = createNotificationTapGate({
      handle: async () => {
        if (shouldOpenNotificationDestination("/inbox-detail?id=ibox%3Aevent%3A42", signedIn)) {
          openedOnSuccess.push("/inbox-detail?id=ibox%3Aevent%3A42");
        }
      },
    });

    const readyDuringExchange = isNotificationTapGateReady({
      navigatorReady: true,
      cleanupPending: false,
      sessionPending: false,
      exchangePending: true,
      hasEffectiveSession: false,
      isSimulatorPreview: false,
      inAppReady: false,
    });
    expect(readyDuringExchange).toBe(false);
    successGate.setReady(readyDuringExchange);

    successGate.receiveLive(response("expo.modules.notifications.actions.DEFAULT", "tap-exchange"));
    await Promise.resolve();
    expect(openedOnSuccess).toEqual([]);

    // Confirmed sign-in: exchange completes and tabs mount -> gate opens and drains held tap.
    signedIn = true;
    const readyAfterSignIn = isNotificationTapGateReady({
      navigatorReady: true,
      cleanupPending: false,
      sessionPending: false,
      exchangePending: false,
      hasEffectiveSession: true,
      isSimulatorPreview: false,
      inAppReady: true,
    });
    expect(readyAfterSignIn).toBe(true);
    successGate.setReady(readyAfterSignIn);
    await vi.waitFor(() => expect(openedOnSuccess).toEqual(["/inbox-detail?id=ibox%3Aevent%3A42"]));

    // Rollback path: tap arrives during exchange, then exchange fails and rolls back to signed-out.
    let signedInRollback = false;
    const openedAfterRollback: string[] = [];
    const rollbackHandled = vi.fn(async () => {
      if (shouldOpenNotificationDestination("/web/app_1", signedInRollback)) {
        openedAfterRollback.push("/web/app_1");
      }
    });
    const rollbackGate = createNotificationTapGate({ handle: rollbackHandled });

    rollbackGate.setReady(
      isNotificationTapGateReady({
        navigatorReady: true,
        cleanupPending: false,
        sessionPending: false,
        exchangePending: true,
        hasEffectiveSession: false,
        isSimulatorPreview: false,
        inAppReady: false,
      }),
    );
    rollbackGate.receiveLive(
      response("expo.modules.notifications.actions.DEFAULT", "tap-rollback"),
    );
    await Promise.resolve();
    expect(rollbackHandled).not.toHaveBeenCalled();

    // Rollback finishes: exchangePending becomes false while signed out -> ready becomes true,
    // tap drains through signed-out policy and is dropped without navigating.
    signedInRollback = false;
    const readyAfterRollback = isNotificationTapGateReady({
      navigatorReady: true,
      cleanupPending: false,
      sessionPending: false,
      exchangePending: false,
      hasEffectiveSession: false,
      isSimulatorPreview: false,
      inAppReady: false,
    });
    expect(readyAfterRollback).toBe(true);
    rollbackGate.setReady(readyAfterRollback);
    await vi.waitFor(() => expect(rollbackHandled).toHaveBeenCalledTimes(1));
    expect(openedAfterRollback).toEqual([]);

    // Also verify cleanupPending keeps gate unready.
    expect(
      isNotificationTapGateReady({
        navigatorReady: true,
        cleanupPending: true,
        sessionPending: false,
        exchangePending: false,
        hasEffectiveSession: false,
        isSimulatorPreview: false,
        inAppReady: false,
      }),
    ).toBe(false);
  });
});
