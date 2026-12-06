import { Linking } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  categories: [] as Array<{
    actions: Array<Record<string, unknown>>;
    identifier: string;
  }>,
  badgeCounts: [] as number[],
  cookie: "session" as string | undefined,
  isDevice: true,
  store: new Map<string, string>(),
  storeReadError: undefined as Error | undefined,
  storeReadErrorForKey: undefined as ((key: string) => Error | undefined) | undefined,
  submissions: [] as Array<{ id: string; input: Record<string, unknown> }>,
  pageAcks: [] as Array<{ id: string; responseToken?: string }>,
  pageAckError: undefined as unknown,
  pageAckHandler: undefined as
    | ((id: string, responseToken?: string) => Promise<unknown>)
    | undefined,
  submit: undefined as
    | ((id: string, input: Record<string, unknown>) => Promise<unknown>)
    | undefined,
  directoryRefreshes: 0,
  userChangeListeners: new Set<(userId: string | null) => void>(),
}));

vi.mock("expo-device", () => ({
  get isDevice() {
    return state.isDevice;
  },
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => {
    const keyError = state.storeReadErrorForKey?.(key) ?? state.storeReadError;
    if (keyError) throw keyError;
    return state.store.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => {
    state.store.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    state.store.delete(key);
  },
}));

vi.mock("expo-notifications", () => ({
  DEFAULT_ACTION_IDENTIFIER: "expo.modules.notifications.actions.DEFAULT",
  setNotificationCategoryAsync: async (
    identifier: string,
    actions: Array<Record<string, unknown>>,
  ) => {
    state.categories.push({ identifier, actions });
  },
  setBadgeCountAsync: async (value: number) => {
    state.badgeCounts.push(value);
    return true;
  },
}));

vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-native", () => ({ Linking: { openURL: vi.fn() } }));

vi.mock("./auth", () => ({ getCookie: () => state.cookie }));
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
      listInbox: async () => ({ items: [], nextCursor: null, unresolvedCount: 0 }),
      respondToInteraction: async (id: string, input: Record<string, unknown>) => {
        state.submissions.push({ id, input });
        return state.submit?.(id, input);
      },
      respondToInteractionWithToken: async (id: string, input: Record<string, unknown>) => {
        state.submissions.push({ id, input });
        return state.submit?.(id, input);
      },
      acknowledgePage: async (id: string) => {
        state.pageAcks.push({ id });
        if (state.pageAckHandler) return state.pageAckHandler(id);
        if (state.pageAckError) throw state.pageAckError;
        return { page: {} };
      },
      acknowledgePageWithToken: async (id: string, responseToken: string) => {
        state.pageAcks.push({ id, responseToken });
        if (state.pageAckHandler) return state.pageAckHandler(id, responseToken);
        if (state.pageAckError) throw state.pageAckError;
        return { ok: true, status: "acknowledged" };
      },
    },
  };
});

import { router } from "expo-router";
import { ApiError } from "./api-error";
import {
  ATTEMPT_TIMEOUT_MS,
  clearInteractionResponses,
  DEVICE_ID_KEY,
  flushInteractionResponses,
  flushPageAcknowledgements,
  handleNotificationResponse,
  type InteractionActionEvent,
  leaveAnswerToQueue,
  MAX_QUEUED_RESPONSES,
  onInteractionActionState,
  onPageAckState,
  onQueuedResponseDone,
  type PageAckEvent,
  QueueFullError,
  registerInteractionCategories,
  removeQueuedAnswer,
  saveAnswerBeforeSending,
  setNotificationNavigation,
  submitInteractionResponse,
  submitPageAcknowledgement,
  visitQueuedAnswers,
} from "./interactions";
import {
  createNotificationTapGate,
  shouldOpenNotificationDestination,
} from "./notification-response-handler";

function defaultResponse(url: string) {
  return {
    actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
    notification: {
      request: { content: { data: { url } } },
    },
  } as never;
}

const QUEUE_KEY = "hark.interaction.responseQueue.v1";
const DIGEST = "a".repeat(64);

function approvalResponse(interactionId: string) {
  return {
    actionIdentifier: "HARK_APPROVE",
    notification: {
      request: { content: { data: { interactionId, actionDigest: DIGEST } } },
    },
  } as never;
}

function credentialResponse(interactionId: string) {
  return {
    actionIdentifier: "HARK_APPROVE",
    notification: {
      request: {
        content: {
          data: { interactionId, actionDigest: DIGEST, responseToken: "r".repeat(43) },
        },
      },
    },
  } as never;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  setNotificationNavigation();
  state.cookie = "session";
  state.isDevice = true;
  state.storeReadError = undefined;
  state.storeReadErrorForKey = undefined;
  state.categories.length = 0;
  state.badgeCounts.length = 0;
  state.submit = undefined;
  state.submissions.length = 0;
  state.pageAcks.length = 0;
  state.pageAckError = undefined;
  state.pageAckHandler = undefined;
  state.directoryRefreshes = 0;
  await clearInteractionResponses();
  state.store.clear();
  vi.mocked(Linking.openURL).mockReset();
});

describe("interaction notification categories", () => {
  it("keeps text replies inline and available from the lock screen", async () => {
    await registerInteractionCategories();
    const reply = state.categories.find(({ identifier }) => identifier === "HARK_REPLY_V1");
    expect(reply?.actions).toEqual([
      expect.objectContaining({
        identifier: "HARK_REPLY",
        textInput: { submitButtonTitle: "Send", placeholder: "Reply" },
        options: {
          isAuthenticationRequired: false,
          opensAppToForeground: false,
        },
      }),
    ]);
  });
});

describe("notification tap routing", () => {
  const sshuvPrefix = "https://app.example.test/conversation/v1/";
  const sshuvUrl = `${sshuvPrefix}synthetic_reference_1234567890`;
  const defaultResponse = (url: string) =>
    ({
      actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
      notification: {
        date: Date.now(),
        request: {
          content: {
            title: "Synthetic task",
            body: "Ready",
            data: { eventId: "evt_synthetic", url },
          },
        },
      },
    }) as never;

  it("forwards an explicitly configured SSHuv default tap before opening detail", async () => {
    vi.mocked(Linking.openURL).mockResolvedValue(undefined);
    const detail = vi.fn();
    await handleNotificationResponse(defaultResponse(sshuvUrl), detail, sshuvPrefix);
    expect(Linking.openURL).toHaveBeenCalledWith(sshuvUrl);
    expect(detail).not.toHaveBeenCalled();
    expect(state.submissions).toHaveLength(0);
  });

  it("keeps a durable detail fallback when forwarding fails", async () => {
    vi.mocked(Linking.openURL).mockRejectedValue(new Error("synthetic unavailable app"));
    const detail = vi.fn();
    await handleNotificationResponse(defaultResponse(sshuvUrl), detail, sshuvPrefix);
    expect(Linking.openURL).toHaveBeenCalledTimes(1);
    expect(detail).toHaveBeenCalledWith(expect.objectContaining({ eventId: "evt_synthetic" }));
  });

  it.each([
    `${sshuvUrl}?command=approve`,
    sshuvUrl.replace("app.example.test", "other.example.test"),
    sshuvUrl.replace("/v1/", "/v2/"),
  ])("keeps invalid or untrusted SSHuv destinations inside SHark: %s", async (url) => {
    const detail = vi.fn();
    await handleNotificationResponse(defaultResponse(url), detail, sshuvPrefix);
    expect(Linking.openURL).not.toHaveBeenCalled();
    expect(detail).toHaveBeenCalledTimes(1);
  });

  it("never forwards an approval action even when its notification has an SSHuv URL", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_synthetic");
    await handleNotificationResponse(
      {
        actionIdentifier: "HARK_APPROVE",
        notification: {
          request: {
            content: {
              data: {
                interactionId: "int_synthetic",
                actionDigest: DIGEST,
                url: sshuvUrl,
              },
            },
          },
        },
      } as never,
      vi.fn(),
      sshuvPrefix,
    );
    expect(Linking.openURL).not.toHaveBeenCalled();
    expect(state.submissions[0]?.input.action).toBe("approve");
  });

  const urlOnlyResponse = (url: string) =>
    ({
      actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
      notification: { request: { content: { data: { url } } } },
    }) as never;

  it.each([sshuvPrefix, "invalid-prefix"])(
    "blocks untrusted URL-only taps when a prefix is configured: %s",
    async (prefix) => {
      vi.mocked(Linking.openURL).mockResolvedValue(undefined);
      const detail = vi.fn();
      await handleNotificationResponse(
        urlOnlyResponse("https://other.example.test/untrusted"),
        detail,
        prefix,
      );
      expect(Linking.openURL).not.toHaveBeenCalled();
      expect(detail).not.toHaveBeenCalled();
    },
  );

  it("blocks untrusted taps without a detail callback when a prefix is configured", async () => {
    vi.mocked(Linking.openURL).mockResolvedValue(undefined);
    await handleNotificationResponse(
      defaultResponse("https://other.example.test/untrusted"),
      undefined,
      sshuvPrefix,
    );
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it.each(["", undefined])(
    "never opens raw push URLs externally when SSHuv forwarding is unset (%j)",
    async (prefix) => {
      vi.mocked(Linking.openURL).mockResolvedValue(undefined);
      const url = "https://example.test/legacy";
      await handleNotificationResponse(urlOnlyResponse(url), undefined, prefix);
      expect(Linking.openURL).not.toHaveBeenCalled();
    },
  );

  it("forwards a valid URL-only SSHuv tap without requiring notification detail", async () => {
    vi.mocked(Linking.openURL).mockResolvedValue(undefined);
    await handleNotificationResponse(urlOnlyResponse(sshuvUrl), undefined, sshuvPrefix);
    expect(Linking.openURL).toHaveBeenCalledWith(sshuvUrl);
  });

  it("opens the durable in-app detail before an external rich link", async () => {
    const opened: Array<{ eventId: string | null }> = [];
    await handleNotificationResponse(
      {
        actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
        notification: {
          date: Date.now(),
          request: {
            content: {
              title: "Build finished",
              body: "Open the complete result.",
              data: { eventId: "evt_1", url: "https://example.com/result" },
            },
          },
        },
      } as never,
      (detail) => opened.push(detail),
    );
    expect(opened).toEqual([expect.objectContaining({ eventId: "evt_1" })]);
    expect(Linking.openURL).not.toHaveBeenCalled();
  });
});

describe("interaction response queue", () => {
  it("submits with a response credential without a login cookie", async () => {
    state.cookie = undefined;
    state.store.set(DEVICE_ID_KEY, "dev_1");
    await handleNotificationResponse(credentialResponse("int_credential"));
    expect(state.submissions).toEqual([
      {
        id: "int_credential",
        input: {
          action: "approve",
          actionDigest: DIGEST,
          responseToken: "r".repeat(43),
          deviceId: "dev_1",
        },
      },
    ]);
  });
  it("preserves a response until registration provides a device ID", async () => {
    await handleNotificationResponse(approvalResponse("int_upgrade"));
    expect(state.submissions).toHaveLength(0);
    expect(JSON.parse(state.store.get(QUEUE_KEY) ?? "[]")).toEqual([
      {
        interactionId: "int_upgrade",
        input: { action: "approve", actionDigest: DIGEST },
      },
    ]);

    state.store.set(DEVICE_ID_KEY, "dev_registered");
    await flushInteractionResponses();
    expect(state.submissions).toEqual([
      {
        id: "int_upgrade",
        input: { action: "approve", actionDigest: DIGEST, deviceId: "dev_registered" },
      },
    ]);
    expect(state.store.has(QUEUE_KEY)).toBe(false);
  });

  it("automatically drains a response enqueued during a flush", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    let releaseFirst: (() => void) | undefined;
    state.submit = (id) =>
      id === "int_first"
        ? new Promise<void>((resolve) => {
            releaseFirst = resolve;
          })
        : Promise.resolve();

    const first = handleNotificationResponse(approvalResponse("int_first"));
    await vi.waitFor(() => expect(state.submissions).toHaveLength(1));
    const second = handleNotificationResponse(approvalResponse("int_second"));
    await vi.waitFor(() => expect(JSON.parse(state.store.get(QUEUE_KEY) ?? "[]")).toHaveLength(2));
    releaseFirst?.();
    await Promise.all([first, second]);

    expect(state.submissions.map(({ id }) => id)).toEqual(["int_first", "int_second"]);
    expect(state.store.has(QUEUE_KEY)).toBe(false);
  });

  it("coalesces concurrent flushes", async () => {
    state.cookie = undefined;
    await handleNotificationResponse(approvalResponse("int_once"));
    state.cookie = "session";
    state.store.set(DEVICE_ID_KEY, "dev_1");

    await Promise.all([flushInteractionResponses(), flushInteractionResponses()]);
    expect(state.submissions.map(({ id }) => id)).toEqual(["int_once"]);
  });

  it("rejects flush when SecureStore fails on a physical device instead of reporting success", async () => {
    state.store.set(
      QUEUE_KEY,
      JSON.stringify([
        { interactionId: "int_locked", input: { action: "approve", actionDigest: DIGEST } },
      ]),
    );
    state.isDevice = true;
    state.storeReadError = new Error("Keychain locked");
    await expect(flushInteractionResponses()).rejects.toThrow("Keychain locked");
    expect(state.submissions).toHaveLength(0);
  });

  it("rejects flush and preserves existing entries when ONLY the queue key fails to read (#180)", async () => {
    const existing = JSON.stringify([
      { interactionId: "int_existing", input: { action: "approve", actionDigest: DIGEST } },
    ]);
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.store.set(QUEUE_KEY, existing);
    state.isDevice = true;
    state.storeReadErrorForKey = (key) =>
      key === QUEUE_KEY ? new Error("Queue key unreadable") : undefined;

    await expect(flushInteractionResponses()).rejects.toThrow("Queue key unreadable");
    expect(state.submissions).toHaveLength(0);

    await expect(
      submitInteractionResponse("int_new", { action: "deny", actionDigest: DIGEST }),
    ).rejects.toThrow("Queue key unreadable");
    expect(state.store.get(QUEUE_KEY)).toBe(existing);

    await expect(
      saveAnswerBeforeSending("int_new", { action: "yes", actionDigest: DIGEST }),
    ).rejects.toThrow("Queue key unreadable");
    expect(state.store.get(QUEUE_KEY)).toBe(existing);

    const visited = vi.fn();
    await expect(visitQueuedAnswers(visited)).rejects.toThrow("Queue key unreadable");
    expect(visited).not.toHaveBeenCalled();

    // Once storage recovers, the preserved entry flushes cleanly.
    state.storeReadErrorForKey = undefined;
    await flushInteractionResponses();
    expect(state.submissions.map(({ id }) => id)).toEqual(["int_existing"]);
    expect(state.store.has(QUEUE_KEY)).toBe(false);
  });

  it("treats missing or malformed queue JSON as empty without failing", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.store.set(QUEUE_KEY, "{not-valid-json");
    await expect(flushInteractionResponses()).resolves.toBeUndefined();
    expect(state.submissions).toHaveLength(0);

    state.store.set(QUEUE_KEY, JSON.stringify({ not: "an-array" }));
    const seen: unknown[] = [];
    await visitQueuedAnswers((answers) => seen.push(...answers));
    expect(seen).toEqual([]);
  });

  it("saves answers before sending, shields them from concurrent flushes, and hands off via leaveAnswerToQueue", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    const verdicts: Array<{ id: string; delivered: boolean }> = [];
    const unsubscribe = onQueuedResponseDone((id, delivered) => verdicts.push({ id, delivered }));

    try {
      await saveAnswerBeforeSending("int_direct", { action: "approve", actionDigest: DIGEST });
      expect(JSON.parse(state.store.get(QUEUE_KEY) ?? "[]")).toEqual([
        { interactionId: "int_direct", input: { action: "approve", actionDigest: DIGEST } },
      ]);

      // Replacing an earlier answer for the same request keeps only the latest one.
      await saveAnswerBeforeSending("int_direct", { action: "deny", actionDigest: DIGEST });
      expect(JSON.parse(state.store.get(QUEUE_KEY) ?? "[]")).toEqual([
        { interactionId: "int_direct", input: { action: "deny", actionDigest: DIGEST } },
      ]);

      // While in-flight (`answering`), flush and visitQueuedAnswers both leave it alone.
      await flushInteractionResponses();
      expect(state.submissions).toHaveLength(0);
      const visited: string[] = [];
      await visitQueuedAnswers((answers) => {
        for (const item of answers) visited.push(item.interactionId);
      });
      expect(visited).toEqual([]);

      // Handing off to the retry queue flushes immediately and notifies listeners.
      leaveAnswerToQueue("int_direct");
      await vi.waitFor(() => expect(verdicts).toEqual([{ id: "int_direct", delivered: true }]));
      expect(state.submissions).toEqual([
        {
          id: "int_direct",
          input: { action: "deny", actionDigest: DIGEST, deviceId: "dev_1" },
        },
      ]);
      expect(state.store.has(QUEUE_KEY)).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it("skips a response removed while a flush pass is already in progress", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.store.set(
      QUEUE_KEY,
      JSON.stringify([
        { interactionId: "int_first", input: { action: "approve", actionDigest: DIGEST } },
        { interactionId: "int_second", input: { action: "yes", actionDigest: DIGEST } },
      ]),
    );
    let releaseFirst: (() => void) | undefined;
    state.submit = (id) =>
      id === "int_first"
        ? new Promise<void>((resolve) => {
            releaseFirst = resolve;
          })
        : Promise.resolve();

    const flush = flushInteractionResponses();
    await vi.waitFor(() => expect(state.submissions.map(({ id }) => id)).toEqual(["int_first"]));

    // Direct attempt settles int_second before the flush loop gets to it.
    await removeQueuedAnswer("int_second");
    releaseFirst?.();
    await flush;

    expect(state.submissions.map(({ id }) => id)).toEqual(["int_first"]);
    expect(state.store.has(QUEUE_KEY)).toBe(false);
  });

  it("notifies queued response listeners with delivered=false on terminal API refusals", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.submit = async () => {
      throw new ApiError("Interaction is already terminal", 409);
    };
    const verdicts: Array<{ id: string; delivered: boolean }> = [];
    const unsubscribe = onQueuedResponseDone((id, delivered) => verdicts.push({ id, delivered }));
    try {
      await submitInteractionResponse("int_taken", { action: "approve", actionDigest: DIGEST });
      expect(verdicts).toEqual([{ id: "int_taken", delivered: false }]);
      expect(state.store.has(QUEUE_KEY)).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it("survives an app kill after saveAnswerBeforeSending and flushes in persisted order on relaunch", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    await saveAnswerBeforeSending("int_kill_1", { action: "approve", actionDigest: DIGEST });
    await saveAnswerBeforeSending("int_kill_2", {
      action: "reply",
      response: "Ship it",
      actionDigest: DIGEST,
    });
    expect(state.submissions).toHaveLength(0);

    // Simulate process death by reloading the module with fresh in-memory state
    // while SecureStore keeps the persisted queue.
    vi.resetModules();
    const relaunched = await import("./interactions");
    await relaunched.flushInteractionResponses();

    expect(state.submissions.map(({ id, input }) => ({ id, action: input.action }))).toEqual([
      { id: "int_kill_1", action: "approve" },
      { id: "int_kill_2", action: "reply" },
    ]);
    expect(state.store.has(QUEUE_KEY)).toBe(false);
  });

  it("rejects page ack flush and submit when ONLY the page ack queue key fails to read (#180)", async () => {
    const pageQueueKey = "hark.page.ackQueue.v1";
    const existing = JSON.stringify([{ pageId: "page_existing", responseToken: "p".repeat(43) }]);
    state.store.set(pageQueueKey, existing);
    state.isDevice = true;
    state.storeReadErrorForKey = (key) =>
      key === pageQueueKey ? new Error("Page queue locked") : undefined;

    await expect(flushPageAcknowledgements()).rejects.toThrow("Page queue locked");
    expect(state.pageAcks).toHaveLength(0);

    await expect(
      submitPageAcknowledgement({ pageId: "page_new", responseToken: "q".repeat(43) }),
    ).rejects.toThrow("Page queue locked");
    expect(state.store.get(pageQueueKey)).toBe(existing);
  });

  it("rejects queue-key-only read failures even in simulator preview mode (no preview null-fallback)", async () => {
    const pageQueueKey = "hark.page.ackQueue.v1";
    const existingInteractions = JSON.stringify([
      { interactionId: "int_preview_err", input: { action: "approve", actionDigest: DIGEST } },
    ]);
    const existingPages = JSON.stringify([
      { pageId: "page_preview_err", responseToken: "p".repeat(43) },
    ]);
    state.isDevice = false;
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.store.set(QUEUE_KEY, existingInteractions);
    state.store.set(pageQueueKey, existingPages);

    state.storeReadErrorForKey = (key) =>
      key === QUEUE_KEY ? new Error("Preview queue read failed") : undefined;
    await expect(flushInteractionResponses()).rejects.toThrow("Preview queue read failed");
    await expect(
      submitInteractionResponse("int_other", { action: "deny", actionDigest: DIGEST }),
    ).rejects.toThrow("Preview queue read failed");
    expect(state.store.get(QUEUE_KEY)).toBe(existingInteractions);

    state.storeReadErrorForKey = (key) =>
      key === pageQueueKey ? new Error("Preview page queue read failed") : undefined;
    await expect(flushPageAcknowledgements()).rejects.toThrow("Preview page queue read failed");
    await expect(
      submitPageAcknowledgement({ pageId: "page_other", responseToken: "q".repeat(43) }),
    ).rejects.toThrow("Preview page queue read failed");
    expect(state.store.get(pageQueueKey)).toBe(existingPages);
  });

  it("emits real persistence/failure events for live notification actions when only the queue key fails", async () => {
    const events: InteractionActionEvent[] = [];
    const unsubscribe = onInteractionActionState((event) => events.push(event));
    try {
      state.store.set(DEVICE_ID_KEY, "dev_1");
      state.storeReadErrorForKey = (key) =>
        key === QUEUE_KEY ? new Error("Queue key unreadable") : undefined;

      await expect(handleNotificationResponse(approvalResponse("int_live_fail"))).rejects.toThrow(
        "Queue key unreadable",
      );
      expect(events).toEqual([
        expect.objectContaining({
          kind: "failed",
          interactionId: "int_live_fail",
          input: { action: "approve", actionDigest: DIGEST },
        }),
      ]);
      expect(state.submissions).toHaveLength(0);

      // Once readable, live action emits queued first, then flush delivers and refreshes directory.
      events.length = 0;
      state.storeReadErrorForKey = undefined;
      const verdicts: Array<{ id: string; delivered: boolean }> = [];
      const unsubDone = onQueuedResponseDone((id, delivered) => verdicts.push({ id, delivered }));
      try {
        await handleNotificationResponse(approvalResponse("int_live_ok"));
        expect(events).toEqual([
          {
            kind: "queued",
            interactionId: "int_live_ok",
            input: { action: "approve", actionDigest: DIGEST },
          },
        ]);
        expect(verdicts).toEqual([{ id: "int_live_ok", delivered: true }]);
        expect(state.directoryRefreshes).toBe(1);
      } finally {
        unsubDone();
      }
    } finally {
      unsubscribe();
    }
  });

  it("bounds each retry attempt with ATTEMPT_TIMEOUT_MS so a hung retry never blocks later answers", async () => {
    vi.useFakeTimers();
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.store.set(
      QUEUE_KEY,
      JSON.stringify([
        { interactionId: "int_hung", input: { action: "approve", actionDigest: DIGEST } },
        { interactionId: "int_second", input: { action: "yes", actionDigest: DIGEST } },
      ]),
    );
    state.submit = (id) =>
      id === "int_hung" ? new Promise<void>(() => {}) : Promise.resolve({ ok: true });

    const verdicts: Array<{ id: string; delivered: boolean }> = [];
    const unsub = onQueuedResponseDone((id, delivered) => verdicts.push({ id, delivered }));
    try {
      const flush = flushInteractionResponses();
      await vi.advanceTimersByTimeAsync(ATTEMPT_TIMEOUT_MS);
      await flush;

      expect(state.submissions.map(({ id }) => id)).toEqual(["int_hung", "int_second"]);
      expect(verdicts).toEqual([{ id: "int_second", delivered: true }]);
      // Uncertain hung entry stays queued while the second answer drained cleanly.
      expect(JSON.parse(state.store.get(QUEUE_KEY) ?? "[]")).toEqual([
        { interactionId: "int_hung", input: { action: "approve", actionDigest: DIGEST } },
      ]);
      expect(state.directoryRefreshes).toBe(1);
    } finally {
      unsub();
    }
  });

  it("refuses the 21st entry with QueueFullError instead of evicting accepted entries, surviving reload", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    const twenty = Array.from({ length: MAX_QUEUED_RESPONSES }, (_, index) => ({
      interactionId: `int_q_${index}`,
      input: { action: "approve" as const, actionDigest: DIGEST },
    }));
    state.store.set(QUEUE_KEY, JSON.stringify(twenty));

    await expect(
      submitInteractionResponse("int_q_21", { action: "deny", actionDigest: DIGEST }),
    ).rejects.toBeInstanceOf(QueueFullError);
    await expect(
      saveAnswerBeforeSending("int_q_21", { action: "yes", actionDigest: DIGEST }),
    ).rejects.toBeInstanceOf(QueueFullError);

    // Every previously accepted entry survives reload untouched.
    vi.resetModules();
    const reloaded = await import("./interactions");
    const seen: string[] = [];
    await reloaded.visitQueuedAnswers((answers) => {
      for (const item of answers) seen.push(item.interactionId);
    });
    expect(seen).toEqual(twenty.map((item) => item.interactionId));
  });

  it("refreshes the directory/badge after a flush completes with a cookie and skips when signed out", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.cookie = undefined;
    await handleNotificationResponse(credentialResponse("int_no_cookie"));
    expect(state.directoryRefreshes).toBe(0);

    state.cookie = "session";
    await submitInteractionResponse("int_with_cookie", { action: "approve", actionDigest: DIGEST });
    expect(state.directoryRefreshes).toBe(1);
  });
});

describe("on-call pages", () => {
  const TOKEN = "p".repeat(43);
  const page = {
    v: 1,
    pageId: "page_1",
    teamId: "team_1",
    groupName: "Platform",
    categoryId: "HARK_PAGE_V1",
    responseToken: TOKEN,
    appId: "app_previewstatus",
    url: "https://status.example.com/incidents/1",
  };
  const pageResponse = (actionIdentifier: string, data: Record<string, unknown> = page) =>
    ({ actionIdentifier, notification: { request: { content: { data } } } }) as never;

  it("opens the page screen on tap, even when the page names an app", async () => {
    await handleNotificationResponse(pageResponse("expo.modules.notifications.actions.DEFAULT"));
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/pages/[id]",
      params: { id: "page_1" },
    });
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("asks before escalating from the notification action", async () => {
    await handleNotificationResponse(pageResponse("HARK_ESCALATE"));
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/pages/[id]",
      params: { id: "page_1", intent: "escalate" },
    });
    expect(state.pageAcks).toEqual([]);
  });

  it("acknowledges with the response token without a session", async () => {
    state.cookie = undefined;
    await handleNotificationResponse(pageResponse("HARK_ACKNOWLEDGE"));
    expect(state.pageAcks).toEqual([{ id: "page_1", responseToken: TOKEN }]);
    expect(state.store.get("hark.page.ackQueue.v1")).toBeUndefined();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("keeps an acknowledgement queued while offline and drops it once claimed", async () => {
    state.pageAckError = new Error("offline");
    await handleNotificationResponse(pageResponse("HARK_ACKNOWLEDGE"));
    expect(JSON.parse(state.store.get("hark.page.ackQueue.v1") ?? "[]")).toEqual([
      { pageId: "page_1", responseToken: TOKEN },
    ]);

    state.pageAckError = new ApiError("Already claimed", 409);
    await flushPageAcknowledgements();
    expect(state.pageAcks).toHaveLength(2);
    expect(state.store.get("hark.page.ackQueue.v1")).toBeUndefined();
  });

  it("opens team invite links in the join screen", async () => {
    await handleNotificationResponse(defaultResponse("shark://join/abc123"));
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/join/[code]",
      params: { code: "abc123" },
    });
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  it("routes join, on-call, and page taps through installed navigation (goTo) while keeping SSHuv direct and fail-closed", async () => {
    const open = vi.fn();
    setNotificationNavigation({ open });
    const sshuvPrefix = "https://app.example.test/conversation/v1/";
    const sshuvUrl = `${sshuvPrefix}synthetic_reference_1234567890`;

    // Join beats SSHuv and routes through goTo.
    await handleNotificationResponse(defaultResponse("hark://join/abc123"), vi.fn(), sshuvPrefix);
    expect(open).toHaveBeenLastCalledWith({ pathname: "/join/[code]", params: { code: "abc123" } });
    expect(Linking.openURL).not.toHaveBeenCalled();

    // On-call beats SSHuv and routes through goTo.
    await handleNotificationResponse(
      defaultResponse("shark://oncall?team=team_1"),
      vi.fn(),
      sshuvPrefix,
    );
    expect(open).toHaveBeenLastCalledWith({ pathname: "/oncall", params: { team: "team_1" } });
    expect(Linking.openURL).not.toHaveBeenCalled();

    // Page tap routes through goTo.
    await handleNotificationResponse(
      pageResponse("expo.modules.notifications.actions.DEFAULT"),
      vi.fn(),
      sshuvPrefix,
    );
    expect(open).toHaveBeenLastCalledWith({ pathname: "/pages/[id]", params: { id: "page_1" } });
    expect(Linking.openURL).not.toHaveBeenCalled();

    // Valid SSHuv tap calls Linking.openURL directly, never via goTo or detail.
    open.mockClear();
    vi.mocked(Linking.openURL).mockResolvedValue(undefined);
    const detail = vi.fn();
    await handleNotificationResponse(defaultResponse(sshuvUrl), detail, sshuvPrefix);
    expect(Linking.openURL).toHaveBeenCalledWith(sshuvUrl);
    expect(open).not.toHaveBeenCalled();
    expect(detail).not.toHaveBeenCalled();

    // Untrusted URL when SSHuv prefix is configured fails closed (no Linking.openURL, no goTo).
    vi.mocked(Linking.openURL).mockClear();
    await handleNotificationResponse(
      defaultResponse("https://other.example.test/untrusted"),
      undefined,
      sshuvPrefix,
    );
    expect(Linking.openURL).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("catches navigation failures without rejecting notification handling", async () => {
    const open = vi.fn(() => Promise.reject(new Error("navigation failed")));
    setNotificationNavigation({ open });
    await expect(
      handleNotificationResponse(pageResponse("expo.modules.notifications.actions.DEFAULT")),
    ).resolves.toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("dedupes HARK_ESCALATE across launch and live delivery into one /pages/[id]?intent=escalate push in both orders", async () => {
    const escalateResponse = {
      actionIdentifier: "HARK_ESCALATE",
      notification: {
        date: 1_000,
        request: { identifier: "page-escalate-1", content: { data: page } },
      },
    } as never;

    // Order 1: live-first while unready, then launch replay.
    const openLiveFirst = vi.fn();
    const clearLiveFirst = vi.fn(async () => {});
    setNotificationNavigation({ open: openLiveFirst });
    const liveFirstGate = createNotificationTapGate({
      handle: (resp) => handleNotificationResponse(resp),
      clearLastNotificationResponse: clearLiveFirst,
    });
    liveFirstGate.receiveLive(escalateResponse);
    liveFirstGate.receiveLaunch(escalateResponse);
    await Promise.resolve();
    expect(openLiveFirst).not.toHaveBeenCalled();

    liveFirstGate.setReady(true);
    await vi.waitFor(() => expect(clearLiveFirst).toHaveBeenCalledTimes(1));
    expect(openLiveFirst).toHaveBeenCalledTimes(1);
    expect(openLiveFirst).toHaveBeenCalledWith({
      pathname: "/pages/[id]",
      params: { id: "page_1", intent: "escalate" },
    });

    // Order 2: launch-first while unready, then duplicate live delivery after ready.
    const openLaunchFirst = vi.fn();
    const clearLaunchFirst = vi.fn(async () => {});
    setNotificationNavigation({ open: openLaunchFirst });
    const launchFirstGate = createNotificationTapGate({
      handle: (resp) => handleNotificationResponse(resp),
      clearLastNotificationResponse: clearLaunchFirst,
    });
    launchFirstGate.receiveLaunch(escalateResponse);
    await Promise.resolve();
    expect(openLaunchFirst).not.toHaveBeenCalled();

    launchFirstGate.setReady(true);
    await vi.waitFor(() => expect(clearLaunchFirst).toHaveBeenCalledTimes(1));
    launchFirstGate.receiveLive(escalateResponse);
    await Promise.resolve();
    expect(openLaunchFirst).toHaveBeenCalledTimes(1);
    expect(openLaunchFirst).toHaveBeenCalledWith({
      pathname: "/pages/[id]",
      params: { id: "page_1", intent: "escalate" },
    });
  });

  it("drops a signed-out cold tap without navigating or storing anything", async () => {
    const navigated = vi.fn();
    const clearLast = vi.fn(async () => {});
    setNotificationNavigation({
      open: (dest) => {
        const path = typeof dest === "string" ? dest : dest.pathname;
        if (shouldOpenNotificationDestination(path, false)) navigated(dest);
      },
    });
    const gate = createNotificationTapGate({
      handle: (resp) =>
        handleNotificationResponse(resp, () => {
          if (shouldOpenNotificationDestination("/inbox-detail?id=evt_1", false)) {
            navigated("/inbox-detail?id=evt_1");
          }
        }),
      clearLastNotificationResponse: clearLast,
    });

    gate.receiveLaunch({
      actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
      notification: {
        date: 1_000,
        request: {
          identifier: "signed-out-tap",
          content: {
            title: "Build finished",
            body: "Done",
            data: { eventId: "evt_1", pageId: "page_1", v: 1, teamId: "team_1" },
          },
        },
      },
    } as never);
    gate.setReady(true);
    await vi.waitFor(() => expect(clearLast).toHaveBeenCalledTimes(1));

    expect(navigated).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(state.store.size).toBe(0);
  });

  it("stops flushInteractionResponses and flushPageAcknowledgements on sign-out mid-POST with no further POSTs, removals, or events in the new session", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_a");
    state.store.set(
      QUEUE_KEY,
      JSON.stringify([
        { interactionId: "int_a1", input: { action: "approve", actionDigest: DIGEST } },
        { interactionId: "int_a2", input: { action: "deny", actionDigest: DIGEST } },
      ]),
    );
    state.store.set(
      "hark.page.ackQueue.v1",
      JSON.stringify([{ pageId: "page_a1" }, { pageId: "page_a2" }]),
    );

    let releaseInteractionA1!: () => void;
    let releasePageA1!: () => void;
    state.submit = (id) => {
      if (id === "int_a1") {
        return new Promise<void>((resolve) => {
          releaseInteractionA1 = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    };
    state.pageAckHandler = (id) => {
      if (id === "page_a1") {
        return new Promise<void>((resolve) => {
          releasePageA1 = resolve;
        });
      }
      return Promise.resolve({ page: {} });
    };

    const doneEvents: Array<{ id: string; delivered: boolean }> = [];
    const unsub = onQueuedResponseDone((id, delivered) => doneEvents.push({ id, delivered }));
    try {
      const flushInteractions = flushInteractionResponses();
      const flushPages = flushPageAcknowledgements();
      await vi.waitFor(() => {
        expect(state.submissions.map((s) => s.id)).toEqual(["int_a1"]);
        expect(state.pageAcks.map((p) => p.id)).toEqual(["page_a1"]);
      });

      // Sign out user A while the first POSTs are still in flight.
      await clearInteractionResponses();
      for (const listener of state.userChangeListeners) listener(null);

      // User B signs in and persists their own queued entries.
      state.store.set(DEVICE_ID_KEY, "dev_b");
      for (const listener of state.userChangeListeners) listener("user_b");
      state.store.set(
        QUEUE_KEY,
        JSON.stringify([
          { interactionId: "int_b1", input: { action: "yes", actionDigest: DIGEST } },
        ]),
      );
      state.store.set("hark.page.ackQueue.v1", JSON.stringify([{ pageId: "page_b1" }]));

      // Now user A's first POSTs resolve.
      releaseInteractionA1();
      releasePageA1();
      await Promise.all([flushInteractions, flushPages]);

      // Neither int_a2 nor page_a2 was posted; no completion events fired for A;
      // and user B's queues stayed untouched!
      expect(state.submissions.map((s) => s.id)).toEqual(["int_a1"]);
      expect(state.pageAcks.map((p) => p.id)).toEqual(["page_a1"]);
      expect(doneEvents).toEqual([]);
      expect(JSON.parse(state.store.get(QUEUE_KEY) ?? "[]")).toEqual([
        { interactionId: "int_b1", input: { action: "yes", actionDigest: DIGEST } },
      ]);
      expect(JSON.parse(state.store.get("hark.page.ackQueue.v1") ?? "[]")).toEqual([
        { pageId: "page_b1" },
      ]);
    } finally {
      unsub();
    }
  });

  it("emits queued with the persisted entry when a duplicate action arrives (Approve then Deny -> Approved)", async () => {
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.submit = async () => {
      throw new TypeError("offline");
    };
    const events: InteractionActionEvent[] = [];
    const unsub = onInteractionActionState((event) => events.push(event));
    try {
      await submitInteractionResponse("int_dup", { action: "approve", actionDigest: DIGEST });
      await submitInteractionResponse("int_dup", { action: "deny", actionDigest: DIGEST });

      expect(events).toEqual([
        {
          kind: "queued",
          interactionId: "int_dup",
          input: { action: "approve", actionDigest: DIGEST },
        },
        {
          kind: "queued",
          interactionId: "int_dup",
          input: { action: "approve", actionDigest: DIGEST },
        },
      ]);
    } finally {
      unsub();
    }
  });

  it("emits a failed page-ack event and rejects with QueueFullError when the page ack queue is full", async () => {
    const full = Array.from({ length: MAX_QUEUED_RESPONSES }, (_, i) => ({
      pageId: `page_${i}`,
    }));
    state.store.set("hark.page.ackQueue.v1", JSON.stringify(full));

    const events: PageAckEvent[] = [];
    const unsub = onPageAckState((event) => events.push(event));
    try {
      await expect(submitPageAcknowledgement({ pageId: "page_overflow" })).rejects.toBeInstanceOf(
        QueueFullError,
      );
      expect(events).toEqual([
        {
          kind: "failed",
          pageId: "page_overflow",
          error: expect.any(QueueFullError),
        },
      ]);
      expect(JSON.parse(state.store.get("hark.page.ackQueue.v1") ?? "[]")).toHaveLength(
        MAX_QUEUED_RESPONSES,
      );
    } finally {
      unsub();
    }
  });

  it("flushes a newly enqueued answer immediately even when an earlier entry timed out in the same pass", async () => {
    vi.useFakeTimers();
    state.store.set(DEVICE_ID_KEY, "dev_1");
    state.store.set(
      QUEUE_KEY,
      JSON.stringify([
        { interactionId: "int_hung", input: { action: "approve", actionDigest: DIGEST } },
      ]),
    );
    state.submit = (id) => {
      if (id === "int_hung") return new Promise(() => {});
      return Promise.resolve({ ok: true });
    };

    const flush = flushInteractionResponses();
    await vi.waitFor(() => expect(state.submissions.map((s) => s.id)).toEqual(["int_hung"]));

    // Enqueue a fresh answer while int_hung is still timing out (sets flushRequested = true).
    const submitNew = submitInteractionResponse("int_fresh", {
      action: "yes",
      actionDigest: DIGEST,
    });

    // Advance past int_hung's timeout -> pass 2 runs immediately without waiting 30 s,
    // skips int_hung (failedInFlush), and delivers int_fresh right away.
    await vi.advanceTimersByTimeAsync(ATTEMPT_TIMEOUT_MS + 10);
    await Promise.all([flush, submitNew]);

    expect(state.submissions.map((s) => s.id)).toEqual(["int_hung", "int_fresh"]);
    expect(JSON.parse(state.store.get(QUEUE_KEY) ?? "[]")).toEqual([
      { interactionId: "int_hung", input: { action: "approve", actionDigest: DIGEST } },
    ]);
  });
});
