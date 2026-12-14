import type { InboxNotificationSummaryDto } from "@hark/contracts";
import { api } from "./api";
import { changeUnreadCount } from "./app-directory";
import { alertFailure } from "./haptics";
import { isSimulatorPreview } from "./inbox-preview";
import { enqueueNotificationReadWrite } from "./notification-read-queue";

/** Back only detaches the row. Inbox must still wait for this write before taking its snapshot. */
export function toggleProjectNotificationRead(
  item: Pick<InboxNotificationSummaryDto, "id" | "readAt">,
  isMounted: () => boolean,
  onSuccess: (readAt: string | null, unreadDelta: number) => void,
): Promise<void> {
  const markRead = item.readAt === null;
  const delta = markRead ? -1 : 1;
  return enqueueNotificationReadWrite(item.id, {
    initialConfirmedReadAt: item.readAt,
    isMounted,
    write: async () => {
      if (isSimulatorPreview) return markRead ? new Date().toISOString() : null;
      if (markRead)
        return (await changeUnreadCount(delta, api.markNotificationRead(item.id))).readAt;
      await changeUnreadCount(delta, api.markNotificationUnread(item.id));
      return null;
    },
    onLatestSuccess: (readAt) => onSuccess(readAt, delta),
    onLatestError: (error) => alertFailure("Couldn’t Update Notification", error),
  });
}
