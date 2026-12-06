import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  presented: [] as Array<{ request: { identifier: string; content: { data: unknown } } }>,
  dismissed: [] as string[],
  failPresentationLookup: false,
  getPresentedHook: null as (() => Promise<void>) | null,
  dismissHook: null as ((identifier: string) => Promise<void>) | null,
  task: undefined as ((input: { data: unknown; error: unknown }) => Promise<number>) | undefined,
}));

vi.mock("expo-notifications", () => ({
  BackgroundNotificationTaskResult: { NewData: 0, NoData: 1, Failed: 2 },
  dismissNotificationAsync: async (identifier: string) => {
    if (state.dismissHook) await state.dismissHook(identifier);
    state.dismissed.push(identifier);
  },
  getPresentedNotificationsAsync: async () => {
    if (state.getPresentedHook) await state.getPresentedHook();
    if (state.failPresentationLookup) throw new Error("lookup failed");
    return state.presented;
  },
  registerTaskAsync: vi.fn(async () => null),
}));

vi.mock("expo-task-manager", () => ({
  defineTask: vi.fn(
    (_name: string, task: (input: { data: unknown; error: unknown }) => Promise<number>) => {
      state.task = task;
    },
  ),
}));

import * as Notifications from "expo-notifications";
import {
  claimedPageIdFromPayload,
  dismissNotificationsForEvent,
  dismissNotificationsForPage,
  NOTIFICATION_WITHDRAWAL_TASK,
  withdrawalEventId,
} from "./notification-withdrawals";
import { onPageClaimed } from "./teams";

beforeEach(() => {
  state.presented = [];
  state.dismissed = [];
  state.failPresentationLookup = false;
  state.getPresentedHook = null;
  state.dismissHook = null;
});

describe("notification withdrawals", () => {
  it("extracts only versioned commands from direct and Expo payloads", () => {
    expect(
      withdrawalEventId({
        v: 1,
        command: "notification.withdraw",
        eventId: "evt_1",
      }),
    ).toBe("evt_1");
    expect(
      withdrawalEventId({
        data: {
          dataString: JSON.stringify({
            v: 1,
            command: "notification.withdraw",
            eventId: "evt_2",
          }),
        },
      }),
    ).toBe("evt_2");
    expect(
      withdrawalEventId({
        body: JSON.stringify({
          v: 1,
          command: "notification.withdraw",
          eventId: "evt_3",
        }),
      }),
    ).toBe("evt_3");
    expect(
      withdrawalEventId({
        command: "notification.withdraw",
        eventId: "evt_unversioned",
      }),
    ).toBeNull();
    expect(
      withdrawalEventId({
        v: 1,
        command: "notification.keep",
        eventId: "evt_wrong_command",
      }),
    ).toBeNull();
  });

  it("dismisses every presented notification with the matching event ID", async () => {
    state.presented = [
      {
        request: {
          identifier: "notification-1",
          content: { data: { eventId: "evt_1", sourceName: "CI" } },
        },
      },
      {
        request: {
          identifier: "notification-2",
          content: { data: { body: JSON.stringify({ eventId: "evt_1" }) } },
        },
      },
      {
        request: {
          identifier: "notification-3",
          content: { data: { eventId: "evt_2", sourceName: "CI" } },
        },
      },
    ];

    await expect(dismissNotificationsForEvent("evt_1")).resolves.toBe(2);
    expect(state.dismissed).toEqual(["notification-1", "notification-2"]);
  });

  it("clears a claimed on-call page and tells open screens", async () => {
    const task = state.task;
    if (!task) throw new Error("Withdrawal task was not defined");
    const claimed: string[] = [];
    const stop = onPageClaimed((pageId) => claimed.push(pageId));
    state.presented = [
      {
        request: {
          identifier: "page-1",
          content: { data: { categoryId: "HARK_PAGE_V1", pageId: "page_1", v: 1 } },
        },
      },
      {
        request: {
          identifier: "page-2",
          content: { data: { categoryId: "HARK_PAGE_V1", pageId: "page_2", v: 1 } },
        },
      },
      {
        request: { identifier: "event-1", content: { data: { pageId: "page_1" } } },
      },
    ];
    const command = {
      data: {
        dataString: JSON.stringify({
          v: 1,
          command: "page.claimed",
          pageId: "page_1",
          claimedBy: "Maya",
        }),
      },
    };
    expect(claimedPageIdFromPayload(command)).toBe("page_1");
    await expect(task({ data: command, error: null })).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.NewData,
    );
    expect(state.dismissed).toEqual(["page-1"]);
    expect(claimed).toEqual(["page_1"]);
    stop();

    await expect(dismissNotificationsForPage("page_missing")).resolves.toBe(0);
  });

  it("registers a background task and reports its fetch result", async () => {
    expect(Notifications.registerTaskAsync).toHaveBeenCalledWith(NOTIFICATION_WITHDRAWAL_TASK);
    const task = state.task;
    if (!task) throw new Error("Withdrawal task was not defined");

    state.presented = [
      {
        request: {
          identifier: "notification-1",
          content: { data: { eventId: "evt_1" } },
        },
      },
    ];
    const command = {
      data: {
        dataString: JSON.stringify({
          v: 1,
          command: "notification.withdraw",
          eventId: "evt_1",
        }),
      },
    };
    await expect(task({ data: command, error: null })).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.NewData,
    );
    await expect(task({ data: { command: "other" }, error: null })).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.NoData,
    );

    state.failPresentationLookup = true;
    await expect(task({ data: command, error: null })).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.Failed,
    );
    await expect(task({ data: command, error: new Error("task failed") })).resolves.toBe(
      Notifications.BackgroundNotificationTaskResult.Failed,
    );
  });

  it("aborts dismissNotificationsForPage when the account predicate flips during enumeration or between dismissals (item 8)", async () => {
    state.presented = [
      {
        request: {
          identifier: "page-1-a",
          content: { data: { categoryId: "HARK_PAGE_V1", pageId: "page_1", v: 1 } },
        },
      },
      {
        request: {
          identifier: "page-1-b",
          content: { data: { categoryId: "HARK_PAGE_V1", pageId: "page_1", v: 1 } },
        },
      },
    ];

    // 1. Account changes while getPresentedNotificationsAsync() is awaiting -> 0 dismissals!
    let sameAccount = true;
    let releaseEnumeration!: () => void;
    state.getPresentedHook = () =>
      new Promise<void>((resolve) => {
        releaseEnumeration = resolve;
      });

    const pending = dismissNotificationsForPage("page_1", () => sameAccount);
    sameAccount = false;
    releaseEnumeration();
    await expect(pending).resolves.toBe(0);
    expect(state.dismissed).toEqual([]);

    // 2. Account changes between dismissing first and second matching notification -> stops before second!
    state.getPresentedHook = null;
    sameAccount = true;
    state.dismissHook = async (identifier) => {
      if (identifier === "page-1-a") sameAccount = false;
    };
    await expect(dismissNotificationsForPage("page_1", () => sameAccount)).resolves.toBe(1);
    expect(state.dismissed).toEqual(["page-1-a"]);
  });
});
