import type { InboxDetailDto } from "@hark/contracts";

export type InboxDetailActionKind = "approve" | "deny" | "yes" | "no" | "reply" | "dismiss";

export type SubmittedOutcomeKind = "submitted" | "queued" | "already_resolved";

export interface SubmittedOutcome {
  interactionId: string;
  kind: SubmittedOutcomeKind;
  action?: InboxDetailActionKind;
  /** Human-readable outcome label ("Approved", "Denied", "Yes", "No", "Replied", "Dismissed", "Already resolved"). */
  label: string;
  /** Delivery/sync note shown under the outcome label. */
  note: string;
  /** True when a follow-up GET failed after submission/409 and needs a manual retry. */
  refreshFailed: boolean;
  refreshFailureNetwork: boolean;
}

/**
 * Explicit state machine for `InboxDetailScreen`.
 *
 * Invariants:
 * - A GET (`load_success` / `load_failure`) finishing while `submitting` is
 *   true NEVER clears `submitting` or re-enables actions; only the submission's
 *   own settlement (`submit_succeeded`, `dismiss_already_resolved`, `submit_failed`)
 *   or a route `reset` releases it.
 * - `"queued"` is set ONLY when the persisted retry queue confirms the answer
 *   is still queued (`queuedAction` from `visitQueuedAnswers` or `queued: true`
 *   after submit); never inferred solely from the server item still being open.
 * - `queued_failed` clears `submitted` (restoring actions if the item is still
 *   open); `queued_delivered` transitions out of queued while a reload fetches
 *   the authoritative server outcome.
 */
export type InboxDetailState =
  | { kind: "loading"; id: string }
  | { kind: "not_found"; id: string }
  | { kind: "error"; id: string; network: boolean }
  | {
      kind: "loaded";
      id: string;
      detail: InboxDetailDto;
      submitting: boolean;
      refreshing: boolean;
      submitted: SubmittedOutcome | null;
    };

export type InboxDetailEvent =
  | { type: "reset"; id: string }
  | { type: "load_start" }
  | { type: "load_success"; detail: InboxDetailDto; queuedAction?: InboxDetailActionKind | null }
  | { type: "load_failure"; notFound: boolean; network: boolean }
  | { type: "submit_start" }
  | {
      type: "submit_succeeded";
      interactionId: string;
      action: InboxDetailActionKind;
      queued: boolean;
    }
  | { type: "dismiss_already_resolved"; interactionId: string }
  | { type: "submit_failed" }
  | { type: "queued_failed"; interactionId: string }
  | { type: "queued_delivered"; interactionId: string };

const ACTION_LABELS: Record<InboxDetailActionKind, string> = {
  approve: "Approved",
  deny: "Denied",
  yes: "Yes",
  no: "No",
  reply: "Replied",
  dismiss: "Dismissed",
};

export function submittedActionLabel(action: InboxDetailActionKind): string {
  return ACTION_LABELS[action];
}

export function initialInboxDetailState(id: string): InboxDetailState {
  return id ? { kind: "loading", id } : { kind: "not_found", id: "" };
}

export function reduceInboxDetail(
  state: InboxDetailState,
  event: InboxDetailEvent,
): InboxDetailState {
  switch (event.type) {
    case "reset":
      return initialInboxDetailState(event.id);

    case "load_start":
      if (state.kind === "loaded") {
        return { ...state, refreshing: true };
      }
      return { kind: "loading", id: state.id };

    case "load_success": {
      // Never release an active submit lock from a racing GET.
      const submitting = state.kind === "loaded" ? state.submitting : false;
      const nextAction = event.detail.item.action;
      let submitted: SubmittedOutcome | null = null;
      if (nextAction && event.queuedAction) {
        submitted = {
          interactionId: nextAction.interactionId,
          kind: "queued",
          action: event.queuedAction,
          label: submittedActionLabel(event.queuedAction),
          note: "Queued — waiting to sync with server",
          refreshFailed: false,
          refreshFailureNetwork: false,
        };
      }
      return {
        kind: "loaded",
        id: state.id,
        detail: event.detail,
        submitting,
        refreshing: false,
        submitted,
      };
    }

    case "load_failure":
      if (state.kind === "loaded") {
        // Never release an active submit lock from a failed racing GET.
        if (state.submitted) {
          return {
            ...state,
            refreshing: false,
            submitted: {
              ...state.submitted,
              refreshFailed: true,
              refreshFailureNetwork: event.network,
            },
          };
        }
        return { ...state, refreshing: false };
      }
      if (event.notFound) return { kind: "not_found", id: state.id };
      return { kind: "error", id: state.id, network: event.network };

    case "submit_start":
      if (state.kind !== "loaded" || state.submitting || state.submitted) return state;
      return { ...state, submitting: true };

    case "submit_succeeded":
      if (state.kind !== "loaded") return state;
      return {
        ...state,
        submitting: false,
        submitted: event.queued
          ? {
              interactionId: event.interactionId,
              kind: "queued",
              action: event.action,
              label: submittedActionLabel(event.action),
              note: "Queued — waiting to sync with server",
              refreshFailed: false,
              refreshFailureNetwork: false,
            }
          : {
              interactionId: event.interactionId,
              kind: "submitted",
              action: event.action,
              label: submittedActionLabel(event.action),
              note: event.action === "dismiss" ? "Request dismissed" : "Response saved",
              refreshFailed: false,
              refreshFailureNetwork: false,
            },
      };

    case "dismiss_already_resolved":
      if (state.kind !== "loaded") return state;
      return {
        ...state,
        submitting: false,
        submitted: {
          interactionId: event.interactionId,
          kind: "already_resolved",
          label: "Already resolved",
          note: "This request was already handled elsewhere.",
          refreshFailed: false,
          refreshFailureNetwork: false,
        },
      };

    case "submit_failed":
      if (state.kind !== "loaded") return state;
      return { ...state, submitting: false };

    case "queued_failed":
      if (state.kind !== "loaded" || state.submitted?.interactionId !== event.interactionId) {
        return state;
      }
      return { ...state, submitted: null };

    case "queued_delivered":
      if (state.kind !== "loaded" || state.submitted?.interactionId !== event.interactionId) {
        return state;
      }
      return {
        ...state,
        submitted: {
          ...state.submitted,
          kind: "submitted",
          note: "Response delivered",
          refreshFailed: false,
          refreshFailureNetwork: false,
        },
      };
  }
}

export interface OwnSubmitVerdict {
  interactionId: string;
  delivered: boolean;
  error?: unknown;
}

export type OwnSubmitResolution =
  | { kind: "refused"; error: unknown; event: InboxDetailEvent }
  | { kind: "succeeded"; event: InboxDetailEvent };

/**
 * Resolves the outcome right after `submitInboxInteraction` returns:
 * - A terminal refusal reported via `onQueuedResponseDone` during this screen's
 *   own submit resolves as `refused` (`submit_failed`, actions restored, no
 *   success haptic, one alert).
 * - Otherwise resolves as `succeeded` (`submit_succeeded`, `queued: false` if
 *   delivery was already confirmed, else `stillQueued`).
 */
export function resolveOwnSubmitAfterFlush(params: {
  interactionId: string;
  action: InboxDetailActionKind;
  verdict: OwnSubmitVerdict | null;
  stillQueued: boolean;
}): OwnSubmitResolution {
  if (params.verdict && params.verdict.interactionId === params.interactionId) {
    if (!params.verdict.delivered) {
      return {
        kind: "refused",
        error: params.verdict.error,
        event: { type: "submit_failed" },
      };
    }
    return {
      kind: "succeeded",
      event: {
        type: "submit_succeeded",
        interactionId: params.interactionId,
        action: params.action,
        queued: false,
      },
    };
  }
  return {
    kind: "succeeded",
    event: {
      type: "submit_succeeded",
      interactionId: params.interactionId,
      action: params.action,
      queued: params.stillQueued,
    },
  };
}

export const TAP_RELOAD_COALESCE_MS = 1_000;

export interface DetailReloadCoalescer {
  /** Records the initial mount/param load and clears any pending deferred tap reload. */
  markInitialLoad(now?: number): void;
  /**
   * True if a same-id tap should reload immediately (focused/top and outside
   * coalesce window). When unfocused (e.g. under a sheet), records a pending
   * reload to run via `consumePendingOnFocus` when focus returns.
   */
  shouldReloadOnTap(focused: boolean, now?: number): boolean;
  /** Consumes a pending unfocused-tap reload when focus returns, respecting the coalesce window. */
  consumePendingOnFocus(now?: number): boolean;
  /** True if AppState becoming active should start a reload (only when focused and not right after a tap/initial load). */
  shouldReloadOnActive(focused: boolean, now?: number): boolean;
}

/**
 * Coalesces overlapping foreground/tap reloads on an already-open
 * `InboxDetailScreen` so a background tap that foregrounds the screen triggers
 * a single GET, hidden non-top screens defer their reload until refocused, and
 * a newly mounted screen owns its initial load.
 */
export function createDetailReloadCoalescer(
  windowMs = TAP_RELOAD_COALESCE_MS,
): DetailReloadCoalescer {
  let lastTriggerAt = Number.NEGATIVE_INFINITY;
  let pendingTapReload = false;
  return {
    markInitialLoad(now = Date.now()) {
      pendingTapReload = false;
      lastTriggerAt = now;
    },
    shouldReloadOnTap(focused: boolean, now = Date.now()) {
      if (!focused) {
        pendingTapReload = true;
        return false;
      }
      pendingTapReload = false;
      if (now - lastTriggerAt < windowMs) return false;
      lastTriggerAt = now;
      return true;
    },
    consumePendingOnFocus(now = Date.now()) {
      if (!pendingTapReload) return false;
      pendingTapReload = false;
      if (now - lastTriggerAt < windowMs) return false;
      lastTriggerAt = now;
      return true;
    },
    shouldReloadOnActive(focused: boolean, now = Date.now()) {
      if (!focused) return false;
      if (now - lastTriggerAt < windowMs) return false;
      lastTriggerAt = now;
      return true;
    },
  };
}

const tapListeners = new Set<(id: string) => void>();

/**
 * Notifies an already-open, focused `InboxDetailScreen` that a push tap arrived
 * for `id` so it reloads even when Expo Router leaves the same route on top.
 */
export function notifyInboxDetailTap(id: string): void {
  for (const listener of tapListeners) listener(id);
}

export function onInboxDetailTap(listener: (id: string) => void): () => void {
  tapListeners.add(listener);
  return () => {
    tapListeners.delete(listener);
  };
}
