import type { InboxDetailDto } from "@hark/contracts";

export type InboxDetailActionKind = "approve" | "deny" | "yes" | "no" | "reply" | "dismiss";

export interface SubmittedOutcome {
  interactionId: string;
  action: InboxDetailActionKind;
  /** Human-readable outcome label ("Approved", "Denied", "Yes", "No", "Replied", "Dismissed"). */
  label: string;
  /** Delivery/sync note shown under the outcome label. */
  note: string;
  /** True when the follow-up GET failed after submission succeeded or was queued. */
  refreshFailed: boolean;
  refreshFailureNetwork: boolean;
}

/**
 * Explicit state machine for `InboxDetailScreen`. Tracks the submitted/queued
 * outcome independently from server reload failures so a failed follow-up GET
 * never re-enables already-submitted action buttons.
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
  | { type: "load_success"; detail: InboxDetailDto }
  | { type: "load_failure"; notFound: boolean; network: boolean }
  | { type: "submit_start" }
  | { type: "submit_succeeded"; interactionId: string; action: InboxDetailActionKind }
  | { type: "submit_failed" };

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
      const nextAction = event.detail.item.action;
      let submitted: SubmittedOutcome | null = null;
      if (
        state.kind === "loaded" &&
        state.submitted &&
        nextAction &&
        nextAction.interactionId === state.submitted.interactionId
      ) {
        // Server still shows the interaction open (e.g. response queued offline):
        // keep buttons disabled and reflect the queued state instead of letting
        // the user double-submit.
        submitted = {
          ...state.submitted,
          note: "Queued — waiting to sync with server",
          refreshFailed: false,
          refreshFailureNetwork: false,
        };
      }
      return {
        kind: "loaded",
        id: state.id,
        detail: event.detail,
        submitting: false,
        refreshing: false,
        submitted,
      };
    }

    case "load_failure":
      if (state.kind === "loaded") {
        if (state.submitted) {
          return {
            ...state,
            submitting: false,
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
        submitted: {
          interactionId: event.interactionId,
          action: event.action,
          label: submittedActionLabel(event.action),
          note: event.action === "dismiss" ? "Request dismissed" : "Response saved",
          refreshFailed: false,
          refreshFailureNetwork: false,
        },
      };

    case "submit_failed":
      if (state.kind !== "loaded") return state;
      return { ...state, submitting: false };
  }
}

const tapListeners = new Set<(id: string) => void>();

/**
 * Notifies an already-open `InboxDetailScreen` that a push tap arrived for
 * `id` so it reloads even when Expo Router leaves the same route on top.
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
