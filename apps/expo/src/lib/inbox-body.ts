import { tapDestinationUrlSchema } from "@hark/contracts";
import { Alert, Linking } from "react-native";
import { goTo } from "./navigation";
import { linkDestinationLabel } from "./notification-format";
import { parseSshuvDestination } from "./sshuv-destination";
import { joinCodeFromUrl, oncallTeamFromUrl } from "./teams";

/**
 * Plaintext body rendering for notification detail. The body is split into
 * text and link segments; nothing is ever interpreted as HTML and links are
 * revalidated at tap time, so stored content can never smuggle an executable
 * or local-content scheme past ingestion-time validation.
 */

export interface BodySegment {
  text: string;
  /** Present when the segment is a tappable link. */
  url?: string;
}

// Conservative URL matcher: an explicit scheme followed by `://`. Trailing
// punctuation that commonly ends a sentence is not treated as part of the URL.
const URL_PATTERN = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>]+$/;

/**
 * Splits a plaintext body into text and validated link segments.
 * Emits allowlisted internal `shark://` / `hark://` join and on-call links
 * alongside external HTTP(S) links; arbitrary self-links and non-HTTP schemes
 * remain plain text.
 */
export function linkifyBody(body: string): BodySegment[] {
  const segments: BodySegment[] = [];
  let lastIndex = 0;
  for (const match of body.matchAll(URL_PATTERN)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const trimmed = raw.replace(TRAILING_PUNCTUATION, "");
    const isAllowedInternal = internalDestinationForUrl(trimmed) !== null;
    const isAllowedExternal =
      tapDestinationUrlSchema.safeParse(trimmed).success && !isSelfUrl(trimmed);
    if (!isAllowedInternal && !isAllowedExternal) continue;
    if (index > lastIndex) segments.push({ text: body.slice(lastIndex, index) });
    segments.push({ text: trimmed, url: trimmed });
    lastIndex = index + trimmed.length;
  }
  if (lastIndex < body.length) segments.push({ text: body.slice(lastIndex) });
  return segments.length > 0 ? segments : [{ text: body }];
}

export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Schemes that re-enter SHark itself (or the Expo dev launcher). A tap URL or
 * web page must never drive the app's own routes or point a dev build at a
 * remote bundle, so these are dropped outright.
 */
const SELF_SCHEMES = new Set([
  "shark:",
  "hark:",
  "dev.shuv.shark:",
  "exp+shark:",
  "exp+hark:",
  "exp:",
  "exps:",
]);
const DEV_LAUNCHER_HOST = "expo-development-client";

/** True for URLs that point back into SHark or at the Expo dev launcher. */
export function isSelfUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      SELF_SCHEMES.has(url.protocol.toLowerCase()) ||
      url.hostname.toLowerCase() === DEV_LAUNCHER_HOST
    );
  } catch {
    return false;
  }
}

export { linkDestinationLabel } from "./notification-format";

export type InternalLinkDestination =
  | { pathname: "/join/[code]"; params: { code: string } }
  | { pathname: "/oncall"; params: { team?: string } };

/**
 * Recognizes allowlisted internal SHark/Hark destinations (`shark://` or
 * `hark://` team invite join links and on-call override links) via the shared
 * `joinCodeFromUrl` / `oncallTeamFromUrl` parsers. Arbitrary self-links and
 * HTTP(S) URLs return `null`.
 */
export function internalDestinationForUrl(value: string): InternalLinkDestination | null {
  let protocol: string;
  try {
    protocol = new URL(value).protocol.toLowerCase();
  } catch {
    return null;
  }
  if (protocol !== "shark:" && protocol !== "hark:") return null;
  const joinCode = joinCodeFromUrl(value);
  if (joinCode) return { pathname: "/join/[code]", params: { code: joinCode } };
  const oncallTeam = oncallTeamFromUrl(value);
  if (oncallTeam !== null) {
    return { pathname: "/oncall", params: oncallTeam ? { team: oncallTeam } : {} };
  }
  return null;
}

export interface OpenBodyLinkRuntime {
  openUrl: (url: string) => Promise<unknown>;
  /** Asks before leaving SHark; `label` is the destination host or scheme. */
  confirm?: (url: string, label: string) => Promise<boolean>;
  /** Dispatches allowlisted internal `shark://` / `hark://` join and on-call links into the router. */
  openInternal?: (destination: InternalLinkDestination) => void;
}

async function confirmWithAlert(url: string, label: string): Promise<boolean> {
  const web = isHttpUrl(url);
  return new Promise((resolve) => {
    Alert.alert(web ? "Open Link?" : "Open in Another App?", web ? label : url, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
      { text: "Open", onPress: () => resolve(true) },
    ]);
  });
}

const defaultRuntime: OpenBodyLinkRuntime = {
  openUrl: (url) => Linking.openURL(url),
  confirm: confirmWithAlert,
  openInternal: (destination) => goTo(destination),
};

export interface OpenExternalLinkOptions {
  /**
   * Prompt before opening http(s) links (defaults to `true` for notification-
   * supplied links; validated SSHuv handoff destinations stay exempt).
   */
  confirmHttp?: boolean;
  /** Override operator-configured SSHuv prefix (defaults to EXPO_PUBLIC_SSHUV_LINK_PREFIX). */
  sshuvLinkPrefix?: string;
}

/**
 * The one policy for every link that leaves SHark (body links, the "Open Link"
 * button, and web-app navigations). The URL is revalidated at tap time;
 * dangerous schemes stay blocked, links back into SHark are dropped, configured
 * SSHuv handoff destinations are exempt from confirmation, and every other
 * external link confirms with "Open Link?" unless `confirmHttp: false` is
 * explicitly passed for a static in-app link.
 */
export async function openExternalLink(
  url: string,
  runtime: OpenBodyLinkRuntime = defaultRuntime,
  options: OpenExternalLinkOptions = {},
): Promise<boolean> {
  const validated = tapDestinationUrlSchema.safeParse(url);
  if (!validated.success) return false;
  const label = linkDestinationLabel(validated.data);
  if (!label) return false;
  if (isSelfUrl(validated.data)) {
    console.warn(`SHark ignored a link back into the app (${label})`);
    return false;
  }
  const sshuvPrefix =
    options.sshuvLinkPrefix !== undefined
      ? options.sshuvLinkPrefix
      : process.env.EXPO_PUBLIC_SSHUV_LINK_PREFIX;
  const isSshuv = Boolean(parseSshuvDestination(validated.data, sshuvPrefix));
  const shouldConfirmHttp = options.confirmHttp ?? true;
  if (!isSshuv && (shouldConfirmHttp || !isHttpUrl(validated.data))) {
    const confirm = runtime.confirm ?? confirmWithAlert;
    const approved = await confirm(validated.data, label);
    if (!approved) return false;
  }
  await runtime.openUrl(validated.data).catch(() => {});
  return true;
}

/**
 * Opens a link found inside body text:
 * - Recognized internal `shark://` / `hark://` join and on-call links dispatch
 *   in-app through `openTopLevelDestination`.
 * - Arbitrary self-links stay blocked.
 * - External links follow `openExternalLink` (SSHuv exempt, HTTP(S) prompts
 *   with "Open Link?").
 */
export function openBodyLink(
  url: string,
  runtime: OpenBodyLinkRuntime = defaultRuntime,
  options?: OpenExternalLinkOptions,
): Promise<boolean> {
  return openTopLevelDestination(url, runtime, options);
}

/**
 * Opens the notification's own top-level destination ("Open Link" button):
 * - Recognized internal `shark://` / `hark://` team join and on-call links
 *   dispatch through `joinCodeFromUrl` / `oncallTeamFromUrl` into the in-app
 *   router without leaving SHark.
 * - Arbitrary self-links stay blocked.
 * - External links follow `openExternalLink` (SSHuv exempt, HTTP(S) prompts
 *   with "Open Link?").
 */
export async function openTopLevelDestination(
  url: string,
  runtime: OpenBodyLinkRuntime = defaultRuntime,
  options?: OpenExternalLinkOptions,
): Promise<boolean> {
  const internal = internalDestinationForUrl(url);
  if (internal) {
    (runtime.openInternal ?? goTo)(internal);
    return true;
  }
  return openExternalLink(url, runtime, options);
}

/**
 * Maps a push `eventId` to the composite detail-route ID. Agent notification
 * IDs are prefixed `anot`; everything else originated as a webhook event.
 */
export function compositeIdForPushEvent(eventId: string): string {
  return eventId.startsWith("anot") ? `notification:${eventId}` : `event:${eventId}`;
}
