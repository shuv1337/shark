import type { AppDto } from "@hark/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  listApps: vi.fn<() => Promise<{ apps: AppDto[] }>>(),
  listPendingInteractions: vi.fn(async () => ({ interactions: [] })),
  listInboxProjects: vi.fn(async () => ({ projects: [], totalUnread: 0 })),
  listTeams: vi.fn(async () => ({ teams: [] })),
  getMyOncall: vi.fn(async () => null),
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
  getDirectoryGeneration,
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

afterEach(() => {
  setDirectoryUser(null);
  vi.clearAllMocks();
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
      publishDirectory({ apps: [], teams: [], oncall: null, unread: 0, waiting: 0 }, genA),
    ).toBe(false);
    expect(
      publishDirectory({ apps: [], teams: [], oncall: null, unread: 0, waiting: 0 }, genB),
    ).toBe(true);
  });
});
