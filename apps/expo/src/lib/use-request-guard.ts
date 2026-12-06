import { useEffect, useRef } from "react";
import { getDirectoryGeneration } from "./app-directory";
import { createRequestGuard, type RequestGuard } from "./request-guard";

/**
 * Thin React hook around `createRequestGuard` scoped to the active directory
 * generation and the screen's current route target.
 */
export function useRequestGuard<T>(target: T, onTargetChange?: () => void): RequestGuard<T> {
  const guardRef = useRef<RequestGuard<T> | null>(null);
  if (!guardRef.current) {
    guardRef.current = createRequestGuard(getDirectoryGeneration, target);
  }
  const guard = guardRef.current;

  useEffect(() => {
    guard.setMounted(true);
    return () => {
      guard.setMounted(false);
    };
  }, [guard]);

  const onTargetChangeRef = useRef(onTargetChange);
  onTargetChangeRef.current = onTargetChange;

  useEffect(() => {
    if (guard.setTarget(target)) {
      onTargetChangeRef.current?.();
    }
  }, [guard, target]);

  return guard;
}
