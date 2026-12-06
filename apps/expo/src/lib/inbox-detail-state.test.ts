import type { InboxDetailDto } from "@hark/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createDetailReloadCoalescer,
  initialInboxDetailState,
  notifyInboxDetailTap,
  onInboxDetailTap,
  reduceInboxDetail,
  resolveOwnSubmitAfterFlush,
  TAP_RELOAD_COALESCE_MS,
} from "./inbox-detail-state";

function sampleDetail(withAction = true): InboxDetailDto {
  return {
    item: {
      id: "ibox:1",
      kind: "interaction",
      sourceName: "Deployments",
      sourceImageUrl: null,
      title: "Production deploy",
      body: "Approve release 2.4.0?",
      imageUrl: null,
      url: null,
      status: withAction ? "pending" : "completed",
      result: withAction ? null : "Approved",
      accepted: 1,
      failed: 0,
      needsAction: withAction,
      readAt: null,
      occurredAt: "2026-12-05T20:00:00.000Z",
      updatedAt: "2026-12-05T20:01:00.000Z",
      action: withAction
        ? {
            interactionId: "int_1",
            kind: "approval",
            choices: ["approve", "deny"],
            actionDigest: "digest_1",
            primaryLabel: "Approve",
            secondaryLabel: "Deny",
            expiresAt: "2026-12-05T21:00:00.000Z",
          }
        : null,
    },
    events: [],
  };
}

describe("inbox-detail state machine", () => {
  it("keeps submitted outcome disabled with Retry Refresh when follow-up GET fails after Approve", () => {
    let state = initialInboxDetailState("ibox:1");
    expect(state).toEqual({ kind: "loading", id: "ibox:1" });

    state = reduceInboxDetail(state, {
      type: "load_success",
      detail: sampleDetail(true),
      queuedAction: null,
    });
    expect(state.kind).toBe("loaded");

    state = reduceInboxDetail(state, { type: "submit_start" });
    expect(state.kind === "loaded" && state.submitting).toBe(true);

    // Approve succeeds on server.
    state = reduceInboxDetail(state, {
      type: "submit_succeeded",
      interactionId: "int_1",
      action: "approve",
      queued: false,
    });
    expect(state.kind === "loaded" && state.submitted).toEqual({
      interactionId: "int_1",
      kind: "submitted",
      action: "approve",
      label: "Approved",
      note: "Response saved",
      refreshFailed: false,
      refreshFailureNetwork: false,
    });

    // Follow-up GET fails due to network error -> old detail stays, buttons stay disabled, Retry Refresh shown.
    state = reduceInboxDetail(state, { type: "load_start" });
    expect(state.kind === "loaded" && state.refreshing).toBe(true);

    state = reduceInboxDetail(state, { type: "load_failure", notFound: false, network: true });
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.refreshing).toBe(false);
    expect(state.submitted).toMatchObject({
      interactionId: "int_1",
      kind: "submitted",
      label: "Approved",
      refreshFailed: true,
      refreshFailureNetwork: true,
    });

    // Retry Refresh succeeds with server-confirmed resolved detail -> submitted banner clears.
    state = reduceInboxDetail(state, { type: "load_start" });
    state = reduceInboxDetail(state, {
      type: "load_success",
      detail: sampleDetail(false),
      queuedAction: null,
    });
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.submitted).toBeNull();
    expect(state.detail.item.action).toBeNull();
    expect(state.detail.item.result).toBe("Approved");
  });

  it("keeps Queued ONLY while the persisted queue holds the answer and handles queued_failed / queued_delivered", () => {
    // Entry with a persisted queued answer restores Queued state immediately.
    let state = reduceInboxDetail(initialInboxDetailState("ibox:1"), {
      type: "load_success",
      detail: sampleDetail(true),
      queuedAction: "reply",
    });
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.submitted).toMatchObject({
      interactionId: "int_1",
      kind: "queued",
      action: "reply",
      label: "Replied",
      note: "Queued — waiting to sync with server",
    });

    // Terminal failure from onQueuedResponseDone clears submitted and restores open actions.
    state = reduceInboxDetail(state, { type: "queued_failed", interactionId: "int_1" });
    expect(state.kind === "loaded" && state.submitted).toBeNull();

    // Never infer Queued from "still open" when persisted queue has no entry.
    state = reduceInboxDetail(state, {
      type: "submit_succeeded",
      interactionId: "int_1",
      action: "approve",
      queued: true,
    });
    state = reduceInboxDetail(state, {
      type: "load_success",
      detail: sampleDetail(true),
      queuedAction: null,
    });
    expect(state.kind === "loaded" && state.submitted).toBeNull();

    // When queued answer delivers, queued_delivered transitions out of queued until reload settles.
    state = reduceInboxDetail(state, {
      type: "submit_succeeded",
      interactionId: "int_1",
      action: "approve",
      queued: true,
    });
    state = reduceInboxDetail(state, { type: "queued_delivered", interactionId: "int_1" });
    expect(state.kind === "loaded" && state.submitted).toMatchObject({
      interactionId: "int_1",
      kind: "submitted",
      note: "Response delivered",
    });
  });

  it("never clears submitting lock when a racing GET succeeds or fails during submission", () => {
    let state = reduceInboxDetail(initialInboxDetailState("ibox:1"), {
      type: "load_success",
      detail: sampleDetail(true),
      queuedAction: null,
    });
    state = reduceInboxDetail(state, { type: "submit_start" });
    expect(state.kind === "loaded" && state.submitting).toBe(true);

    // Foreground/tap GET completes while submission is still in flight.
    state = reduceInboxDetail(state, {
      type: "load_success",
      detail: sampleDetail(true),
      queuedAction: null,
    });
    expect(state.kind === "loaded" && state.submitting).toBe(true);

    // Another GET fails while submission is still in flight.
    state = reduceInboxDetail(state, { type: "load_failure", notFound: false, network: true });
    expect(state.kind === "loaded" && state.submitting).toBe(true);

    // Only the submission's own settlement releases `submitting`.
    state = reduceInboxDetail(state, { type: "submit_failed" });
    expect(state.kind === "loaded" && state.submitting).toBe(false);
    expect(state.kind === "loaded" && state.submitted).toBeNull();
  });

  it("shows Already resolved (not Dismissed) on dismiss 409 with Retry Refresh until server outcome loads", () => {
    let state = reduceInboxDetail(initialInboxDetailState("ibox:1"), {
      type: "load_success",
      detail: sampleDetail(true),
      queuedAction: null,
    });
    state = reduceInboxDetail(state, { type: "submit_start" });
    state = reduceInboxDetail(state, {
      type: "dismiss_already_resolved",
      interactionId: "int_1",
    });
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.submitting).toBe(false);
    expect(state.submitted).toMatchObject({
      interactionId: "int_1",
      kind: "already_resolved",
      label: "Already resolved",
      refreshFailed: false,
    });

    // If follow-up GET fails, stays Already resolved with refreshFailed = true.
    state = reduceInboxDetail(state, { type: "load_failure", notFound: false, network: true });
    expect(state.kind === "loaded" && state.submitted).toMatchObject({
      kind: "already_resolved",
      label: "Already resolved",
      refreshFailed: true,
    });

    // Once reload succeeds, displays the real server outcome.
    state = reduceInboxDetail(state, {
      type: "load_success",
      detail: sampleDetail(false),
      queuedAction: null,
    });
    expect(state.kind === "loaded" && state.submitted).toBeNull();
    expect(state.kind === "loaded" && state.detail.item.result).toBe("Approved");
  });

  it("coalesces background tap + AppState active reloads, ignores hidden screens, and lets newly mounted detail own initial load", () => {
    const coalescer = createDetailReloadCoalescer(TAP_RELOAD_COALESCE_MS);

    // Newly mounted detail marks initial load -> simultaneous tap/active within window is skipped.
    coalescer.markInitialLoad(1_000);
    expect(coalescer.shouldReloadOnTap(true, 1_100)).toBe(false);
    expect(coalescer.shouldReloadOnActive(true, 1_200)).toBe(false);

    // Hidden non-top screen ignores both tap and active even after coalesce window.
    expect(coalescer.shouldReloadOnTap(false, 5_000)).toBe(false);
    expect(coalescer.shouldReloadOnActive(false, 5_000)).toBe(false);

    // Background tap foregrounding an open top detail triggers one GET (tap wins, active within 1s skipped).
    expect(coalescer.shouldReloadOnTap(true, 5_000)).toBe(true);
    expect(coalescer.shouldReloadOnActive(true, 5_200)).toBe(false);

    // Later AppState active after coalesce window triggers a reload.
    expect(coalescer.shouldReloadOnActive(true, 7_000)).toBe(true);
  });

  it("defers same-id taps arriving while unfocused and flushes them through the coalescer on focus", () => {
    const coalescer = createDetailReloadCoalescer(TAP_RELOAD_COALESCE_MS);
    coalescer.markInitialLoad(1_000);

    // No pending tap -> refocus does nothing.
    expect(coalescer.consumePendingOnFocus(5_000)).toBe(false);

    // Tap arrives while unfocused (e.g. under a sheet): does not reload yet, queues deferred reload.
    expect(coalescer.shouldReloadOnTap(false, 5_000)).toBe(false);

    // Focus returns -> consumes pending reload once, and coalesces an immediate AppState active.
    expect(coalescer.consumePendingOnFocus(5_100)).toBe(true);
    expect(coalescer.consumePendingOnFocus(5_200)).toBe(false);
    expect(coalescer.shouldReloadOnActive(true, 5_300)).toBe(false);

    // If a tap arrives while unfocused right after a reload, refocus respects the coalesce window.
    expect(coalescer.shouldReloadOnTap(false, 5_400)).toBe(false);
    expect(coalescer.consumePendingOnFocus(5_500)).toBe(false);

    // markInitialLoad clears any stale pending tap reload (e.g. param/id change).
    expect(coalescer.shouldReloadOnTap(false, 8_000)).toBe(false);
    coalescer.markInitialLoad(8_100);
    expect(coalescer.consumePendingOnFocus(10_000)).toBe(false);
  });

  it("resolves refusal during own submit into submit_failed with actions restored (not Response saved)", () => {
    let state = reduceInboxDetail(initialInboxDetailState("ibox:1"), {
      type: "load_success",
      detail: sampleDetail(true),
      queuedAction: null,
    });
    state = reduceInboxDetail(state, { type: "submit_start" });
    expect(state.kind === "loaded" && state.submitting).toBe(true);

    // Terminal API refusal reported via onQueuedResponseDone while submitInboxInteraction is in flight.
    const refusal = new Error("Action expired");
    const refused = resolveOwnSubmitAfterFlush({
      interactionId: "int_1",
      action: "approve",
      verdict: { interactionId: "int_1", delivered: false, error: refusal },
      stillQueued: false,
    });
    expect(refused).toEqual({
      kind: "refused",
      error: refusal,
      event: { type: "submit_failed" },
    });

    state = reduceInboxDetail(state, refused.event);
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.submitting).toBe(false);
    expect(state.submitted).toBeNull();
    expect(state.detail.item.action?.interactionId).toBe("int_1");

    // Delivery reported during own submit resolves as submitted (queued: false).
    state = reduceInboxDetail(state, { type: "submit_start" });
    const delivered = resolveOwnSubmitAfterFlush({
      interactionId: "int_1",
      action: "approve",
      verdict: { interactionId: "int_1", delivered: true },
      stillQueued: false,
    });
    expect(delivered.kind).toBe("succeeded");
    state = reduceInboxDetail(state, delivered.event);
    expect(state.kind === "loaded" && state.submitted).toMatchObject({
      interactionId: "int_1",
      kind: "submitted",
      label: "Approved",
      note: "Response saved",
    });

    // Transient failure leaving the entry in the persisted queue resolves as queued: true.
    const queued = resolveOwnSubmitAfterFlush({
      interactionId: "int_1",
      action: "deny",
      verdict: null,
      stillQueued: true,
    });
    expect(queued).toEqual({
      kind: "succeeded",
      event: {
        type: "submit_succeeded",
        interactionId: "int_1",
        action: "deny",
        queued: true,
      },
    });
  });

  it("notifies active same-id tap listeners and stops after unsubscribe", () => {
    const listener = vi.fn();
    const unsub = onInboxDetailTap(listener);
    notifyInboxDetailTap("ibox:1");
    expect(listener).toHaveBeenCalledWith("ibox:1");
    unsub();
    notifyInboxDetailTap("ibox:1");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
