/**
 * Pure controller for replaying a saved team-invite code (`PENDING_JOIN_CODE_KEY`)
 * once a signed-in account scope is ready.
 *
 * Guarantees:
 * - at most one replay attempt in flight at a time (and never re-runs after a
 *   clean read/consumption for the same account generation);
 * - SecureStore read/delete failures are retryable (bounded by `maxAttempts` per
 *   generation), keeping the code intact and retrying on the next ready or
 *   app-active signal;
 * - re-checks the captured generation and readiness BEFORE consuming (deleting)
 *   the stored code, and opens Join ONLY after consumption succeeds;
 * - passes a scope-check callback (`shouldProceed`) to `goTo` so deferred
 *   post-sheet navigation is dropped if the account changes before navigation.
 */

const DEFAULT_MAX_ATTEMPTS = 3;

export interface PendingInviteReplayerDeps {
  getGeneration: () => number;
  isSignedInReady: () => boolean;
  readPendingCode: () => Promise<string | null>;
  deletePendingCode: () => Promise<unknown>;
  openJoin: (code: string, options: { shouldProceed: () => boolean }) => void;
  /** Maximum failed read/delete attempts per account generation (default 3). */
  maxAttempts?: number;
}

export interface PendingInviteReplayer {
  /**
   * Attempts to replay a saved pending invite for the current ready account
   * generation. Safe to invoke on every readiness, generation, or app-active
   * event; keeps one attempt in flight and retries bounded storage failures.
   */
  replayIfReady(): Promise<boolean>;
}

export function createPendingInviteReplayer(
  deps: PendingInviteReplayerDeps,
): PendingInviteReplayer {
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  let inFlight = false;
  let completedGeneration: number | null = null;
  let failureState = { generation: -1, count: 0 };

  const isScopeActive = (generation: number) =>
    deps.isSignedInReady() && deps.getGeneration() === generation;

  const replayIfReady = async (): Promise<boolean> => {
    if (!deps.isSignedInReady()) return false;
    const generation = deps.getGeneration();
    if (inFlight || completedGeneration === generation) {
      return false;
    }
    if (failureState.generation !== generation) {
      failureState = { generation, count: 0 };
    }
    if (failureState.count >= maxAttempts) {
      return false;
    }

    inFlight = true;
    try {
      const code = await deps.readPendingCode();
      if (!isScopeActive(generation)) return false;
      if (!code) {
        completedGeneration = generation;
        return false;
      }

      // Open Join ONLY after SecureStore consumption succeeds; a delete error
      // propagates to `catch` so the code stays intact and can be retried.
      await deps.deletePendingCode();
      completedGeneration = generation;
      if (!isScopeActive(generation)) return false;

      deps.openJoin(code, {
        shouldProceed: () => isScopeActive(generation),
      });
      return true;
    } catch {
      if (failureState.generation === generation) {
        failureState.count += 1;
      }
      return false;
    } finally {
      inFlight = false;
      if (deps.getGeneration() !== generation && deps.isSignedInReady()) {
        void replayIfReady();
      }
    }
  };

  return { replayIfReady };
}
