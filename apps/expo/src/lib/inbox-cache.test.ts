import type { InboxActivityDto, InboxInteractionDto } from "@hark/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  deviceId: "dev_1" as string | null,
  isDevice: true,
  store: new Map<string, string>(),
  storeReadErrorForKey: undefined as ((key: string) => Error | undefined) | undefined,
  pending: [] as InboxInteractionDto[],
  activityResponses: [] as InboxActivityDto[],
  activityError: undefined as Error | undefined,
  respondError: undefined as unknown,
  respond: undefined as
    | ((id: string, input: Record<string, unknown>) => Promise<unknown>)
    | undefined,
  calls: [] as string[],
}));

vi.mock("expo-device", () => ({
  get isDevice() {
    return state.isDevice;
  },
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => {
    const err = state.storeReadErrorForKey?.(key);
    if (err) throw err;
    if (key === "hark.device.serverId") return state.deviceId;
    return state.store.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => {
    state.calls.push(`store:set:${key}`);
    state.store.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    state.calls.push(`store:del:${key}`);
    state.store.delete(key);
  },
}));

vi.mock("expo-notifications", () => ({
  DEFAULT_ACTION_IDENTIFIER: "expo.modules.notifications.actions.DEFAULT",
  setNotificationCategoryAsync: vi.fn(),
}));

vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-native", () => ({ Linking: { openURL: vi.fn() } }));
vi.mock("./auth", () => ({ getCookie: () => "session" }));

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {
    status: number;

    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  api: {
    listPendingInteractions: async () => ({ interactions: state.pending }),
    listActivityFeed: async () => {
      state.calls.push("api:listActivityFeed");
      if (state.activityError) throw state.activityError;
      return { items: state.activityResponses, total: state.activityResponses.length };
    },
    respondToInteraction: async (id: string, input: Record<string, unknown>) => {
      state.calls.push(`api:respond:${id}`);
      if (state.respond) return state.respond(id, input);
      if (state.respondError) throw state.respondError;
      return { ok: true };
    },
    respondToInteractionWithToken: async (id: string, input: Record<string, unknown>) => {
      state.calls.push(`api:respondToken:${id}`);
      if (state.respond) return state.respond(id, input);
      if (state.respondError) throw state.respondError;
      return { ok: true };
    },
  },
}));

const DIGEST = "a".repeat(64);
const NOW = Date.parse("2026-12-05T20:00:00.000Z");

function interaction(
  id: string,
  overrides: Partial<InboxInteractionDto> = {},
): InboxInteractionDto {
  return {
    id,
    sourceName: "Release agent",
    sourceImageUrl: null,
    projectId: "proj_1",
    title: `Request ${id}`,
    prompt: "Proceed?",
    kind: "approval",
    presentation: "notification",
    status: "pending",
    choices: ["approve", "deny"],
    response: null,
    imageUrl: null,
    url: null,
    actionDigest: DIGEST,
    primaryLabel: null,
    secondaryLabel: null,
    accepted: 1,
    respondingDeviceId: null,
    expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    createdAt: new Date(NOW - 2 * 60_000).toISOString(),
    respondedAt: null,
    canceledAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  state.deviceId = "dev_1";
  state.isDevice = true;
  state.store.clear();
  state.storeReadErrorForKey = undefined;
  state.pending = [];
  state.activityResponses = [];
  state.activityError = undefined;
  state.respondError = undefined;
  state.respond = undefined;
  state.calls = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("inbox-cache settle states", () => {
  it("classifies vanished requests as answeredElsewhere, expired, withdrawn, and gone", async () => {
    const cache = await import("./inbox-cache");
    const answered = interaction("int_answered");
    const expired = interaction("int_expired", {
      expiresAt: new Date(NOW + 30_000).toISOString(),
    });
    const withdrawn = interaction("int_withdrawn");

    state.activityResponses = [
      {
        id: "response:int_answered",
        kind: "response",
        sourceName: "Release agent",
        sourceImageUrl: null,
        title: answered.title,
        detail: null,
        result: "Approved",
        url: null,
        createdAt: new Date(NOW).toISOString(),
      },
    ];

    const outcomes = await cache.outcomesOf([answered, expired, withdrawn], NOW);
    expect(outcomes.map(({ interaction: item, outcome }) => [item.id, outcome])).toEqual([
      ["int_answered", { kind: "answeredElsewhere", result: "Approved" }],
      ["int_expired", { kind: "expired" }],
      ["int_withdrawn", { kind: "withdrawn" }],
    ]);

    // When the activity feed cannot be reached, non-expired vanished rows settle as gone.
    state.activityError = new Error("offline");
    const fallback = await cache.outcomesOf([withdrawn, expired], NOW);
    expect(fallback.map(({ interaction: item, outcome }) => [item.id, outcome])).toEqual([
      ["int_withdrawn", { kind: "gone" }],
      ["int_expired", { kind: "expired" }],
    ]);
  });

  it("skips the activity feed lookup when every vanished request is already expired", async () => {
    const cache = await import("./inbox-cache");
    const expired = interaction("int_old", {
      expiresAt: new Date(NOW - 10_000).toISOString(),
    });
    const outcomes = await cache.outcomesOf([expired], NOW);
    expect(outcomes).toEqual([{ interaction: expired, outcome: { kind: "expired" } }]);
    expect(state.calls).not.toContain("api:listActivityFeed");
  });

  it("keeps queued rows when clearSettledRequests clears finished outcomes", async () => {
    const cache = await import("./inbox-cache");
    const answered = interaction("int_a");
    const queued = interaction("int_q");
    const withdrawn = interaction("int_w");

    cache.markInteractionHandled(answered, "approve");
    cache.markInteractionQueued(queued, "deny", "offline");
    cache.settleRequests([{ interaction: withdrawn, outcome: { kind: "withdrawn" } }]);
    expect([...cache.currentSettledRequests().keys()]).toEqual(["int_a", "int_q", "int_w"]);

    cache.clearSettledRequests();
    expect([...cache.currentSettledRequests().keys()]).toEqual(["int_q"]);
    expect(cache.currentSettledRequests().get("int_q")?.outcome).toEqual({
      kind: "queued",
      answer: "deny",
      reason: "offline",
    });
  });
});

describe("inbox-cache sendAnswer and retry queue integration", () => {
  it("saves to storage before calling the API and removes on success", async () => {
    const cache = await import("./inbox-cache");
    const item = interaction("int_save_order");
    const result = await cache.sendAnswer(item, { action: "approve" });
    expect(result).toBe("sent");
    expect(state.calls.indexOf("store:set:hark.interaction.responseQueue.v1")).toBeLessThan(
      state.calls.indexOf("api:respond:int_save_order"),
    );
    expect(state.store.has("hark.interaction.responseQueue.v1")).toBe(false);
  });

  it("returns taken on 404 or terminal 409, and maps digest mismatch 409 via answerFailure", async () => {
    const { ApiError } = await import("./api");
    const cache = await import("./inbox-cache");

    state.respondError = new ApiError("Interaction is already terminal", 409);
    expect(await cache.sendAnswer(interaction("int_term"), { action: "approve" })).toBe("taken");
    expect(state.store.has("hark.interaction.responseQueue.v1")).toBe(false);

    const mismatch = new ApiError("Interaction action digest mismatch", 409);
    state.respondError = mismatch;
    await expect(
      cache.sendAnswer(interaction("int_changed"), { action: "approve" }),
    ).rejects.toThrow("Interaction action digest mismatch");
    expect(state.store.has("hark.interaction.responseQueue.v1")).toBe(false);
    expect((cache.answerFailure(mismatch) as Error).message).toContain(
      "The request changed after it appeared",
    );
  });

  it("returns offline on network failure, leaves in queue, and resettles once queue delivers", async () => {
    const cache = await import("./inbox-cache");
    const interactions = await import("./interactions");
    const item = interaction("int_offline");

    state.respondError = new TypeError("Network request failed");
    const result = await cache.sendAnswer(item, { action: "yes" });
    expect(result).toBe("offline");
    cache.markInteractionQueued(item, "yes", "offline");
    expect(state.store.has("hark.interaction.responseQueue.v1")).toBe(true);

    // Connection returns: flushing delivers the queued answer and resettles the row.
    state.respondError = undefined;
    await interactions.flushInteractionResponses();
    expect(cache.currentSettledRequests().get("int_offline")?.outcome).toEqual({
      kind: "answered",
      answer: "yes",
    });
  });

  it("falls back to slow after 10 s and resettles if the late first attempt arrives", async () => {
    vi.useFakeTimers();
    const cache = await import("./inbox-cache");
    const item = interaction("int_slow");

    let resolveFirst: (() => void) | undefined;
    let calls = 0;
    state.respond = () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      // Keep the retry queue attempt pending so the late first attempt wins.
      return new Promise<void>(() => {});
    };

    const pendingSend = cache.sendAnswer(item, { action: "approve" });
    await vi.advanceTimersByTimeAsync(cache.ANSWER_WAIT_MS);
    expect(await pendingSend).toBe("slow");

    cache.markInteractionQueued(item, "approve", "slow");
    expect(cache.currentSettledRequests().get("int_slow")?.outcome).toEqual({
      kind: "queued",
      answer: "approve",
      reason: "slow",
    });

    resolveFirst?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(cache.currentSettledRequests().get("int_slow")?.outcome).toEqual({
      kind: "answered",
      answer: "approve",
    });
  });

  it("keeps queued rows intact when showQueuedAnswers hits a queue storage read error", async () => {
    const cache = await import("./inbox-cache");
    const item = interaction("int_keep");
    cache.markInteractionQueued(item, "approve", "offline");

    state.storeReadErrorForKey = (key) =>
      key === "hark.interaction.responseQueue.v1" ? new Error("Keychain locked") : undefined;

    await expect(cache.showQueuedAnswers([item])).resolves.toBeUndefined();
    expect(cache.currentSettledRequests().get("int_keep")?.outcome).toEqual({
      kind: "queued",
      answer: "approve",
      reason: "offline",
    });
  });

  it("tracks and clears per-request reply drafts", async () => {
    const cache = await import("./inbox-cache");
    expect(cache.replyDraft("int_r")).toBe("");
    cache.saveReplyDraft("int_r", "Looks good");
    expect(cache.replyDraft("int_r")).toBe("Looks good");
    cache.saveReplyDraft("int_r", "   ");
    expect(cache.replyDraft("int_r")).toBe("");
  });
});
