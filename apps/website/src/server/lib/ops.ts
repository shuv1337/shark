import {
  NOTIFICATION_BODY_MAX_BYTES,
  NOTIFICATION_BODY_MAX_CHARS,
  NOTIFICATION_SUMMARY_MAX_CHARS,
  utf8ByteLength,
} from "@hark/contracts";
import { env } from "../env";
import { postCallback } from "./outbound";
import { errorClass } from "./teams";

/** Inbox project the operator's alerts are filed under. */
const OPS_PROJECT = "SHark ops";
/** At most one error alert per this window; later errors are counted into the next one. */
export const ERROR_ALERT_INTERVAL_MS = 10 * 60 * 1000;
const OPS_TIMEOUT_MS = 5000;
const TITLE_MAX_CHARS = 80;

export interface OpsMessage {
  title: string;
  body: string;
  summary?: string;
}

/**
 * Where alerts go. `url` is OPS_WEBHOOK_URL outside tests; tests set it and
 * stub `post` so nothing reaches the network.
 */
export const opsSink: {
  url: string | undefined;
  post: typeof postCallback;
} = {
  url: env.NODE_ENV === "test" ? undefined : env.OPS_WEBHOOK_URL,
  post: postCallback,
};

/**
 * Longest prefix of whole code points within `maxChars` UTF-16 units (the
 * webhook schema's `.max()`) and `maxBytes` of UTF-8, so a surrogate pair is
 * never split.
 */
export function clip(text: string, maxChars: number, maxBytes = Number.POSITIVE_INFINITY): string {
  let out = "";
  let bytes = 0;
  for (const character of text) {
    const size = utf8ByteLength(character);
    if (out.length + character.length > maxChars || bytes + size > maxBytes) break;
    out += character;
    bytes += size;
  }
  return out;
}

/**
 * Sends a notification to the operator through OPS_WEBHOOK_URL, a SHark
 * webhook on their own account. It goes through the pinned outbound helper,
 * so a non-public destination is refused, redirects are not followed, and the
 * attempt is bounded. Never throws: alerting must not break the request that
 * triggered it. Failures log only a coarse reason, never the URL.
 */
export async function notifyOps(message: OpsMessage): Promise<boolean> {
  const url = opsSink.url;
  if (!url) return false;
  try {
    const outcome = await opsSink.post(url, {
      headers: { "content-type": "application/json", "user-agent": "SHark-Ops/1" },
      body: JSON.stringify({
        title: clip(message.title, TITLE_MAX_CHARS),
        body: clip(message.body, NOTIFICATION_BODY_MAX_CHARS, NOTIFICATION_BODY_MAX_BYTES),
        ...(message.summary
          ? { summary: clip(message.summary, NOTIFICATION_SUMMARY_MAX_CHARS) }
          : {}),
        project: OPS_PROJECT,
      }),
      timeoutMs: OPS_TIMEOUT_MS,
    });
    if (!outcome.ok) console.error(`[ops] Alert webhook failed: ${outcome.error}`);
    return outcome.ok;
  } catch (error) {
    console.error("[ops] Alert webhook threw", errorClass(error));
    return false;
  }
}

let lastErrorAlertAt: number | null = null;
let unreportedErrors = 0;

/** Test hook: forget the throttle window. */
export function resetOpsThrottle(): void {
  lastErrorAlertAt = null;
  unreportedErrors = 0;
}

/**
 * Tells the operator about an unexpected server error: the first one at once,
 * then at most one alert per ten minutes that also counts the errors since
 * the last alert. `where` must already be safe to show (a redacted path or a
 * job name). Only a fixed error class is sent, because error messages can
 * carry credentials or query parameters; the details stay in the server log.
 */
export function reportServerError(where: string, error: unknown): void {
  try {
    if (!opsSink.url) return;
    const now = Date.now();
    if (lastErrorAlertAt !== null && now - lastErrorAlertAt < ERROR_ALERT_INTERVAL_MS) {
      unreportedErrors += 1;
      return;
    }
    const earlier = unreportedErrors;
    lastErrorAlertAt = now;
    unreportedErrors = 0;
    const kind = errorClass(error);
    const more = earlier > 0 ? `\n\nPlus ${earlier} more since the last alert.` : "";
    void notifyOps({
      title: "SHark server error",
      body: `${where}\n${kind}${more}\n\nDetails are in the SHark container log.`,
      summary: `${where}: ${kind}`,
    });
  } catch {
    // Alerting is best effort and must never throw into the caller.
  }
}
