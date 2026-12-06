import { INBOX_FILTERS, type InboxItemDto } from "@hark/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  ACTIVITY_FILTERS,
  activityFilterOption,
  activityItemDotTone,
  activityItemStateLabel,
  activityItemTextTone,
  canLoadMoreCursor,
  createCursorPageGuard,
  mergeActivityPage,
  recoverAfterFirstPageFailure,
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

  it("uses decorative dot tones and accessible text tones (never warning text) with consistent status capitalization", () => {
    const waiting = sampleItem({ needsAction: true, status: "pending", result: null });
    expect(activityItemDotTone(waiting)).toBe("warning");
    expect(activityItemTextTone(waiting)).toBe("label");
    expect(activityItemStateLabel(waiting)).toBe("Needs Action");

    const failed = sampleItem({ status: "failed", result: null });
    expect(activityItemDotTone(failed)).toBe("danger");
    expect(activityItemTextTone(failed)).toBe("danger");
    expect(activityItemStateLabel(failed)).toBe("Failed");

    const noDevices = sampleItem({ status: "no_devices", result: null });
    expect(activityItemDotTone(noDevices)).toBe("danger");
    expect(activityItemTextTone(noDevices)).toBe("danger");
    expect(activityItemStateLabel(noDevices)).toBe("No Devices");

    const partial = sampleItem({ status: "partial", result: null });
    expect(activityItemStateLabel(partial)).toBe("Partially Delivered");

    const active = sampleItem({ kind: "live_activity", status: "active", result: "Running" });
    expect(activityItemDotTone(active)).toBe("accent");
    expect(activityItemTextTone(active)).toBe("accent");
    expect(activityItemStateLabel(active)).toBe("Running");

    const settled = sampleItem({ status: "accepted", result: null });
    expect(activityItemDotTone(settled)).toBe("secondaryLabel");
    expect(activityItemTextTone(settled)).toBe("secondaryLabel");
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

  it("gates cursor load-more on cursor presence, idle state, retry, and page-1 refresh state", () => {
    expect(canLoadMoreCursor(null, "idle")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "idle")).toBe(true);
    expect(canLoadMoreCursor("cur_1", "idle", false, true)).toBe(false);
    expect(canLoadMoreCursor("cur_1", "loading")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "more")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "error")).toBe(false);
    expect(canLoadMoreCursor("cur_1", "moreFailed", false)).toBe(false);
    expect(canLoadMoreCursor("cur_1", "moreFailed", true)).toBe(true);
    expect(canLoadMoreCursor("cur_1", "moreFailed", true, true)).toBe(false);
    expect(canLoadMoreCursor(null, "moreFailed", true)).toBe(false);
  });

  it("blocks load-more during page-1 refresh with a new head item and drops stale old-cursor pages", () => {
    let generation = 1;
    let active = true;
    const guard = createCursorPageGuard(
      () => generation,
      () => active,
    );

    // Initial page 1: [item_2, item_3], cursor = "cur_old".
    let items = [sampleItem({ id: "item_2" }), sampleItem({ id: "item_3" })];
    let nextCursor: string | null = "cur_old";

    // A load-more starts with the old cursor before refresh begins.
    const oldCursorSnap = guard.capture();
    expect(oldCursorSnap).not.toBeNull();
    if (!oldCursorSnap) throw new Error("expected snapshot");

    // Page-1 refresh starts (a new head item `item_1` arrived on the server).
    const refreshToken = guard.beginFirstPage();
    expect(guard.isFirstPageInFlight()).toBe(true);

    // While page-1 refresh is in flight, new load-more attempts are blocked.
    expect(canLoadMoreCursor(nextCursor, "idle", false, guard.isFirstPageInFlight())).toBe(false);
    expect(guard.capture()).toBeNull();

    // Refresh completes with new head item [item_1, item_2] and new cursor "cur_new".
    items = mergeActivityPage(
      [],
      [sampleItem({ id: "item_1" }), sampleItem({ id: "item_2" })],
      false,
    );
    nextCursor = "cur_new";
    guard.endFirstPage(refreshToken);
    expect(guard.isFirstPageInFlight()).toBe(false);

    // The stale old-cursor load-more arrives late: must NOT append or overwrite `cur_new`.
    expect(guard.isCurrent(oldCursorSnap)).toBe(false);
    if (guard.isCurrent(oldCursorSnap)) {
      items = mergeActivityPage(items, [sampleItem({ id: "stale_4" })], true);
      nextCursor = "cur_stale_next";
    }
    expect(items.map((item) => item.id)).toEqual(["item_1", "item_2"]);
    expect(nextCursor).toBe("cur_new");

    // Subsequent load-more with the refreshed cursor succeeds.
    const freshSnap = guard.capture();
    expect(freshSnap).not.toBeNull();
    if (!freshSnap) throw new Error("expected fresh snapshot");
    expect(guard.isCurrent(freshSnap)).toBe(true);
    items = mergeActivityPage(items, [sampleItem({ id: "item_3" })], true);
    nextCursor = null;
    expect(items.map((item) => item.id)).toEqual(["item_1", "item_2", "item_3"]);

    // Generation bump or sign-out drops any in-flight cursor load.
    const genSnap = guard.capture();
    if (!genSnap) throw new Error("expected gen snapshot");
    generation = 2;
    expect(guard.isCurrent(genSnap)).toBe(false);

    const activeSnap = guard.capture();
    if (!activeSnap) throw new Error("expected active snapshot");
    active = false;
    expect(guard.isCurrent(activeSnap)).toBe(false);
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

  it("restores saved cursor and working Try Again state on failed same-filter refresh, showing ErrorState only when empty", () => {
    const guard = createCursorPageGuard(() => 1);

    // 1. Existing rows with `moreFailed` footer and cursor "cur_1".
    let status: "loading" | "idle" | "more" | "moreFailed" | "error" = "moreFailed";
    let nextCursor: string | null = "cur_1";
    const items = [sampleItem({ id: "item_1" }), sampleItem({ id: "item_2" })];

    // Refresh starts: saves cursor, clears active cursor, blocks load-more.
    const savedCursor = nextCursor;
    const token = guard.beginFirstPage();
    nextCursor = null;
    expect(canLoadMoreCursor(nextCursor, status, true, guard.isFirstPageInFlight())).toBe(false);

    // Refresh fails: keeps rows, restores savedCursor + moreFailed, ends first-page lock.
    const recovered = recoverAfterFirstPageFailure({
      hasItems: items.length > 0,
      savedCursor,
      currentStatus: status,
    });
    status = recovered.status;
    nextCursor = recovered.nextCursor;
    guard.endFirstPage(token);

    expect(status).toBe("moreFailed");
    expect(nextCursor).toBe("cur_1");
    // Try Again footer now actually retries!
    expect(canLoadMoreCursor(nextCursor, status, true, guard.isFirstPageInFlight())).toBe(true);
    expect(guard.capture()).not.toBeNull();

    // 2. Same-filter refresh fails from "idle" -> returns to "idle" with saved cursor.
    expect(
      recoverAfterFirstPageFailure({
        hasItems: true,
        savedCursor: "cur_2",
        currentStatus: "idle",
      }),
    ).toEqual({ status: "idle", nextCursor: "cur_2" });

    // 3. Empty list (initial load or right after filter/project switch) -> full ErrorState.
    expect(
      recoverAfterFirstPageFailure({
        hasItems: false,
        savedCursor: null,
        currentStatus: "loading",
      }),
    ).toEqual({ status: "error", nextCursor: null });
  });
});
