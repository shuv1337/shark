import { Alert } from "react-native";
import { api } from "./api";
import { getActiveUserId, invalidateCountsAfterBulkRead } from "./app-directory";
import { alertFailure } from "./haptics";
import { getInboxCacheGeneration } from "./inbox-cache";
import { waitForPendingNotificationReads } from "./notification-read-queue";
import { normalizeReadThroughToken } from "./project-inbox";

function confirmRead(): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      "Mark All as Read?",
      "Mark notifications from all projects and Other as read? Pending requests will stay open.",
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Mark All as Read", onPress: () => resolve(true) },
      ],
      { onDismiss: () => resolve(false) },
    );
  });
}

/** One tap owns the snapshot through confirmation. Never enqueue or replay it. */
export function createMarkAllNotificationsRead(options: {
  userId: string | null;
  generation: number | undefined;
  mounted: () => boolean;
  setBusy: (busy: boolean) => void;
  refresh: () => Promise<void>;
}) {
  const isCurrent = () =>
    options.mounted() &&
    options.userId !== null &&
    options.userId === getActiveUserId() &&
    options.generation === getInboxCacheGeneration();
  let busy = false;
  return async () => {
    if (busy || !isCurrent()) return;
    busy = true;
    options.setBusy(true);
    try {
      await waitForPendingNotificationReads();
      if (!isCurrent()) return;
      const page = await api.listInboxNotifications({ unread: true, limit: 1 });
      if (!isCurrent()) return;
      if (page.items.length > 0) {
        const readThrough = normalizeReadThroughToken(page.readThroughToken);
        if (!readThrough) throw new Error("Refresh your Inbox and try again.");
        if (!(await confirmRead()) || !isCurrent()) return;
        await api.markAllNotificationsRead({ readThrough });
        if (!isCurrent()) return;
      }
      // The list can already be empty after a read on another device.
      invalidateCountsAfterBulkRead();
      try {
        await options.refresh();
      } catch (error) {
        if (isCurrent()) alertFailure("Couldn’t Refresh Inbox", error);
      }
    } catch (error) {
      if (isCurrent()) alertFailure("Couldn’t Mark All as Read", error);
    } finally {
      busy = false;
      if (isCurrent()) options.setBusy(false);
    }
  };
}
