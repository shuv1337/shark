import { describe, expect, it, vi } from "vitest";
import {
  clearNotificationDetail,
  detailFromNotification,
  getNotificationDetail,
  setNotificationDetail,
  subscribeNotificationDetail,
} from "./notification-detail";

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

  it("retains a cold-launch detail until the destination screen reads it", () => {
    const detail = {
      eventId: "evt_1",
      title: "Deploy",
      body: "Complete",
      sourceName: "CI",
      avatarUrl: null,
      receivedAt: new Date(0).toISOString(),
    };
    setNotificationDetail(detail);
    expect(getNotificationDetail()).toEqual(detail);
    clearNotificationDetail();
    expect(getNotificationDetail()).toBeNull();
  });

  it("notifies subscribers on warm updates and clear, and stops after unsubscribe", () => {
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

    setNotificationDetail(first);
    setNotificationDetail(second);
    expect(getNotificationDetail()).toEqual(second);
    expect(listener).toHaveBeenCalledTimes(2);

    clearNotificationDetail();
    clearNotificationDetail(); // No-op once already null.
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    setNotificationDetail(first);
    expect(listener).toHaveBeenCalledTimes(3);
    clearNotificationDetail();
  });
});
