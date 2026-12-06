import { HARK_PAGE_CATEGORY_ID, notificationWithdrawalPushDataSchema } from "@hark/contracts";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { claimedPageId, emitPageClaimed } from "./teams";

export const NOTIFICATION_WITHDRAWAL_TASK = "hark-notification-withdrawal-v1";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function parseObject(value: unknown): JsonObject | null {
  if (typeof value !== "string") return asObject(value);
  try {
    return asObject(JSON.parse(value));
  } catch {
    return null;
  }
}

function payloadCandidates(payload: unknown): JsonObject[] {
  const root = asObject(payload);
  if (!root) return [];
  const data = parseObject(root.data);
  return [root, data, data ? parseObject(data.dataString) : null, parseObject(root.body)].filter(
    (candidate): candidate is JsonObject => candidate !== null,
  );
}

/** Accept Expo task envelopes, notification content data, and direct commands. */
export function withdrawalEventId(payload: unknown): string | null {
  for (const candidate of payloadCandidates(payload)) {
    const parsed = notificationWithdrawalPushDataSchema.safeParse(candidate);
    if (parsed.success) return parsed.data.eventId;
  }
  return null;
}

/** Page ID from a silent `page.claimed` command, in any envelope shape. */
export function claimedPageIdFromPayload(payload: unknown): string | null {
  for (const candidate of payloadCandidates(payload)) {
    const pageId = claimedPageId(candidate);
    if (pageId) return pageId;
  }
  return null;
}

function presentedPageId(payload: unknown): string | null {
  for (const candidate of payloadCandidates(payload)) {
    if (
      candidate.categoryId === HARK_PAGE_CATEGORY_ID &&
      typeof candidate.pageId === "string" &&
      candidate.pageId.length > 0
    ) {
      return candidate.pageId;
    }
  }
  return null;
}

/**
 * Clears an on-call page from Notification Center once someone else claims it
 * or the active user acknowledges/resolves it. When `shouldProceed` is passed,
 * re-checks it before enumerating, after `getPresentedNotificationsAsync()`
 * resolves, and before each dismissal so an account change cannot clear the
 * incoming account's notifications.
 */
export async function dismissNotificationsForPage(
  pageId: string,
  shouldProceed?: () => boolean,
): Promise<number> {
  if (shouldProceed && !shouldProceed()) return 0;
  const presented = await Notifications.getPresentedNotificationsAsync();
  if (shouldProceed && !shouldProceed()) return 0;
  const matching = presented.filter(
    (notification) => presentedPageId(notification.request.content.data) === pageId,
  );
  let dismissed = 0;
  for (const notification of matching) {
    if (shouldProceed && !shouldProceed()) break;
    await Notifications.dismissNotificationAsync(notification.request.identifier);
    dismissed += 1;
  }
  return dismissed;
}

function presentedEventId(payload: unknown): string | null {
  for (const candidate of payloadCandidates(payload)) {
    if (typeof candidate.eventId === "string" && candidate.eventId.length > 0) {
      return candidate.eventId;
    }
  }
  return null;
}

export async function dismissNotificationsForEvent(eventId: string): Promise<number> {
  const presented = await Notifications.getPresentedNotificationsAsync();
  const matching = presented.filter(
    (notification) => presentedEventId(notification.request.content.data) === eventId,
  );
  await Promise.all(
    matching.map((notification) =>
      Notifications.dismissNotificationAsync(notification.request.identifier),
    ),
  );
  return matching.length;
}

export async function handleNotificationWithdrawalTask({
  data,
  error,
}: {
  data: unknown;
  error: unknown;
}): Promise<Notifications.BackgroundNotificationTaskResult> {
  if (error) return Notifications.BackgroundNotificationTaskResult.Failed;
  const pageId = claimedPageIdFromPayload(data);
  if (pageId) {
    emitPageClaimed(pageId);
    try {
      const dismissed = await dismissNotificationsForPage(pageId);
      return dismissed > 0
        ? Notifications.BackgroundNotificationTaskResult.NewData
        : Notifications.BackgroundNotificationTaskResult.NoData;
    } catch {
      return Notifications.BackgroundNotificationTaskResult.Failed;
    }
  }
  const eventId = withdrawalEventId(data);
  if (!eventId) return Notifications.BackgroundNotificationTaskResult.NoData;
  try {
    const dismissed = await dismissNotificationsForEvent(eventId);
    return dismissed > 0
      ? Notifications.BackgroundNotificationTaskResult.NewData
      : Notifications.BackgroundNotificationTaskResult.NoData;
  } catch {
    return Notifications.BackgroundNotificationTaskResult.Failed;
  }
}

TaskManager.defineTask<Notifications.NotificationTaskPayload>(
  NOTIFICATION_WITHDRAWAL_TASK,
  handleNotificationWithdrawalTask,
);

void Notifications.registerTaskAsync(NOTIFICATION_WITHDRAWAL_TASK).catch((error) => {
  console.warn("Could not register notification withdrawal task", error);
});
