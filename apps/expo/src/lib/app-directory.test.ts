import type { AppDto, OncallPageDto, TeamDto } from "@hark/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OncallMeDto } from "./api";
import { ApiError } from "./api-error";

const state = vi.hoisted(() => ({
  listApps: vi.fn<() => Promise<{ apps: AppDto[] }>>(),
  listPendingInteractions: vi.fn(async () => ({ interactions: [] })),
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
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("./api", () => ({
  api: {
    listApps: () => state.listApps(),
    listPendingInteractions: () => state.listPendingInteractions(),
    listInboxProjects: () => state.listInboxProjects(),
    listTeams: () => state.listTeams(),
    getMyOncall: () => state.getMyOncall(),
  },
}));

import {
  clearDirectoryForSignOut,
  evictAppFromDirectory,
  evictDirectoryPage,
  getDirectoryGeneration,
  patchDirectoryPage,
  publishDirectory,
  publishInboxCounts,
  refreshDirectory,
  setDirectoryUser,
} from "./app-directory";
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

    // 1. Bare 404 -> unsupported
    state.listTeams.mockRejectedValueOnce(new ApiError("Not found", 404));
    state.getMyOncall.mockRejectedValueOnce(new ApiError("Not found", 404));
    setDirectoryUser("user_unsupported");
    const unsupported = await refreshDirectory();
    expect(unsupported?.teams).toBeNull();
    expect(unsupported?.teamsState).toBe("unsupported");
    expect(unsupported?.oncall).toBeNull();
    expect(unsupported?.oncallState).toBe("unsupported");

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
});
