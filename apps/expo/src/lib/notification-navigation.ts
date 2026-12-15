export function notificationNeighbors(snapshot: string | undefined, id: string) {
  if (!snapshot) return null;
  let ids: unknown;
  try {
    ids = JSON.parse(snapshot);
  } catch {
    return null;
  }
  if (!Array.isArray(ids) || !ids.every((item) => typeof item === "string")) return null;
  const orderedIds = [...new Set<string>(ids)];
  const index = orderedIds.indexOf(id);
  if (index < 0 || orderedIds.length < 2) return null;
  return { previous: orderedIds[index - 1], next: orderedIds[index + 1] };
}

export function notificationSwipe(startX: number, width: number, dx: number, dy: number) {
  // Keep the start of a swipe away from iOS's interactive back gesture.
  if (startX < 32 || startX > width - 32) return null;
  if (Math.abs(dx) < 64 || Math.abs(dx) < 2 * Math.abs(dy)) return null;
  return dx < 0 ? "next" : "previous";
}
