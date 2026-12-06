import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearNotificationDetail,
  detailFromNotification,
  getNotificationDetail,
  pruneNotificationDetailForScope,
  setNotificationDetail,
  subscribeNotificationDetail,
} from "./notification-detail";

afterEach(() => {
  clearNotificationDetail();
});

describe("notification detail routing", () => {
  it("preserves the complete delivered message for the detail screen", () => {
    const detail = detailFromNotification({
      date: 1_787_000_000_000,
      request: {
        content: {
          title: "Long build report",
          body: "The entire long body remains available after the compact iOS banner is dismissed.",
          data: {
            eventId: "anot_1",
            sourceName: "Release bot",
            avatarUrl: "https://example.com/bot.png",
          },
        },
      },
    } as never);

    expect(detail).toMatchObject({
      eventId: "anot_1",
      title: "Long build report",
      body: "The entire long body remains available after the compact iOS banner is dismissed.",
      sourceName: "Release bot",
      avatarUrl: "https://example.com/bot.png",
    });
  });

  it("refuses to store a fallback tap while signed out so the next signed-in account never sees it", () => {
    const secretFromA = {
      eventId: "evt_secret_a",
      title: "User A private alert",
      body: "Sensitive payload",
      sourceName: "Prod",
      avatarUrl: null,
      receivedAt: new Date(1000).toISOString(),
    };

    // Signed out -> fallback tap arrives -> must not be stored.
    expect(setNotificationDetail(secretFromA, { userId: null, generation: 1 })).toBe(false);
    expect(getNotificationDetail({ userId: null, generation: 1 })).toBeNull();

    // User B signs in -> detail screen reads empty.
    expect(getNotificationDetail({ userId: "user_b", generation: 2 })).toBeNull();
  });

  it("isolates stored fallback details by user and cache generation", () => {
    const detailA = {
      eventId: "evt_a",
      title: "Alert for A",
      body: "Body A",
      sourceName: "CI",
      avatarUrl: null,
      receivedAt: new Date(1000).toISOString(),
    };

    expect(setNotificationDetail(detailA, { userId: "user_a", generation: 1 })).toBe(true);
    expect(getNotificationDetail({ userId: "user_a", generation: 1 })).toEqual(detailA);

    // Mismatched user or generation never reads A's detail.
    expect(getNotificationDetail({ userId: "user_b", generation: 2 })).toBeNull();
    expect(getNotificationDetail({ userId: "user_a", generation: 2 })).toBeNull();

    // Pruning for User B clears the stale entry completely.
    pruneNotificationDetailForScope({ userId: "user_b", generation: 2 });
    expect(getNotificationDetail()).toBeNull();
  });

  it("notifies subscribers on warm updates and clears only the expected detail on unmount", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeNotificationDetail(listener);

    const first = {
      eventId: "evt_1",
      title: "First",
      body: "Body 1",
      sourceName: "CI",
      avatarUrl: null,
      receivedAt: new Date(1000).toISOString(),
    };
    const second = {
      eventId: "evt_2",
      title: "Second",
      body: "Body 2",
      sourceName: "Deploy",
      avatarUrl: null,
      receivedAt: new Date(2000).toISOString(),
    };

    setNotificationDetail(first, { userId: "user_a", generation: 1 });
    setNotificationDetail(second, { userId: "user_a", generation: 1 });
    expect(getNotificationDetail({ userId: "user_a", generation: 1 })).toEqual(second);
    expect(listener).toHaveBeenCalledTimes(2);

    // Unmounting an older screen that showed `first` must NOT clear `second`.
    clearNotificationDetail(first);
    expect(getNotificationDetail({ userId: "user_a", generation: 1 })).toEqual(second);
    expect(listener).toHaveBeenCalledTimes(2);

    // Unmounting the screen showing `second` clears it cleanly.
    clearNotificationDetail(second);
    clearNotificationDetail(second); // No-op once already null.
    expect(getNotificationDetail({ userId: "user_a", generation: 1 })).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    setNotificationDetail(first, { userId: "user_a", generation: 1 });
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
