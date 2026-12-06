import {
  HARK_ACKNOWLEDGE_ACTION_ID,
  HARK_APPROVAL_CATEGORY_ID,
  HARK_APPROVE_ACTION_ID,
  HARK_DENY_ACTION_ID,
  HARK_ESCALATE_ACTION_ID,
  HARK_NO_ACTION_ID,
  HARK_PAGE_CATEGORY_ID,
  HARK_REPLY_ACTION_ID,
  HARK_REPLY_CATEGORY_ID,
  HARK_YES_ACTION_ID,
  HARK_YES_NO_CATEGORY_ID,
  type InteractionResponseInput,
} from "@hark/contracts";
import * as Notifications from "expo-notifications";
import { router } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { Linking } from "react-native";
import { api } from "./api";
import { ApiError, QueueFullError } from "./api-error";
import { onDirectoryUserChange, refreshDirectory } from "./app-directory";
import { getCookie } from "./auth";
import { readSecure } from "./device-storage";
import { detailFromNotification, type NotificationDetail } from "./notification-detail";
import { parseSshuvDestination } from "./sshuv-destination";
import { joinCodeFromUrl, oncallTeamFromUrl, pagePushData } from "./teams";

export const DEVICE_ID_KEY = "hark.device.serverId";
const RETRY_QUEUE_KEY = "hark.interaction.responseQueue.v1";
export const MAX_QUEUED_RESPONSES = 20;
/** Upper bound on every queued retry attempt so one hung request cannot stall later answers. */
export const ATTEMPT_TIMEOUT_MS = 10_000;

export { QueueFullError } from "./api-error";

export type InteractionActionInput =
  | { action: "approve" | "deny" | "yes" | "no"; actionDigest: string }
  | { action: "reply"; response: string; actionDigest: string };

interface QueuedResponse {
  interactionId: string;
  input: InteractionActionInput;
  responseToken?: string;
}

export type InteractionActionEvent =
  | { kind: "queued"; interactionId: string; input: InteractionActionInput }
  | { kind: "failed"; interactionId: string; input: InteractionActionInput; error: unknown };

export type PageAckEvent =
  | { kind: "queued"; pageId: string }
  | { kind: "failed"; pageId: string; error: unknown };

let queueGeneration = 0;
let queueMutation = Promise.resolve();
let flushing: Promise<void> | null = null;
let flushRequested = false;

/** Current queue generation; incremented on user switch or `clearInteractionResponses`. */
export function getQueueGeneration(): number {
  return queueGeneration;
}

/** Bumps the queue generation so in-flight flushes from an earlier user stop immediately. */
export function bumpQueueGeneration(): number {
  queueGeneration += 1;
  return queueGeneration;
}

onDirectoryUserChange(() => {
  bumpQueueGeneration();
});

/**
 * Answers given in the app whose own first attempt is still out: already in
 * the queue (so they survive the app being closed or killed), but no flush
 * sends them until that attempt settles or is given up on.
 */
const answering = new Set<string>();

/**
 * Responses taken out of the queue since the current flush pass read it: the
 * pass skips them, so it never sends one that already settled.
 */
let removedSinceRead = new Set<string>();

function withQueueLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = queueMutation.then(operation, operation);
  queueMutation = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

class AttemptTimeoutError extends Error {
  constructor() {
    super("Request timed out");
    this.name = "AttemptTimeoutError";
  }
}

async function withAttemptTimeout<T>(
  promise: Promise<T>,
  timeoutMs = ATTEMPT_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AttemptTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads the persisted interaction queue. Never falls back to `null` on storage
 * read errors (even in simulator preview mode), distinguishing storage
 * failures from missing or malformed JSON (`[]`).
 */
async function readQueue(): Promise<QueuedResponse[]> {
  const value = await readSecure(RETRY_QUEUE_KEY, false);
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is QueuedResponse =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as QueuedResponse).interactionId === "string" &&
      typeof (item as QueuedResponse).input === "object" &&
      (item as QueuedResponse).input !== null &&
      typeof (item as QueuedResponse).input.actionDigest === "string",
  );
}

async function writeQueue(queue: QueuedResponse[]): Promise<void> {
  if (queue.length === 0) {
    await SecureStore.deleteItemAsync(RETRY_QUEUE_KEY);
    return;
  }
  await SecureStore.setItemAsync(RETRY_QUEUE_KEY, JSON.stringify(queue));
}

async function enqueue(response: QueuedResponse): Promise<QueuedResponse> {
  flushRequested = true;
  return withQueueLock(async () => {
    const queue = await readQueue();
    const existing = queue.find((item) => item.interactionId === response.interactionId);
    if (existing) return existing;
    if (queue.length >= MAX_QUEUED_RESPONSES) throw new QueueFullError();
    queue.push(response);
    await writeQueue(queue);
    return response;
  });
}

function isTerminalApiError(error: unknown): boolean {
  return error instanceof ApiError && [400, 404, 409].includes(error.status);
}

type ActionStateListener = (event: InteractionActionEvent) => void;
const actionStateListeners = new Set<ActionStateListener>();

/** Observes real persistence outcomes of notification-action submissions. */
export function onInteractionActionState(listener: ActionStateListener): () => void {
  actionStateListeners.add(listener);
  return () => {
    actionStateListeners.delete(listener);
  };
}

function emitActionState(event: InteractionActionEvent): void {
  for (const listener of actionStateListeners) listener(event);
}

type PageAckStateListener = (event: PageAckEvent) => void;
const pageAckStateListeners = new Set<PageAckStateListener>();

/** Observes real persistence outcomes of on-call page acknowledgement submissions. */
export function onPageAckState(listener: PageAckStateListener): () => void {
  pageAckStateListeners.add(listener);
  return () => {
    pageAckStateListeners.delete(listener);
  };
}

function emitPageAckState(event: PageAckEvent): void {
  for (const listener of pageAckStateListeners) listener(event);
}

async function submitOrQueue(response: QueuedResponse): Promise<void> {
  let persisted: QueuedResponse;
  try {
    persisted = await enqueue(response);
  } catch (error) {
    emitActionState({
      kind: "failed",
      interactionId: response.interactionId,
      input: response.input,
      error,
    });
    throw error;
  }
  emitActionState({
    kind: "queued",
    interactionId: persisted.interactionId,
    input: persisted.input,
  });
  await flushInteractionResponses();
}

export async function submitInteractionResponse(
  interactionId: string,
  input: InteractionActionInput,
): Promise<void> {
  await submitOrQueue({ interactionId, input });
}

/** Compatibility alias used by the durable inbox detail screen. */
export async function submitInboxInteraction(
  interactionId: string,
  input: InteractionActionInput,
): Promise<void> {
  await submitInteractionResponse(interactionId, input);
}

/**
 * An answer given in the app, saved in the queue before it is sent so it
 * survives the app being closed or killed while the request is out. It
 * replaces any answer queued earlier for the same request, and rejects with
 * `QueueFullError` instead of evicting an earlier accepted entry. Flushes
 * leave it alone until `leaveAnswerToQueue` or `removeQueuedAnswer`.
 */
export async function saveAnswerBeforeSending(
  interactionId: string,
  input: InteractionActionInput,
  expectedGeneration?: number,
): Promise<void> {
  if (expectedGeneration !== undefined && expectedGeneration !== queueGeneration) {
    throw new Error("Session changed before answer could be saved.");
  }
  answering.add(interactionId);
  try {
    await withQueueLock(async () => {
      if (expectedGeneration !== undefined && expectedGeneration !== queueGeneration) {
        throw new Error("Session changed before answer could be saved.");
      }
      const queue = await readQueue();
      const rest = queue.filter((item) => item.interactionId !== interactionId);
      if (rest.length >= MAX_QUEUED_RESPONSES) throw new QueueFullError();
      await writeQueue([...rest, { interactionId, input }]);
    });
  } catch (error) {
    answering.delete(interactionId);
    throw error;
  }
}

/**
 * The app's own attempt got no response (no connection, or none in time): the
 * saved answer is the queue's to send now (on launch, on return to the app,
 * every 30 s), starting at once.
 */
export function leaveAnswerToQueue(interactionId: string): void {
  answering.delete(interactionId);
  flushRequested = true;
  void flushInteractionResponses().catch(() => {});
}

/** Releases an in-flight `answering` marker when an in-app send aborts before posting. */
export function releaseAnswering(interactionId: string): void {
  answering.delete(interactionId);
}

/**
 * The server settled the answer (took it, or refused it and the person was
 * told): it leaves the queue, and a flush pass that read it before is told to
 * skip it.
 */
export async function removeQueuedAnswer(interactionId: string): Promise<void> {
  try {
    await withQueueLock(async () => {
      const queue = await readQueue();
      const rest = queue.filter((item) => item.interactionId !== interactionId);
      if (rest.length !== queue.length) await writeQueue(rest);
      removedSinceRead.add(interactionId);
    });
  } finally {
    answering.delete(interactionId);
  }
}

/**
 * Calls `visit` with the answers waiting in the queue (not the ones the app is
 * still sending itself), inside the queue's lock: anything `visit` marks
 * happens before the queue can deliver one and report it.
 */
export async function visitQueuedAnswers(
  visit: (answers: readonly { interactionId: string; input: InteractionActionInput }[]) => void,
): Promise<void> {
  await withQueueLock(async () => {
    const queue = await readQueue();
    visit(queue.filter((item) => !answering.has(item.interactionId)));
  });
}

/**
 * In memory only: the queue's verdict on each response it finishes — the server
 * took it (`delivered`), or refused it with a terminal error (`error`).
 */
type QueuedResponseListener = (interactionId: string, delivered: boolean, error?: unknown) => void;
const queuedResponseListeners = new Set<QueuedResponseListener>();

export function onQueuedResponseDone(listener: QueuedResponseListener): () => void {
  queuedResponseListeners.add(listener);
  return () => {
    queuedResponseListeners.delete(listener);
  };
}

export async function flushInteractionResponses(): Promise<void> {
  if (flushing) {
    flushRequested = true;
    return flushing;
  }
  const task = (async () => {
    // Entries that timed out or failed transiently in this flush stay queued
    // for the next flush without blocking or double-retrying within this pass.
    let failedInFlush = new Set<string>();
    let lastGeneration = queueGeneration;
    while (true) {
      flushRequested = false;
      const generation = queueGeneration;
      if (generation !== lastGeneration) {
        failedInFlush = new Set();
        lastGeneration = generation;
      }
      const deviceId = await readSecure(DEVICE_ID_KEY);
      if (generation !== queueGeneration) {
        if (flushRequested) continue;
        return;
      }
      if (!deviceId) return;
      const queue = await withQueueLock(() => {
        if (generation !== queueGeneration) return Promise.resolve<QueuedResponse[] | null>(null);
        removedSinceRead = new Set();
        return readQueue();
      });
      if (queue === null || generation !== queueGeneration) {
        if (flushRequested) continue;
        return;
      }
      if (queue.length === 0) {
        if (flushRequested) continue;
        return;
      }
      const completed = new Set<string>();
      const delivered = new Set<string>();
      const terminalErrors = new Map<string, unknown>();
      let abortedByGeneration = false;
      for (const response of queue) {
        if (generation !== queueGeneration) {
          abortedByGeneration = true;
          break;
        }
        // The app's own attempt is still out, already settled, or already failed this pass.
        if (answering.has(response.interactionId)) continue;
        if (removedSinceRead.has(response.interactionId)) continue;
        if (failedInFlush.has(response.interactionId)) continue;
        try {
          if (response.responseToken) {
            await withAttemptTimeout(
              api.respondToInteractionWithToken(response.interactionId, {
                ...response.input,
                responseToken: response.responseToken,
                deviceId,
              }),
            );
          } else {
            if (!getCookie()) continue;
            const input: InteractionResponseInput = { ...response.input, deviceId };
            await withAttemptTimeout(api.respondToInteraction(response.interactionId, input));
          }
          if (generation !== queueGeneration) {
            abortedByGeneration = true;
            break;
          }
          completed.add(response.interactionId);
          delivered.add(response.interactionId);
        } catch (error) {
          if (generation !== queueGeneration) {
            abortedByGeneration = true;
            break;
          }
          if (isTerminalApiError(error)) {
            completed.add(response.interactionId);
            terminalErrors.set(response.interactionId, error);
          } else {
            failedInFlush.add(response.interactionId);
          }
        }
      }
      if (abortedByGeneration || generation !== queueGeneration) {
        if (flushRequested) continue;
        return;
      }
      if (completed.size === 0) {
        // `failedInFlush` prevents double-retrying timed-out entries while letting
        // answers added during this pass flush immediately instead of waiting 30 s.
        if (flushRequested) continue;
        return;
      }
      const removed = await withQueueLock(async () => {
        if (generation !== queueGeneration) return false;
        const current = await readQueue();
        await writeQueue(current.filter((response) => !completed.has(response.interactionId)));
        return true;
      });
      if (!removed || generation !== queueGeneration) {
        if (flushRequested) continue;
        return;
      }
      for (const interactionId of completed) {
        if (generation !== queueGeneration) {
          if (flushRequested) break;
          return;
        }
        const ok = delivered.has(interactionId);
        const error = terminalErrors.get(interactionId);
        for (const listener of queuedResponseListeners) {
          if (generation !== queueGeneration) break;
          listener(interactionId, ok, error);
        }
      }
      if (generation !== queueGeneration) {
        if (flushRequested) continue;
        return;
      }
      if (getCookie()) {
        void refreshDirectory().catch(() => {});
      }
      // Continue immediately so work enqueued during this pass cannot be stranded.
    }
  })();
  flushing = task;
  try {
    await task;
  } finally {
    if (flushing === task) flushing = null;
  }
}

export async function clearInteractionResponses(): Promise<void> {
  bumpQueueGeneration();
  await withQueueLock(async () => {
    answering.clear();
    removedSinceRead.clear();
    await SecureStore.deleteItemAsync(RETRY_QUEUE_KEY);
    await SecureStore.deleteItemAsync(PAGE_ACK_QUEUE_KEY);
  });
}

// On-call page acknowledgements from the lock screen use their own queue so
// the interaction queue's shape (and its stored data) stays unchanged.
const PAGE_ACK_QUEUE_KEY = "hark.page.ackQueue.v1";

interface QueuedPageAck {
  pageId: string;
  responseToken?: string;
}

/**
 * Reads the persisted page acknowledgement queue. Never falls back to `null`
 * on storage read errors (even in simulator preview mode), while treating
 * missing or malformed stored data as empty.
 */
async function readPageAckQueue(): Promise<QueuedPageAck[]> {
  const value = await readSecure(PAGE_ACK_QUEUE_KEY, false);
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is QueuedPageAck =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as QueuedPageAck).pageId === "string",
  );
}

async function writePageAckQueue(queue: QueuedPageAck[]): Promise<void> {
  if (queue.length === 0) {
    await SecureStore.deleteItemAsync(PAGE_ACK_QUEUE_KEY);
    return;
  }
  await SecureStore.setItemAsync(PAGE_ACK_QUEUE_KEY, JSON.stringify(queue));
}

let pageFlush: Promise<void> | null = null;
let pageFlushRequested = false;

/** Sends queued page acknowledgements; 400/404/409 (e.g. already claimed) are final. */
async function flushPageAcks(): Promise<void> {
  let failedInFlush = new Set<string>();
  let lastGeneration = queueGeneration;
  while (true) {
    pageFlushRequested = false;
    const generation = queueGeneration;
    if (generation !== lastGeneration) {
      failedInFlush = new Set();
      lastGeneration = generation;
    }
    const queue = await withQueueLock(() => {
      if (generation !== queueGeneration) return Promise.resolve<QueuedPageAck[] | null>(null);
      return readPageAckQueue();
    });
    if (queue === null || generation !== queueGeneration) {
      if (pageFlushRequested) continue;
      return;
    }
    if (queue.length === 0) {
      if (pageFlushRequested) continue;
      return;
    }
    const completed = new Set<string>();
    let abortedByGeneration = false;
    for (const ack of queue) {
      if (generation !== queueGeneration) {
        abortedByGeneration = true;
        break;
      }
      if (failedInFlush.has(ack.pageId)) continue;
      try {
        if (ack.responseToken) {
          await withAttemptTimeout(api.acknowledgePageWithToken(ack.pageId, ack.responseToken));
        } else {
          if (!getCookie()) continue;
          await withAttemptTimeout(api.acknowledgePage(ack.pageId));
        }
        if (generation !== queueGeneration) {
          abortedByGeneration = true;
          break;
        }
        completed.add(ack.pageId);
      } catch (error) {
        if (generation !== queueGeneration) {
          abortedByGeneration = true;
          break;
        }
        if (isTerminalApiError(error)) completed.add(ack.pageId);
        else failedInFlush.add(ack.pageId);
      }
    }
    if (abortedByGeneration || generation !== queueGeneration) {
      if (pageFlushRequested) continue;
      return;
    }
    if (completed.size === 0) {
      if (pageFlushRequested) continue;
      return;
    }
    const removed = await withQueueLock(async () => {
      if (generation !== queueGeneration) return false;
      const current = await readPageAckQueue();
      await writePageAckQueue(current.filter((ack) => !completed.has(ack.pageId)));
      return true;
    });
    if (!removed || generation !== queueGeneration) {
      if (pageFlushRequested) continue;
      return;
    }
    if (getCookie()) {
      void refreshDirectory().catch(() => {});
    }
    if (!pageFlushRequested) return;
  }
}

export async function flushPageAcknowledgements(): Promise<void> {
  if (pageFlush) {
    pageFlushRequested = true;
    return pageFlush;
  }
  const task = flushPageAcks();
  pageFlush = task;
  try {
    await task;
  } finally {
    if (pageFlush === task) pageFlush = null;
  }
}

export async function submitPageAcknowledgement(ack: QueuedPageAck): Promise<void> {
  pageFlushRequested = true;
  try {
    await withQueueLock(async () => {
      const queue = await readPageAckQueue();
      if (queue.some((item) => item.pageId === ack.pageId)) return;
      if (queue.length >= MAX_QUEUED_RESPONSES) {
        throw new QueueFullError("Too many page acknowledgements are waiting to be sent.");
      }
      queue.push(ack);
      await writePageAckQueue(queue);
    });
  } catch (error) {
    emitPageAckState({ kind: "failed", pageId: ack.pageId, error });
    throw error;
  }
  emitPageAckState({ kind: "queued", pageId: ack.pageId });
  await flushPageAcknowledgements();
}

export async function registerInteractionCategories(): Promise<void> {
  const opensAuthenticatedApp = {
    isAuthenticationRequired: true,
    opensAppToForeground: true,
  };
  await Promise.all([
    Notifications.setNotificationCategoryAsync(HARK_APPROVAL_CATEGORY_ID, [
      {
        identifier: HARK_APPROVE_ACTION_ID,
        buttonTitle: "Approve",
        options: opensAuthenticatedApp,
      },
      {
        identifier: HARK_DENY_ACTION_ID,
        buttonTitle: "Deny",
        options: { ...opensAuthenticatedApp, isDestructive: true },
      },
    ]),
    Notifications.setNotificationCategoryAsync(HARK_REPLY_CATEGORY_ID, [
      {
        identifier: HARK_REPLY_ACTION_ID,
        buttonTitle: "Reply",
        textInput: { submitButtonTitle: "Send", placeholder: "Reply" },
        // Inline replies must remain in the notification UI. Foreground and
        // authentication flags prevent the lock-screen text field from appearing.
        options: {
          isAuthenticationRequired: false,
          opensAppToForeground: false,
        },
      },
    ]),
    Notifications.setNotificationCategoryAsync(HARK_YES_NO_CATEGORY_ID, [
      {
        identifier: HARK_YES_ACTION_ID,
        buttonTitle: "Yes",
        options: opensAuthenticatedApp,
      },
      {
        identifier: HARK_NO_ACTION_ID,
        buttonTitle: "No",
        options: { ...opensAuthenticatedApp, isDestructive: true },
      },
    ]),
    Notifications.setNotificationCategoryAsync(HARK_PAGE_CATEGORY_ID, [
      {
        identifier: HARK_ACKNOWLEDGE_ACTION_ID,
        buttonTitle: "Acknowledge",
        options: opensAuthenticatedApp,
      },
      {
        identifier: HARK_ESCALATE_ACTION_ID,
        buttonTitle: "Escalate",
        options: opensAuthenticatedApp,
      },
    ]),
  ]);
}

/** Where an in-app notification tap goes: a route in the router's object form. */
export type NotificationDestination =
  | { pathname: "/pages/[id]"; params: { id: string; intent?: "escalate" } }
  | { pathname: "/join/[code]"; params: { code: string } }
  | { pathname: "/oncall"; params: { team?: string } };

/**
 * How an in-app notification tap navigates. The root layout installs
 * `src/lib/navigation.ts`'s `goTo` so taps never open inside or under a sheet
 * and never stack a second tab navigator. External SSHuv destinations bypass
 * this and call `Linking.openURL` directly.
 */
export interface NotificationNavigation {
  open(destination: NotificationDestination): void | Promise<void>;
}

const defaultNotificationNavigation: NotificationNavigation = {
  open: (destination) => router.push(destination as never),
};

let notificationNavigation: NotificationNavigation = defaultNotificationNavigation;

export function setNotificationNavigation(navigation?: NotificationNavigation): void {
  notificationNavigation = navigation ?? defaultNotificationNavigation;
}

function openDestination(destination: NotificationDestination): void {
  try {
    void Promise.resolve(notificationNavigation.open(destination)).catch(() => {});
  } catch {
    // Best-effort navigation; destination remains reachable from the app.
  }
}

function openPage(pageId: string, intent?: "escalate"): void {
  openDestination({
    pathname: "/pages/[id]",
    params: { id: pageId, ...(intent ? { intent } : {}) },
  });
}

function openJoin(code: string): void {
  openDestination({ pathname: "/join/[code]", params: { code } });
}

function openOncall(teamId: string): void {
  openDestination({ pathname: "/oncall", params: teamId ? { team: teamId } : {} });
}

/** Handles taps and actions on on-call pages; returns false for other pushes. */
async function handlePageResponse(response: Notifications.NotificationResponse): Promise<boolean> {
  const page = pagePushData(response.notification.request.content.data);
  if (!page) return false;
  if (response.actionIdentifier === HARK_ACKNOWLEDGE_ACTION_ID) {
    await submitPageAcknowledgement(page);
    return true;
  }
  // Escalating changes who gets woken up, so it is confirmed on the page screen.
  openPage(
    page.pageId,
    response.actionIdentifier === HARK_ESCALATE_ACTION_ID ? "escalate" : undefined,
  );
  return true;
}

export async function handleNotificationResponse(
  response: Notifications.NotificationResponse,
  onOpenDetail?: (detail: NotificationDetail) => void,
  sshuvLinkPrefix = process.env.EXPO_PUBLIC_SSHUV_LINK_PREFIX,
): Promise<void> {
  const data = response.notification.request.content.data as
    | { interactionId?: string; actionDigest?: string; responseToken?: string; url?: string }
    | undefined;
  if (await handlePageResponse(response)) return;
  if (response.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER) {
    // Team invites open the in-app join screen instead of the browser.
    const joinCode = joinCodeFromUrl(data?.url);
    if (joinCode) {
      openJoin(joinCode);
      return;
    }
    // On-call override notices open the on-call screen for their team.
    const oncallTeam = oncallTeamFromUrl(data?.url);
    if (oncallTeam !== null) {
      openOncall(oncallTeam);
      return;
    }
    const destination = parseSshuvDestination(data?.url, sshuvLinkPrefix);
    if (destination) {
      try {
        await Linking.openURL(destination.url);
        return;
      } catch {
        // Opening is best effort; keep the durable SHark detail available.
      }
    }
    const detail = detailFromNotification(response.notification);
    if (detail && onOpenDetail) {
      onOpenDetail(detail);
      return;
    }
    // Only the validated SSHuv branch above may open external URLs.
    return;
  }
  if (!data?.interactionId || !data.actionDigest) return;

  let input: InteractionActionInput | undefined;
  if (response.actionIdentifier === HARK_APPROVE_ACTION_ID) {
    input = { action: "approve", actionDigest: data.actionDigest };
  } else if (response.actionIdentifier === HARK_DENY_ACTION_ID) {
    input = { action: "deny", actionDigest: data.actionDigest };
  } else if (response.actionIdentifier === HARK_REPLY_ACTION_ID && response.userText?.trim()) {
    input = {
      action: "reply",
      response: response.userText.trim(),
      actionDigest: data.actionDigest,
    };
  } else if (response.actionIdentifier === HARK_YES_ACTION_ID) {
    input = { action: "yes", actionDigest: data.actionDigest };
  } else if (response.actionIdentifier === HARK_NO_ACTION_ID) {
    input = { action: "no", actionDigest: data.actionDigest };
  }
  if (input) {
    await submitOrQueue({
      interactionId: data.interactionId,
      input,
      ...(data.responseToken ? { responseToken: data.responseToken } : {}),
    });
  }
}
