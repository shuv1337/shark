import type { InboxActivityDto } from "@hark/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  canLoadMoreHistory,
  createHistoryPageLoader,
  HISTORY_PAGE_SIZE,
  type HistoryStatus,
  historyFilterOption,
  mergeHistoryPage,
  slicePreviewHistoryPage,
  statusAfterRefreshFailure,
} from "./history-feed";
import { createRefreshSequence } from "./inbox-refresh";

function sampleFeed(count = 25): InboxActivityDto[] {
  const kinds = ["notification", "live_activity", "response"] as const;
  return Array.from({ length: count }, (_, index) => ({
    id: `item_${index}`,
    kind: kinds[index % kinds.length] ?? "notification",
    sourceName: "Agent",
    sourceImageUrl: null,
    title: `Title ${index}`,
    detail: `Detail ${index}`,
    result: index % 3 === 2 ? "Approved" : null,
    url: null,
    createdAt: new Date(Date.parse("2026-12-05T20:00:00.000Z") - index * 60_000).toISOString(),
  }));
}

describe("history filter and paging logic", () => {
  it("filters by activity kind and slices pages of HISTORY_PAGE_SIZE", () => {
    const feed = sampleFeed(25);
    const page0 = slicePreviewHistoryPage(feed, "all", 0);
    expect(page0.total).toBe(25);
    expect(page0.items).toHaveLength(HISTORY_PAGE_SIZE);
    expect(page0.items[0]?.id).toBe("item_0");

    const page1 = slicePreviewHistoryPage(feed, "all", 1);
    expect(page1.total).toBe(25);
    expect(page1.items).toHaveLength(5);
    expect(page1.items[0]?.id).toBe("item_20");

    const responses = slicePreviewHistoryPage(feed, "response", 0);
    expect(responses.total).toBe(8);
    expect(responses.items.every((item) => item.kind === "response")).toBe(true);
  });

  it("gates load-more on remaining total, idle state, and explicit retry after failure", () => {
    expect(canLoadMoreHistory(20, 25, "idle")).toBe(true);
    expect(canLoadMoreHistory(25, 25, "idle")).toBe(false);
    expect(canLoadMoreHistory(20, 25, "more")).toBe(false);
    expect(canLoadMoreHistory(20, 25, "loading")).toBe(false);
    expect(canLoadMoreHistory(20, 25, "moreFailed", false)).toBe(false);
    expect(canLoadMoreHistory(20, 25, "moreFailed", true)).toBe(true);
    expect(canLoadMoreHistory(25, 25, "moreFailed", true)).toBe(false);
  });

  it("replaces items on page 0 and appends subsequent pages", () => {
    const feed = sampleFeed(6);
    const first = mergeHistoryPage([], feed.slice(0, 3), 0);
    expect(first.map((item) => item.id)).toEqual(["item_0", "item_1", "item_2"]);

    const second = mergeHistoryPage(first, feed.slice(3, 6), 1);
    expect(second.map((item) => item.id)).toEqual([
      "item_0",
      "item_1",
      "item_2",
      "item_3",
      "item_4",
      "item_5",
    ]);

    const refreshed = mergeHistoryPage(second, feed.slice(0, 2), 0);
    expect(refreshed.map((item) => item.id)).toEqual(["item_0", "item_1"]);
  });

  it("resolves filter metadata and drops stale responses across filter switches", () => {
    expect(historyFilterOption("response").label).toBe("Responses");
    expect(historyFilterOption("all").empty).toBe("No Activity Yet");

    const seq = createRefreshSequence();
    const allToken = seq.begin();
    const responsesToken = seq.begin();
    expect(seq.isCurrent(allToken)).toBe(false);
    expect(seq.isCurrent(responsesToken)).toBe(true);
  });

  it("ignores a stale filter rejection that arrives after a newer filter succeeded", async () => {
    let rejectOld: ((err: Error) => void) | undefined;
    const loader = createHistoryPageLoader(
      (filter) =>
        new Promise((resolve, reject) => {
          if (filter === "all") {
            rejectOld = reject;
          } else {
            resolve({ items: sampleFeed(2), total: 2 });
          }
        }),
    );

    const onSuccess = vi.fn();
    const onError = vi.fn();

    const first = loader.load("all", 0, onSuccess, onError);
    const second = loader.load("response", 0, onSuccess, onError);
    await second;
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    // Old request rejects AFTER the new filter already succeeded.
    rejectOld?.(new Error("stale network failure"));
    await first;
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("keeps rows and restores a retryable pager status when a failed refresh supersedes a pending page", async () => {
    const feed = sampleFeed(25);
    let resolvePage1!: (value: { items: InboxActivityDto[]; total: number }) => void;
    let rejectRefresh!: (err: Error) => void;
    let page1Calls = 0;

    const loader = createHistoryPageLoader((filter, pageIndex) => {
      if (pageIndex === 1) {
        page1Calls += 1;
        if (page1Calls === 1) {
          return new Promise((resolve) => {
            resolvePage1 = resolve;
          });
        }
        return Promise.resolve(slicePreviewHistoryPage(feed, filter, 1));
      }
      return new Promise((_resolve, reject) => {
        rejectRefresh = reject;
      });
    });

    let items = slicePreviewHistoryPage(feed, "all", 0).items;
    const total = 25;
    let status: HistoryStatus = "more";

    // Start loading page 1, then pull to refresh before page 1 settles.
    const page1 = loader.load(
      "all",
      1,
      (res) => {
        items = mergeHistoryPage(items, res.items, 1);
        status = "idle";
      },
      () => {
        status = "moreFailed";
      },
    );
    const refresh = loader.load(
      "all",
      0,
      (res) => {
        items = mergeHistoryPage([], res.items, 0);
        status = "idle";
      },
      () => {
        status = statusAfterRefreshFailure(status, items.length > 0);
      },
    );

    // Refresh fails, superseding page 1; then stale page 1 resolves.
    rejectRefresh(new Error("network offline"));
    await refresh;
    resolvePage1(slicePreviewHistoryPage(feed, "all", 1));
    await page1;

    // Existing 20 rows stayed intact AND status returned to retryable "idle" (not stuck in "more").
    expect(items).toHaveLength(HISTORY_PAGE_SIZE);
    expect(status).toBe("idle");
    expect(canLoadMoreHistory(items.length, total, status)).toBe(true);

    // Next scroll loads page 1 cleanly.
    status = "more";
    await loader.load(
      "all",
      1,
      (res) => {
        items = mergeHistoryPage(items, res.items, 1);
        status = "idle";
      },
      () => {
        status = "moreFailed";
      },
    );
    expect(items).toHaveLength(25);
    expect(status).toBe("idle");
  });
});
