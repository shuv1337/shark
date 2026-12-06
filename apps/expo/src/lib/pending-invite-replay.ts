/**
 * Pure controller for replaying a saved team-invite code (`PENDING_JOIN_CODE_KEY`)
 * once a signed-in account scope is ready.
 *
 * Guarantees:
 * - at most one in-flight replay per ready account generation (and never re-runs
 *   on mere pathname changes within the same generation);
 * - re-checks the captured generation and readiness BEFORE consuming (deleting)
 *   the stored code, so an account switch during the SecureStore read preserves
 *   the code for the new/next session;
 * - passes a scope-check callback (`shouldProceed`) to `goTo` so deferred
 *   post-sheet navigation is dropped if the account changes before navigation.
 */

export interface PendingInviteReplayerDeps {
  getGeneration: () => number;
  isSignedInReady: () => boolean;
  readPendingCode: () => Promise<string | null>;
  deletePendingCode: () => Promise<unknown>;
  openJoin: (code: string, options: { shouldProceed: () => boolean }) => void;
}

export interface PendingInviteReplayer {
  /**
   * Attempts to replay a saved pending invite for the current ready account
   * generation. Safe to invoke on every readiness/generation effect; deduplicates
   * in-flight and completed checks per generation.
   */
  replayIfReady(): Promise<boolean>;
}

export function createPendingInviteReplayer(
  deps: PendingInviteReplayerDeps,
): PendingInviteReplayer {
  let inFlightGeneration: number | null = null;
  let completedGeneration: number | null = null;

  const isScopeActive = (generation: number) =>
    deps.isSignedInReady() && deps.getGeneration() === generation;

  return {
    async replayIfReady(): Promise<boolean> {
      if (!deps.isSignedInReady()) return false;
      const generation = deps.getGeneration();
      if (inFlightGeneration === generation || completedGeneration === generation) {
        return false;
      }
      inFlightGeneration = generation;
      try {
        const code = await deps.readPendingCode();
        if (!isScopeActive(generation)) return false;
        completedGeneration = generation;
        if (!code) return false;

        await deps.deletePendingCode().catch(() => {});
        if (!isScopeActive(generation)) return false;

        deps.openJoin(code, {
          shouldProceed: () => isScopeActive(generation),
        });
        return true;
      } catch {
        return false;
      } finally {
        if (inFlightGeneration === generation) {
          inFlightGeneration = null;
        }
      }
    },
  };
}
