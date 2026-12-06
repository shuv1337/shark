import {
  type InboxFilter,
  type InboxItemDto,
  isInboxItemActive,
  isInboxItemDeliveryFailure,
} from "@hark/contracts";
import type { ColorName } from "../ui/tokens";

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

export function activityItemKindLabel(kind: InboxItemDto["kind"]): string {
  if (kind === "live_activity") return "Live Activity";
  if (kind === "interaction") return "Interaction";
  return "Notification";
}

export function activityItemTone(item: InboxItemDto): ColorName {
  if (item.needsAction) return "warning";
  if (isInboxItemDeliveryFailure(item)) return "danger";
  if (isInboxItemActive(item)) return "accent";
  return "secondaryLabel";
}

export function activityItemStateLabel(item: InboxItemDto): string {
  if (item.needsAction) return "Needs Action";
  const raw = item.result ?? item.status;
  return raw.replaceAll("_", " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

/**
 * Merges a durable inbox page into the current list. Replaces when `append` is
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
): boolean {
  if (!nextCursor) return false;
  return status === "idle" || (retry && status === "moreFailed");
}

/**
 * Guards cursor-based "load more" fetches against superseding refreshes/filter
 * changes (`epoch`) and cache/account generation bumps (`generation`).
 */
export interface CursorPageGuard {
  /** Bumps the epoch when a new first-page load or filter change starts. */
  invalidate(): void;
  /** Captures the current epoch + generation before issuing a cursor request. */
  capture(): { epoch: number; generation: number };
  /** True only when no invalidation, generation bump, or unmount occurred. */
  isCurrent(snapshot: { epoch: number; generation: number }): boolean;
}

export function createCursorPageGuard(
  getGeneration: () => number,
  isActive: () => boolean = () => true,
): CursorPageGuard {
  let epoch = 0;
  return {
    invalidate() {
      epoch += 1;
    },
    capture() {
      return { epoch, generation: getGeneration() };
    },
    isCurrent(snapshot) {
      return isActive() && snapshot.epoch === epoch && snapshot.generation === getGeneration();
    },
  };
}
