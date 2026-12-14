import { useCallback, useSyncExternalStore } from "react";
import { api } from "./api";
import { clearAppBadge, setAppBadge } from "./appBadge";
import { subscribeToInboxUpdates } from "./inboxUpdates";

/**
 * The numbers the primary navigation shows, in one place so the shell and the
 * pages never disagree.
 *
 * The inbox badge is the exact unread total from `/api/inbox/counts`, never a
 * figure derived from the page of items a list happens to hold: the two sets
 * drift apart as soon as something unread is older than the first page.
 * Anything that changes read state asks for the number again rather than
 * guessing at a delta.
 *
 * "Needs action" is a second, different fact — a request can be read and still
 * waiting on you — so it is a separate signal, shown as a dot rather than
 * folded into the count.
 *
 * A page that already loaded the data publishes its own count, which is both
 * free and exact. Otherwise the store reads: on first subscribe, whenever a
 * push arrives or the tab is resumed, and on a slow poll in case neither
 * fires. Phase 3 replaces the poll with one live stream.
 */
export interface NavCounts {
  /** Asks on the board waiting on an answer from you. */
  boardWaiting: number;
  /** Inbox items you have not read. */
  inboxUnread: number;
  /** Inbox items still waiting on your response, read or not. */
  inboxNeedsAction: number;
}

export const COUNTS_POLL_INTERVAL_MS = 30_000;

const ZERO: NavCounts = { boardWaiting: 0, inboxUnread: 0, inboxNeedsAction: 0 };

let counts: NavCounts = ZERO;
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;
let activeUserId: string | null = null;

/**
 * The number on the installed app's icon: what is waiting on you on the board
 * plus what you have not read. "Needs action" is deliberately left out —
 * adding it would double-count an unread approval, and the icon has room for
 * one number, not a nuance.
 *
 * Zero clears the badge rather than drawing a 0, which on iOS and macOS is
 * the difference between a clean icon and a permanent dot.
 *
 * The badge outlives the page, so this cannot key off the in-memory counts
 * changing: they start at zero, and a fresh load that reads zero and zero
 * would change nothing and leave yesterday's number on the icon. It paints
 * from the first moment both sources have answered — including, especially,
 * when the answer is that there is nothing waiting — and after that whenever
 * the total it would draw differs from the one already on the icon.
 */
let boardReported = false;
let inboxReported = false;
let painted: number | undefined;

/*
 * Sign-out or an account switch can happen while reads are in the air. Each
 * read carries the generation it was started in and drops its result if that
 * generation has since been retired, so a request issued for one identity
 * cannot land after it and put that identity's badge on another session.
 * `accepting` closes the same door on the synchronous path: the board page
 * publishes its count from an effect, which can run after the clear for the
 * same reason.
 */
let generation = 0;
let inboxRequest = 0;
let readingInboxFor: number | undefined;
let accepting = true;

type Source = "board" | "inbox";

function paintBadge(): void {
  if (!boardReported || !inboxReported) return;
  const total = counts.boardWaiting + counts.inboxUnread;
  if (total === painted) return;
  painted = total;
  // Both helpers no-op where the Badging API is unsupported, and a browser
  // that has it can still refuse: a rejected badge is not worth an unhandled
  // rejection in the console, let alone a broken page.
  void (total > 0 ? setAppBadge(total) : clearAppBadge()).catch(() => {});
}

function set(next: Partial<NavCounts>, source?: Source): void {
  if (!accepting) return;
  if (source === "board") boardReported = true;
  if (source === "inbox") inboxReported = true;
  const merged = { ...counts, ...next };
  const unchanged =
    merged.boardWaiting === counts.boardWaiting &&
    merged.inboxUnread === counts.inboxUnread &&
    merged.inboxNeedsAction === counts.inboxNeedsAction;
  counts = merged;
  // Before the listeners, and whether or not anything changed: a load that
  // learns both counts are zero has to clear a badge a previous session left.
  paintBadge();
  if (unchanged) return;
  for (const listener of listeners) listener();
}

function selectUser(userId: string): void {
  if (activeUserId === userId) return;
  const changedUser = activeUserId !== null;
  stop?.();
  stop = null;
  counts = ZERO;
  generation++;
  accepting = true;
  boardReported = false;
  inboxReported = false;
  painted = undefined;
  activeUserId = userId;
  if (changedUser) void clearAppBadge().catch(() => {});
  for (const listener of listeners) listener();
}

export function publishBoardWaiting(userId: string, count: number): void {
  if (userId !== activeUserId) return;
  set({ boardWaiting: count }, "board");
}

/** Re-read the inbox badge. Call after anything that changes read state. */
export async function refreshInboxCounts(reason: "entry" | "refresh" = "refresh"): Promise<void> {
  const mine = generation;
  // The shell may already be fetching this account's badge. Writes and push
  // refreshes always start a newer request, even during the initial load.
  if (reason === "entry" && readingInboxFor === mine) return;
  readingInboxFor = mine;
  const request = ++inboxRequest;
  try {
    const { unread, needsAction } = await api.getInboxCounts();
    // A poll started before a read-all must not restore the previous badge.
    if (mine !== generation || request !== inboxRequest) return;
    set({ inboxUnread: unread, inboxNeedsAction: needsAction }, "inbox");
  } catch {
    // Keep the last known numbers; the poll and the next push try again.
  } finally {
    if (request === inboxRequest) readingInboxFor = undefined;
  }
}

async function refresh(): Promise<void> {
  const mine = generation;
  const [board] = await Promise.allSettled([api.getBoard(), refreshInboxCounts()]);
  if (mine !== generation) return;
  if (board.status === "fulfilled") set({ boardWaiting: board.value.waiting.length }, "board");
}

function subscribe(userId: string, listener: () => void): () => void {
  selectUser(userId);
  listeners.add(listener);
  if (!stop) {
    void refresh();
    const unsubscribe = subscribeToInboxUpdates(() => void refresh());
    const poll = setInterval(() => void refresh(), COUNTS_POLL_INTERVAL_MS);
    stop = () => {
      unsubscribe();
      clearInterval(poll);
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stop?.();
    stop = null;
  };
}

const noop = () => () => {};

/**
 * Live nav counts for one signed-in identity. Pass `null` while signed out so
 * nothing is requested and no previous identity's snapshot can render.
 *
 * The server snapshot is the same value as the client one: every private shell
 * ships an empty `#root`, so nothing here is ever hydrated against markup from
 * another process, and a count published before a render has to appear in it.
 */
export function useNavCounts(userId: string | null): NavCounts {
  const subscribeForUser = useCallback(
    (listener: () => void) => (userId === null ? noop() : subscribe(userId, listener)),
    [userId],
  );
  const snapshot = useCallback(
    () => (userId !== null && activeUserId === userId ? counts : ZERO),
    [userId],
  );
  return useSyncExternalStore(userId === null ? noop : subscribeForUser, snapshot, snapshot);
}

/**
 * Sign-out: nothing is waiting on a signed-out browser, so the badge goes and
 * the numbers go with it, without waiting for a read that would now 401.
 */
export function clearNavCounts(): void {
  stop?.();
  stop = null;
  counts = ZERO;
  // A signed-out browser has no counts to report, so the next session starts
  // its badge from scratch rather than from this one's last total. Retiring
  // the generation is what stops a read already in the air from undoing this.
  generation++;
  accepting = false;
  activeUserId = null;
  boardReported = false;
  inboxReported = false;
  painted = undefined;
  void clearAppBadge().catch(() => {});
  for (const listener of listeners) listener();
}

/** Test seam: drop every subscriber and reset the counts. */
export function resetNavCounts(userId: string | null = null): void {
  stop?.();
  stop = null;
  listeners.clear();
  counts = ZERO;
  generation++;
  accepting = true;
  activeUserId = userId;
  boardReported = false;
  inboxReported = false;
  painted = undefined;
}
