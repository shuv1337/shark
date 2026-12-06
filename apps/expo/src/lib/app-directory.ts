import type { AppDto, TeamDto } from "@hark/contracts";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { usePathname } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { api, type OncallMeDto } from "./api";
import { previewApps, previewOncallMe, previewTeams } from "./inbox-preview";
import { previewPending, previewProjects } from "./project-preview";
import { onPageClaimed } from "./teams";
import { cacheApps, cachedApp } from "./web-apps";

/**
 * Shared snapshot for tab bar badges, the pages accessory, the Apps and Teams
 * tabs, and keyboard shortcuts.
 */
export interface Directory {
  apps: AppDto[];
  /** `null` on servers without teams. */
  teams: TeamDto[] | null;
  /** `null` on servers without on-call. */
  oncall: OncallMeDto | null;
  unread: number;
  waiting: number;
}

const NAVIGATION_REFRESH_MS = 5000;
const simulatorPreview = __DEV__ && !Device.isDevice;

let current: Directory | null = null;
let currentJson = "";
let failed = false;
let inflight: Promise<Directory> | null = null;
let queued: Promise<Directory> | null = null;
let lastRefreshAt = 0;
let loadsStarted = 0;
const listeners = new Set<() => void>();

interface UnreadChange {
  delta: number;
  includedFrom: number;
}
const unreadChanges = new Set<UnreadChange>();

function unreadNotYetLoaded(): number {
  let total = 0;
  for (const change of unreadChanges) total += change.delta;
  return total;
}

function setAppBadge(directory: Directory): void {
  void Notifications.setBadgeCountAsync(directory.waiting + directory.unread).catch(() => {});
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  for (const listener of listeners) listener();
}

export function publishDirectory(directory: Directory): void {
  const json = JSON.stringify(directory);
  const changed = json !== currentJson || failed;
  failed = false;
  if (json !== currentJson) {
    current = directory;
    currentJson = json;
  }
  if (changed) notify();
}

export function publishInboxCounts(counts: { unread: number; waiting: number }): void {
  if (!current) return;
  const unread = unreadChanges.size > 0 ? current.unread : counts.unread;
  if (current.unread === unread && current.waiting === counts.waiting) return;
  const next = { ...current, unread, waiting: counts.waiting };
  publishDirectory(next);
  setAppBadge(next);
}

export function changeUnreadCount<T>(delta: number, request: Promise<T>): Promise<T> {
  const change: UnreadChange = { delta, includedFrom: Number.POSITIVE_INFINITY };
  unreadChanges.add(change);
  shiftUnread(delta);
  return request.then(
    (result) => {
      change.includedFrom = loadsStarted + 1;
      void refreshDirectory().catch(() => {});
      return result;
    },
    (error: unknown) => {
      unreadChanges.delete(change);
      shiftUnread(-delta);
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
    cacheApps(apps);
    return {
      directory: {
        apps,
        teams: [...previewTeams],
        oncall: previewOncallMe,
        unread: previewProjects.totalUnread,
        waiting: previewPending.length,
      },
      countsLoaded: false,
    };
  }
  const [appResult, pendingResult, projectResult, teamResult, oncallResult] = await Promise.all([
    api.listApps(),
    api.listPendingInteractions().catch(() => null),
    api.listInboxProjects().catch(() => null),
    api.listTeams().catch(() => null),
    api.getMyOncall().catch(() => null),
  ]);
  cacheApps(appResult.apps);
  return {
    directory: {
      apps: appResult.apps,
      teams: teamResult?.teams ?? null,
      oncall: oncallResult,
      unread: projectResult?.totalUnread ?? 0,
      waiting: pendingResult?.interactions.length ?? 0,
    },
    countsLoaded: pendingResult !== null && projectResult !== null,
  };
}

export function refreshDirectory(): Promise<Directory> {
  if (queued) return queued;
  if (inflight) {
    queued = inflight
      .catch(() => undefined)
      .then(() => {
        queued = null;
        return startLoad();
      });
    return queued;
  }
  return startLoad();
}

function startLoad(): Promise<Directory> {
  lastRefreshAt = Date.now();
  const loadNumber = ++loadsStarted;
  const task = loadDirectory(simulatorPreview)
    .then(({ directory: loaded, countsLoaded }) => {
      for (const change of unreadChanges) {
        if (change.includedFrom <= loadNumber) unreadChanges.delete(change);
      }
      const directory = {
        ...loaded,
        unread: Math.max(0, loaded.unread + unreadNotYetLoaded()),
      };
      publishDirectory(directory);
      if (countsLoaded) setAppBadge(directory);
      return directory;
    })
    .catch((error: unknown) => {
      if (!failed) {
        failed = true;
        notify();
      }
      throw error;
    })
    .finally(() => {
      inflight = null;
    });
  inflight = task;
  return task;
}

export function useDirectoryRefresh(): void {
  const pathname = usePathname();

  // biome-ignore lint/correctness/useExhaustiveDependencies: navigating is the refresh signal.
  useEffect(() => {
    if (Date.now() - lastRefreshAt < NAVIGATION_REFRESH_MS) return;
    void refreshDirectory().catch(() => {});
  }, [pathname]);

  useEffect(() => {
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
  }, []);
}
