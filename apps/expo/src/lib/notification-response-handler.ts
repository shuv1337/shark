import type * as Notifications from "expo-notifications";
import { QueueFullError } from "./api-error";

const DEFAULT_ACTION = "expo.modules.notifications.actions.DEFAULT";
const ESCALATE_ACTION = "HARK_ESCALATE";
const DUPLICATE_WINDOW_MS = 5_000;

/** Exact local-notification copy posted when a background notification action hits a full retry queue. */
export const QUEUE_FULL_NOTIFICATION_BODY = "Not sent: too many answers waiting — open SHark";

export interface QueueFullAlertRuntime {
  isForeground: () => boolean;
  alert: (title: string, message: string) => void;
  scheduleLocalNotification: (content: { title: string; body: string }) => Promise<unknown>;
}

/**
 * Surfaces a `QueueFullError` raised by any notification action (Approve/Deny,
 * Yes/No, inline Reply, or page ack): shows an app-level alert when SHark is
 * in the foreground, or schedules a local notification when handled in the
 * background (such as lock-screen inline reply).
 */
export async function handleQueueFullActionError(
  error: unknown,
  runtime: QueueFullAlertRuntime,
): Promise<boolean> {
  if (!(error instanceof QueueFullError)) return false;
  if (runtime.isForeground()) {
    runtime.alert("Not Sent", error.message);
  } else {
    await runtime
      .scheduleLocalNotification({
        title: "Not Sent",
        body: QUEUE_FULL_NOTIFICATION_BODY,
      })
      .catch(() => {});
  }
  return true;
}

/** Notification actions that navigate UI and must wait for readiness and be deduplicated. */
const NAVIGATING_ACTIONS: ReadonlySet<string> = new Set([DEFAULT_ACTION, ESCALATE_ACTION]);

export function requiresNavigationReadiness(response: Notifications.NotificationResponse): boolean {
  return NAVIGATING_ACTIONS.has(response.actionIdentifier);
}

/**
 * Returns whether a notification-triggered in-app destination should open.
 * Signed-out taps are intentionally dropped (no navigation, no persistence) to
 * match upstream, except team invites (`/join/…`) which own their own
 * `PENDING_JOIN_CODE_KEY` resume flow.
 */
export function shouldOpenNotificationDestination(path: string, signedIn: boolean): boolean {
  return signedIn || path.startsWith("/join/");
}

export interface NotificationTapGateReadinessInput {
  navigatorReady: boolean;
  cleanupPending: boolean;
  sessionPending: boolean;
  exchangePending: boolean;
  hasEffectiveSession: boolean;
  isSimulatorPreview: boolean;
  inAppReady: boolean;
}

/**
 * Determines whether the notification tap gate may drain queued navigating taps.
 *
 * Must stay `false` while startup local cleanup is running or while an Apple
 * sign-in exchange (live `inProgress` or launch marker reconciliation/rollback)
 * is unresolved — so taps arriving during exchange are held, then delivered on
 * confirmed sign-in or dropped by the signed-out policy after rollback.
 */
export function isNotificationTapGateReady(input: NotificationTapGateReadinessInput): boolean {
  if (!input.navigatorReady || input.cleanupPending || input.exchangePending) {
    return false;
  }
  const signedOut =
    !input.isSimulatorPreview && !input.sessionPending && !input.hasEffectiveSession;
  return signedOut || input.inAppReady;
}

// Cold-launch retrieval and the live listener can report the same navigating
// tap/action. Coalesce those deliveries by notification id + date + action,
// while allowing a later intentional tap to open it again.
export function createNotificationResponseHandler(
  handle: (response: Notifications.NotificationResponse) => Promise<void>,
  now = Date.now,
): (response: Notifications.NotificationResponse) => Promise<void> {
  const recent = new Map<string, { task: Promise<void>; finishedAt: number | null }>();
  return (response) => {
    const id = response.notification.request.identifier;
    if (!requiresNavigationReadiness(response) || !id) return handle(response);
    const key = `${id}:${response.notification.date}:${response.actionIdentifier}`;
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
  /** Drops any queued navigating taps/escalations and clears the native last-response cache. */
  clearPending(): void;
}

const tapGateResetters = new Set<() => void>();

/** Registers a mounted tap gate so sign-out and account deletion can clear queued taps/escalations. */
export function registerNotificationTapGateReset(reset: () => void): () => void {
  tapGateResetters.add(reset);
  return () => {
    tapGateResetters.delete(reset);
  };
}

/** Clears pending queued notification taps/escalations across all active tap gates. */
export function clearPendingNotificationTaps(): void {
  for (const reset of tapGateResetters) reset();
}

export interface NotificationTapContext {
  /** False once the account generation has changed or `clearPending()` ran after acceptance. */
  isCurrent: () => boolean;
}

/**
 * Shares one readiness gate and one coalescing `createNotificationResponseHandler`
 * across both the live notification listener and the cold-launch response.
 * Navigating actions arriving before fonts, session, and tabs are ready stay
 * queued in the launch slot instead of being dropped while `currentPath` is `"/"`.
 */
export function createNotificationTapGate(options: {
  handle: (
    response: Notifications.NotificationResponse,
    context: NotificationTapContext,
  ) => Promise<void>;
  clearLastNotificationResponse?: () => void | Promise<void>;
  onError?: (error: unknown, response: Notifications.NotificationResponse) => void | Promise<void>;
  getGeneration?: () => number;
  onClear?: () => void;
  now?: () => number;
}): NotificationTapGate {
  let clearSeq = 0;
  const contexts = new WeakMap<Notifications.NotificationResponse, NotificationTapContext>();
  const dispatch = createNotificationResponseHandler(
    (response) => options.handle(response, contexts.get(response) ?? { isCurrent: () => true }),
    options.now,
  );
  let ready = false;
  let pending: Array<{ response: Notifications.NotificationResponse; fromLaunch: boolean }> = [];

  const accept = (response: Notifications.NotificationResponse, fromLaunch: boolean) => {
    const acceptedGeneration = options.getGeneration?.();
    const acceptedClearSeq = clearSeq;
    const context: NotificationTapContext = {
      isCurrent: () =>
        acceptedClearSeq === clearSeq &&
        (options.getGeneration === undefined || options.getGeneration() === acceptedGeneration),
    };
    contexts.set(response, context);
    void dispatch(response)
      .then(() => {
        if (fromLaunch && context.isCurrent()) {
          return options.clearLastNotificationResponse?.();
        }
      })
      .catch((error: unknown) => {
        if (options.onError) {
          void Promise.resolve(options.onError(error, response)).catch(() => {});
        }
      });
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
    clearPending() {
      clearSeq += 1;
      pending = [];
      options.onClear?.();
      void Promise.resolve(options.clearLastNotificationResponse?.()).catch(() => {});
    },
  };
}
