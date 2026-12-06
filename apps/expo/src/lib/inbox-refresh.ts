/**
 * Pure coordination logic for the inbox screen's refresh triggers, kept
 * React-free so the focus and response-ordering rules are unit-testable.
 *
 * The screen refreshes from several sources — the initial load, a 15-second
 * timer, app-state changes, incoming pushes, pull-to-refresh, and regained
 * navigation focus. These helpers keep those sources from duplicating work
 * or letting a slow stale response overwrite fresher state.
 */

/**
 * Decides which navigation focus events refresh the inbox. The initial-load
 * effect owns the first focus after mount (refreshing there too would issue
 * duplicate requests), so a focus only refreshes once the screen has blurred
 * — returning from the project or notification screens, where read state
 * changes — and only while the session and device are ready.
 */
export interface FocusRefreshPolicy {
  /** Called when the screen gains focus; returns whether to refresh now. */
  onFocus(ready: boolean): boolean;
  /** Called when the screen loses focus. */
  onBlur(): void;
}

export function createFocusRefreshPolicy(): FocusRefreshPolicy {
  let blurred = false;
  return {
    onFocus(ready: boolean): boolean {
      if (!blurred) return false;
      blurred = false;
      // Not ready (session or device still loading): skip, and let the
      // initial-load effect fetch once its gates open.
      return ready;
    },
    onBlur(): void {
      blurred = true;
    },
  };
}

/**
 * Orders overlapping refreshes: every attempt takes a token, and only the
 * newest attempt may apply its response. A slow older response — a timer
 * tick racing a focus refresh, or an old filter's page arriving after the
 * filter changed — is dropped instead of overwriting fresher state.
 */
export interface RefreshSequence {
  /** Starts a refresh attempt and returns its token. */
  begin(): number;
  /** Whether the given attempt is still the newest one started. */
  isCurrent(token: number): boolean;
}

export function createRefreshSequence(): RefreshSequence {
  let latest = 0;
  return {
    begin(): number {
      latest += 1;
      return latest;
    },
    isCurrent(token: number): boolean {
      // `begin` issues tokens from 1, so nothing is current before the
      // first refresh starts.
      return latest > 0 && token === latest;
    },
  };
}

export type RefreshAttemptStatus = "apply" | "superseded" | "reload";

/**
 * Decides what an in-flight refresh should do when it settles:
 * - `"superseded"`: a newer refresh already started; drop quietly.
 * - `"reload"`: this is still the latest refresh, but the cache generation
 *   bumped mid-flight; reload under the new generation instead of stranding
 *   the screen on a loading spinner.
 * - `"apply"`: token and generation both match; apply the result.
 */
export function refreshAttemptStatus(
  sequence: RefreshSequence,
  token: number,
  capturedGeneration: number,
  currentGeneration: number,
): RefreshAttemptStatus {
  if (!sequence.isCurrent(token)) return "superseded";
  if (capturedGeneration !== currentGeneration) return "reload";
  return "apply";
}

/**
 * Runs a refresh with sequence + generation checks, automatically retrying
 * when a generation-only mismatch occurs (e.g. a cache reset mid-load) while
 * still dropping superseded loads and unmounted/inactive runs.
 */
export async function runGenerationAwareRefresh<T>(options: {
  sequence: RefreshSequence;
  getGeneration: () => number;
  fetch: (generation: number) => Promise<T>;
  apply: (
    value: T,
    generation: number,
    checkStatus: () => RefreshAttemptStatus,
  ) => Promise<boolean> | boolean;
  isActive?: () => boolean;
  maxReloads?: number;
}): Promise<"applied" | "superseded" | "inactive"> {
  const maxAttempts = 1 + (options.maxReloads ?? 2);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.isActive && !options.isActive()) return "inactive";
    const token = options.sequence.begin();
    const generation = options.getGeneration();
    const checkStatus = () =>
      refreshAttemptStatus(options.sequence, token, generation, options.getGeneration());
    let value: T;
    try {
      value = await options.fetch(generation);
    } catch (error) {
      const status = checkStatus();
      if (status === "superseded") return "superseded";
      if (status === "reload" && (!options.isActive || options.isActive())) continue;
      throw error;
    }
    const status = checkStatus();
    if (status === "superseded") return "superseded";
    if (status === "reload") continue;
    const applied = await options.apply(value, generation, checkStatus);
    if (applied) return "applied";
    const postStatus = checkStatus();
    if (postStatus === "reload") continue;
    return "superseded";
  }
  return "superseded";
}
