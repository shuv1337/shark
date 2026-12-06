import {
  type InboxFilter,
  type InboxItemDto,
  isInboxItemActive,
  isInboxItemDeliveryFailure,
} from "@hark/contracts";
import type { ColorName } from "../ui/tokens";
import { notificationStatusLabel } from "./notification-format";

export interface ActivityFilterOption {
  value: InboxFilter;
  label: string;
  empty: string;
  message: string;
}

const DEFAULT_ACTIVITY_FILTER: ActivityFilterOption = {
  value: "all",
  label: "All Activity",
  empty: "No Activity Yet",
  message: "New notifications, interactions and deliveries stay here.",
};

export const ACTIVITY_FILTERS: readonly ActivityFilterOption[] = [
  DEFAULT_ACTIVITY_FILTER,
  {
    value: "needs_action",
    label: "Needs Action",
    empty: "Nothing Waiting",
    message: "Requests waiting for your response show up here.",
  },
  {
    value: "active",
    label: "Active",
    empty: "Nothing Active",
    message: "In-progress Live Activities and active items show up here.",
  },
  {
    value: "failed",
    label: "Failed",
    empty: "No Failed Deliveries",
    message: "Events that could not be delivered show up here.",
  },
  {
    value: "notifications",
    label: "Notifications",
    empty: "No Notifications",
    message: "Delivered notifications from your agents and scripts show up here.",
  },
];

export type ActivityFeedStatus = "loading" | "idle" | "more" | "moreFailed" | "error";

export function activityFilterOption(filter: InboxFilter): ActivityFilterOption {
  return ACTIVITY_FILTERS.find((option) => option.value === filter) ?? DEFAULT_ACTIVITY_FILTER;
}

/** Decorative dot tint for durable inbox rows. */
export function activityItemDotTone(item: InboxItemDto): ColorName {
  if (item.needsAction) return "warning";
  if (isInboxItemDeliveryFailure(item)) return "danger";
  if (isInboxItemActive(item)) return "accent";
  return "secondaryLabel";
}

/**
 * Accessible text colour for durable inbox status labels (>= 4.5:1 contrast in
 * both light and dark). Uses `label` (with 600 weight in the row) instead of
 * the decorative `warning` amber for needs-action items.
 */
export function activityItemTextTone(item: InboxItemDto): ColorName {
  if (item.needsAction) return "label";
  if (isInboxItemDeliveryFailure(item)) return "danger";
  if (isInboxItemActive(item)) return "accent";
  return "secondaryLabel";
}

export function activityItemStateLabel(item: InboxItemDto): string {
  if (item.needsAction) return "Needs Action";
  if (item.result) {
    return item.result.replace(/^\w/, (letter) => letter.toUpperCase());
  }
  const mapped = notificationStatusLabel(item.status);
  if (mapped !== item.status) return mapped;
  return item.status.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * Merges a paginated list into the current items. Replaces when `append` is
 * false (first page / refresh), and appends deduplicated by `id` when true.
 */
export function mergeActivityPage<T extends { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
  append: boolean,
): T[] {
  if (!append) return [...incoming];
  const seen = new Set(current.map((item) => item.id));
  return [...current, ...incoming.filter((item) => !seen.has(item.id))];
}

/** Whether a cursor-paginated feed can request the next page. */
export function canLoadMoreCursor(
  nextCursor: string | null,
  status: ActivityFeedStatus,
  retry = false,
  firstPageInFlight = false,
): boolean {
  if (!nextCursor || firstPageInFlight) return false;
  return status === "idle" || (retry && status === "moreFailed");
}

export interface RefreshFailureRecovery {
  status: ActivityFeedStatus;
  nextCursor: string | null;
}

/**
 * Computes the next feed status and cursor when a page-1 refresh fails:
 * - When rows are already shown (same filter / same project refresh): keeps
 *   the rows, restores the cursor saved before page 1 started, and restores a
 *   retryable status (`"moreFailed"` stays `"moreFailed"` so Try Again works;
 *   `"more"` or `"loading"` returns to `"idle"`).
 * - When the list is empty (initial load, or after a filter/project switch
 *   which cleared rows and cursor): transitions to full-screen `"error"`.
 */
export function recoverAfterFirstPageFailure(params: {
  hasItems: boolean;
  savedCursor: string | null;
  currentStatus: ActivityFeedStatus;
}): RefreshFailureRecovery {
  if (!params.hasItems) {
    return { status: "error", nextCursor: null };
  }
  const nextStatus: ActivityFeedStatus =
    params.currentStatus === "moreFailed" ? "moreFailed" : "idle";
  return {
    status: nextStatus,
    nextCursor: params.savedCursor,
  };
}

export interface CursorPageSnapshot {
  epoch: number;
  generation: number;
}

/**
 * Guards cursor-based "load more" fetches against:
 * - an in-flight page-1 refresh (`beginFirstPage` / `endFirstPage`),
 * - superseding filter/project switches (`invalidate`), and
 * - cache/account generation bumps (`getGeneration`).
 *
 * While a page-1 refresh is in flight, `capture()` returns `null` (blocking
 * old-cursor load-more requests) and any already-in-flight cursor load fails
 * `isCurrent()` so it cannot append stale items or overwrite the refreshed
 * cursor.
 */
export interface CursorPageGuard {
  /** Starts a page-1 refresh: invalidates prior cursors and blocks load-more until ended. */
  beginFirstPage(): number;
  /** Ends the page-1 refresh started by `token`. */
  endFirstPage(token: number): void;
  /** True while a page-1 refresh is currently in flight. */
  isFirstPageInFlight(): boolean;
  /** Invalidates any in-flight cursor load (e.g. filter or project switch). */
  invalidate(): void;
  /** Captures epoch + generation before a cursor request, or `null` when blocked. */
  capture(): CursorPageSnapshot | null;
  /** True only when no page-1 refresh is in flight, epoch & generation match, and active. */
  isCurrent(snapshot: CursorPageSnapshot): boolean;
}

export function createCursorPageGuard(
  getGeneration: () => number,
  isActive: () => boolean = () => true,
): CursorPageGuard {
  let epoch = 0;
  let nextFirstPageToken = 0;
  let activeFirstPageToken: number | null = null;
  return {
    beginFirstPage() {
      epoch += 1;
      nextFirstPageToken += 1;
      activeFirstPageToken = nextFirstPageToken;
      return activeFirstPageToken;
    },
    endFirstPage(token: number) {
      if (activeFirstPageToken === token) {
        activeFirstPageToken = null;
        epoch += 1;
      }
    },
    isFirstPageInFlight() {
      return activeFirstPageToken !== null;
    },
    invalidate() {
      epoch += 1;
    },
    capture() {
      if (!isActive() || activeFirstPageToken !== null) return null;
      return { epoch, generation: getGeneration() };
    },
    isCurrent(snapshot) {
      return (
        isActive() &&
        activeFirstPageToken === null &&
        snapshot.epoch === epoch &&
        snapshot.generation === getGeneration()
      );
    },
  };
}
