import type { OncallPageDto } from "@hark/contracts";
import { ApiError } from "./api-error";
import type { EffectiveAccountState } from "./app-directory";
import { classifyPageActionConflict, type PageConflictOutcome } from "./teams";

/**
 * Pure request-scope and mutation-lifecycle helpers for Teams, On Call, Page,
 * and Join screens. Kept free of React / React Native imports so every race
 * condition is directly unit-testable.
 */

export interface ReadScope<T> {
  readonly generation: number;
  readonly target: T;
  readonly seq: number;
  /** True while the active account generation still matches. */
  isSameAccount(): boolean;
  /**
   * True while the screen is mounted on the same account and target, and no
   * newer read or mutation has invalidated this read.
   */
  isCurrentRead(): boolean;
}

export interface ActionScope<T> {
  readonly generation: number;
  readonly target: T;
  /** True while the active account generation still matches (use for shared effects). */
  isSameAccount(): boolean;
  /**
   * True while the screen is mounted on the same account and showing the same
   * target (use before sending confirmed mutations and for screen-local effects).
   */
  isCurrentScreen(): boolean;
}

export interface RequestGuard<T> {
  setMounted(mounted: boolean): void;
  isMounted(): boolean;
  /** Updates the active target, invalidating in-flight reads when it changes. */
  setTarget(target: T): boolean;
  getTarget(): T;
  /** Bumps the read sequence so any older in-flight GET cannot overwrite post-mutation state. */
  invalidateReads(): number;
  /** Starts a tracked read for the current target and active account generation. */
  beginRead(): ReadScope<T>;
  /**
   * Captures the active account generation and target id when presenting a
   * confirmation prompt or starting a mutation.
   */
  captureAction(target?: T): ActionScope<T>;
}

/** Creates a generation-, mount-, target-, and sequence-aware request guard. */
export function createRequestGuard<T>(
  getGeneration: () => number,
  initialTarget: T,
): RequestGuard<T> {
  let mounted = true;
  let currentTarget = initialTarget;
  let readSeq = 0;

  return {
    setMounted(next: boolean) {
      mounted = next;
    },
    isMounted() {
      return mounted;
    },
    setTarget(next: T) {
      if (Object.is(currentTarget, next)) return false;
      currentTarget = next;
      readSeq += 1;
      return true;
    },
    getTarget() {
      return currentTarget;
    },
    invalidateReads() {
      readSeq += 1;
      return readSeq;
    },
    beginRead(): ReadScope<T> {
      const seq = ++readSeq;
      const generation = getGeneration();
      const target = currentTarget;
      return {
        generation,
        target,
        seq,
        isSameAccount: () => generation === getGeneration(),
        isCurrentRead: () =>
          mounted &&
          seq === readSeq &&
          generation === getGeneration() &&
          Object.is(currentTarget, target),
      };
    },
    captureAction(target: T = currentTarget): ActionScope<T> {
      const generation = getGeneration();
      return {
        generation,
        target,
        isSameAccount: () => generation === getGeneration(),
        isCurrentScreen: () =>
          mounted && generation === getGeneration() && Object.is(currentTarget, target),
      };
    },
  };
}

/**
 * Resolves the root layout's effective user id, suppressing provisional sessions
 * while local cleanup or Apple native-token exchange reconciliation is pending.
 * Returns `undefined` while still settling, `null` when settled signed-out, or
 * the effective signed-in user id.
 */
export function resolveRootEffectiveUserId(input: {
  sessionUserId: string | null | undefined;
  isPending: boolean;
  cleanupPending: boolean;
  appleSignInInProgress: boolean;
  appleExchangeCheckPending: boolean;
  appleExchangeRolledBack: boolean;
  isSimulatorPreview: boolean;
  previewUserId: string;
}): string | null | undefined {
  const hasSession = Boolean(input.sessionUserId);
  const exchangePending =
    input.appleSignInInProgress ||
    (!input.isSimulatorPreview &&
      (input.appleExchangeCheckPending || (input.appleExchangeRolledBack && hasSession)));
  const effectiveUserId =
    input.cleanupPending || exchangePending ? null : (input.sessionUserId ?? null);
  if (effectiveUserId) return effectiveUserId;
  if (input.isSimulatorPreview) return input.previewUserId;
  if (input.cleanupPending || input.isPending || exchangePending) return undefined;
  return null;
}

export type ProtectedSheetAction = "load" | "wait" | "leave";

/**
 * Decides whether a protected cold-link sheet (`/pages/:id`) should load,
 * wait for the root's effective account state to settle, or leave to sign-in.
 */
export function resolveProtectedSheetAction(
  accountState: EffectiveAccountState,
  simulatorPreview: boolean,
): ProtectedSheetAction {
  if (simulatorPreview || accountState === "signed-in") return "load";
  if (accountState === "signed-out") return "leave";
  return "wait";
}

/**
 * True once a protected detail screen has an effective signed-in scope (or is
 * running in simulator preview) and may fire its initial authenticated load.
 */
export function canLoadProtectedResource(
  sessionPending: boolean,
  hasSession: boolean,
  simulatorPreview: boolean,
): boolean {
  return simulatorPreview || (!sessionPending && hasSession);
}

/**
 * Runs a guarded mutation split cleanly into:
 * - pre-send check (`scope.isCurrentScreen()`, catching delayed prompt confirmations
 *   after an account switch, target change, or unmount);
 * - shared effects on `scope.isSameAccount()` (always run even if the screen unmounted
 *   or switched items before the response returned);
 * - screen-local effects on `scope.isCurrentScreen()`.
 */
export async function runGuardedMutation<TResult, TTarget>(params: {
  scope: ActionScope<TTarget>;
  send: () => Promise<TResult>;
  onBeforeSend?: () => void;
  onSharedSuccess?: (result: TResult) => void | Promise<void>;
  onScreenSuccess?: (result: TResult) => void | Promise<void>;
  onSharedError?: (error: unknown) => void | Promise<void>;
  onScreenError?: (error: unknown) => void | Promise<void>;
  onFinallyScreen?: () => void;
}): Promise<boolean> {
  if (!params.scope.isCurrentScreen()) return false;
  params.onBeforeSend?.();
  try {
    const result = await params.send();
    if (params.scope.isSameAccount()) {
      await params.onSharedSuccess?.(result);
    }
    if (params.scope.isCurrentScreen()) {
      await params.onScreenSuccess?.(result);
    }
    return true;
  } catch (error) {
    if (params.scope.isSameAccount()) {
      await params.onSharedError?.(error);
    }
    if (params.scope.isCurrentScreen()) {
      await params.onScreenError?.(error);
    }
    return false;
  } finally {
    if (params.scope.isCurrentScreen()) {
      params.onFinallyScreen?.();
    }
  }
}

export interface PageActionParams {
  scope: ActionScope<string>;
  invalidateReads: () => void;
  send: () => Promise<OncallPageDto>;
  reloadLatest: (pageId: string) => Promise<OncallPageDto>;
  dismissNotificationsForPage: (pageId: string, shouldProceed?: () => boolean) => Promise<unknown>;
  patchDirectoryPage: (page: OncallPageDto, expectedGeneration: number) => boolean;
  evictDirectoryPage: (pageId: string, expectedGeneration: number) => boolean;
  refreshDirectory: () => Promise<unknown>;
  getViewerId: () => string | undefined;
  onBeforeSend?: () => void;
  /** Runs when the mutation succeeds and the screen is still on the same page. */
  onScreenSuccess: (page: OncallPageDto) => void;
  /** Runs when a 409 reload returns the latest page and the screen is still on the same page. */
  onScreenSync: (page: OncallPageDto) => void;
  /** Runs when a 409 reload returns an authoritative 404 on the current screen. */
  onScreenMissing: () => void;
  /** Runs when a 409 reload shows someone else already handled the page on the current screen. */
  onScreenConflict: (
    outcome: Extract<PageConflictOutcome, { kind: "resolved" | "acknowledged" }>,
  ) => void;
  /** Runs when a non-conflict error or still-triggered 409 should alert on the current screen. */
  onScreenError: (error: unknown) => void;
  onFinallyScreen?: () => void;
}

function applySharedPageUpdate(
  page: OncallPageDto,
  scope: ActionScope<string>,
  params: Pick<
    PageActionParams,
    "dismissNotificationsForPage" | "patchDirectoryPage" | "refreshDirectory"
  >,
): void {
  if (!scope.isSameAccount()) return;
  if (page.status !== "triggered") {
    void params.dismissNotificationsForPage(page.id, () => scope.isSameAccount()).catch(() => {});
  }
  params.patchDirectoryPage(page, scope.generation);
  void params.refreshDirectory().catch(() => {});
}

/**
 * Executes a page mutation (acknowledge, resolve, escalate) and its 409
 * conflict reload with the core shared-vs-screen split:
 * - drops delayed confirmations if the screen left or switched account/page;
 * - runs shared effects (dismiss delivered page notifications, patch current
 *   directory snapshot, refresh directory) whenever the captured account
 *   generation still matches, even after sheet close;
 * - invalidates older in-flight reads and updates local UI only while mounted
 *   on the same page.
 */
export async function runPageAction(params: PageActionParams): Promise<boolean> {
  const { scope } = params;
  if (!scope.isCurrentScreen()) return false;
  params.onBeforeSend?.();
  try {
    const next = await params.send();
    if (!scope.isSameAccount()) return false;
    applySharedPageUpdate(next, scope, params);
    if (scope.isCurrentScreen()) {
      params.invalidateReads();
      params.onScreenSuccess(next);
    }
    return true;
  } catch (cause) {
    if (!scope.isSameAccount()) return false;
    if (cause instanceof ApiError && cause.status === 404) {
      params.evictDirectoryPage(scope.target, scope.generation);
      void params.refreshDirectory().catch(() => {});
      if (scope.isCurrentScreen()) {
        params.invalidateReads();
        params.onScreenMissing();
      }
      return false;
    }
    if (cause instanceof ApiError && cause.status === 409) {
      let latest: OncallPageDto | null = null;
      let missing = false;
      try {
        latest = await params.reloadLatest(scope.target);
      } catch (reloadCause) {
        if (reloadCause instanceof ApiError && reloadCause.status === 404) {
          missing = true;
        }
      }
      if (!scope.isSameAccount()) return false;
      if (missing) {
        params.evictDirectoryPage(scope.target, scope.generation);
        void params.refreshDirectory().catch(() => {});
        if (scope.isCurrentScreen()) {
          params.invalidateReads();
          params.onScreenMissing();
        }
        return false;
      }
      if (latest) {
        applySharedPageUpdate(latest, scope, params);
        if (scope.isCurrentScreen()) {
          params.invalidateReads();
          params.onScreenSync(latest);
        }
      }
      if (!scope.isCurrentScreen()) return false;
      const outcome = classifyPageActionConflict(latest, params.getViewerId());
      if (outcome.kind === "still_triggered") {
        params.onScreenError(cause);
      } else if (outcome.kind === "resolved" || outcome.kind === "acknowledged") {
        params.onScreenConflict(outcome);
      }
      return false;
    }
    if (scope.isCurrentScreen()) {
      params.onScreenError(cause);
    }
    return false;
  } finally {
    if (scope.isCurrentScreen()) {
      params.onFinallyScreen?.();
    }
  }
}
