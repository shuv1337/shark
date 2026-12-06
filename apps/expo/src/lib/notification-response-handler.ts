import type * as Notifications from "expo-notifications";

const DEFAULT_ACTION = "expo.modules.notifications.actions.DEFAULT";
const ESCALATE_ACTION = "HARK_ESCALATE";
const DUPLICATE_WINDOW_MS = 5_000;

function requiresNavigationReadiness(response: Notifications.NotificationResponse): boolean {
  return (
    response.actionIdentifier === DEFAULT_ACTION || response.actionIdentifier === ESCALATE_ACTION
  );
}

/** SecureStore key holding a safe in-app tap destination opened while signed out. */
export const PENDING_TAP_DESTINATION_KEY = "hark.notification.pendingTapDestination";

const SAFE_PENDING_TAP_PATTERN = /^\/(?:inbox-detail|web|pages|oncall)(?:\/|\?|$)/;

/** Accepts only safe internal route paths for post-sign-in replay. */
export function sanitizePendingTapDestination(path: unknown): string | null {
  if (typeof path !== "string") return null;
  if (!SAFE_PENDING_TAP_PATTERN.test(path)) return null;
  if (path.startsWith("//") || path.includes("..")) return null;
  return path;
}

// Cold-launch retrieval and the live listener can report the same tap. Coalesce
// those deliveries, while allowing a later intentional tap to open it again.
export function createNotificationResponseHandler(
  handle: (response: Notifications.NotificationResponse) => Promise<void>,
  now = Date.now,
): (response: Notifications.NotificationResponse) => Promise<void> {
  const recent = new Map<string, { task: Promise<void>; finishedAt: number | null }>();
  return (response) => {
    const id = response.notification.request.identifier;
    if (response.actionIdentifier !== DEFAULT_ACTION || !id) return handle(response);
    const key = `${id}:${response.notification.date}`;
    const previous = recent.get(key);
    if (
      previous &&
      (previous.finishedAt === null || now() - previous.finishedAt < DUPLICATE_WINDOW_MS)
    ) {
      return previous.task;
    }
    for (const [entryKey, entry] of recent) {
      if (entry.finishedAt !== null && now() - entry.finishedAt >= DUPLICATE_WINDOW_MS) {
        recent.delete(entryKey);
      }
    }
    const entry = { task: Promise.resolve(), finishedAt: null as number | null };
    entry.task = Promise.resolve()
      .then(() => handle(response))
      .then(
        () => {
          entry.finishedAt = now();
        },
        (error) => {
          recent.delete(key);
          throw error;
        },
      );
    recent.set(key, entry);
    // Retain a small tap history; pending operations are already bounded by the
    // notification source and are not discarded during their own processing.
    for (const [entryKey, candidate] of recent) {
      if (recent.size <= 64) break;
      if (candidate.finishedAt !== null) recent.delete(entryKey);
    }
    return entry.task;
  };
}

export interface NotificationTapGate {
  /** Routes a live listener delivery through the readiness gate. */
  receiveLive(response: Notifications.NotificationResponse): void;
  /** Routes the cold-launch response through the readiness gate; clears native last-response only after acceptance. */
  receiveLaunch(response: Notifications.NotificationResponse): void;
  /** Updates readiness; when ready, sets the current path right before draining queued taps. */
  setReady(ready: boolean, onBeforeDrain?: () => void): void;
}

/**
 * Shares one readiness gate and one coalescing `createNotificationResponseHandler`
 * across both the live notification listener and the cold-launch response.
 * Responses arriving before fonts, session, and tabs are ready stay queued in
 * the launch slot instead of being dropped while `currentPath` is `"/"`.
 */
export function createNotificationTapGate(options: {
  handle: (response: Notifications.NotificationResponse) => Promise<void>;
  clearLastNotificationResponse?: () => void | Promise<void>;
  now?: () => number;
}): NotificationTapGate {
  const dispatch = createNotificationResponseHandler(options.handle, options.now);
  let ready = false;
  let pending: Array<{ response: Notifications.NotificationResponse; fromLaunch: boolean }> = [];

  const accept = (response: Notifications.NotificationResponse, fromLaunch: boolean) => {
    void dispatch(response)
      .then(() => {
        if (fromLaunch) {
          return options.clearLastNotificationResponse?.();
        }
      })
      .catch(() => {});
  };

  return {
    receiveLive(response) {
      if (!ready && requiresNavigationReadiness(response)) {
        pending.push({ response, fromLaunch: false });
        return;
      }
      accept(response, false);
    },
    receiveLaunch(response) {
      if (!ready && requiresNavigationReadiness(response)) {
        pending.push({ response, fromLaunch: true });
        return;
      }
      accept(response, true);
    },
    setReady(nextReady, onBeforeDrain) {
      ready = nextReady;
      if (!ready || pending.length === 0) return;
      onBeforeDrain?.();
      const queued = pending;
      pending = [];
      for (const item of queued) {
        accept(item.response, item.fromLaunch);
      }
    },
  };
}
