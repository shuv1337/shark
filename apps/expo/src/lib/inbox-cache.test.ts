import type { InboxActivityDto, InboxInteractionDto } from "@hark/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  deviceId: "dev_1" as string | null,
  deviceIdRead: undefined as (() => Promise<string | null>) | undefined,
  isDevice: true,
  store: new Map<string, string>(),
  storeReadErrorForKey: undefined as ((key: string) => Error | undefined) | undefined,
  pending: [] as InboxInteractionDto[],
  activityResponses: [] as InboxActivityDto[],
  activityTotal: undefined as number | undefined,
  activityError: undefined as Error | undefined,
  respondError: undefined as unknown,
  respond: undefined as
    | ((id: string, input: Record<string, unknown>) => Promise<unknown>)
    | undefined,
  calls: [] as string[],
  onStoreSet: undefined as ((key: string) => void) | undefined,
  userChangeListeners: new Set<(userId: string | null) => void>(),
  directoryRefreshes: 0,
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
    if (key === "hark.device.serverId") {
      return state.deviceIdRead ? state.deviceIdRead() : state.deviceId;
    }
    return state.store.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => {
    state.calls.push(`store:set:${key}`);
    state.store.set(key, value);
    state.onStoreSet?.(key);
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
vi.mock("./app-directory", () => ({
  onDirectoryUserChange: (listener: (userId: string | null) => void) => {
    state.userChangeListeners.add(listener);
    return () => state.userChangeListeners.delete(listener);
  },
  refreshDirectory: async () => {
    state.directoryRefreshes += 1;
    return null;
  },
}));

vi.mock("./api", async () => {
  const { ApiError } = await vi.importActual<typeof import("./api-error")>("./api-error");
  return {
    ApiError,
    api: {
      listPendingInteractions: async () => ({ interactions: state.pending }),
      listActivityFeed: async () => {
        state.calls.push("api:listActivityFeed");
        if (state.activityError) throw state.activityError;
        return {
          items: state.activityResponses,
          total: state.activityTotal ?? state.activityResponses.length,
        };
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
  };
});

const DIGEST = "a".repeat(64);
const NOW = Date.parse("2026-12-05T20:00:00.000Z");

function interaction(
  id: string,
  overrides: Partial<InboxInteractionDto> = {},
): InboxInteractionDto {
  const base = Date.now();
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
    expiresAt: new Date(base + 15 * 60_000).toISOString(),
    createdAt: new Date(base - 2 * 60_000).toISOString(),
    respondedAt: null,
    canceledAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  state.deviceId = "dev_1";
  state.deviceIdRead = undefined;
  state.isDevice = true;
  state.store.clear();
  state.storeReadErrorForKey = undefined;
  state.pending = [];
  state.activityResponses = [];
  state.activityTotal = undefined;
  state.activityError = undefined;
  state.respondError = undefined;
  state.respond = undefined;
  state.calls = [];
  state.onStoreSet = undefined;
  state.userChangeListeners.clear();
  state.directoryRefreshes = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("inbox-cache per-user isolation and resetInboxCache", () => {
  it("clears queued rows, saved drafts, cached interactions, and rejects stale generation writes across user switch", async () => {
    const cache = await import("./inbox-cache");
    cache.setInboxCacheUser("user_a");
    const genA = cache.getInboxCacheGeneration();

    const itemA = interaction("int_user_a", { kind: "reply", choices: ["reply"] });
    cache.rememberInteraction(itemA, "Acme App");
    cache.saveReplyDraft(itemA.id, "User A secret draft");
    cache.markInteractionQueued(itemA, "reply", "offline", {
      responseText: "User A secret draft",
      deviceId: "dev_1",
      expectedGeneration: genA,
    });
    expect(cache.currentSettledRequests().has(itemA.id)).toBe(true);

    // Re-cache for draft check before sign-out.
    cache.rememberInteraction(itemA, "Acme App");
    cache.saveReplyDraft(itemA.id, "User A draft 2");
    expect(cache.cachedInteraction(itemA.id)).not.toBeNull();
    expect(cache.replyDraft(itemA.id)).toBe("User A draft 2");

    // Sign out via directory user change (same path as setDirectoryUser(null)), then sign in as user B.
    for (const listener of state.userChangeListeners) listener(null);
    for (const listener of state.userChangeListeners) listener("user_b");

    expect(cache.cachedInteraction(itemA.id)).toBeNull();
    expect(cache.replyDraft(itemA.id)).toBe("");
    expect(cache.currentHandledIds().size).toBe(0);
    expect(cache.currentSettledRequests().size).toBe(0);

    // Late writes tagged with user A's generation must be ignored under user B.
    cache.markInteractionHandled(itemA, "approve", genA);
    cache.markInteractionQueued(itemA, "deny", "offline", { expectedGeneration: genA });
    cache.settleRequests([{ interaction: itemA, outcome: { kind: "expired" } }], genA);
    expect(cache.currentHandledIds().size).toBe(0);
    expect(cache.currentSettledRequests().size).toBe(0);

    // Explicit resetInboxCache empties everything and notifies subscribers.
    cache.rememberInteraction(itemA, "Acme App");
    cache.saveReplyDraft(itemA.id, "temp");
    cache.resetInboxCache();
    expect(cache.cachedInteraction(itemA.id)).toBeNull();
    expect(cache.replyDraft(itemA.id)).toBe("");
  });
});

describe("inbox-cache settle states and History inference", () => {
  it("uses known terminal status for withdrawn, never inferring withdrawn from absence on page 0", async () => {
    const cache = await import("./inbox-cache");
    const answered = interaction("int_answered");
    const expired = interaction("int_expired", {
      expiresAt: new Date(NOW + 30_000).toISOString(),
    });
    const withdrawn = interaction("int_withdrawn");
    const pageTwoAnswer = interaction("int_page_two");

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
    state.activityTotal = 25;

    const knownTerminals = new Map([["int_withdrawn", { status: "canceled" }]]);
    const outcomes = await cache.outcomesOf(
      [answered, expired, withdrawn, pageTwoAnswer],
      NOW,
      knownTerminals,
    );
    expect(outcomes.map(({ interaction: item, outcome }) => [item.id, outcome])).toEqual([
      ["int_answered", { kind: "answeredElsewhere", result: "Approved" }],
      ["int_expired", { kind: "expired" }],
      ["int_withdrawn", { kind: "withdrawn" }],
      // Page-two answer absent from page 0 must settle as unknown/gone, NOT withdrawn.
      ["int_page_two", { kind: "gone" }],
    ]);
  });

  it("skips the activity feed lookup when every vanished request is expired or has a known terminal status", async () => {
    const cache = await import("./inbox-cache");
    const expired = interaction("int_old", {
      expiresAt: new Date(NOW - 10_000).toISOString(),
    });
    const withdrawn = interaction("int_canceled");
    const outcomes = await cache.outcomesOf(
      [expired, withdrawn],
      NOW,
      new Map([["int_canceled", { status: "canceled" }]]),
    );
    expect(outcomes).toEqual([
      { interaction: expired, outcome: { kind: "expired" } },
      { interaction: withdrawn, outcome: { kind: "withdrawn" } },
    ]);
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
  });
});

describe("inbox-cache sendAnswer, slow-attempt recovery, and error classification", () => {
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

  it("distinguishes Device not found 404 from a closed request and maps digest mismatch 409", async () => {
    const { ApiError } = await import("./api-error");
    const cache = await import("./inbox-cache");

    // Device not found 404 must throw as a registration error, NOT return "taken".
    const device404 = new ApiError("Device not found", 404);
    state.respondError = device404;
    await expect(
      cache.sendAnswer(interaction("int_dev404"), { action: "approve" }),
    ).rejects.toThrow("Device not found");
    expect((cache.answerFailure(device404) as Error).message).toContain("no longer registered");

    // 409 already terminal with canceled interaction resolves "taken" and records withdrawn.
    state.respondError = new ApiError("Interaction is already terminal", 409, undefined, {
      error: "Interaction is already terminal",
      interaction: { status: "canceled" },
    });
    const canceledItem = interaction("int_term_canceled");
    expect(await cache.sendAnswer(canceledItem, { action: "approve" })).toBe("taken");
    expect(await cache.outcomesOf([canceledItem], NOW)).toEqual([
      { interaction: canceledItem, outcome: { kind: "withdrawn" } },
    ]);

    // Non-terminal 409 digest mismatch throws and maps via answerFailure.
    const mismatch = new ApiError("Interaction action digest mismatch", 409);
    state.respondError = mismatch;
    await expect(
      cache.sendAnswer(interaction("int_changed"), { action: "approve" }),
    ).rejects.toThrow("Interaction action digest mismatch");
    expect((cache.answerFailure(mismatch) as Error).message).toContain(
      "The request changed after it appeared",
    );
  });

  it("handles slow first attempt + queue retry 409 already-terminal + late first resolving true with exactly 2 POSTs", async () => {
    vi.useFakeTimers();
    const { ApiError } = await import("./api-error");
    const cache = await import("./inbox-cache");
    const item = interaction("int_slow_409_ok");

    let resolveFirst: (() => void) | undefined;
    let postCount = 0;
    state.respond = () => {
      postCount += 1;
      if (postCount === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.reject(
        new ApiError("Interaction is already terminal", 409, undefined, {
          error: "Interaction is already terminal",
        }),
      );
    };

    const pendingSend = cache.sendAnswer(item, { action: "approve" });
    await vi.advanceTimersByTimeAsync(cache.ANSWER_WAIT_MS);
    expect(await pendingSend).toBe("slow");

    // Flush ran POST #2 which got 409; waiting on late first attempt before settling.
    expect(postCount).toBe(2);
    expect(cache.currentSettledRequests().get(item.id)?.outcome).toEqual({
      kind: "queued",
      answer: "approve",
      reason: "slow",
    });

    // Late first attempt resolves true -> settles as answered (NOT withdrawn), still exactly 2 POSTs.
    resolveFirst?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.currentSettledRequests().get(item.id)?.outcome).toEqual({
      kind: "answered",
      answer: "approve",
    });
    expect(postCount).toBe(2);
  });

  it("settles with feed label after LATE_ATTEMPT_WAIT_MS when a slow first attempt never resolves", async () => {
    vi.useFakeTimers();
    const { ApiError } = await import("./api-error");
    const cache = await import("./inbox-cache");
    const item = interaction("int_slow_never");

    let postCount = 0;
    state.respond = () => {
      postCount += 1;
      if (postCount === 1) return new Promise<void>(() => {});
      return Promise.reject(new ApiError("Interaction is already terminal", 409));
    };
    state.activityResponses = [
      {
        id: `response:${item.id}`,
        kind: "response",
        sourceName: "Release agent",
        sourceImageUrl: null,
        title: item.title,
        detail: null,
        result: "Denied",
        url: null,
        createdAt: new Date(NOW).toISOString(),
      },
    ];

    const pendingSend = cache.sendAnswer(item, { action: "approve" });
    await vi.advanceTimersByTimeAsync(cache.ANSWER_WAIT_MS);
    expect(await pendingSend).toBe("slow");

    // Advance past LATE_ATTEMPT_WAIT_MS so the abandoned first attempt stops blocking settlement.
    await vi.advanceTimersByTimeAsync(cache.LATE_ATTEMPT_WAIT_MS);
    expect(cache.currentSettledRequests().get(item.id)?.outcome).toEqual({
      kind: "answeredElsewhere",
      result: "Denied",
    });
  });

  it("never claims Reply sent when another device replied with different text or only History Replied is known", async () => {
    const { ApiError } = await import("./api-error");
    const cache = await import("./inbox-cache");
    const interactions = await import("./interactions");

    // Case 1: 409 terminal body carries Device B's different reply text.
    const item1 = interaction("int_reply_diff", { kind: "reply", choices: ["reply"] });
    state.respondError = new TypeError("offline");
    expect(await cache.sendAnswer(item1, { action: "reply", response: "Ship it" })).toBe("offline");

    state.respondError = new ApiError("Interaction is already terminal", 409, undefined, {
      error: "Interaction is already terminal",
      interaction: {
        status: "replied",
        response: "Hold until Monday",
        respondingDeviceId: "dev_other",
      },
    });
    await interactions.flushInteractionResponses();
    await vi.waitFor(() =>
      expect(cache.currentSettledRequests().get(item1.id)?.outcome).toEqual({
        kind: "answeredElsewhere",
        result: "Replied",
      }),
    );

    // Case 2: 409 has no body and History only reports generic "Replied".
    const item2 = interaction("int_reply_history_only", { kind: "reply", choices: ["reply"] });
    state.respondError = new TypeError("offline");
    expect(await cache.sendAnswer(item2, { action: "reply", response: "Approve deploy" })).toBe(
      "offline",
    );

    state.respondError = new ApiError("Interaction is already terminal", 409);
    state.activityResponses = [
      {
        id: `response:${item2.id}`,
        kind: "response",
        sourceName: "Release agent",
        sourceImageUrl: null,
        title: item2.title,
        detail: item2.prompt,
        result: "Replied",
        url: null,
        createdAt: new Date(NOW).toISOString(),
      },
    ];
    await interactions.flushInteractionResponses();
    await vi.waitFor(() =>
      expect(cache.currentSettledRequests().get(item2.id)?.outcome).toEqual({
        kind: "answeredElsewhere",
        result: "Replied",
      }),
    );

    // Case 3: 409 terminal body matches BOTH our reply text and our device -> confirmed Reply sent.
    const item3 = interaction("int_reply_same", { kind: "reply", choices: ["reply"] });
    state.respondError = new TypeError("offline");
    expect(await cache.sendAnswer(item3, { action: "reply", response: "Ship it" })).toBe("offline");
    state.respondError = new ApiError("Interaction is already terminal", 409, undefined, {
      error: "Interaction is already terminal",
      interaction: {
        status: "replied",
        response: "Ship it",
        respondingDeviceId: "dev_1",
      },
    });
    await interactions.flushInteractionResponses();
    await vi.waitFor(() =>
      expect(cache.currentSettledRequests().get(item3.id)?.outcome).toEqual({
        kind: "answered",
        answer: "reply",
      }),
    );

    // Case 4: 409 terminal body matches text, but respondingDeviceId is missing (e.g. token route)
    // -> MUST NOT claim "Reply sent"; settles neutrally as "gone" ("No longer waiting").
    const item4 = interaction("int_reply_missing_device", { kind: "reply", choices: ["reply"] });
    state.respondError = new TypeError("offline");
    expect(await cache.sendAnswer(item4, { action: "reply", response: "Ship it" })).toBe("offline");
    state.respondError = new ApiError("Interaction is already terminal", 409, undefined, {
      error: "Interaction is already terminal",
      interaction: {
        status: "replied",
        response: "Ship it",
      },
    });
    await interactions.flushInteractionResponses();
    await vi.waitFor(() =>
      expect(cache.currentSettledRequests().get(item4.id)?.outcome).toEqual({
        kind: "gone",
      }),
    );

    // Case 5: 409 terminal body matches text, but respondingDeviceId belongs to a DIFFERENT device
    // -> answeredElsewhere ("Replied"), NOT "Reply sent".
    const item5 = interaction("int_reply_other_device", { kind: "reply", choices: ["reply"] });
    state.respondError = new TypeError("offline");
    expect(await cache.sendAnswer(item5, { action: "reply", response: "Ship it" })).toBe("offline");
    state.respondError = new ApiError("Interaction is already terminal", 409, undefined, {
      error: "Interaction is already terminal",
      interaction: {
        status: "replied",
        response: "Ship it",
        respondingDeviceId: "dev_other",
      },
    });
    await interactions.flushInteractionResponses();
    await vi.waitFor(() =>
      expect(cache.currentSettledRequests().get(item5.id)?.outcome).toEqual({
        kind: "answeredElsewhere",
        result: "Replied",
      }),
    );
  });

  it("aborts sendAnswer before persisting or posting if sign-out happens while reading device ID", async () => {
    const cache = await import("./inbox-cache");
    const item = interaction("int_signout_read");
    let resolveDeviceRead!: (value: string | null) => void;
    state.deviceIdRead = () =>
      new Promise<string | null>((resolve) => {
        resolveDeviceRead = resolve;
      });

    const pending = cache.sendAnswer(item, { action: "approve" });
    await Promise.resolve();

    // User signs out before DEVICE_ID_KEY read resolves.
    for (const listener of state.userChangeListeners) listener(null);
    resolveDeviceRead("dev_1");

    await expect(pending).rejects.toThrow(/Session changed/i);
    expect(state.calls.some((call) => call.startsWith("store:set:"))).toBe(false);
    expect(state.calls.some((call) => call.startsWith("api:respond"))).toBe(false);
    expect(state.store.size).toBe(0);
  });

  it("releases the answering lock if cache generation changes right after saveAnswerBeforeSending", async () => {
    const cache = await import("./inbox-cache");
    const interactions = await import("./interactions");
    const item = interaction("int_post_save_mismatch");

    state.onStoreSet = (key) => {
      if (key === "hark.interaction.responseQueue.v1") {
        cache.resetInboxCache();
      }
    };

    await expect(cache.sendAnswer(item, { action: "approve" })).rejects.toThrow(/Session changed/i);
    expect(state.calls.some((call) => call.startsWith("api:respond"))).toBe(false);

    // Because answering.delete(item.id) ran before throwing, the saved item is
    // visible to visitQueuedAnswers instead of stranded behind the answering lock.
    let seen: string[] = [];
    await interactions.visitQueuedAnswers((answers) => {
      seen = answers.map((entry) => entry.interactionId);
    });
    expect(seen).toEqual(["int_post_save_mismatch"]);
  });

  it("surfaces a queued non-terminal 409 digest mismatch via onQueuedAnswerFailure instead of silently restoring buttons", async () => {
    const { ApiError } = await import("./api-error");
    const cache = await import("./inbox-cache");
    const interactions = await import("./interactions");

    const failures: unknown[] = [];
    const unsub = cache.onQueuedAnswerFailure((err) => failures.push(err));
    try {
      const item = interaction("int_queued_digest");
      state.respondError = new TypeError("offline");
      expect(await cache.sendAnswer(item, { action: "approve" })).toBe("offline");

      state.respondError = new ApiError("Interaction action digest mismatch", 409);
      await interactions.flushInteractionResponses();

      await vi.waitFor(() => expect(failures).toHaveLength(1));
      expect(cache.currentSettledRequests().has(item.id)).toBe(false);
      expect(cache.currentHandledIds().has(item.id)).toBe(false);
      expect((cache.answerFailure(failures[0]) as Error).message).toContain(
        "The request changed after it appeared",
      );
    } finally {
      unsub();
    }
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
});
