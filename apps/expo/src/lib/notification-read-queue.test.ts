import { describe, expect, it, vi } from "vitest";
import { createAppNotificationReadQueue } from "./notification-read-queue";

describe("app-level notification read/unread write queue", () => {
  it("serializes writes per (generation, id) so auto mark-read cannot flip back a subsequent explicit Mark as Unread", async () => {
    const generation = 1;
    const queue = createAppNotificationReadQueue(() => generation);

    const events: string[] = [];
    let currentReadAt: string | null = null;
    let resolveAutoRead!: (value: string | null) => void;

    queue.recordConfirmed("event:1", null);

    // 1. Opening auto mark-read starts (optimistically Read).
    currentReadAt = "2026-12-05T20:00:00.000Z";
    const autoReadTask = queue.enqueue("event:1", {
      write: () => {
        events.push("server:read:start");
        return new Promise<string | null>((resolve) => {
          resolveAutoRead = resolve;
        });
      },
      onLatestSuccess: (readAt) => {
        events.push("ui:read");
        currentReadAt = readAt;
      },
      onLatestError: (_error, confirmed) => {
        events.push("ui:read-rollback");
        currentReadAt = confirmed;
      },
    });

    // 2. User immediately taps "Mark as Unread" while auto mark-read is still in flight.
    currentReadAt = null;
    const explicitUnreadTask = queue.enqueue("event:1", {
      write: async () => {
        events.push("server:unread:start");
        return null;
      },
      onLatestSuccess: (readAt) => {
        events.push("ui:unread");
        currentReadAt = readAt;
      },
    });

    // Mark as Unread waits until auto mark-read settles.
    await Promise.resolve();
    expect(events).toEqual(["server:read:start"]);

    resolveAutoRead("2026-12-05T20:00:01.000Z");
    await Promise.all([autoReadTask, explicitUnreadTask]);

    expect(events).toEqual(["server:read:start", "server:unread:start", "ui:unread"]);
    expect(currentReadAt).toBeNull();
    expect(queue.isBusy("event:1")).toBe(false);
    expect(queue.getConfirmed("event:1")).toBeUndefined();
  });

  it("still sends Mark as Unread after the screen unmounts before settle, suppressing only UI callbacks", async () => {
    const generation = 1;
    const queue = createAppNotificationReadQueue(() => generation);

    let mounted = true;
    let resolveAutoRead!: (value: string | null) => void;
    const serverCalls: string[] = [];
    const onUiSuccess = vi.fn();

    queue.recordConfirmed("event:back", null);

    const autoRead = queue.enqueue("event:back", {
      isMounted: () => mounted,
      write: () => {
        serverCalls.push("read");
        return new Promise<string | null>((resolve) => {
          resolveAutoRead = resolve;
        });
      },
      onLatestSuccess: onUiSuccess,
    });

    const explicitUnread = queue.enqueue("event:back", {
      isMounted: () => mounted,
      write: async () => {
        serverCalls.push("unread");
        return null;
      },
      onLatestSuccess: onUiSuccess,
    });

    // User presses Back immediately after tapping Mark as Unread (unmount before settle).
    mounted = false;

    resolveAutoRead("2026-12-05T20:00:01.000Z");
    await Promise.all([autoRead, explicitUnread]);

    // Server STILL received both writes in causal order, queue cleaned up at 0 pending, and UI callbacks stayed quiet.
    expect(serverCalls).toEqual(["read", "unread"]);
    expect(queue.isBusy("event:back")).toBe(false);
    expect(queue.getConfirmed("event:back")).toBeUndefined();
    expect(onUiSuccess).not.toHaveBeenCalled();
  });

  it("rolls back to the last CONFIRMED server value when both writes fail (never an earlier optimistic value)", async () => {
    const generation = 1;
    const queue = createAppNotificationReadQueue(() => generation);

    // Server originally confirmed Unread (`null`).
    queue.recordConfirmed("event:both-fail", null);

    let rejectAutoRead!: (error: Error) => void;
    let uiReadAt: string | null = "2026-12-05T20:00:00.000Z"; // Optimistic Read from op 1.
    const onFirstError = vi.fn();
    const onSecondError = vi.fn((_error: unknown, confirmed: string | null) => {
      uiReadAt = confirmed;
    });

    const op1 = queue.enqueue("event:both-fail", {
      write: () =>
        new Promise<string | null>((_resolve, reject) => {
          rejectAutoRead = reject;
        }),
      onLatestError: onFirstError,
    });

    // User taps Mark as Unread while op1 is in flight (optimistic `null`), then op1 fails AND op2 fails.
    uiReadAt = null;
    const op2 = queue.enqueue("event:both-fail", {
      write: async () => {
        throw new Error("offline");
      },
      onLatestError: onSecondError,
    });

    rejectAutoRead(new Error("timeout"));
    await Promise.all([op1, op2]);

    // First error was superseded; second error rolled back to CONFIRMED `null` (never op1's optimistic timestamp).
    expect(onFirstError).not.toHaveBeenCalled();
    expect(onSecondError).toHaveBeenCalledTimes(1);
    expect(onSecondError.mock.calls[0]?.[1]).toBeNull();
    expect(uiReadAt).toBeNull();
  });

  it("rolls back to op1's confirmed server timestamp when op1 succeeds and op2 fails", async () => {
    const generation = 1;
    const queue = createAppNotificationReadQueue(() => generation);
    const serverReadAt = "2026-12-05T20:05:00.000Z";

    queue.recordConfirmed("event:half-fail", null);
    let uiReadAt: string | null = null;

    const op1 = queue.enqueue("event:half-fail", {
      write: async () => serverReadAt,
    });
    const op2 = queue.enqueue("event:half-fail", {
      write: async () => {
        throw new Error("500");
      },
      onLatestError: (_error, confirmed) => {
        uiReadAt = confirmed;
      },
    });

    await Promise.all([op1, op2]);
    expect(uiReadAt).toBe(serverReadAt);
    expect(queue.isBusy("event:half-fail")).toBe(false);
    expect(queue.getConfirmed("event:half-fail")).toBeUndefined();
  });

  it("cleans up per-key sequence and confirmedReadAt entries when pending count reaches 0 and supports fresh writes afterward", async () => {
    const generation = 1;
    const queue = createAppNotificationReadQueue(() => generation);
    const serverReadAt = "2026-12-05T20:10:00.000Z";
    let resolveFirst!: (value: string | null) => void;

    const first = queue.enqueue("event:cleanup", {
      initialConfirmedReadAt: null,
      write: () =>
        new Promise<string | null>((resolve) => {
          resolveFirst = resolve;
        }),
    });

    // While in flight, entry is busy and confirmedReadAt is retained.
    expect(queue.isBusy("event:cleanup")).toBe(true);
    expect(queue.getConfirmed("event:cleanup")).toBeNull();

    resolveFirst(serverReadAt);
    await first;

    // Once pending count reaches 0, per-key tracking is cleaned up.
    expect(queue.isBusy("event:cleanup")).toBe(false);
    expect(queue.getConfirmed("event:cleanup")).toBeUndefined();

    // A subsequent write re-seeds initialConfirmedReadAt cleanly and rolls back to it on failure.
    const onLaterError = vi.fn();
    await queue.enqueue("event:cleanup", {
      initialConfirmedReadAt: serverReadAt,
      write: async () => {
        throw new Error("offline");
      },
      onLatestError: onLaterError,
    });
    expect(onLaterError).toHaveBeenCalledTimes(1);
    expect(onLaterError.mock.calls[0]?.[1]).toBe(serverReadAt);
    expect(queue.isBusy("event:cleanup")).toBe(false);
    expect(queue.getConfirmed("event:cleanup")).toBeUndefined();
  });

  it("drops queued writes and callbacks on reset() (user change / clearDevice)", async () => {
    const generation = 1;
    const queue = createAppNotificationReadQueue(() => generation);
    let resolveFirst!: (value: string | null) => void;
    const secondWrite = vi.fn(async () => null);
    const onSuccess = vi.fn();

    const first = queue.enqueue("event:reset", {
      write: () =>
        new Promise<string | null>((resolve) => {
          resolveFirst = resolve;
        }),
      onLatestSuccess: onSuccess,
    });
    const second = queue.enqueue("event:reset", {
      write: secondWrite,
      onLatestSuccess: onSuccess,
    });

    queue.reset();
    resolveFirst("2026-12-05T20:00:00.000Z");
    await Promise.all([first, second]);

    expect(secondWrite).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(queue.getConfirmed("event:reset")).toBeUndefined();
  });
});
