import type { AppDto, OncallPageDto, TeamDto } from "@hark/contracts";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { usePathname } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { api, type OncallMeDto } from "./api";
import { previewApps, previewOncallMe, previewTeams } from "./inbox-preview";
import { previewPending, previewProjects } from "./project-preview";
import { isUnsupportedRoute, mergeMonotonicPage, onPageClaimed } from "./teams";
import { cacheApps, cachedApp, evictCachedApp, setAppCacheScope } from "./web-apps";

export type DirectorySectionState = "ok" | "unsupported" | "failed";
export type EffectiveAccountState = "pending" | "signed-in" | "signed-out";

/**
 * Shared snapshot for tab bar badges, the pages accessory, the Apps and Teams
 * tabs, and keyboard shortcuts. Scoped to the active signed-in user so account
 * switches and sign-out never retain or publish stale data from another account.
 */
export interface Directory {
  apps: AppDto[];
  /** `null` when teams are unsupported or failed to load. */
  teams: TeamDto[] | null;
  teamsState: DirectorySectionState;
  /** `null` when on-call is unsupported or failed to load. */
  oncall: OncallMeDto | null;
  oncallState: DirectorySectionState;
  unread: number;
  waiting: number;
}

const NAVIGATION_REFRESH_MS = 5000;

function isSimulatorPreview(): boolean {
  return typeof __DEV__ !== "undefined" && __DEV__ && !Device.isDevice;
}

let activeUserId: string | null = null;
let accountState: EffectiveAccountState = "pending";
let scopeGeneration = 0;
let current: Directory | null = null;
let currentJson = "";
let failed = false;
let inflight: { generation: number; task: Promise<Directory | null> } | null = null;
let queued: { generation: number; task: Promise<Directory | null> } | null = null;
let lastRefreshAt = 0;
let loadsStarted = 0;
let lastBulkReadLoad = 0;
// The Inbox can publish counts before the other tabs finish their first load.
let initialInboxCounts: Pick<Directory, "unread" | "waiting"> | null = null;
let pendingNotify = false;
const listeners = new Set<() => void>();
const userChangeListeners = new Set<
  (userId: string | null, options?: { notify?: boolean }) => void
>();

/** Subscribes to active user changes (`setDirectoryUser`) without creating import cycles. */
export function onDirectoryUserChange(
  listener: (userId: string | null, options?: { notify?: boolean }) => void,
): () => void {
  userChangeListeners.add(listener);
  return () => {
    userChangeListeners.delete(listener);
  };
}

interface UnreadChange {
  delta: number;
  includedFrom: number;
}
const unreadChanges = new Set<UnreadChange>();

/**
 * Per-app authoritative 404 eviction epoch (`loadsStarted` at the time of
 * eviction). Directory loads started at or before that epoch must not re-add
 * the evicted id; a load started strictly after the eviction may restore it.
 */
const evictedAppAtLoad = new Map<string, number>();

/**
 * Per-page mutation/404 epoch (`loadsStarted` at the time of the update).
 * Directory loads started at or before that epoch keep the newer patched page
 * (or omission when `page === null`); a load started strictly after takes over.
 */
const patchedPageAtLoad = new Map<string, { atLoad: number; page: OncallPageDto | null }>();

function unreadNotYetLoaded(): number {
  let total = 0;
  for (const change of unreadChanges) total += change.delta;
  return total;
}

function setAppBadgeCount(count: number): void {
  void Notifications.setBadgeCountAsync(Math.max(0, count)).catch(() => {});
}

function setAppBadge(directory: Directory): void {
  setAppBadgeCount(directory.waiting + directory.unread);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  pendingNotify = false;
  for (const listener of listeners) listener();
}

/** Flushes deferred notifications after a synchronous render-time `setDirectoryUser(..., { notify: false })`. */
export function flushDirectoryNotifications(): void {
  if (pendingNotify) notify();
}

/**
 * Marks the root effective account state as `"pending"` while auth, local
 * cleanup, or Apple native-token exchange reconciliation is still settling.
 * Does not wipe an already-loaded user generation; screens like `/pages/:id`
 * wait without firing unauthenticated requests until the root settles.
 */
export function setEffectiveAccountPending(options?: { notify?: boolean }): void {
  if (accountState === "pending") return;
  accountState = "pending";
  if (options?.notify === false) {
    pendingNotify = true;
  } else {
    notify();
  }
}

export function getEffectiveAccountState(): EffectiveAccountState {
  return accountState;
}

export function getActiveUserId(): string | null {
  return accountState === "signed-in" ? activeUserId : null;
}

export function useEffectiveAccountState(): EffectiveAccountState {
  return useSyncExternalStore(subscribe, () => accountState);
}

export function useActiveUserId(): string | null {
  return useSyncExternalStore(subscribe, getActiveUserId);
}

/**
 * Switches the active user scope (or clears it on sign-out with `null`).
 * Drops any cached snapshot, cached apps, and pending loads from the previous
 * user so in-flight responses for an earlier account are ignored. When
 * transitioning to signed-out (`null`), clears the OS badge to `0`.
 */
export function setDirectoryUser(userId: string | null, options?: { notify?: boolean }): boolean {
  const nextAccountState: EffectiveAccountState = userId === null ? "signed-out" : "signed-in";
  if (userId === activeUserId) {
    if (accountState !== nextAccountState) {
      accountState = nextAccountState;
      if (options?.notify === false) {
        pendingNotify = true;
      } else {
        notify();
      }
    }
    return false;
  }
  const previousUserId = activeUserId;
  activeUserId = userId;
  accountState = nextAccountState;
  scopeGeneration += 1;
  current = null;
  initialInboxCounts = null;
  currentJson = "";
  failed = false;
  inflight = null;
  queued = null;
  lastRefreshAt = 0;
  unreadChanges.clear();
  evictedAppAtLoad.clear();
  patchedPageAtLoad.clear();
  setAppCacheScope(userId, scopeGeneration);
  if (userId === null && previousUserId !== null) {
    setAppBadgeCount(0);
  }
  for (const listener of userChangeListeners) listener(userId, options);
  if (options?.notify === false) {
    pendingNotify = true;
  } else {
    notify();
  }
  return true;
}

/**
 * Unconditionally clears the directory, bumps the account generation, clears
 * the per-user web-apps cache, notifies listeners (inbox-cache, retry queue),
 * and resets the OS badge to `0` through the single directory badge path.
 * Used by sign-out and account deletion so cleanup is complete even if
 * `activeUserId` was already `null`.
 */
export function clearDirectoryForSignOut(): void {
  activeUserId = null;
  accountState = "signed-out";
  scopeGeneration += 1;
  current = null;
  initialInboxCounts = null;
  currentJson = "";
  failed = false;
  inflight = null;
  queued = null;
  lastRefreshAt = 0;
  unreadChanges.clear();
  evictedAppAtLoad.clear();
  patchedPageAtLoad.clear();
  setAppCacheScope(null, scopeGeneration);
  setAppBadgeCount(0);
  for (const listener of userChangeListeners) listener(null);
  notify();
}

export function getDirectoryGeneration(): number {
  return scopeGeneration;
}

export function useDirectoryGeneration(): number {
  return useSyncExternalStore(subscribe, () => scopeGeneration);
}

/**
 * Patches a single page in the CURRENT directory snapshot at apply time without
 * republishing a stale render-time snapshot. Uses monotonic page merging so a
 * late escalation response can never regress a newer acknowledged/resolved
 * status or higher escalation step, and records the load epoch so an older
 * in-flight directory load cannot restore pre-mutation page state.
 */
export function patchDirectoryPage(page: OncallPageDto, expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== scopeGeneration) return false;
  const existingPatch = patchedPageAtLoad.get(page.id);
  const existingInStore = current?.oncall?.pages.find((item) => item.id === page.id) ?? null;
  // Never revive a page that was already evicted by an authoritative 404.
  if (existingPatch && existingPatch.page === null) return false;
  let merged = existingPatch?.page ? mergeMonotonicPage(existingPatch.page, page) : page;
  if (existingInStore) {
    merged = mergeMonotonicPage(existingInStore, merged);
  }
  patchedPageAtLoad.set(page.id, { atLoad: loadsStarted, page: merged });
  if (!current?.oncall) return false;
  let found = false;
  const nextPages = current.oncall.pages.map((item) => {
    if (item.id !== page.id) return item;
    found = true;
    return merged;
  });
  if (!found) return false;
  return publishDirectory(
    {
      ...current,
      oncall: {
        ...current.oncall,
        pages: nextPages,
      },
    },
    scopeGeneration,
  );
}

/**
 * Evicts a single page from the CURRENT directory snapshot after an
 * authoritative 404 and prevents older in-flight directory loads from re-adding it.
 */
export function evictDirectoryPage(pageId: string, expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== scopeGeneration) return false;
  patchedPageAtLoad.set(pageId, { atLoad: loadsStarted, page: null });
  if (!current?.oncall) return false;
  const nextPages = current.oncall.pages.filter((item) => item.id !== pageId);
  if (nextPages.length === current.oncall.pages.length) return false;
  return publishDirectory(
    {
      ...current,
      oncall: {
        ...current.oncall,
        pages: nextPages,
      },
    },
    scopeGeneration,
  );
}

export function publishDirectory(directory: Directory, expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== scopeGeneration) return false;
  const json = JSON.stringify(directory);
  const changed = json !== currentJson || failed;
  failed = false;
  if (json !== currentJson) {
    current = directory;
    currentJson = json;
  }
  if (changed) notify();
  return true;
}

/**
 * Evicts a single app from the per-user web-apps cache and the active
 * directory snapshot (e.g. after an authoritative 404 from `GET /api/apps/:id`).
 * Records the current load epoch for `id` so any in-flight directory load
 * started before this eviction cannot re-add it. Ignores stale calls whose
 * `expectedGeneration` does not match the active user.
 */
export function evictAppFromDirectory(id: string, expectedGeneration?: number): boolean {
  if (expectedGeneration !== undefined && expectedGeneration !== scopeGeneration) return false;
  evictedAppAtLoad.set(id, loadsStarted);
  let removed = evictCachedApp(id, scopeGeneration);
  if (current) {
    const nextApps = current.apps.filter((app) => app.id !== id);
    if (nextApps.length !== current.apps.length) {
      removed = true;
      publishDirectory({ ...current, apps: nextApps });
    }
  }
  return removed;
}

/**
 * The next Inbox summary includes earlier confirmed read writes. Let it
 * replace their deltas, and keep a directory load begun before the bulk
 * write from restoring its old counts while it finishes loading other tabs.
 */
export function invalidateCountsAfterBulkRead(): void {
  lastBulkReadLoad = loadsStarted;
  for (const change of unreadChanges) {
    if (Number.isFinite(change.includedFrom)) unreadChanges.delete(change);
  }
}

export function publishInboxCounts(
  counts: { unread: number; waiting: number },
  expectedGeneration?: number,
): void {
  if (expectedGeneration !== undefined && expectedGeneration !== scopeGeneration) return;
  if (activeUserId === null && !isSimulatorPreview()) return;
  if (!current) {
    initialInboxCounts = counts;
    setAppBadgeCount(counts.waiting + counts.unread);
    return;
  }
  const unread = unreadChanges.size > 0 ? current.unread : counts.unread;
  if (current.unread === unread && current.waiting === counts.waiting) return;
  const next = { ...current, unread, waiting: counts.waiting };
  publishDirectory(next);
  setAppBadge(next);
}

export function changeUnreadCount<T>(delta: number, request: Promise<T>): Promise<T> {
  const generation = scopeGeneration;
  const change: UnreadChange = { delta, includedFrom: Number.POSITIVE_INFINITY };
  unreadChanges.add(change);
  shiftUnread(delta);
  return request.then(
    (result) => {
      if (generation === scopeGeneration) {
        change.includedFrom = loadsStarted + 1;
        void refreshDirectory().catch(() => {});
      }
      return result;
    },
    (error: unknown) => {
      if (generation === scopeGeneration) {
        unreadChanges.delete(change);
        shiftUnread(-delta);
      }
      throw error;
    },
  );
}

function shiftUnread(delta: number): void {
  if (!current || delta === 0) return;
  const next = { ...current, unread: Math.max(0, current.unread + delta) };
  publishDirectory(next);
  setAppBadge(next);
}

export function useDirectory(): Directory | null {
  return useSyncExternalStore(subscribe, () => current);
}

export function useDirectoryLoadFailed(): boolean {
  return useSyncExternalStore(subscribe, () => failed);
}

async function loadDirectory(
  preview: boolean,
): Promise<{ directory: Directory; countsLoaded: boolean }> {
  if (preview) {
    const apps = previewApps.map((app) => cachedApp(app.id) ?? app);
    return {
      directory: {
        apps,
        teams: [...previewTeams],
        teamsState: "ok",
        oncall: previewOncallMe,
        oncallState: "ok",
        unread: previewProjects.totalUnread,
        waiting: previewPending.length,
      },
      countsLoaded: false,
    };
  }
  const [appResult, pendingResult, projectResult, teamOutcome, oncallOutcome] = await Promise.all([
    api.listApps(),
    api.listPendingInteractions().catch(() => null),
    api.listInboxProjects().catch(() => null),
    api.listTeams().then(
      (result) => ({ state: "ok" as const, teams: result.teams }),
      (error: unknown) => ({
        state: isUnsupportedRoute(error) ? ("unsupported" as const) : ("failed" as const),
        teams: null,
      }),
    ),
    api.getMyOncall().then(
      (oncall) => ({ state: "ok" as const, oncall }),
      (error: unknown) => ({
        state: isUnsupportedRoute(error) ? ("unsupported" as const) : ("failed" as const),
        oncall: null,
      }),
    ),
  ]);
  return {
    directory: {
      apps: appResult.apps,
      teams: teamOutcome.teams,
      teamsState: teamOutcome.state,
      oncall: oncallOutcome.oncall,
      oncallState: oncallOutcome.state,
      unread: projectResult?.totalUnread ?? 0,
      waiting: pendingResult?.interactions.length ?? 0,
    },
    countsLoaded: pendingResult !== null && projectResult !== null,
  };
}

export function refreshDirectory(): Promise<Directory | null> {
  const preview = isSimulatorPreview();
  if (!preview && activeUserId === null) return Promise.resolve(null);
  const generation = scopeGeneration;
  if (queued && queued.generation === generation) return queued.task;
  if (inflight && inflight.generation === generation) {
    const task = inflight.task
      .catch(() => null)
      .then(() => {
        if (queued?.generation === generation) queued = null;
        if (generation !== scopeGeneration) return null;
        return startLoad(generation, preview);
      });
    queued = { generation, task };
    return task;
  }
  return startLoad(generation, preview);
}

function startLoad(generation: number, preview: boolean): Promise<Directory | null> {
  const loadUserId = activeUserId;
  if (!preview && loadUserId === null) return Promise.resolve(null);
  lastRefreshAt = Date.now();
  const loadNumber = ++loadsStarted;
  const entry = {
    generation,
    task: Promise.resolve<Directory | null>(null),
  };
  const task = loadDirectory(preview)
    .then(({ directory: loaded, countsLoaded }) => {
      // Ignore results from a load started for a previous user or before sign-out.
      if (generation !== scopeGeneration || loadUserId !== activeUserId) return null;
      const apps = loaded.apps.filter((app) => {
        const evictedAt = evictedAppAtLoad.get(app.id);
        return evictedAt === undefined || loadNumber > evictedAt;
      });
      for (const [evictedId, evictedAt] of evictedAppAtLoad) {
        if (loadNumber > evictedAt) evictedAppAtLoad.delete(evictedId);
      }
      // On transient refresh failures within the same generation, keep the last
      // successful teams/oncall snapshot while keeping the section state `"failed"`.
      const teams =
        loaded.teamsState === "failed" && current?.teams !== null && current?.teams !== undefined
          ? current.teams
          : loaded.teams;
      let oncall =
        loaded.oncallState === "failed" && current?.oncall !== null && current?.oncall !== undefined
          ? current.oncall
          : loaded.oncall;
      if (oncall && patchedPageAtLoad.size > 0) {
        const nextPages: OncallPageDto[] = [];
        for (const page of oncall.pages) {
          const patch = patchedPageAtLoad.get(page.id);
          if (patch && loadNumber <= patch.atLoad) {
            if (patch.page !== null) nextPages.push(mergeMonotonicPage(patch.page, page));
          } else {
            nextPages.push(page);
          }
        }
        oncall = { ...oncall, pages: nextPages };
      }
      for (const [patchedId, patch] of patchedPageAtLoad) {
        if (loadNumber > patch.atLoad) patchedPageAtLoad.delete(patchedId);
      }
      cacheApps(apps, generation);
      for (const change of unreadChanges) {
        if (change.includedFrom <= loadNumber) unreadChanges.delete(change);
      }
      const newerCounts = loadNumber <= lastBulkReadLoad ? (current ?? initialInboxCounts) : null;
      initialInboxCounts = null;
      const directory = {
        ...loaded,
        apps,
        teams,
        oncall,
        unread: newerCounts?.unread ?? Math.max(0, loaded.unread + unreadNotYetLoaded()),
        waiting: newerCounts?.waiting ?? loaded.waiting,
      };
      publishDirectory(directory);
      if (countsLoaded && !newerCounts) setAppBadge(directory);
      return directory;
    })
    .catch((error: unknown) => {
      if (generation !== scopeGeneration || loadUserId !== activeUserId) return null;
      if (!failed) {
        failed = true;
        notify();
      }
      throw error;
    })
    .finally(() => {
      if (inflight === entry) inflight = null;
    });
  entry.task = task;
  inflight = entry;
  return task;
}

export function useDirectoryRefresh(userId: string | null): void {
  const pathname = usePathname();

  useEffect(() => {
    setDirectoryUser(userId);
    if (userId !== null) void refreshDirectory().catch(() => {});
  }, [userId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: navigating is the refresh signal.
  useEffect(() => {
    if (userId === null) return;
    if (Date.now() - lastRefreshAt < NAVIGATION_REFRESH_MS) return;
    void refreshDirectory().catch(() => {});
  }, [pathname, userId]);

  useEffect(() => {
    if (userId === null) return;
    const refresh = () => void refreshDirectory().catch(() => {});
    const received = Notifications.addNotificationReceivedListener(refresh);
    const claimed = onPageClaimed(refresh);
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => {
      received.remove();
      claimed();
      appState.remove();
    };
  }, [userId]);
}
