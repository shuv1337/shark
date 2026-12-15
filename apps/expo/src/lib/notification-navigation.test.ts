import { describe, expect, it } from "vitest";
import { notificationNeighbors, notificationSwipe } from "./notification-navigation";

describe("notification navigation", () => {
  it("steps in the loaded list order without wrapping or revisiting duplicate IDs", () => {
    const snapshot = JSON.stringify([
      "webhook:latest",
      "relay:current",
      "relay:current",
      "webhook:older",
    ]);
    expect(notificationNeighbors(snapshot, "relay:current")).toEqual({
      previous: "webhook:latest",
      next: "webhook:older",
    });
    expect(notificationNeighbors(snapshot, "webhook:latest")?.previous).toBeUndefined();
    expect(notificationNeighbors(snapshot, "webhook:older")?.next).toBeUndefined();
  });

  it("has no neighbors for standalone routes or malformed snapshots", () => {
    for (const value of [undefined, "broken", '{"id":"current"}', '["current",7]', '["current"]']) {
      expect(notificationNeighbors(value, "current")).toBeNull();
    }
    expect(notificationNeighbors('["other","another"]', "current")).toBeNull();
  });

  it("recognizes horizontal swipes while reserving both edges and vertical drags", () => {
    expect(notificationSwipe(200, 400, -85, 20)).toBe("next");
    expect(notificationSwipe(200, 400, 85, -20)).toBe("previous");
    expect(notificationSwipe(20, 400, 85, 0)).toBeNull();
    expect(notificationSwipe(380, 400, -85, 0)).toBeNull();
    expect(notificationSwipe(200, 400, -85, 70)).toBeNull();
    expect(notificationSwipe(200, 400, -30, 0)).toBeNull();
  });
});
