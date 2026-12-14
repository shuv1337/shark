/**
 * App-level per-(generation, notificationId) serialized read/unread write queue.
 *
 * Independent of React component mount lifecycle:
 * 1. Writes for the same `(generation, notificationId)` execute strictly in
 *    causal order even if the screen unmounts right after tapping Mark as
 *    Unread (e.g. Mark as Unread -> immediate Back still sends to the server).
 * 2. Component mount state (`isMounted`) ONLY suppresses UI callbacks; it never
 *    cancels an in-flight or queued server write for the active user.
 * 3. Tracks the last server-CONFIRMED `readAt` per `(generation, notificationId)`
 *    so a failing write always rolls back to the last confirmed server value
 *    and never to an earlier unconfirmed optimistic timestamp.
 * 4. `reset()` invalidates queued writes and clears state on user switch or
 *    device clear (`resetInboxCache` / `clearDevice`).
 */

export interface ReadWriteCallbacks {
  /** Executes the server write and resolves to the server-confirmed `readAt`. */
  write: () => Promise<string | null>;
  /** Initial server-confirmed `readAt` if not yet recorded for this key. */
  initialConfirmedReadAt?: string | null;
  /** Optional mount guard that suppresses UI callbacks without aborting `write`. */
  isMounted?: () => boolean;
  /** Called only if this write is the latest intent, active generation, and mounted. */
  onLatestSuccess?: (confirmedReadAt: string | null) => void;
  /**
   * Called only if this write fails while still the latest intent, active
   * generation, and mounted. Receives the last server-confirmed `readAt`.
   */
  onLatestError?: (error: unknown, lastConfirmedReadAt: string | null) => void;
  /** Called after this write settles if mounted. */
  onSettled?: () => void;
}

export interface AppNotificationReadQueue {
  /** Records a freshly loaded server-confirmed `readAt` when no write is pending for `id`. */
  recordConfirmed(id: string, readAt: string | null): void;
  /** Returns the last server-confirmed `readAt` for `(currentGeneration, id)`. */
  getConfirmed(id: string): string | null | undefined;
  /** Enqueues a serialized write for `(currentGeneration, id)`. */
  enqueue(id: string, callbacks: ReadWriteCallbacks): Promise<void>;
  /** True while any write is queued or in flight for `(currentGeneration, id)`. */
  isBusy(id: string): boolean;
  /** Wait only for the writes already queued when the action began. */
  waitForPending(): Promise<void>;
  /** Invalidates pending writes and clears all state (called on user switch / clearDevice). */
  reset(): void;
}

export function createAppNotificationReadQueue(
  getGeneration: () => number,
): AppNotificationReadQueue {
  let resetVersion = 0;
  const tails = new Map<string, Promise<void>>();
  const latestSeq = new Map<string, number>();
  const pendingCount = new Map<string, number>();
  const confirmedReadAt = new Map<string, string | null>();

  const keyFor = (generation: number, id: string) => `${generation}:${id}`;

  return {
    recordConfirmed(id: string, readAt: string | null): void {
      const key = keyFor(getGeneration(), id);
      if ((pendingCount.get(key) ?? 0) > 0) return;
      confirmedReadAt.set(key, readAt);
    },

    getConfirmed(id: string): string | null | undefined {
      return confirmedReadAt.get(keyFor(getGeneration(), id));
    },

    isBusy(id: string): boolean {
      return (pendingCount.get(keyFor(getGeneration(), id)) ?? 0) > 0;
    },

    async waitForPending() {
      await Promise.all(tails.values());
    },

    reset(): void {
      resetVersion += 1;
      tails.clear();
      latestSeq.clear();
      pendingCount.clear();
      confirmedReadAt.clear();
    },

    enqueue(id: string, callbacks: ReadWriteCallbacks): Promise<void> {
      const generation = getGeneration();
      const capturedReset = resetVersion;
      const key = keyFor(generation, id);

      if (!confirmedReadAt.has(key) && callbacks.initialConfirmedReadAt !== undefined) {
        confirmedReadAt.set(key, callbacks.initialConfirmedReadAt);
      }

      const seq = (latestSeq.get(key) ?? 0) + 1;
      latestSeq.set(key, seq);
      pendingCount.set(key, (pendingCount.get(key) ?? 0) + 1);

      const previous = tails.get(key);
      const isScopeValid = () => capturedReset === resetVersion && generation === getGeneration();
      const isLatestUi = () =>
        isScopeValid() &&
        latestSeq.get(key) === seq &&
        (callbacks.isMounted ? callbacks.isMounted() : true);

      const run = async () => {
        // Only abort on user/device reset or generation change — NEVER on unmount.
        if (!isScopeValid()) return;
        try {
          const settledReadAt = await callbacks.write();
          if (!isScopeValid()) return;
          confirmedReadAt.set(key, settledReadAt);
          if (isLatestUi()) {
            callbacks.onLatestSuccess?.(settledReadAt);
          }
        } catch (error) {
          if (!isScopeValid()) return;
          if (isLatestUi()) {
            const fallback = confirmedReadAt.get(key) ?? null;
            callbacks.onLatestError?.(error, fallback);
          }
        }
      };

      const next = (previous ? previous.catch(() => {}).then(run) : run()).finally(() => {
        if (capturedReset === resetVersion) {
          const remaining = Math.max(0, (pendingCount.get(key) ?? 1) - 1);
          if (remaining === 0) {
            pendingCount.delete(key);
            latestSeq.delete(key);
            confirmedReadAt.delete(key);
          } else {
            pendingCount.set(key, remaining);
          }
          if (tails.get(key) === next) tails.delete(key);
        }
        if (callbacks.isMounted ? callbacks.isMounted() : true) {
          callbacks.onSettled?.();
        }
      });

      tails.set(key, next);
      return next;
    },
  };
}

let generationProvider: () => number = () => 0;

/** Connects the module-level read queue to the inbox cache generation counter without import cycles. */
export function bindNotificationReadQueueGeneration(getGeneration: () => number): void {
  generationProvider = getGeneration;
}

const appReadQueue = createAppNotificationReadQueue(() => generationProvider());

export function recordConfirmedNotificationReadAt(id: string, readAt: string | null): void {
  appReadQueue.recordConfirmed(id, readAt);
}

export function getConfirmedNotificationReadAt(id: string): string | null | undefined {
  return appReadQueue.getConfirmed(id);
}

export function enqueueNotificationReadWrite(
  id: string,
  callbacks: ReadWriteCallbacks,
): Promise<void> {
  return appReadQueue.enqueue(id, callbacks);
}

export function isNotificationReadBusy(id: string): boolean {
  return appReadQueue.isBusy(id);
}

export function waitForPendingNotificationReads(): Promise<void> {
  return appReadQueue.waitForPending();
}

export function resetNotificationReadQueue(): void {
  appReadQueue.reset();
}
