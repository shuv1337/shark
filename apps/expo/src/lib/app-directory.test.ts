import type { AppDto, OncallPageDto, TeamDto } from "@hark/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OncallMeDto } from "./api";
import { ApiError, apiErrorFromBody } from "./api-error";

const state = vi.hoisted(() => ({
  listApps: vi.fn<() => Promise<{ apps: AppDto[] }>>(),
  listPendingInteractions: vi.fn(async () => ({ interactions: [] as { id: string }[] })),
  markNotificationUnread: vi.fn(),
  markNotificationRead: vi.fn(),
  listInboxNotifications: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  alert: vi.fn(),
  failure: vi.fn(),
  listInboxProjects: vi.fn(async () => ({ projects: [], totalUnread: 0 })),
  listTeams: vi.fn<() => Promise<{ teams: TeamDto[] }>>(async () => ({ teams: [] })),
  getMyOncall: vi.fn<() => Promise<OncallMeDto | null>>(async () => null),
  badgeCounts: [] as number[],
}));

vi.mock("expo-device", () => ({ isDevice: true }));
vi.mock("expo-notifications", () => ({
  addNotificationReceivedListener: () => ({ remove: () => {} }),
  setBadgeCountAsync: async (count: number) => {
    state.badgeCounts.push(count);
    return true;
  },
}));
vi.mock("expo-router", () => ({ usePathname: () => "/inbox" }));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("./haptics", () => ({ alertFailure: state.failure }));
vi.mock("./inbox-cache", () => ({ getInboxCacheGeneration: () => 1 }));
vi.mock("./api", () => ({
  api: {
    markNotificationUnread: state.markNotificationUnread,
    markNotificationRead: state.markNotificationRead,
    listInboxNotifications: state.listInboxNotifications,
    markAllNotificationsRead: state.markAllNotificationsRead,
    listApps: () => state.listApps(),
    listPendingInteractions: () => state.listPendingInteractions(),
    listInboxProjects: () => state.listInboxProjects(),
    listTeams: () => state.listTeams(),
    getMyOncall: () => state.getMyOncall(),
  },
}));

import {
  changeUnreadCount,
  clearDirectoryForSignOut,
  evictAppFromDirectory,
  evictDirectoryPage,
  getDirectoryGeneration,
  getEffectiveAccountState,
  invalidateCountsAfterBulkRead,
  patchDirectoryPage,
  publishDirectory,
  publishInboxCounts,
  refreshDirectory,
  setDirectoryUser,
  setEffectiveAccountPending,
} from "./app-directory";
import { createMarkAllNotificationsRead } from "./mark-all-notifications-read";
import { toggleProjectNotificationRead } from "./project-notification-read";
import { cacheApps, cachedApp } from "./web-apps";

function makeApp(id: string, name: string): AppDto {
  return {
    id,
    name,
    url: `https://${id}.example.test`,
    iconUrl: null,
    consentRequired: false,
    consentedAt: null,
    teamId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as AppDto;
}

function makePage(id: string, status: OncallPageDto["status"] = "triggered"): OncallPageDto {
  return {
    id,
    teamId: "team_1",
    groupId: "grp_1",
    groupName: "Platform",
    title: `Page ${id}`,
    body: null,
    url: null,
    app: null,
    source: "pager",
    dedupKey: null,
    status,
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
  } as OncallPageDto;
}

afterEach(() => {
  setDirectoryUser(null);
  vi.clearAllMocks();
  state.listTeams.mockImplementation(async () => ({ teams: [] }));
  state.getMyOncall.mockImplementation(async () => null);
  state.badgeCounts.length = 0;
});

describe("app-directory user scoping", () => {
  it("ignores stale load results when switching accounts while a load is pending", async () => {
    let resolveUserA!: (value: { apps: AppDto[] }) => void;
    const userAPromise = new Promise<{ apps: AppDto[] }>((resolve) => {
      resolveUserA = resolve;
    });
    const appA = makeApp("app_user_a", "User A Secret App");
    const appB = makeApp("app_user_b", "User B App");

    state.listApps.mockReturnValueOnce(userAPromise).mockResolvedValueOnce({ apps: [appB] });

    // Start loading for User A.
    setDirectoryUser("user_a");
    const pendingA = refreshDirectory();

    // Switch to User B before User A's request settles.
    setDirectoryUser("user_b");
    const resultB = await refreshDirectory();
    expect(resultB?.apps).toEqual([appB]);
    expect(cachedApp("app_user_b")?.name).toBe("User B App");

    // User A's stale response arrives late and must be ignored.
    resolveUserA({ apps: [appA] });
    const resultA = await pendingA;
    expect(resultA).toBeNull();
    expect(cachedApp("app_user_a")).toBeUndefined();
    expect(cachedApp("app_user_b")?.name).toBe("User B App");
  });

  it("clears snapshot and cached apps on sign-out and ignores in-flight loads", async () => {
    let resolveLate!: (value: { apps: AppDto[] }) => void;
    const latePromise = new Promise<{ apps: AppDto[] }>((resolve) => {
      resolveLate = resolve;
    });
    const app1 = makeApp("app_signed_in", "Signed In App");
    const app2 = makeApp("app_stale", "Stale App");

    state.listApps.mockResolvedValueOnce({ apps: [app1] }).mockReturnValueOnce(latePromise);

    setDirectoryUser("user_a");
    const loaded = await refreshDirectory();
    expect(loaded?.apps).toEqual([app1]);
    expect(cachedApp("app_signed_in")).toBeDefined();

    // Kick off a second load, then sign out before it finishes.
    const inFlight = refreshDirectory();
    setDirectoryUser(null);
    expect(cachedApp("app_signed_in")).toBeUndefined();

    resolveLate({ apps: [app2] });
    await expect(inFlight).resolves.toBeNull();
    expect(cachedApp("app_stale")).toBeUndefined();

    // Refresh while signed out is a no-op.
    await expect(refreshDirectory()).resolves.toBeNull();
    expect(state.listApps).toHaveBeenCalledTimes(2);
  });

  it("waits for project Mark as Unread after Back before taking the global snapshot", async () => {
    setDirectoryUser("user_a");
    let unread = 4;
    const pending = { interactions: [{ id: "first" }, { id: "second" }] };
    for (let i = 0; i < 2; i++) {
      state.listApps.mockResolvedValueOnce({ apps: [] });
      state.listPendingInteractions.mockResolvedValueOnce(pending);
      state.listInboxProjects.mockImplementationOnce(async () => ({
        projects: [],
        totalUnread: unread,
      }));
    }
    await refreshDirectory();

    const delayed = Promise.withResolvers<void>();
    state.markNotificationUnread.mockImplementationOnce(async () => {
      await delayed.promise;
      unread++;
      return { readAt: null };
    });
    let mounted = true;
    const updateRow = vi.fn();
    const toggle = toggleProjectNotificationRead(
      { id: "event:project", readAt: "2026-08-01T12:00:00Z" },
      () => mounted,
      updateRow,
    );
    mounted = false;
    expect(state.markNotificationUnread).toHaveBeenCalledWith("event:project");
    expect(state.badgeCounts.at(-1)).toBe(7);

    state.listInboxNotifications.mockResolvedValueOnce({
      items: [{}],
      readThroughToken: "snapshot",
    });
    state.alert.mockImplementationOnce((_title, _body, buttons) => buttons[1].onPress());
    state.markAllNotificationsRead.mockImplementationOnce(async () => {
      unread = 0;
      return { ok: true, updated: 5 };
    });
    const markAll = createMarkAllNotificationsRead({
      userId: "user_a",
      generation: 1,
      mounted: () => true,
      isFocused: () => true,
      setBusy: vi.fn(),
      refresh: async () => publishInboxCounts({ unread, waiting: pending.interactions.length }),
    });
    const globalRead = markAll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeCommit = {
      snapshots: state.listInboxNotifications.mock.calls.length,
      badge: state.badgeCounts.at(-1),
    };
    delayed.resolve();
    await Promise.all([toggle, globalRead]);
    expect({ beforeCommit, unread, badge: state.badgeCounts.at(-1) }).toEqual({
      beforeCommit: { snapshots: 0, badge: 7 },
      unread: 0,
      badge: 2,
    });
    expect(state.markAllNotificationsRead).toHaveBeenCalledWith({ readThrough: "snapshot" });
    expect(updateRow).not.toHaveBeenCalled();
    expect(state.failure).not.toHaveBeenCalled();
  });

  it("applies confirmed project reads and rolls back the badge on a failed unread", async () => {
    setDirectoryUser("user_a");
    state.listApps.mockResolvedValueOnce({ apps: [] }).mockResolvedValueOnce({ apps: [] });
    state.listInboxProjects.mockResolvedValueOnce({ projects: [], totalUnread: 1 });
    await refreshDirectory();
    const updateRow = vi.fn();
    const id = "notification:project";
    const readAt = "2026-08-01T12:00:00Z";
    state.markNotificationRead.mockResolvedValueOnce({ readAt });
    await toggleProjectNotificationRead({ id, readAt: null }, () => true, updateRow);
    expect(state.markNotificationRead).toHaveBeenCalledWith(id);
    expect(updateRow).toHaveBeenCalledWith(readAt, -1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const error = new Error("offline");
    state.markNotificationUnread.mockRejectedValueOnce(error);
    await toggleProjectNotificationRead({ id, readAt }, () => true, updateRow);
    expect(state.failure).toHaveBeenCalledWith("Couldn’t Update Notification", error);
    expect(updateRow).toHaveBeenCalledOnce();
    expect(state.badgeCounts.slice(-2)).toEqual([1, 0]);
  });

  it("keeps a newer arrival and pending requests when a pre-bulk directory load finishes late", async () => {
    setDirectoryUser("user_a");
    state.listApps.mockResolvedValueOnce({ apps: [] });
    state.listInboxProjects.mockResolvedValueOnce({ projects: [], totalUnread: 4 });
    await refreshDirectory();

    const late = Promise.withResolvers<{ apps: AppDto[] }>();
    state.listApps.mockReturnValueOnce(late.promise);
    state.listInboxProjects.mockResolvedValueOnce({ projects: [], totalUnread: 5 });
    const beforeWrite = refreshDirectory();
    await changeUnreadCount(1, Promise.resolve());
    // The individual change has queued another directory read behind the old one.
    state.listApps.mockResolvedValueOnce({ apps: [] });
    state.listInboxProjects.mockResolvedValueOnce({ projects: [], totalUnread: 1 });
    const nextLoad = refreshDirectory();
    state.badgeCounts.length = 0;
    invalidateCountsAfterBulkRead();
    publishInboxCounts({ unread: 1, waiting: 2 });
    late.resolve({ apps: [] });
    expect(await beforeWrite).toMatchObject({ unread: 1, waiting: 2 });
    expect(state.badgeCounts).toEqual([3]);
    expect(await nextLoad).toMatchObject({ unread: 1 });
  });

  it("keeps the refreshed tab count even if the first directory load is still pending", async () => {
    setDirectoryUser("user_a");
    const late = Promise.withResolvers<{ apps: AppDto[] }>();
    state.listApps.mockReturnValueOnce(late.promise);
    state.listInboxProjects.mockResolvedValueOnce({ projects: [], totalUnread: 8 });
    const initial = refreshDirectory();
    invalidateCountsAfterBulkRead();
    publishInboxCounts({ unread: 1, waiting: 2 });
    late.resolve({ apps: [] });
    expect(await initial).toMatchObject({ unread: 1, waiting: 2 });
    expect(state.badgeCounts).toEqual([3]);
  });

  it("rejects stale publishInboxCounts from a previous user generation", async () => {
    const appB = makeApp("app_b", "User B App");
    state.listApps.mockResolvedValue({ apps: [appB] });

    setDirectoryUser("user_a");
    const genA = getDirectoryGeneration();

    setDirectoryUser(null);
    setDirectoryUser("user_b");
    const loadedB = await refreshDirectory();
    expect(loadedB?.unread).toBe(0);
    expect(loadedB?.waiting).toBe(0);

    state.badgeCounts.length = 0;
    // User A's late inbox refresh tries to publish counts with genA -> ignored.
    publishInboxCounts({ unread: 9, waiting: 4 }, genA);
    expect(state.badgeCounts).toEqual([]);

    // User B's current generation updates the badge cleanly.
    publishInboxCounts({ unread: 2, waiting: 1 }, getDirectoryGeneration());
    expect(state.badgeCounts).toEqual([3]);
  });

  it("clears the OS badge to 0 on sign-out and ignores late user-A badge writes afterward", async () => {
    let resolveUserA!: (value: { apps: AppDto[] }) => void;
    const userAPromise = new Promise<{ apps: AppDto[] }>((resolve) => {
      resolveUserA = resolve;
    });
    state.listApps.mockReturnValueOnce(userAPromise);

    setDirectoryUser("user_a");
    const genA = getDirectoryGeneration();
    state.badgeCounts.length = 0;

    const pendingRefreshA = refreshDirectory();

    // Sign out while user A's refresh is still in flight -> badge immediately resets to 0.
    setDirectoryUser(null);
    expect(state.badgeCounts).toEqual([0]);

    // User A's late directory response AND late screen count publish arrive after sign-out.
    resolveUserA({ apps: [makeApp("app_a", "A")] });
    await expect(pendingRefreshA).resolves.toBeNull();
    publishInboxCounts({ unread: 5, waiting: 3 }, genA);
    publishInboxCounts({ unread: 5, waiting: 3 });

    // Badge stayed at 0; nothing from user A wrote over it.
    expect(state.badgeCounts).toEqual([0]);
  });

  it("clearDirectoryForSignOut unconditionally bumps generation, clears web-apps cache, and resets badge to 0", () => {
    setDirectoryUser("user_a");
    const genA = getDirectoryGeneration();
    expect(cacheApps([makeApp("app_a", "A")], genA)).toBe(true);
    expect(cachedApp("app_a")?.name).toBe("A");
    state.badgeCounts.length = 0;

    clearDirectoryForSignOut();
    expect(getDirectoryGeneration()).toBeGreaterThan(genA);
    expect(cachedApp("app_a")).toBeUndefined();
    expect(cacheApps([makeApp("app_late", "Late")], genA)).toBe(false);
    expect(state.badgeCounts).toEqual([0]);

    // Calling clearDirectoryForSignOut again while already signed out still resets badge to 0.
    state.badgeCounts.length = 0;
    clearDirectoryForSignOut();
    expect(state.badgeCounts).toEqual([0]);
  });

  it("evicts a cached app from both directory and web-apps cache on authoritative 404 (and ignores stale generations)", async () => {
    const app1 = makeApp("app_deleted", "Deleted App");
    const app2 = makeApp("app_kept", "Kept App");
    state.listApps.mockResolvedValueOnce({ apps: [app1, app2] });

    setDirectoryUser("user_a");
    const genA = getDirectoryGeneration();
    const loaded = await refreshDirectory();
    expect(loaded?.apps.map((a) => a.id)).toEqual(["app_deleted", "app_kept"]);
    expect(cachedApp("app_deleted")?.name).toBe("Deleted App");

    // Stale generation 404 must not evict active user's entry.
    expect(evictAppFromDirectory("app_deleted", genA - 1)).toBe(false);
    expect(cachedApp("app_deleted")?.name).toBe("Deleted App");

    // Authoritative 404 for current generation evicts from web-apps cache and directory.
    expect(evictAppFromDirectory("app_deleted", genA)).toBe(true);
    expect(cachedApp("app_deleted")).toBeUndefined();
    expect(cachedApp("app_kept")?.name).toBe("Kept App");

    // Subsequent directory reload preserves the evicted list without reviving app_deleted.
    state.listApps.mockResolvedValueOnce({ apps: [app2] });
    const reloaded = await refreshDirectory();
    const publishedApps = reloaded?.apps.map((a) => a.id);
    expect(publishedApps).toEqual(["app_kept"]);
  });

  it("prevents directory loads started before a 404 eviction from re-adding the evicted id, while allowing loads started after eviction to restore it", async () => {
    const appEvicted = makeApp("app_evicted", "Evicted App");
    const appKept = makeApp("app_kept", "Kept App");

    let resolvePreEvictionLoad!: (value: { apps: AppDto[] }) => void;
    const preEvictionLoadPromise = new Promise<{ apps: AppDto[] }>((resolve) => {
      resolvePreEvictionLoad = resolve;
    });

    state.listApps
      .mockReturnValueOnce(preEvictionLoadPromise)
      .mockResolvedValueOnce({ apps: [appEvicted, appKept] });

    setDirectoryUser("user_a");
    const genA = getDirectoryGeneration();

    // Start directory load #1 BEFORE the authoritative 404 eviction occurs.
    const loadBeforeEviction = refreshDirectory();

    // Authoritative 404 evicts app_evicted while load #1 is still in flight.
    evictAppFromDirectory("app_evicted", genA);

    // Load #1 resolves with stale list containing app_evicted -> must NOT re-add it.
    resolvePreEvictionLoad({ apps: [appEvicted, appKept] });
    const firstResult = await loadBeforeEviction;
    expect(firstResult?.apps.map((a) => a.id)).toEqual(["app_kept"]);
    expect(cachedApp("app_evicted")).toBeUndefined();
    expect(cachedApp("app_kept")?.name).toBe("Kept App");

    // Load #2 starts AFTER the eviction and returns app_evicted -> may restore it.
    const secondResult = await refreshDirectory();
    expect(secondResult?.apps.map((a) => a.id)).toEqual(["app_evicted", "app_kept"]);
    expect(cachedApp("app_evicted")?.name).toBe("Evicted App");
  });

  it("drops stale publishDirectory writes from a previous user generation", () => {
    setDirectoryUser("user_a");
    const genA = getDirectoryGeneration();

    setDirectoryUser("user_b");
    const genB = getDirectoryGeneration();

    expect(
      publishDirectory(
        {
          apps: [],
          teams: [],
          teamsState: "ok",
          oncall: null,
          oncallState: "ok",
          unread: 0,
          waiting: 0,
        },
        genA,
      ),
    ).toBe(false);
    expect(
      publishDirectory(
        {
          apps: [],
          teams: [],
          teamsState: "ok",
          oncall: null,
          oncallState: "ok",
          unread: 0,
          waiting: 0,
        },
        genB,
      ),
    ).toBe(true);
  });

  it("distinguishes bare-404 unsupported, transient failure, and empty teams/oncall sections (item 5)", async () => {
    state.listApps.mockResolvedValue({ apps: [] });

    // 1. Bare 404 and SHark's generic 404 { error: "Not found" } -> unsupported
    state.listTeams.mockRejectedValueOnce(new ApiError("Not found", 404));
    state.getMyOncall.mockRejectedValueOnce(new ApiError("Not found", 404));
    setDirectoryUser("user_unsupported");
    const unsupported = await refreshDirectory();
    expect(unsupported?.teams).toBeNull();
    expect(unsupported?.teamsState).toBe("unsupported");
    expect(unsupported?.oncall).toBeNull();
    expect(unsupported?.oncallState).toBe("unsupported");

    state.listTeams.mockRejectedValueOnce(apiErrorFromBody(404, { error: "Not found" }));
    state.getMyOncall.mockRejectedValueOnce(apiErrorFromBody(404, { error: "Not found" }));
    const unsupportedJson = await refreshDirectory();
    expect(unsupportedJson?.teams).toBeNull();
    expect(unsupportedJson?.teamsState).toBe("unsupported");
    expect(unsupportedJson?.oncall).toBeNull();
    expect(unsupportedJson?.oncallState).toBe("unsupported");

    // 2. Server 500 / network -> failed (NOT unsupported)
    state.listTeams.mockRejectedValueOnce(new ApiError("Server error", 500, "internal_error"));
    state.getMyOncall.mockRejectedValueOnce(new TypeError("Network request failed"));
    const failedDir = await refreshDirectory();
    expect(failedDir?.teams).toBeNull();
    expect(failedDir?.teamsState).toBe("failed");
    expect(failedDir?.oncall).toBeNull();
    expect(failedDir?.oncallState).toBe("failed");

    // 3. 200 empty -> ok with empty list
    state.listTeams.mockResolvedValueOnce({ teams: [] });
    state.getMyOncall.mockResolvedValueOnce({ shifts: [], pages: [] });
    const emptyDir = await refreshDirectory();
    expect(emptyDir?.teams).toEqual([]);
    expect(emptyDir?.teamsState).toBe("ok");
    expect(emptyDir?.oncall).toEqual({ shifts: [], pages: [] });
    expect(emptyDir?.oncallState).toBe("ok");
  });

  it("patches only the affected page into the CURRENT directory snapshot and blocks older in-flight directory loads (item 4)", async () => {
    const page1 = makePage("page_1", "triggered");
    const page2 = makePage("page_2", "triggered");
    const appInitial = makeApp("app_1", "Initial App");
    const appUpdated = makeApp("app_2", "Concurrent New App");

    let resolveInFlight!: (value: { apps: AppDto[] }) => void;
    const inFlightApps = new Promise<{ apps: AppDto[] }>((resolve) => {
      resolveInFlight = resolve;
    });

    state.listApps.mockResolvedValueOnce({ apps: [appInitial] }).mockReturnValueOnce(inFlightApps);
    state.getMyOncall
      .mockResolvedValueOnce({ shifts: [], pages: [page1, page2] })
      .mockResolvedValueOnce({ shifts: [], pages: [page1, page2] });

    setDirectoryUser("user_a");
    const gen = getDirectoryGeneration();
    await refreshDirectory();

    // Another part of the app updates unread/apps in the store concurrently.
    publishDirectory(
      {
        apps: [appInitial, appUpdated],
        teams: [],
        teamsState: "ok",
        oncall: { shifts: [], pages: [page1, page2] },
        oncallState: "ok",
        unread: 7,
        waiting: 2,
      },
      gen,
    );

    // Start a pre-mutation directory refresh that will return stale "triggered" page1.
    const staleRefresh = refreshDirectory();

    // Mutation patches ONLY page1 into the CURRENT snapshot.
    const ackedPage1 = makePage("page_1", "acknowledged");
    expect(patchDirectoryPage(ackedPage1, gen)).toBe(true);
    // Stale generation patch is ignored.
    expect(patchDirectoryPage(makePage("page_2", "resolved"), gen - 1)).toBe(false);

    // Stale pre-mutation refresh settles -> MUST keep ackedPage1 and NOT revert it to "triggered".
    resolveInFlight({ apps: [appInitial, appUpdated] });
    const refreshed = await staleRefresh;
    expect(refreshed?.oncall?.pages.find((p) => p.id === "page_1")?.status).toBe("acknowledged");
    expect(refreshed?.oncall?.pages.find((p) => p.id === "page_2")?.status).toBe("triggered");
    expect(refreshed?.apps.map((a) => a.id)).toEqual(["app_1", "app_2"]);

    // Authoritative 404 eviction removes page_2 from the current snapshot.
    expect(evictDirectoryPage("page_2", gen)).toBe(true);
    expect(evictDirectoryPage("page_2", gen - 1)).toBe(false);
  });

  it("never regresses page status or escalation step in patchDirectoryPage or in-flight directory merge (item 2)", async () => {
    const basePage = makePage("page_1", "triggered");
    const escalatedPage: OncallPageDto = {
      ...basePage,
      status: "triggered",
      escalationStep: 2,
    };
    const ackedPage: OncallPageDto = {
      ...basePage,
      status: "acknowledged",
      escalationStep: 1,
      acknowledgedAt: "2026-12-01T00:02:00.000Z",
    };
    const resolvedPage: OncallPageDto = {
      ...basePage,
      status: "resolved",
      escalationStep: 1,
      resolvedAt: "2026-12-01T00:05:00.000Z",
    };

    // Order A: ack lands first, late escalate lands second + in-flight refresh returns escalated -> stays acknowledged.
    let resolveRefreshA!: (value: { apps: AppDto[] }) => void;
    state.listApps.mockResolvedValueOnce({ apps: [] }).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefreshA = resolve;
      }),
    );
    state.getMyOncall
      .mockResolvedValueOnce({ shifts: [], pages: [basePage] })
      .mockResolvedValueOnce({ shifts: [], pages: [escalatedPage] });

    setDirectoryUser("user_order_a");
    const genA = getDirectoryGeneration();
    await refreshDirectory();
    const inFlightA = refreshDirectory();

    expect(patchDirectoryPage(ackedPage, genA)).toBe(true);
    // Late escalate arrives AFTER ack -> MUST NOT regress status to "triggered".
    expect(patchDirectoryPage(escalatedPage, genA)).toBe(true);

    resolveRefreshA({ apps: [] });
    const mergedA = await inFlightA;
    expect(mergedA?.oncall?.pages[0]?.status).toBe("acknowledged");

    // Order B: escalate lands first, ack lands second, and an in-flight refresh with an even newer "resolved" advances cleanly.
    let resolveRefreshB!: (value: { apps: AppDto[] }) => void;
    state.listApps.mockResolvedValueOnce({ apps: [] }).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefreshB = resolve;
      }),
    );
    state.getMyOncall
      .mockResolvedValueOnce({ shifts: [], pages: [basePage] })
      .mockResolvedValueOnce({ shifts: [], pages: [resolvedPage] });

    setDirectoryUser("user_order_b");
    const genB = getDirectoryGeneration();
    await refreshDirectory();
    const inFlightB = refreshDirectory();

    expect(patchDirectoryPage(escalatedPage, genB)).toBe(true);
    expect(patchDirectoryPage(ackedPage, genB)).toBe(true);

    resolveRefreshB({ apps: [] });
    const mergedB = await inFlightB;
    expect(mergedB?.oncall?.pages[0]?.status).toBe("resolved");
  });

  it("keeps last successful current.teams and current.oncall on transient refresh failure within the same generation (item 6)", async () => {
    const teamA = { id: "team_a", name: "Acme" } as TeamDto;
    const oncallA: OncallMeDto = { shifts: [], pages: [makePage("page_a", "triggered")] };

    state.listApps.mockResolvedValue({ apps: [] });
    state.listTeams
      .mockResolvedValueOnce({ teams: [teamA] })
      .mockRejectedValueOnce(new ApiError("Server error", 500, "internal_error"));
    state.getMyOncall
      .mockResolvedValueOnce(oncallA)
      .mockRejectedValueOnce(new TypeError("Network error"));

    setDirectoryUser("user_a");
    const first = await refreshDirectory();
    expect(first?.teams).toEqual([teamA]);
    expect(first?.teamsState).toBe("ok");
    expect(first?.oncall).toEqual(oncallA);
    expect(first?.oncallState).toBe("ok");

    // Transient refresh failure in the SAME generation keeps previous teams & oncall with "failed" state.
    const afterFailure = await refreshDirectory();
    expect(afterFailure?.teams).toEqual([teamA]);
    expect(afterFailure?.teamsState).toBe("failed");
    expect(afterFailure?.oncall).toEqual(oncallA);
    expect(afterFailure?.oncallState).toBe("failed");

    // Switching to another account clears previous data so User A's teams/oncall never leak to User B.
    state.listTeams.mockRejectedValueOnce(new ApiError("Server error", 500, "internal_error"));
    state.getMyOncall.mockRejectedValueOnce(new TypeError("Network error"));
    setDirectoryUser("user_b");
    const userB = await refreshDirectory();
    expect(userB?.teams).toBeNull();
    expect(userB?.teamsState).toBe("failed");
    expect(userB?.oncall).toBeNull();
    expect(userB?.oncallState).toBe("failed");
  });

  it("tracks root effective account transitions between pending, signed-out, and signed-in (item 1)", () => {
    setEffectiveAccountPending();
    expect(getEffectiveAccountState()).toBe("pending");

    // Settling to signed-out when activeUserId is already null still transitions accountState.
    setDirectoryUser(null);
    expect(getEffectiveAccountState()).toBe("signed-out");

    setEffectiveAccountPending();
    expect(getEffectiveAccountState()).toBe("pending");

    setDirectoryUser("user_signed_in");
    expect(getEffectiveAccountState()).toBe("signed-in");
  });
});
