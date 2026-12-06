import { describe, expect, it, vi } from "vitest";
import { createNotificationReadCoordinator } from "./notification-read-queue";

describe("notification read/unread write coordinator", () => {
  it("serializes writes per id so auto mark-read cannot flip back a subsequent explicit Mark as Unread", async () => {
    const generation = 1;
    const coordinator = createNotificationReadCoordinator(() => generation);

    const events: string[] = [];
    let currentReadAt: string | null = null;
    let resolveAutoRead!: (value: { readAt: string }) => void;

    // 1. Opening auto mark-read starts (optimistically Read).
    currentReadAt = "2026-12-05T20:00:00.000Z";
    const autoReadTask = coordinator.enqueue("event:1", {
      write: () => {
        events.push("server:read:start");
        return new Promise<{ readAt: string }>((resolve) => {
          resolveAutoRead = resolve;
        });
      },
      onLatestSuccess: (marked) => {
        events.push("ui:read");
        currentReadAt = marked.readAt;
      },
      onLatestError: () => {
        events.push("ui:read-rollback");
        currentReadAt = null;
      },
    });

    // 2. User immediately taps "Mark as Unread" while auto mark-read is still in flight.
    currentReadAt = null;
    const explicitUnreadTask = coordinator.enqueue("event:1", {
      write: async () => {
        events.push("server:unread:start");
        return null;
      },
      onLatestSuccess: (readAt) => {
        events.push("ui:unread");
        currentReadAt = readAt;
      },
    });

    // Mark as Unread has NOT hit the server yet because auto mark-read is still in flight.
    await Promise.resolve();
    expect(events).toEqual(["server:read:start"]);

    // Auto mark-read finally resolves; its stale UI callback must NOT flip state back to Read.
    resolveAutoRead({ readAt: "2026-12-05T20:00:01.000Z" });
    await Promise.all([autoReadTask, explicitUnreadTask]);

    expect(events).toEqual(["server:read:start", "server:unread:start", "ui:unread"]);
    expect(currentReadAt).toBeNull();
  });

  it("ignores stale earlier failure when a newer intent supersedes it (reversed/stale error)", async () => {
    const generation = 1;
    const coordinator = createNotificationReadCoordinator(() => generation);

    let rejectFirst!: (error: Error) => void;
    const onFirstError = vi.fn();
    const onSecondSuccess = vi.fn();

    const first = coordinator.enqueue("event:2", {
      write: () =>
        new Promise<string>((_resolve, reject) => {
          rejectFirst = reject;
        }),
      onLatestError: onFirstError,
    });
    const second = coordinator.enqueue("event:2", {
      write: async () => null,
      onLatestSuccess: onSecondSuccess,
    });

    rejectFirst(new Error("timeout"));
    await Promise.all([first, second]);

    expect(onFirstError).not.toHaveBeenCalled();
    expect(onSecondSuccess).toHaveBeenCalledWith(null);
  });

  it("drops late callbacks when cache generation changes mid-write", async () => {
    let generation = 1;
    const coordinator = createNotificationReadCoordinator(() => generation);
    let resolveWrite!: (value: string) => void;
    const onSuccess = vi.fn();

    const task = coordinator.enqueue("event:3", {
      write: () =>
        new Promise<string>((resolve) => {
          resolveWrite = resolve;
        }),
      onLatestSuccess: onSuccess,
    });

    generation = 2;
    resolveWrite("2026-12-05T20:00:00.000Z");
    await task;

    expect(onSuccess).not.toHaveBeenCalled();
  });
});
