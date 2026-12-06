import type { InboxActivityDto, InboxActivityKind } from "@hark/contracts";

export type HistoryFilter = "all" | InboxActivityKind;

export interface HistoryFilterOption {
  value: HistoryFilter;
  label: string;
  empty: string;
  message: string;
}

const DEFAULT_HISTORY_FILTER: HistoryFilterOption = {
  value: "all",
  label: "All Activity",
  empty: "No Activity Yet",
  message: "Notifications, Live Activities and your answers to requests show up here.",
};

export const HISTORY_FILTERS: readonly HistoryFilterOption[] = [
  DEFAULT_HISTORY_FILTER,
  {
    value: "notification",
    label: "Notifications",
    empty: "No Notifications",
    message: "Notifications from your agents and scripts show up here.",
  },
  {
    value: "live_activity",
    label: "Live Activities",
    empty: "No Live Activities",
    message: "Live Activities show up here as they start and update.",
  },
  {
    value: "response",
    label: "Responses",
    empty: "No Responses",
    message: "Requests you approve, deny or reply to show up here.",
  },
];

/** The server's page size for the activity feed. */
export const HISTORY_PAGE_SIZE = 20;

/** `moreFailed`: the next page failed; the footer offers Try Again. */
export type HistoryStatus = "loading" | "idle" | "more" | "moreFailed" | "error";

export function historyFilterOption(filter: HistoryFilter): HistoryFilterOption {
  return HISTORY_FILTERS.find((option) => option.value === filter) ?? DEFAULT_HISTORY_FILTER;
}

/** Slices preview activity for a filter and zero-based page index. */
export function slicePreviewHistoryPage(
  source: readonly InboxActivityDto[],
  filter: HistoryFilter,
  pageIndex: number,
  pageSize = HISTORY_PAGE_SIZE,
): { items: InboxActivityDto[]; total: number } {
  const filtered = filter === "all" ? [...source] : source.filter((item) => item.kind === filter);
  return {
    items: filtered.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize),
    total: filtered.length,
  };
}

/** Whether History should request another page on scroll or explicit retry. */
export function canLoadMoreHistory(
  loadedCount: number,
  total: number,
  status: HistoryStatus,
  retry = false,
): boolean {
  if (loadedCount >= total) return false;
  return status === "idle" || (retry && status === "moreFailed");
}

/** Replaces the feed on page 0 and appends subsequent pages without mutating. */
export function mergeHistoryPage(
  current: readonly InboxActivityDto[],
  incoming: readonly InboxActivityDto[],
  pageIndex: number,
): InboxActivityDto[] {
  return pageIndex === 0 ? [...incoming] : [...current, ...incoming];
}

/**
 * Status to restore when pull-to-refresh fails after superseding an in-flight
 * page load (`"more"` or `"loading"`). Keeps existing rows on screen and
 * restores a retryable status so the pager never gets stuck.
 */
export function statusAfterRefreshFailure(
  currentStatus: HistoryStatus,
  hasItems: boolean,
): HistoryStatus {
  if (!hasItems) return "error";
  return currentStatus === "more" || currentStatus === "loading" ? "idle" : currentStatus;
}

export interface HistoryPageLoader {
  load: (
    filter: HistoryFilter,
    pageIndex: number,
    onSuccess: (result: { items: InboxActivityDto[]; total: number }) => void,
    onError: (error: unknown) => void,
  ) => Promise<void>;
}

/**
 * Serializes History page loads so BOTH stale successes and stale rejections
 * from superseded filters/refreshes are ignored.
 */
export function createHistoryPageLoader(
  fetchPage: (
    filter: HistoryFilter,
    pageIndex: number,
  ) => Promise<{ items: InboxActivityDto[]; total: number }>,
): HistoryPageLoader {
  let latest = 0;
  return {
    async load(filter, pageIndex, onSuccess, onError) {
      const token = ++latest;
      try {
        const result = await fetchPage(filter, pageIndex);
        if (token !== latest) return;
        onSuccess(result);
      } catch (error) {
        if (token !== latest) return;
        onError(error);
      }
    },
  };
}
