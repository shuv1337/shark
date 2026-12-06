import { INBOX_FILTERS, type InboxItemDto } from "@hark/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  ACTIVITY_FILTERS,
  activityFilterOption,
  activityItemKindLabel,
  activityItemStateLabel,
  activityItemTone,
  canLoadMoreCursor,
  createCursorPageGuard,
  mergeActivityPage,
} from "./activity-feed";
import { createRefreshSequence, runGenerationAwareRefresh } from "./inbox-refresh";

function sampleItem(overrides: Partial<InboxItemDto> = {}): InboxItemDto {
  return {
    id: "item_1",
    kind: "notification",
    sourceName: "Deploy bot",
    sourceImageUrl: null,
    title: "Deploy finished",
    body: "All services updated.",
    imageUrl: null,
    url: null,
    status: "accepted",
    result: "Delivered",
    accepted: 1,
    failed: 0,
    needsAction: false,
    readAt: null,
    occurredAt: "2026-12-05T20:00:00.000Z",
    updatedAt: "2026-12-05T20:01:00.000Z",
    action: null,
    ...overrides,
  };
}

describe("activity feed pure helpers", () => {
  it("defines filter metadata for every durable inbox filter", () => {
    expect(ACTIVITY_FILTERS.map((option) => option.value)).toEqual([...INBOX_FILTERS]);
    expect(activityFilterOption("needs_action").label).toBe("Needs Action");
    expect(activityFilterOption("failed").empty).toBe("No Failed Deliveries");
    expect(activityFilterOption("all").label).toBe("All Activity");
  });

  it("formats item kind, state label, and adaptive tone", () => {
    expect(activityItemKindLabel("live_activity")).toBe("Live Activity");
    expect(activityItemKindLabel("interaction")).toBe("Interaction");
    expect(activityItemKindLabel("notification")).toBe("Notification");

    const waiting = sampleItem({ needsAction: true, status: "pending", result: null });
    expect(activityItemTone(waiting)).toBe("warning");
    expect(activityItemStateLabel(waiting)).toBe("Needs Action");

    const failed = sampleItem({ status: "failed", result: null });
    expect(activityItemTone(failed)).toBe("danger");
    expect(activityItemStateLabel(failed)).toBe("Failed");

    const noDevices = sampleItem({ status: "no_devices", result: null });
    expect(activityItemTone(noDevices)).toBe("danger");
    expect(activityItemStateLabel(noDevices)).toBe("No devices");

    const active = sampleItem({ kind: "live_activity", status: "active", result: "Running" });
    expect(activityItemTone(active)).toBe("accent");
    expect(activityItemStateLabel(active)).toBe("Running");

    const settled = sampleItem({ status: "accepted", result: "Delivered" });
    expect(activityItemTone(settled)).toBe("secondaryLabel");
    expect(activityItemStateLabel(settled)).toBe("Delivered");
  });

  it("replaces on first page and deduplicates by id when appending cursor pages", () => {
    const a = sampleItem({ id: "a" });
    const b = sampleItem({ id: "b" });
    const c = sampleItem({ id: "c" });

    const page1 = mergeActivityPage([], [a, b], false);
    expect(page1.map((item) => item.id)).toEqual(["a", "b"]);

    const page2 = mergeActivityPage(page1, [b, c], true);
    expect(page2.map((item) => item.id)).toEqual(["a", "b", "c"]);

    const refreshed = mergeActivityPage(page2, [c], false);
    expect(refreshed.map((item) => item.id)).toEqual(["c"]);
  });

  it("gates cursor load-more on cursor presence, idle state, and explicit retry", () => {
    expect(canLoadMoreCursor(null, "idle")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "idle")).toBe(true);
    expect(canLoadMoreCursor("cur_1", "loading")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "more")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "error")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "moreFailed", false)).toBe(false);
    expect(canLoadMoreCursor("cur_1", "moreFailed", true)).toBe(true);
    expect(canLoadMoreCursor(null, "moreFailed", true)).toBe(false);
  });

  it("drops stale cursor pages on filter/refresh invalidation, generation bump, or sign-out", () => {
    let generation = 1;
    let active = true;
    const guard = createCursorPageGuard(
      () => generation,
      () => active,
    );

    const snap1 = guard.capture();
    expect(guard.isCurrent(snap1)).toBe(true);

    // Filter change or pull-to-refresh invalidates the in-flight cursor page.
    guard.invalidate();
    expect(guard.isCurrent(snap1)).toBe(false);

    const snap2 = guard.capture();
    expect(guard.isCurrent(snap2)).toBe(true);

    // Account switch / cache reset bumps generation -> stale page dropped.
    generation = 2;
    expect(guard.isCurrent(snap2)).toBe(false);

    const snap3 = guard.capture();
    expect(guard.isCurrent(snap3)).toBe(true);

    // Sign-out or unmount makes guard inactive -> stale page dropped.
    active = false;
    expect(guard.isCurrent(snap3)).toBe(false);
  });

  it("does not retry a generation-mismatched refresh after sign-out (inactive)", async () => {
    let generation = 1;
    let signedIn = true;
    let resolveFirst!: (value: string) => void;
    const sequence = createRefreshSequence();
    const fetchSpy = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const applySpy = vi.fn(() => true);

    const task = runGenerationAwareRefresh({
      sequence,
      getGeneration: () => generation,
      isActive: () => signedIn,
      fetch: fetchSpy,
      apply: applySpy,
    });

    // User signs out while the first request is in flight.
    signedIn = false;
    generation = 2;
    resolveFirst("user-a-data");

    expect(await task).toBe("inactive");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(applySpy).not.toHaveBeenCalled();
  });
});
