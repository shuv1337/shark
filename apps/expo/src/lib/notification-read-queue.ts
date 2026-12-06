/**
 * Per-notification serialized read/unread write coordinator.
 *
 * Guarantees two properties for `notification/[id].tsx`:
 * 1. Writes for the same notification ID execute strictly in causal order
 *    (e.g. opening auto mark-read settles before an explicit Mark as Unread
 *    hits the server), preventing the server from applying them backwards.
 * 2. Even if callbacks or underlying promises settle in reversed order, only
 *    the latest sequence for that ID (under the matching cache generation) can
 *    commit its result or surface an error — last user intent always wins.
 */
export interface ReadWriteCallbacks<TResult> {
  /** Executes the network/store write. */
  write: () => Promise<TResult>;
  /** Called only if this write is still the latest intent for `id` and active. */
  onLatestSuccess?: (result: TResult) => void;
  /** Called only if this write fails while still the latest intent for `id` and active. */
  onLatestError?: (error: unknown) => void;
  /** Always called after this write settles if still mounted. */
  onSettled?: () => void;
}

export interface NotificationReadCoordinator {
  enqueue<TResult>(id: string, callbacks: ReadWriteCallbacks<TResult>): Promise<void>;
  /** True if any write is currently queued or running for `id`. */
  isBusy(id: string): boolean;
}

export function createNotificationReadCoordinator(
  getGeneration: () => number,
  isActive: () => boolean = () => true,
): NotificationReadCoordinator {
  const tails = new Map<string, Promise<void>>();
  const latestSeq = new Map<string, number>();
  const pendingCount = new Map<string, number>();

  return {
    isBusy(id: string): boolean {
      return (pendingCount.get(id) ?? 0) > 0;
    },

    enqueue<TResult>(id: string, callbacks: ReadWriteCallbacks<TResult>): Promise<void> {
      const generation = getGeneration();
      const seq = (latestSeq.get(id) ?? 0) + 1;
      latestSeq.set(id, seq);
      pendingCount.set(id, (pendingCount.get(id) ?? 0) + 1);

      const previous = tails.get(id);
      const isLatestAndCurrent = () =>
        isActive() && generation === getGeneration() && latestSeq.get(id) === seq;

      const run = async () => {
        if (!isActive() || generation !== getGeneration()) return;
        try {
          const result = await callbacks.write();
          if (isLatestAndCurrent()) {
            callbacks.onLatestSuccess?.(result);
          }
        } catch (error) {
          if (isLatestAndCurrent()) {
            callbacks.onLatestError?.(error);
          }
        }
      };

      const next = (previous ? previous.catch(() => {}).then(run) : run()).finally(() => {
        const remaining = Math.max(0, (pendingCount.get(id) ?? 1) - 1);
        if (remaining === 0) pendingCount.delete(id);
        else pendingCount.set(id, remaining);
        if (tails.get(id) === next) tails.delete(id);
        if (isActive()) callbacks.onSettled?.();
      });

      tails.set(id, next);
      return next;
    },
  };
}
