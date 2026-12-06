import type { InboxInteractionDto } from "@hark/contracts";
import { useSyncExternalStore } from "react";
import { ANSWER_LABELS } from "../components/inbox/format";
import { api } from "./api";
import { ApiError, isDeviceNotFoundError } from "./api-error";
import { onDirectoryUserChange } from "./app-directory";
import { readSecure } from "./device-storage";
import {
  DEVICE_ID_KEY,
  flushInteractionResponses,
  getQueueGeneration,
  leaveAnswerToQueue,
  onQueuedResponseDone,
  releaseAnswering,
  removeQueuedAnswer,
  saveAnswerBeforeSending,
  visitQueuedAnswers,
} from "./interactions";
import {
  bindNotificationReadQueueGeneration,
  resetNotificationReadQueue,
} from "./notification-read-queue";

/**
 * Per-user in-memory inbox cache: hands a request from the Inbox to the Reply
 * sheet, holds unsent reply drafts, and remembers which requests stopped
 * waiting while the Inbox showed them so rows settle in place. Scoped by user
 * and generation so sign-out or account switches never leak or apply stale
 * async results.
 */

export interface CachedInteraction {
  interaction: InboxInteractionDto;
  /** The project the Inbox matched it to, for the sheet's context line. */
  projectName: string | null;
}

export type RequestAnswer = "approve" | "deny" | "yes" | "no" | "reply";

/**
 * Why an answer waits in the retry queue: no response at all (no connection),
 * or none within `ANSWER_WAIT_MS` (a connection that hangs).
 */
export type QueueReason = "offline" | "slow";

/**
 * Why a request the Inbox shows stopped waiting: answered here, answered here
 * without a connection (the answer waits in the retry queue), answered on
 * another device, past its expiry, withdrawn by whoever asked (when confirmed
 * by a terminal status), or gone/unknown.
 */
export type RequestOutcome =
  | { kind: "answered"; answer: RequestAnswer }
  | { kind: "queued"; answer: RequestAnswer; reason: QueueReason }
  | { kind: "answeredElsewhere"; result: string }
  | { kind: "expired" }
  | { kind: "withdrawn" }
  | { kind: "gone" };

/** A request that stopped waiting while on screen, still shown in place in the Inbox. */
export interface SettledRequest {
  interaction: InboxInteractionDto;
  outcome: RequestOutcome;
}

export interface TerminalInteractionRecord {
  status: string;
  response?: string | null;
  respondingDeviceId?: string | null;
}

interface QueuedAnswerEntry {
  interaction: InboxInteractionDto;
  answer: RequestAnswer;
  responseText?: string;
  deviceId?: string;
}

const interactions = new Map<string, CachedInteraction>();
/** Answers given here that wait in the retry queue, until it sends or drops them. */
const queuedAnswers = new Map<string, QueuedAnswerEntry>();
/** Metadata for the latest in-app send attempt per interaction (payload + device). */
const attemptMeta = new Map<string, { responseText?: string; deviceId?: string }>();
/** Known terminal interaction records returned in 409 bodies. */
const terminalRecords = new Map<string, TerminalInteractionRecord>();
const drafts = new Map<string, string>();
let handled: ReadonlySet<string> = new Set();
let settled: ReadonlyMap<string, SettledRequest> = new Map();
const listeners = new Set<() => void>();
const failureListeners = new Set<(error: unknown) => void>();

/**
 * Answers whose first attempt got no response within `ANSWER_WAIT_MS`: the
 * request is still out and may yet arrive; resolves true if it did.
 */
const lateAttempts = new Map<string, Promise<boolean>>();

/** How long a refused retry waits for a late first attempt to finish. */
export const LATE_ATTEMPT_WAIT_MS = 30_000;

let activeUserId: string | null = null;
let cacheGeneration = 0;
let pendingNotify = false;

bindNotificationReadQueueGeneration(() => cacheGeneration);

function notify() {
  pendingNotify = false;
  for (const listener of listeners) listener();
}

/** Flushes deferred notifications after a synchronous render-time `setInboxCacheUser(..., { notify: false })`. */
export function flushInboxCacheNotifications(): void {
  if (pendingNotify) notify();
}

function emitQueuedFailure(error: unknown) {
  for (const listener of failureListeners) listener(error);
}

/** Subscribes to non-terminal queued answer failures (e.g. digest mismatch 409, unregistered device 404). */
export function onQueuedAnswerFailure(listener: (error: unknown) => void): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

/** Current cache generation; incremented whenever the active user changes or cache resets. */
export function getInboxCacheGeneration(): number {
  return cacheGeneration;
}

/**
 * Clears every module-level inbox map/set and bumps the generation so any
 * outstanding refresh/send/retry callbacks from an earlier session are ignored.
 */
export function resetInboxCache(options?: { notify?: boolean }): void {
  cacheGeneration += 1;
  resetNotificationReadQueue();
  interactions.clear();
  queuedAnswers.clear();
  attemptMeta.clear();
  terminalRecords.clear();
  drafts.clear();
  lateAttempts.clear();
  handled = new Set();
  settled = new Map();
  if (options?.notify === false) {
    pendingNotify = true;
  } else {
    notify();
  }
}

/** Switches the active user scope, resetting the cache whenever the user changes. */
export function setInboxCacheUser(userId: string | null, options?: { notify?: boolean }): void {
  if (userId === activeUserId) return;
  activeUserId = userId;
  resetInboxCache(options);
}

onDirectoryUserChange((userId, options) => setInboxCacheUser(userId, options));

/** Called by the Inbox right before it opens the Reply sheet. */
export function rememberInteraction(
  interaction: InboxInteractionDto,
  projectName: string | null,
): void {
  interactions.set(interaction.id, { interaction, projectName });
}

export function cachedInteraction(id: string): CachedInteraction | null {
  return interactions.get(id) ?? null;
}

/**
 * Called once a response was sent for this request. The Inbox keeps the row
 * where it is and shows the answer in place of its buttons until
 * `clearSettledRequests()`.
 */
export function markInteractionHandled(
  interaction: InboxInteractionDto,
  answer: RequestAnswer,
  expectedGeneration?: number,
): void {
  if (expectedGeneration !== undefined && expectedGeneration !== cacheGeneration) return;
  const { id } = interaction;
  if (handled.has(id)) return;
  handled = new Set([...handled, id]);
  settled = new Map([...settled, [id, { interaction, outcome: { kind: "answered", answer } }]]);
  interactions.delete(id);
  drafts.delete(id);
  attemptMeta.delete(id);
  notify();
}

/**
 * Called when an answer given here got no response from the server (or was
 * queued by a notification action) and waits in the retry queue: the row keeps
 * its place and says it will be sent; once the queue sends or refuses it, the
 * row shows the real outcome.
 */
export function markInteractionQueued(
  interaction: InboxInteractionDto,
  answer: RequestAnswer,
  reason: QueueReason,
  meta?: { responseText?: string; deviceId?: string; expectedGeneration?: number },
): void {
  if (meta?.expectedGeneration !== undefined && meta.expectedGeneration !== cacheGeneration) return;
  const { id } = interaction;
  if (handled.has(id)) return;
  const recorded = attemptMeta.get(id);
  handled = new Set([...handled, id]);
  settled = new Map([
    ...settled,
    [id, { interaction, outcome: { kind: "queued", answer, reason } }],
  ]);
  queuedAnswers.set(id, {
    interaction,
    answer,
    responseText: meta?.responseText ?? recorded?.responseText,
    deviceId: meta?.deviceId ?? recorded?.deviceId,
  });
  interactions.delete(id);
  drafts.delete(id);
  notify();
}

/** A row still on screen takes its real outcome (a queued answer resolved). */
function resettle(request: SettledRequest, generation: number): void {
  if (generation !== cacheGeneration) return;
  if (!settled.has(request.interaction.id)) return;
  settled = new Map([...settled, [request.interaction.id, request]]);
  notify();
}

function restoreButtons(interactionId: string, generation: number): void {
  if (generation !== cacheGeneration) return;
  handled = new Set([...handled].filter((id) => id !== interactionId));
  settled = new Map([...settled].filter(([id]) => id !== interactionId));
  attemptMeta.delete(interactionId);
  notify();
}

function terminalFromError(error: unknown): TerminalInteractionRecord | null {
  if (!(error instanceof ApiError) || !error.body) return null;
  const raw = error.body.interaction;
  if (typeof raw !== "object" || raw === null) {
    if (typeof error.body.status === "string") {
      return { status: error.body.status };
    }
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.status !== "string") return null;
  return {
    status: record.status,
    response:
      typeof record.response === "string" || record.response === null ? record.response : undefined,
    respondingDeviceId:
      typeof record.respondingDeviceId === "string" || record.respondingDeviceId === null
        ? record.respondingDeviceId
        : undefined,
  };
}

function statusToAnswer(status: string): RequestAnswer | null {
  switch (status) {
    case "approved":
      return "approve";
    case "denied":
      return "deny";
    case "yes":
      return "yes";
    case "no":
      return "no";
    case "replied":
      return "reply";
    default:
      return null;
  }
}

/** Converts a known server terminal interaction record into a `RequestOutcome`. */
export function outcomeFromTerminal(terminal: TerminalInteractionRecord): RequestOutcome {
  const answer = statusToAnswer(terminal.status);
  if (answer) return { kind: "answeredElsewhere", result: ANSWER_LABELS[answer] };
  if (terminal.status === "expired") return { kind: "expired" };
  if (terminal.status === "canceled" || terminal.status === "withdrawn") {
    return { kind: "withdrawn" };
  }
  return { kind: "gone" };
}

function terminalMatchesQueued(
  terminal: TerminalInteractionRecord,
  queued: QueuedAnswerEntry,
): boolean {
  if (statusToAnswer(terminal.status) !== queued.answer) return false;
  if (queued.answer === "reply") {
    // Only confirm "Reply sent" when text matches AND both device IDs are present and equal.
    return (
      queued.responseText !== undefined &&
      terminal.response === queued.responseText &&
      Boolean(queued.deviceId) &&
      Boolean(terminal.respondingDeviceId) &&
      terminal.respondingDeviceId === queued.deviceId
    );
  }
  if (
    queued.deviceId &&
    terminal.respondingDeviceId &&
    terminal.respondingDeviceId !== queued.deviceId
  ) {
    return false;
  }
  return true;
}

function outcomeForUnmatchedReply(
  terminal: TerminalInteractionRecord,
  queued: QueuedAnswerEntry,
): RequestOutcome {
  if (statusToAnswer(terminal.status) !== "reply") return outcomeFromTerminal(terminal);
  const differentDevice =
    Boolean(queued.deviceId) &&
    Boolean(terminal.respondingDeviceId) &&
    terminal.respondingDeviceId !== queued.deviceId;
  const differentText =
    queued.responseText !== undefined &&
    terminal.response !== undefined &&
    terminal.response !== queued.responseText;
  if (differentDevice || differentText) {
    return outcomeFromTerminal(terminal);
  }
  // Missing device ID(s) with non-contradictory text (e.g. reply may have landed
  // late on the token route): settle neutrally instead of claiming "Reply sent"
  // or blaming another device.
  return { kind: "gone" };
}

function isDigestMismatch409(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && !/terminal/i.test(error.message);
}

/**
 * The server refused a queued answer (or the queue no longer has it):
 * - For a non-terminal 409 (digest mismatch / changed request) or unregistered
 *   device 404, restore buttons and surface an `answerFailure` alert instead
 *   of failing silently.
 * - If the request still waits, restore its buttons.
 * - Otherwise, settle using the server's terminal record when available (never
 *   claiming "Reply sent" from History's generic "Replied" label alone).
 */
async function settleRefused(
  queued: QueuedAnswerEntry,
  generation: number,
  error?: unknown,
): Promise<void> {
  if (generation !== cacheGeneration) return;
  const { interaction, answer: mayHaveArrived } = queued;

  if (isDigestMismatch409(error) || isDeviceNotFoundError(error)) {
    restoreButtons(interaction.id, generation);
    emitQueuedFailure(error);
    return;
  }

  const terminal = terminalFromError(error);
  if (terminal) {
    if (terminalMatchesQueued(terminal, queued)) {
      resettle({ interaction, outcome: { kind: "answered", answer: mayHaveArrived } }, generation);
    } else if (mayHaveArrived === "reply") {
      resettle({ interaction, outcome: outcomeForUnmatchedReply(terminal, queued) }, generation);
    } else {
      resettle({ interaction, outcome: outcomeFromTerminal(terminal) }, generation);
    }
    return;
  }

  const open = await api.listPendingInteractions().then(
    (result) => result.interactions,
    () => null,
  );
  if (generation !== cacheGeneration) return;
  if (open?.some((item) => item.id === interaction.id)) {
    restoreButtons(interaction.id, generation);
    return;
  }

  const [closed] = await outcomesOf([interaction], Date.now());
  if (generation !== cacheGeneration || !closed) return;
  // Never claim "Reply sent" from History's generic "Replied" label alone:
  // History omits reply text and responding device. If no device ID was
  // recorded (e.g. token-route reply), stay neutral ("No longer waiting")
  // rather than claiming either "Reply sent" or "Answered on another device".
  if (
    mayHaveArrived === "reply" &&
    closed.outcome.kind === "answeredElsewhere" &&
    closed.outcome.result === ANSWER_LABELS.reply &&
    !queued.deviceId
  ) {
    resettle({ interaction, outcome: { kind: "gone" } }, generation);
    return;
  }
  const ours =
    mayHaveArrived !== "reply" &&
    closed.outcome.kind === "answeredElsewhere" &&
    closed.outcome.result === ANSWER_LABELS[mayHaveArrived];
  resettle(
    ours ? { interaction, outcome: { kind: "answered", answer: mayHaveArrived } } : closed,
    generation,
  );
}

/** A late first attempt arrived: the answer counted, so the queued retry isn't needed. */
function lateAttemptArrived(id: string, generation: number): void {
  if (generation !== cacheGeneration) return;
  lateAttempts.delete(id);
  void removeQueuedAnswer(id).catch(() => {});
  const queued = queuedAnswers.get(id);
  if (!queued) return;
  queuedAnswers.delete(id);
  resettle(
    {
      interaction: queued.interaction,
      outcome: { kind: "answered", answer: queued.answer },
    },
    generation,
  );
}

onQueuedResponseDone((id, delivered, error) => {
  const generation = cacheGeneration;
  const queued = queuedAnswers.get(id);
  if (!queued) return;
  queuedAnswers.delete(id);
  if (delivered) {
    lateAttempts.delete(id);
    resettle(
      {
        interaction: queued.interaction,
        outcome: { kind: "answered", answer: queued.answer },
      },
      generation,
    );
    return;
  }
  // Refused (already answered, withdrawn, expired, changed, or device missing).
  // If the first attempt is still out, it may be the answer the server took.
  const late = lateAttempts.get(id);
  lateAttempts.delete(id);
  const arrived = late
    ? Promise.race([
        late,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), LATE_ATTEMPT_WAIT_MS)),
      ])
    : Promise.resolve(false);
  void arrived.then((yes) => {
    if (generation !== cacheGeneration) return;
    if (yes) {
      resettle(
        {
          interaction: queued.interaction,
          outcome: { kind: "answered", answer: queued.answer },
        },
        generation,
      );
    } else {
      void settleRefused(queued, generation, error);
    }
  });
});

/**
 * Open requests that already have an answer waiting in the retry queue (given
 * before the app was closed/killed or from a notification without a
 * connection): their rows say it will be sent instead of offering buttons
 * again, and settle when the queue finishes.
 */
export async function showQueuedAnswers(
  open: readonly InboxInteractionDto[],
  expectedGeneration = cacheGeneration,
): Promise<void> {
  if (expectedGeneration !== cacheGeneration) return;
  const byId = new Map(open.map((item) => [item.id, item]));
  let found = false;
  const orphans: QueuedAnswerEntry[] = [];
  try {
    await visitQueuedAnswers((answers) => {
      if (expectedGeneration !== cacheGeneration) return;
      const waiting = new Set(answers.map((item) => item.interactionId));
      for (const { interactionId, input } of answers) {
        const interaction = byId.get(interactionId);
        if (!interaction || handled.has(interactionId)) continue;
        markInteractionQueued(interaction, input.action, "slow", {
          responseText: input.action === "reply" ? input.response : undefined,
          expectedGeneration,
        });
        found = true;
      }
      for (const [id, queued] of queuedAnswers) {
        if (waiting.has(id)) continue;
        queuedAnswers.delete(id);
        orphans.push(queued);
      }
    });
  } catch {
    // Storage read error: keep current in-memory queued rows intact.
    return;
  }
  if (expectedGeneration !== cacheGeneration) return;
  if (found) void flushInteractionResponses().catch(() => {});
  for (const queued of orphans) void settleRefused(queued, expectedGeneration);
}

/**
 * Requests that left the server's open list while the Inbox showed them:
 * they stay in place with what happened.
 */
export function settleRequests(
  requests: readonly SettledRequest[],
  expectedGeneration?: number,
): void {
  if (expectedGeneration !== undefined && expectedGeneration !== cacheGeneration) return;
  const fresh = requests.filter(({ interaction }) => !settled.has(interaction.id));
  if (fresh.length === 0) return;
  settled = new Map([
    ...settled,
    ...fresh.map((request) => [request.interaction.id, request] as const),
  ]);
  notify();
}

/**
 * Takes the settled rows out of the Inbox. Only while nobody can tap them: the
 * Inbox is out of sight, or after a pull to refresh.
 */
export function clearSettledRequests(): void {
  const waiting = new Map([...settled].filter(([, request]) => request.outcome.kind === "queued"));
  if (waiting.size === settled.size) return;
  settled = waiting;
  notify();
}

/**
 * A request that leaves the open list within this long of its expiry expired
 * (the server's clock decides, and the two clocks differ a little).
 */
const EXPIRY_SLACK_MS = 60_000;

/**
 * What happened to requests that left the server's open list:
 * 1. If the server gave us a terminal interaction status (e.g. via a 409 body
 *    or explicit `knownTerminals`), use that exact status (including `withdrawn`
 *    for `canceled`/`withdrawn`).
 * 2. Otherwise consult History's response feed page 0 for answered items and
 *    the expiry timestamp for expired items.
 * 3. Never infer `withdrawn` from mere absence on page 0 (an older answer may
 *    sit on page 2+); fall back to `gone` ("No longer waiting") instead.
 */
export async function outcomesOf(
  vanished: readonly InboxInteractionDto[],
  now: number,
  knownTerminals?: ReadonlyMap<string, TerminalInteractionRecord>,
): Promise<SettledRequest[]> {
  const expired = (item: InboxInteractionDto) =>
    Date.parse(item.expiresAt) <= now + EXPIRY_SLACK_MS;
  const terminalFor = (id: string) => knownTerminals?.get(id) ?? terminalRecords.get(id);

  let answers: Map<string, string | null> | null = new Map();
  if (vanished.some((item) => !terminalFor(item.id) && !expired(item))) {
    answers = await api.listActivityFeed("response", 0).then(
      (page) => new Map(page.items.map((entry) => [entry.id, entry.result])),
      () => null,
    );
  }
  return vanished.map((interaction): SettledRequest => {
    const known = terminalFor(interaction.id);
    if (known) return { interaction, outcome: outcomeFromTerminal(known) };
    const result = answers?.get(`response:${interaction.id}`);
    if (result) return { interaction, outcome: { kind: "answeredElsewhere", result } };
    if (expired(interaction)) return { interaction, outcome: { kind: "expired" } };
    return { interaction, outcome: { kind: "gone" } };
  });
}

/**
 * How long an answer given in the app waits for the server before it goes to
 * the retry queue.
 */
export const ANSWER_WAIT_MS = 10_000;

/**
 * Sends an answer given in the app straight to the server after persisting it
 * to the retry queue first (kill survival). Resolves `"sent"`, `"taken"` when
 * the request already closed (storing any server terminal record for
 * `outcomesOf`), `"offline"` on no HTTP response, or `"slow"` after
 * `ANSWER_WAIT_MS`. Rejects on registration errors (`Device not found` 404),
 * digest mismatches (non-terminal 409), queue-full errors, or storage errors.
 */
export async function sendAnswer(
  interaction: InboxInteractionDto,
  answer: { action: Exclude<RequestAnswer, "reply"> } | { action: "reply"; response: string },
): Promise<"sent" | "taken" | QueueReason> {
  const generation = cacheGeneration;
  const queueGen = getQueueGeneration();
  const deviceId = await readSecure(DEVICE_ID_KEY);
  // Abort before persisting or posting if the user signed out or switched mid-read.
  if (generation !== cacheGeneration || queueGen !== getQueueGeneration()) {
    throw new Error("Session changed before answer could be sent.");
  }
  if (!deviceId) throw new Error("This device isn’t registered with SHark.");
  const input = { ...answer, actionDigest: interaction.actionDigest };
  await saveAnswerBeforeSending(interaction.id, input, queueGen);
  if (generation !== cacheGeneration || queueGen !== getQueueGeneration()) {
    releaseAnswering(interaction.id);
    throw new Error("Session changed before answer could be sent.");
  }
  attemptMeta.set(interaction.id, {
    deviceId,
    responseText: answer.action === "reply" ? answer.response : undefined,
  });
  const attempt = api.respondToInteraction(interaction.id, { ...input, deviceId });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<"slow">((resolve) => {
    timer = setTimeout(() => resolve("slow"), ANSWER_WAIT_MS);
  });
  try {
    const first = await Promise.race([attempt.then(() => "sent" as const), wait]);
    if (first === "sent") {
      if (generation === cacheGeneration && queueGen === getQueueGeneration()) {
        await removeQueuedAnswer(interaction.id).catch(() => {});
      }
      return "sent";
    }
    if (generation === cacheGeneration && queueGen === getQueueGeneration()) {
      lateAttempts.set(
        interaction.id,
        attempt.then(
          () => true,
          () => false,
        ),
      );
      markInteractionQueued(interaction, answer.action, "slow", {
        deviceId,
        responseText: answer.action === "reply" ? answer.response : undefined,
        expectedGeneration: generation,
      });
      attempt.then(
        () => lateAttemptArrived(interaction.id, generation),
        () => {},
      );
      leaveAnswerToQueue(interaction.id);
    }
    return "slow";
  } catch (error) {
    // No HTTP response (an ApiError always has one): keep the answer.
    if (!(error instanceof ApiError)) {
      if (generation === cacheGeneration && queueGen === getQueueGeneration()) {
        markInteractionQueued(interaction, answer.action, "offline", {
          deviceId,
          responseText: answer.action === "reply" ? answer.response : undefined,
          expectedGeneration: generation,
        });
        leaveAnswerToQueue(interaction.id);
      }
      return "offline";
    }
    // Any HTTP response settles this attempt; the queue must not send it again.
    if (generation === cacheGeneration && queueGen === getQueueGeneration()) {
      await removeQueuedAnswer(interaction.id).catch(() => {});
    }
    // Distinguish unregistered-device 404 from a closed/missing request.
    if (isDeviceNotFoundError(error)) {
      throw error;
    }
    const taken = error.status === 404 || (error.status === 409 && /terminal/i.test(error.message));
    if (taken) {
      const terminal = terminalFromError(error);
      if (terminal && generation === cacheGeneration) {
        terminalRecords.set(interaction.id, terminal);
      }
      return "taken";
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why an answer wasn't sent, in plain words for an alert:
 * - Unregistered device (404 "Device not found")
 * - Changed request (non-terminal 409 digest mismatch)
 */
export function answerFailure(error: unknown): unknown {
  if (isDeviceNotFoundError(error)) {
    return new Error(
      "This device is no longer registered with SHark. Re-register it in Settings and try again.",
    );
  }
  if (error instanceof ApiError && error.status === 409 && !/terminal/i.test(error.message)) {
    return new Error(
      "The request changed after it appeared, so your answer wasn’t sent. Check the new version and answer again.",
    );
  }
  return error;
}

/** An unsent reply, kept per request so closing the sheet never loses it. */
export function replyDraft(id: string): string {
  return drafts.get(id) ?? "";
}

export function saveReplyDraft(id: string, text: string): void {
  const had = drafts.has(id);
  if (text.trim()) drafts.set(id, text);
  else drafts.delete(id);
  if (had !== drafts.has(id)) notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The current sets, for callbacks that run outside a render (the Inbox's refresh). */
export function currentHandledIds(): ReadonlySet<string> {
  return handled;
}

export function currentSettledRequests(): ReadonlyMap<string, SettledRequest> {
  return settled;
}

/** IDs answered in this session; the Inbox leaves them out of the server's list. */
export function useHandledInteractionIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => handled);
}

/** Whether an unsent reply is saved for this request. */
export function useHasReplyDraft(id: string): boolean {
  return useSyncExternalStore(subscribe, () => drafts.has(id));
}

/** Requests that stopped waiting while on screen and still show in place, with what happened. */
export function useSettledRequests(): ReadonlyMap<string, SettledRequest> {
  return useSyncExternalStore(subscribe, () => settled);
}
