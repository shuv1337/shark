import type { InboxProjectSummaryDto } from "@hark/contracts";
import * as SecureStore from "expo-secure-store";

// SecureStore keys accept only alphanumerics, dots, underscores and hyphens.
// Escape the delimiter too so two distinct account IDs cannot share a setting.
function key(userId: string) {
  return `hark.inbox.unread.${userId.replace(/[^a-zA-Z0-9-]/gu, (c) => `_${c.codePointAt(0)}_`)}`;
}

export function readUnreadOnly(userId: string | null): boolean {
  try {
    return !!userId && SecureStore.getItem(key(userId)) === "unread";
  } catch {
    return false;
  }
}

export function saveUnreadOnly(userId: string | null, unread: boolean): void {
  try {
    if (userId) SecureStore.setItem(key(userId), unread ? "unread" : "all");
  } catch {
    // The filter still works for this session if local storage is unavailable.
  }
}

export function inboxProjection(
  projects: InboxProjectSummaryDto[],
  unreadOnly: boolean,
  requests: { pending: number; waiting: boolean; failed: boolean },
) {
  const visible = unreadOnly ? projects.filter((project) => project.unreadCount > 0) : projects;
  // An answer settles its row immediately. Only a new server snapshot
  // can confirm that the last pending request actually left the Inbox.
  const empty = unreadOnly && !requests.waiting && visible.length === 0;
  return {
    visible,
    inboxZero: empty && !requests.failed && requests.pending === 0,
    retry: empty && requests.failed,
  };
}
