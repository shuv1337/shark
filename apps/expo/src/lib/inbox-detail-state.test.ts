import type { InboxDetailDto } from "@hark/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  initialInboxDetailState,
  notifyInboxDetailTap,
  onInboxDetailTap,
  reduceInboxDetail,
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

    state = reduceInboxDetail(state, { type: "load_success", detail: sampleDetail(true) });
    expect(state.kind).toBe("loaded");

    state = reduceInboxDetail(state, { type: "submit_start" });
    expect(state.kind === "loaded" && state.submitting).toBe(true);

    // Approve succeeds (or is durably queued).
    state = reduceInboxDetail(state, {
      type: "submit_succeeded",
      interactionId: "int_1",
      action: "approve",
    });
    expect(state.kind === "loaded" && state.submitted).toEqual({
      interactionId: "int_1",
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
      label: "Approved",
      refreshFailed: true,
      refreshFailureNetwork: true,
    });

    // Retry Refresh succeeds with server-confirmed resolved detail -> submitted banner clears.
    state = reduceInboxDetail(state, { type: "load_start" });
    state = reduceInboxDetail(state, { type: "load_success", detail: sampleDetail(false) });
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.submitted).toBeNull();
    expect(state.detail.item.action).toBeNull();
    expect(state.detail.item.result).toBe("Approved");
  });

  it("keeps buttons disabled as queued when follow-up GET still returns the same open action", () => {
    let state = reduceInboxDetail(initialInboxDetailState("ibox:1"), {
      type: "load_success",
      detail: sampleDetail(true),
    });
    state = reduceInboxDetail(state, { type: "submit_start" });
    state = reduceInboxDetail(state, {
      type: "submit_succeeded",
      interactionId: "int_1",
      action: "reply",
    });
    state = reduceInboxDetail(state, { type: "load_success", detail: sampleDetail(true) });
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.submitted).toMatchObject({
      interactionId: "int_1",
      label: "Replied",
      note: "Queued — waiting to sync with server",
      refreshFailed: false,
    });
  });

  it("leaves buttons enabled when submission itself fails before saving", () => {
    let state = reduceInboxDetail(initialInboxDetailState("ibox:1"), {
      type: "load_success",
      detail: sampleDetail(true),
    });
    state = reduceInboxDetail(state, { type: "submit_start" });
    state = reduceInboxDetail(state, { type: "submit_failed" });
    expect(state.kind).toBe("loaded");
    if (state.kind !== "loaded") throw new Error("expected loaded");
    expect(state.submitting).toBe(false);
    expect(state.submitted).toBeNull();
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
