import type { OncallPageDto, TeamInviteDto, TeamMemberDto } from "@hark/contracts";
import { describe, expect, it, vi } from "vitest";
import { ApiError, apiErrorFromBody } from "./api-error";
import {
  createRequestGuard,
  resolveProtectedSheetAction,
  resolveRootEffectiveUserId,
  runGuardedMutation,
  runPageAction,
} from "./request-guard";
import { applyMemberRoleChange, applyRevokedInvite, mergeMonotonicPage } from "./teams";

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

    const dismissNotificationsForPage = vi.fn<
      (pageId: string, shouldProceed?: () => boolean) => Promise<void>
    >(async () => {});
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
    expect(dismissNotificationsForPage).toHaveBeenCalledTimes(1);
    expect(dismissNotificationsForPage.mock.calls[0]?.[0]).toBe("page_1");
    const predicate = dismissNotificationsForPage.mock.calls[0]?.[1] as (() => boolean) | undefined;
    expect(predicate?.()).toBe(true);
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
    const dismissNotificationsForPage = vi.fn<
      (pageId: string, shouldProceed?: () => boolean) => Promise<void>
    >(async () => {});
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

    expect(dismissNotificationsForPage).toHaveBeenCalledTimes(1);
    expect(dismissNotificationsForPage.mock.calls[0]?.[0]).toBe("page_1");
    expect(typeof dismissNotificationsForPage.mock.calls[0]?.[1]).toBe("function");
    expect(patchDirectoryPage).toHaveBeenCalledWith(latestFromServer, 5);
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    expect(onScreenSync).not.toHaveBeenCalled();
    expect(onScreenConflict).not.toHaveBeenCalled();
  });

  it("gates cold /pages/:id on root effective account: provisional session waits, settled signed-out leaves (item 1)", async () => {
    const apiGetPage = vi.fn(async (id: string) => makePage({ id }));
    const leaveAppTo = vi.fn();

    // 1. Provisional session while Apple exchange check/inProgress/rollback or cleanup is pending -> undefined -> "wait", NO fetch.
    const provisionalCases = [
      { appleExchangeCheckPending: true },
      { appleSignInInProgress: true },
      { appleExchangeRolledBack: true },
      { cleanupPending: true },
    ] as const;

    for (const flags of provisionalCases) {
      const resolved = resolveRootEffectiveUserId({
        sessionUserId: "user_provisional",
        isPending: false,
        cleanupPending: false,
        appleSignInInProgress: false,
        appleExchangeCheckPending: false,
        appleExchangeRolledBack: false,
        isSimulatorPreview: false,
        previewUserId: "preview",
        ...flags,
      });
      expect(resolved).toBeUndefined();
      const action = resolveProtectedSheetAction("pending", false);
      expect(action).toBe("wait");
      if (action === "load") await apiGetPage("page_cold");
    }
    expect(apiGetPage).not.toHaveBeenCalled();

    // 2. Effective state settles signed-out (e.g. after Apple exchange rollback) -> null -> "leave" -> leaveAppTo("/"), no infinite Loading.
    const settledSignedOut = resolveRootEffectiveUserId({
      sessionUserId: null,
      isPending: false,
      cleanupPending: false,
      appleSignInInProgress: false,
      appleExchangeCheckPending: false,
      appleExchangeRolledBack: false,
      isSimulatorPreview: false,
      previewUserId: "preview",
    });
    expect(settledSignedOut).toBeNull();
    const signedOutAction = resolveProtectedSheetAction("signed-out", false);
    expect(signedOutAction).toBe("leave");
    if (signedOutAction === "leave") leaveAppTo("/");
    expect(leaveAppTo).toHaveBeenCalledWith("/");
    expect(apiGetPage).not.toHaveBeenCalled();

    // 3. Effective state settles signed-in -> user id -> "load" -> completes fetch cleanly.
    const settledSignedIn = resolveRootEffectiveUserId({
      sessionUserId: "user_1",
      isPending: false,
      cleanupPending: false,
      appleSignInInProgress: false,
      appleExchangeCheckPending: false,
      appleExchangeRolledBack: false,
      isSimulatorPreview: false,
      previewUserId: "preview",
    });
    expect(settledSignedIn).toBe("user_1");
    expect(resolveProtectedSheetAction("signed-in", false)).toBe("load");

    let generation = 1;
    const guard = createRequestGuard(() => generation, "page_cold");
    const state: { loadedPage: OncallPageDto | null } = { loadedPage: null };
    const loadForAction = async (action: "load" | "wait" | "leave") => {
      if (action !== "load") return;
      const read = guard.beginRead();
      const page = await apiGetPage(read.target);
      if (!read.isCurrentRead()) return;
      state.loadedPage = mergeMonotonicPage(state.loadedPage, page);
    };

    let resolveEarly!: (page: OncallPageDto) => void;
    apiGetPage.mockImplementationOnce(
      () =>
        new Promise<OncallPageDto>((resolve) => {
          resolveEarly = resolve;
        }),
    );
    const early = loadForAction("load");
    generation = 2;
    const retried = loadForAction("load");
    resolveEarly(makePage({ id: "page_cold", title: "Stale gen-1" }));
    await Promise.all([early, retried]);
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

  it("handles direct 404 'Page not found' from acknowledge/resolve/escalate identically to 409->404 (item 4)", async () => {
    let generation = 9;
    const guard = createRequestGuard(() => generation, "page_gone");
    const evictDirectoryPage = vi.fn(() => true);
    const refreshDirectory = vi.fn(async () => null);
    const onScreenMissing = vi.fn();
    const onScreenError = vi.fn();
    const readBefore = guard.beginRead();

    await runPageAction({
      scope: guard.captureAction("page_gone"),
      invalidateReads: () => {
        guard.invalidateReads();
      },
      send: async () => {
        throw apiErrorFromBody(404, { error: "Page not found" });
      },
      reloadLatest: async () => makePage(),
      dismissNotificationsForPage: async () => {},
      patchDirectoryPage: vi.fn(() => true),
      evictDirectoryPage,
      refreshDirectory,
      getViewerId: () => "user_a",
      onScreenSuccess: vi.fn(),
      onScreenSync: vi.fn(),
      onScreenMissing,
      onScreenConflict: vi.fn(),
      onScreenError,
    });

    expect(evictDirectoryPage).toHaveBeenCalledWith("page_gone", 9);
    expect(refreshDirectory).toHaveBeenCalledTimes(1);
    expect(onScreenMissing).toHaveBeenCalledTimes(1);
    expect(onScreenError).not.toHaveBeenCalled();
    expect(readBefore.isCurrentRead()).toBe(false);

    // Direct 404 after sheet unmount still evicts + refreshes for same account, skips screen callback.
    const scopeUnmounted = guard.captureAction("page_gone");
    let reject404!: (err: unknown) => void;
    const pending = new Promise<OncallPageDto>((_r, reject) => {
      reject404 = reject;
    });
    const evictUnmounted = vi.fn(() => true);
    const refreshUnmounted = vi.fn(async () => null);
    const missingUnmounted = vi.fn();
    const taskUnmounted = runPageAction({
      scope: scopeUnmounted,
      invalidateReads: () => {
        guard.invalidateReads();
      },
      send: () => pending,
      reloadLatest: async () => makePage(),
      dismissNotificationsForPage: async () => {},
      patchDirectoryPage: vi.fn(() => true),
      evictDirectoryPage: evictUnmounted,
      refreshDirectory: refreshUnmounted,
      getViewerId: () => "user_a",
      onScreenSuccess: vi.fn(),
      onScreenSync: vi.fn(),
      onScreenMissing: missingUnmounted,
      onScreenConflict: vi.fn(),
      onScreenError: vi.fn(),
    });
    guard.setMounted(false);
    reject404(apiErrorFromBody(404, { error: "Page not found" }));
    await taskUnmounted;
    expect(evictUnmounted).toHaveBeenCalledWith("page_gone", 9);
    expect(refreshUnmounted).toHaveBeenCalledTimes(1);
    expect(missingUnmounted).not.toHaveBeenCalled();

    // Direct 404 after account switch drops eviction and screen effects completely.
    guard.setMounted(true);
    const scopeSwitched = guard.captureAction("page_gone");
    let rejectSwitched!: (err: unknown) => void;
    const pendingSwitched = new Promise<OncallPageDto>((_r, reject) => {
      rejectSwitched = reject;
    });
    const evictSwitched = vi.fn(() => true);
    const refreshSwitched = vi.fn(async () => null);
    const taskSwitched = runPageAction({
      scope: scopeSwitched,
      invalidateReads: () => {
        guard.invalidateReads();
      },
      send: () => pendingSwitched,
      reloadLatest: async () => makePage(),
      dismissNotificationsForPage: async () => {},
      patchDirectoryPage: vi.fn(() => true),
      evictDirectoryPage: evictSwitched,
      refreshDirectory: refreshSwitched,
      getViewerId: () => "user_a",
      onScreenSuccess: vi.fn(),
      onScreenSync: vi.fn(),
      onScreenMissing: vi.fn(),
      onScreenConflict: vi.fn(),
      onScreenError: vi.fn(),
    });
    generation = 10;
    rejectSwitched(apiErrorFromBody(404, { error: "Page not found" }));
    await taskSwitched;
    expect(evictSwitched).not.toHaveBeenCalled();
    expect(refreshSwitched).not.toHaveBeenCalled();
  });

  it("applies monotonic page merge on the Page sheet in both escalate-vs-ack response orders (item 2)", async () => {
    const escalated = makePage({ status: "triggered", escalationStep: 2 });
    const acked = makePage({
      status: "acknowledged",
      escalationStep: 1,
      acknowledgedAt: "2026-12-01T00:02:00.000Z",
    });

    // Order A: ack settles first, late escalate settles second -> page stays acknowledged.
    let sheetA: OncallPageDto | null = makePage({ status: "triggered", escalationStep: 0 });
    sheetA = mergeMonotonicPage(sheetA, acked);
    sheetA = mergeMonotonicPage(sheetA, escalated);
    expect(sheetA.status).toBe("acknowledged");

    // Order B: escalate settles first, ack settles second -> page advances to acknowledged.
    let sheetB: OncallPageDto | null = makePage({ status: "triggered", escalationStep: 0 });
    sheetB = mergeMonotonicPage(sheetB, escalated);
    expect(sheetB.escalationStep).toBe(2);
    sheetB = mergeMonotonicPage(sheetB, acked);
    expect(sheetB.status).toBe("acknowledged");
  });

  it("reapplies optimistic invite revoke and member role edit on success after an interleaved refresh (item 3)", async () => {
    const generation = 1;
    const guard = createRequestGuard(() => generation, "team_1");
    const inv1 = { id: "inv_1" } as TeamInviteDto;
    const inv2 = { id: "inv_2" } as TeamInviteDto;
    let invites: TeamInviteDto[] = [inv1, inv2];
    const memberMaya = { userId: "u_maya", name: "Maya", role: "member" } as TeamMemberDto;
    let members: TeamMemberDto[] = [memberMaya];

    // 1. Invite revoke: optimistic remove -> interleaved refresh resurrects inv_1 -> revoke succeeds -> reapplies removal + fresh load.
    let resolveRevoke!: () => void;
    const revokePromise = new Promise<void>((resolve) => {
      resolveRevoke = resolve;
    });
    invites = applyRevokedInvite(invites, "inv_1");
    expect(invites.map((i) => i.id)).toEqual(["inv_2"]);

    const revokeReload = vi.fn();
    const revokeTask = runGuardedMutation({
      scope: guard.captureAction("team_1"),
      send: () => revokePromise,
      onScreenSuccess: () => {
        guard.invalidateReads();
        invites = applyRevokedInvite(invites, "inv_1");
        revokeReload();
      },
    });

    // Interleaved refresh completes BEFORE revoke resolves and resurrects inv_1.
    invites = [inv1, inv2];
    expect(invites.map((i) => i.id)).toEqual(["inv_1", "inv_2"]);

    resolveRevoke();
    await revokeTask;
    expect(invites.map((i) => i.id)).toEqual(["inv_2"]);
    expect(revokeReload).toHaveBeenCalledTimes(1);

    // 2. Member role edit: optimistic promote -> interleaved refresh resets to member -> update succeeds -> reapplies admin + fresh load.
    let resolveRole!: () => void;
    const rolePromise = new Promise<void>((resolve) => {
      resolveRole = resolve;
    });
    members = applyMemberRoleChange(members, "u_maya", "admin");
    expect(members[0]?.role).toBe("admin");

    const roleReload = vi.fn();
    const roleTask = runGuardedMutation({
      scope: guard.captureAction("team_1"),
      send: () => rolePromise,
      onScreenSuccess: () => {
        guard.invalidateReads();
        members = applyMemberRoleChange(members, "u_maya", "admin");
        roleReload();
      },
    });

    // Interleaved refresh resets role back to "member".
    members = [{ ...memberMaya, role: "member" }];
    expect(members[0]?.role).toBe("member");

    resolveRole();
    await roleTask;
    expect(members[0]?.role).toBe("admin");
    expect(roleReload).toHaveBeenCalledTimes(1);
  });
});
