import type { OncallPageDto } from "@hark/contracts";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./api-error";
import {
  canLoadProtectedResource,
  createRequestGuard,
  runGuardedMutation,
  runPageAction,
} from "./request-guard";

function makePage(overrides: Partial<OncallPageDto> = {}): OncallPageDto {
  return {
    id: "page_1",
    teamId: "team_1",
    groupId: "grp_1",
    groupName: "Platform",
    title: "API 5xx spike",
    body: null,
    url: null,
    app: null,
    source: "pager",
    dedupKey: null,
    status: "triggered",
    repeatCount: 0,
    escalationStep: 0,
    nextEscalationAt: null,
    notified: [],
    undelivered: [],
    acknowledgedBy: null,
    acknowledgedAt: null,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as OncallPageDto;
}

describe("request-guard & guarded mutations", () => {
  it("drops delayed prompt confirmations if account generation, target, or mount changed before confirm (item 1)", async () => {
    let generation = 1;
    const guard = createRequestGuard(() => generation, "team_a");

    // 1. Account switch before confirm
    const scopeAccountSwitch = guard.captureAction("team_a");
    generation = 2;
    const sendAccountSwitch = vi.fn(async () => "ok");
    const ranAccountSwitch = await runGuardedMutation({
      scope: scopeAccountSwitch,
      send: sendAccountSwitch,
    });
    expect(ranAccountSwitch).toBe(false);
    expect(sendAccountSwitch).not.toHaveBeenCalled();

    // 2. Target switch before confirm
    const scopeTargetSwitch = guard.captureAction("team_a");
    guard.setTarget("team_b");
    const sendTargetSwitch = vi.fn(async () => "ok");
    const ranTargetSwitch = await runGuardedMutation({
      scope: scopeTargetSwitch,
      send: sendTargetSwitch,
    });
    expect(ranTargetSwitch).toBe(false);
    expect(sendTargetSwitch).not.toHaveBeenCalled();

    // 3. Unmount before confirm
    const scopeUnmount = guard.captureAction("team_b");
    guard.setMounted(false);
    const sendUnmount = vi.fn(async () => "ok");
    const ranUnmount = await runGuardedMutation({
      scope: scopeUnmount,
      send: sendUnmount,
    });
    expect(ranUnmount).toBe(false);
    expect(sendUnmount).not.toHaveBeenCalled();
  });

  it("runs shared effects after sheet unmount for page ack/resolve/escalate while skipping screen effects (core + item 2)", async () => {
    let generation = 3;
    const guard = createRequestGuard(() => generation, "page_1");
    const scope = guard.captureAction("page_1");

    let resolveAck!: (page: OncallPageDto) => void;
    const ackPromise = new Promise<OncallPageDto>((resolve) => {
      resolveAck = resolve;
    });

    const dismissNotificationsForPage = vi.fn(async () => {});
    const patchDirectoryPage = vi.fn(() => true);
    const evictDirectoryPage = vi.fn(() => true);
    const refreshDirectory = vi.fn(async () => null);
    const onScreenSuccess = vi.fn();
    const onFinallyScreen = vi.fn();

    const task = runPageAction({
      scope,
      invalidateReads: () => {
        guard.invalidateReads();
      },
      send: () => ackPromise,
      reloadLatest: async () => makePage(),
      dismissNotificationsForPage,
      patchDirectoryPage,
      evictDirectoryPage,
      refreshDirectory,
      getViewerId: () => "user_a",
      onScreenSuccess,
      onScreenSync: vi.fn(),
      onScreenMissing: vi.fn(),
      onScreenConflict: vi.fn(),
      onScreenError: vi.fn(),
      onFinallyScreen,
    });

    // User closes the sheet while ack is still in flight.
    guard.setMounted(false);

    const acked = makePage({
      status: "acknowledged",
      acknowledgedBy: { userId: "user_a", name: "Alex", image: null },
    });
    resolveAck(acked);
    await task;

    // Shared effects MUST still run because account generation matches.
    expect(dismissNotificationsForPage).toHaveBeenCalledWith("page_1");
    expect(patchDirectoryPage).toHaveBeenCalledWith(acked, 3);
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    // Screen effects MUST NOT run after unmount.
    expect(onScreenSuccess).not.toHaveBeenCalled();
    expect(onFinallyScreen).not.toHaveBeenCalled();

    // If account switched before response, neither shared nor screen effects run.
    guard.setMounted(true);
    const scope2 = guard.captureAction("page_1");
    let resolveResolve!: (page: OncallPageDto) => void;
    const resolvePromise = new Promise<OncallPageDto>((resolve) => {
      resolveResolve = resolve;
    });
    const dismiss2 = vi.fn(async () => {});
    const patch2 = vi.fn(() => true);
    const refresh2 = vi.fn(async () => null);
    const task2 = runPageAction({
      scope: scope2,
      invalidateReads: () => {
        guard.invalidateReads();
      },
      send: () => resolvePromise,
      reloadLatest: async () => makePage(),
      dismissNotificationsForPage: dismiss2,
      patchDirectoryPage: patch2,
      evictDirectoryPage: vi.fn(() => true),
      refreshDirectory: refresh2,
      getViewerId: () => "user_a",
      onScreenSuccess: vi.fn(),
      onScreenSync: vi.fn(),
      onScreenMissing: vi.fn(),
      onScreenConflict: vi.fn(),
      onScreenError: vi.fn(),
    });
    generation = 4;
    resolveResolve(makePage({ status: "resolved" }));
    await task2;
    expect(dismiss2).not.toHaveBeenCalled();
    expect(patch2).not.toHaveBeenCalled();
    expect(refresh2).not.toHaveBeenCalled();
  });

  it("applies shared-vs-screen split to the 409 handleConflict path after unmount and on live screen", async () => {
    const generation = 5;
    const guard = createRequestGuard(() => generation, "page_1");
    const scope = guard.captureAction("page_1");

    let rejectMutation!: (error: unknown) => void;
    const mutationPromise = new Promise<OncallPageDto>((_resolve, reject) => {
      rejectMutation = reject;
    });

    const latestFromServer = makePage({
      status: "resolved",
      resolvedBy: { userId: "user_maya", name: "Maya", image: null },
    });
    const dismissNotificationsForPage = vi.fn(async () => {});
    const patchDirectoryPage = vi.fn(() => true);
    const refreshDirectory = vi.fn(async () => null);
    const onScreenSync = vi.fn();
    const onScreenConflict = vi.fn();

    const task = runPageAction({
      scope,
      invalidateReads: () => {
        guard.invalidateReads();
      },
      send: () => mutationPromise,
      reloadLatest: async () => latestFromServer,
      dismissNotificationsForPage,
      patchDirectoryPage,
      evictDirectoryPage: vi.fn(() => true),
      refreshDirectory,
      getViewerId: () => "user_self",
      onScreenSuccess: vi.fn(),
      onScreenSync,
      onScreenMissing: vi.fn(),
      onScreenConflict,
      onScreenError: vi.fn(),
    });

    // Unmount before 409 arrives -> reload + shared effects still run, alert is skipped.
    guard.setMounted(false);
    rejectMutation(new ApiError("Conflict", 409, "conflict"));
    await task;

    expect(dismissNotificationsForPage).toHaveBeenCalledWith("page_1");
    expect(patchDirectoryPage).toHaveBeenCalledWith(latestFromServer, 5);
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    expect(onScreenSync).not.toHaveBeenCalled();
    expect(onScreenConflict).not.toHaveBeenCalled();
  });

  it("holds cold /pages/:id load while session is pending and completes once account scope is ready (item 3)", async () => {
    expect(canLoadProtectedResource(true, false, false)).toBe(false);
    expect(canLoadProtectedResource(true, true, false)).toBe(false);
    expect(canLoadProtectedResource(false, false, false)).toBe(false);
    expect(canLoadProtectedResource(false, true, false)).toBe(true);
    expect(canLoadProtectedResource(true, false, true)).toBe(true);

    // Simulate cold launch: initial session pending (gen 0), then session arrives (gen 0 -> 1).
    let generation = 0;
    const guard = createRequestGuard(() => generation, "page_cold");
    const apiGetPage = vi.fn(async (id: string) => makePage({ id, status: "triggered" }));
    const state: { loadedPage: OncallPageDto | null } = { loadedPage: null };

    const tryLoad = async (sessionPending: boolean, hasSession: boolean) => {
      if (!canLoadProtectedResource(sessionPending, hasSession, false)) return;
      const read = guard.beginRead();
      const page = await apiGetPage(read.target);
      if (!read.isCurrentRead()) return;
      state.loadedPage = page;
    };

    // 1. Cold mount while session is still pending -> no unauthenticated request fired.
    await tryLoad(true, false);
    expect(apiGetPage).not.toHaveBeenCalled();
    expect(state.loadedPage).toBeNull();

    // 2. Session resolves while directory user settles -> generation bumps mid-flight,
    //    dropping the stale gen-0 read; generation change retries and completes.
    let resolveEarly!: (page: OncallPageDto) => void;
    apiGetPage.mockImplementationOnce(
      () =>
        new Promise<OncallPageDto>((resolve) => {
          resolveEarly = resolve;
        }),
    );
    const earlyLoad = tryLoad(false, true);
    generation = 1; // directoryGeneration increments when setDirectoryUser settles
    const readyLoad = tryLoad(false, true);
    resolveEarly(makePage({ id: "page_cold", title: "Stale gen-0" }));
    await Promise.all([earlyLoad, readyLoad]);

    expect(apiGetPage).toHaveBeenCalledTimes(2);
    expect(state.loadedPage?.id).toBe("page_cold");
    expect(state.loadedPage?.title).toBe("API 5xx spike");
  });

  it("prevents pre-mutation GET from restoring 'triggered' in BOTH response orders (item 4)", async () => {
    const generation = 1;

    // Order A: GET starts -> mutation resolves FIRST (invalidating reads) -> stale GET resolves LAST.
    {
      const guard = createRequestGuard(() => generation, "page_1");
      let displayed = makePage({ status: "triggered" });

      let resolveStaleGet!: (page: OncallPageDto) => void;
      const staleGetPromise = new Promise<OncallPageDto>((resolve) => {
        resolveStaleGet = resolve;
      });
      const read = guard.beginRead();
      const getTask = staleGetPromise.then((page) => {
        if (read.isCurrentRead()) displayed = page;
      });

      const acked = makePage({ status: "acknowledged" });
      await runPageAction({
        scope: guard.captureAction("page_1"),
        invalidateReads: () => {
          guard.invalidateReads();
        },
        send: async () => acked,
        reloadLatest: async () => acked,
        dismissNotificationsForPage: async () => {},
        patchDirectoryPage: () => true,
        evictDirectoryPage: () => true,
        refreshDirectory: async () => null,
        getViewerId: () => "user_a",
        onScreenSuccess: (next) => {
          displayed = next;
        },
        onScreenSync: vi.fn(),
        onScreenMissing: vi.fn(),
        onScreenConflict: vi.fn(),
        onScreenError: vi.fn(),
      });
      expect(displayed.status).toBe("acknowledged");

      // Pre-mutation GET finally resolves with "triggered" -> MUST be dropped!
      resolveStaleGet(makePage({ status: "triggered" }));
      await getTask;
      expect(displayed.status).toBe("acknowledged");
    }

    // Order B: GET starts -> GET resolves FIRST with "triggered" -> mutation resolves LAST with "acknowledged".
    {
      const guard = createRequestGuard(() => generation, "page_1");
      let displayed = makePage({ status: "triggered" });

      let resolveAck!: (page: OncallPageDto) => void;
      const ackPromise = new Promise<OncallPageDto>((resolve) => {
        resolveAck = resolve;
      });

      const read = guard.beginRead();
      const mutationTask = runPageAction({
        scope: guard.captureAction("page_1"),
        invalidateReads: () => {
          guard.invalidateReads();
        },
        send: () => ackPromise,
        reloadLatest: async () => makePage({ status: "acknowledged" }),
        dismissNotificationsForPage: async () => {},
        patchDirectoryPage: () => true,
        evictDirectoryPage: () => true,
        refreshDirectory: async () => null,
        getViewerId: () => "user_a",
        onScreenSuccess: (next) => {
          displayed = next;
        },
        onScreenSync: vi.fn(),
        onScreenMissing: vi.fn(),
        onScreenConflict: vi.fn(),
        onScreenError: vi.fn(),
      });

      // Pre-mutation GET resolves before mutation completes.
      if (read.isCurrentRead()) displayed = makePage({ status: "triggered" });
      expect(displayed.status).toBe("triggered");

      // Mutation completes -> overwrites with "acknowledged".
      resolveAck(makePage({ status: "acknowledged" }));
      await mutationTask;
      expect(displayed.status).toBe("acknowledged");
    }
  });

  it("clears screen state and evicts directory page on authoritative 404 during 409 reload (item 6)", async () => {
    const generation = 7;
    const guard = createRequestGuard(() => generation, "page_deleted");
    const evictDirectoryPage = vi.fn(() => true);
    const refreshDirectory = vi.fn(async () => null);
    const onScreenMissing = vi.fn();

    await runPageAction({
      scope: guard.captureAction("page_deleted"),
      invalidateReads: () => {
        guard.invalidateReads();
      },
      send: async () => {
        throw new ApiError("Conflict", 409, "conflict");
      },
      reloadLatest: async () => {
        throw new ApiError("Not found", 404, "not_found");
      },
      dismissNotificationsForPage: async () => {},
      patchDirectoryPage: vi.fn(() => true),
      evictDirectoryPage,
      refreshDirectory,
      getViewerId: () => "user_a",
      onScreenSuccess: vi.fn(),
      onScreenSync: vi.fn(),
      onScreenMissing,
      onScreenConflict: vi.fn(),
      onScreenError: vi.fn(),
    });

    expect(evictDirectoryPage).toHaveBeenCalledWith("page_deleted", 7);
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    expect(onScreenMissing).toHaveBeenCalledTimes(1);
  });
});
