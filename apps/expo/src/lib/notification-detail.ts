import type * as Notifications from "expo-notifications";

export interface NotificationDetail {
  eventId: string | null;
  title: string;
  body: string;
  sourceName: string | null;
  avatarUrl: string | null;
  receivedAt: string;
}

export interface NotificationDetailScope {
  userId: string | null;
  generation: number;
}

interface ScopedNotificationDetail {
  detail: NotificationDetail;
  scope: { userId: string; generation: number } | null;
}

let currentEntry: ScopedNotificationDetail | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function subscribeNotificationDetail(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function detailFromNotification(
  notification: Notifications.Notification,
): NotificationDetail | null {
  const { content } = notification.request;
  const title = content.title?.trim() ?? "";
  const body = content.body?.trim() ?? "";
  if (!title && !body) return null;
  const data = content.data as
    | { eventId?: unknown; sourceName?: unknown; avatarUrl?: unknown }
    | undefined;
  return {
    eventId: typeof data?.eventId === "string" ? data.eventId : null,
    title: title || (typeof data?.sourceName === "string" ? data.sourceName : "SHark"),
    body,
    sourceName: typeof data?.sourceName === "string" ? data.sourceName : null,
    avatarUrl: typeof data?.avatarUrl === "string" ? data.avatarUrl : null,
    receivedAt: new Date(notification.date).toISOString(),
  };
}

/**
 * Stores a fallback notification payload. When `scope` is provided, signed-out
 * calls (`userId === null`) are refused so a signed-out tap can never leave a
 * payload behind for the next account that signs in.
 */
export function setNotificationDetail(
  detail: NotificationDetail,
  scope?: NotificationDetailScope,
): boolean {
  if (scope !== undefined) {
    if (!scope.userId) {
      if (currentEntry !== null) {
        currentEntry = null;
        notifyListeners();
      }
      return false;
    }
    currentEntry = { detail, scope: { userId: scope.userId, generation: scope.generation } };
  } else {
    currentEntry = { detail, scope: null };
  }
  notifyListeners();
  return true;
}

/**
 * Reads the current fallback notification detail. When `scope` is provided,
 * returns `null` if signed out or if the stored entry belongs to another user
 * or cache generation. Pure so it is safe inside `useSyncExternalStore`.
 */
export function getNotificationDetail(scope?: NotificationDetailScope): NotificationDetail | null {
  if (!currentEntry) return null;
  if (scope !== undefined) {
    if (!scope.userId) return null;
    if (
      currentEntry.scope &&
      (currentEntry.scope.userId !== scope.userId ||
        currentEntry.scope.generation !== scope.generation)
    ) {
      return null;
    }
  }
  return currentEntry.detail;
}

/**
 * Drops any stored notification detail that does not belong to `scope` (or
 * drops unconditionally when signed out).
 */
export function pruneNotificationDetailForScope(scope: NotificationDetailScope): void {
  if (!currentEntry) return;
  if (
    !scope.userId ||
    (currentEntry.scope &&
      (currentEntry.scope.userId !== scope.userId ||
        currentEntry.scope.generation !== scope.generation))
  ) {
    currentEntry = null;
    notifyListeners();
  }
}

/**
 * Clears the stored fallback notification detail. When `expected` is provided,
 * clears only if that exact detail is still stored so an unmounting screen
 * never wipes a newer warm tap's detail.
 */
export function clearNotificationDetail(expected?: NotificationDetail | null): void {
  if (currentEntry === null) return;
  if (expected !== undefined && currentEntry.detail !== expected) return;
  currentEntry = null;
  notifyListeners();
}
