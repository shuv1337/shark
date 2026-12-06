/**
 * Short, human-readable destination: the host for http(s), otherwise the
 * scheme plus host (e.g. `shortcuts://run-shortcut`). Null when unparseable.
 */
export function linkDestinationLabel(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.host;
    return url.host ? `${url.protocol}//${url.host}` : url.protocol;
  } catch {
    return null;
  }
}

/** "Open Link" plus where it goes, e.g. `Open Link · ci.example.com`. */
export function openLinkLabel(url: string): string {
  const destination = linkDestinationLabel(url);
  return destination ? `Open Link · ${destination}` : "Open Link";
}

/** Host plus path of the page an app notification opens, e.g. `app.example.com/builds/185`. */
export function appDestinationLabel(origin: string, url: string | null): string {
  try {
    const target = new URL(url && new URL(url).origin === origin ? url : origin);
    const path = target.pathname === "/" ? "" : target.pathname;
    return `${target.host}${path}`;
  } catch {
    return origin;
  }
}

/** Omits project name when it duplicates the source name (case-insensitively). */
export function distinctProjectName(
  projectName: string | null | undefined,
  sourceName: string,
): string | null {
  if (!projectName) return null;
  return projectName.toLowerCase() === sourceName.toLowerCase() ? null : projectName;
}

export function notificationStatusLabel(status: string): string {
  switch (status) {
    case "accepted":
      return "Delivered";
    case "partial":
      return "Partially Delivered";
    case "no_devices":
      return "No Devices";
    case "failed":
      return "Failed";
    case "withdrawn":
    case "withdraw_partial":
      return "Withdrawn";
    default:
      return status;
  }
}

export function timelineEventLabel(kind: string): string {
  return kind.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function deliverySummaryLabel(accepted: number, failed: number): string {
  return failed > 0 ? `Accepted ${accepted} · Failed ${failed}` : `Accepted ${accepted}`;
}
