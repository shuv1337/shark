import {
  dropLeftoverPreviews,
  followLink,
  linkWhileRunning,
  normalizeSystemPath,
} from "../src/lib/navigation";

/**
 * Expo Router calls this for every incoming URL before handling it and awaits
 * the result (null: handled here, or dropped). Both `shark://` and legacy
 * `hark://` URLs are accepted, and legacy `/projects` rewrites to `/inbox`.
 */
export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string | null | Promise<string | null> {
  const normalized = normalizeSystemPath(path);
  if (initial) return normalized;
  dropLeftoverPreviews();
  return followLink(linkWhileRunning(normalized));
}
