import {
  type AppDto,
  HARK_PAGE_CATEGORY_ID,
  type OncallGroupDto,
  type OncallPageDto,
  type OncallShiftDto,
  oncallPageClaimedPushDataSchema,
  oncallPagePushDataSchema,
  type TeamDto,
  type TeamInviteDto,
  type TeamMemberDto,
  type TeamRole,
  type TeamSummaryDto,
} from "@hark/contracts";
import type { OncallMeDto } from "./api";
import { ApiError } from "./api-error";
import { formatTimeUntil } from "./dates";

/**
 * Pure helpers for teams and on-call. Kept free of React Native imports so
 * they stay unit-testable.
 */

/**
 * A structured resource 404 from a server that supports the route (either a
 * machine-readable `code` or a specific JSON `{ error: "..." }` message such
 * as `{ error: "Team not found" }`). A generic `{ error: "Not found" }`
 * without a code is SHark's unknown-`/api` route response, so it is treated
 * as an unsupported route instead.
 */
export function isResourceNotFound(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 404) return false;
  if (error.code !== undefined) return true;
  const message = typeof error.body?.error === "string" ? error.body.error.trim() : "";
  return message.length > 0 && !/^not found$/i.test(message);
}

/** A bare 404 without a server code or JSON error body: the server predates teams / on-call. */
export function isUnsupportedRoute(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && !isResourceNotFound(error);
}

export interface TeamSection {
  team: TeamSummaryDto;
  memberCount: number | null;
  apps: AppDto[];
}

/**
 * Splits apps into the viewer's own and one section per team. Teams keep the
 * server's order, appear even without apps (so a just-joined team is
 * visible), and teams known only from an app (a race with the team list) are
 * appended.
 */
export function groupAppsByTeam(
  apps: AppDto[],
  teams: Pick<TeamDto, "id" | "name" | "memberCount">[],
): { personal: AppDto[]; teams: TeamSection[] } {
  const personal: AppDto[] = [];
  const sections = new Map<string, TeamSection>();
  for (const team of teams) {
    sections.set(team.id, {
      team: { id: team.id, name: team.name },
      memberCount: team.memberCount,
      apps: [],
    });
  }
  for (const app of apps) {
    if (!app.team) {
      personal.push(app);
      continue;
    }
    let section = sections.get(app.team.id);
    if (!section) {
      section = { team: app.team, memberCount: null, apps: [] };
      sections.set(app.team.id, section);
    }
    section.apps.push(app);
  }
  return { personal, teams: [...sections.values()] };
}

export function memberCountLabel(count: number): string {
  return count === 1 ? "1 member" : `${count} members`;
}

export function seatsLabel(seats: TeamDto["seats"]): string {
  if (seats.available === null) return seats.used === 1 ? "1 seat" : `${seats.used} seats`;
  return `${seats.used} of ${seats.available} seat${seats.available === 1 ? "" : "s"}`;
}

export function roleLabel(role: TeamRole): string {
  return role === "owner" ? "Owner" : role === "admin" ? "Admin" : "Member";
}

/** The invite code to preview once auth has resolved to a signed-in session. */
export function teamInvitePreviewCode(
  code: string,
  sessionPending: boolean,
  hasSession: boolean,
): string | null {
  return code.length > 0 && !sessionPending && hasSession ? code : null;
}

export function canManageTeam(role: TeamRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

/** The shift covering `now`, if any. */
export function currentShift<T extends OncallShiftDto>(shifts: T[], now = Date.now()): T | null {
  return (
    shifts.find((shift) => Date.parse(shift.startsAt) <= now && now < Date.parse(shift.endsAt)) ??
    null
  );
}

/** Pages nobody has acknowledged yet. */
export function pagesNeedingResponse(pages: OncallPageDto[]): OncallPageDto[] {
  return pages.filter((page) => page.status === "triggered");
}

export function pagesNeedYouLabel(count: number): string {
  return count === 1 ? "1 page needs you" : `${count} pages need you`;
}

export function openPagesCountLabel(count: number): string {
  return count === 1 ? "1 open page" : `${count} open pages`;
}

/**
 * Accessibility label for an on-call group row on a Team screen, always
 * including the open-page count at every text size (whether shown in a trailing
 * capsule or stacked into the subtitle).
 */
export function oncallGroupAccessibilityLabel(
  name: string,
  onCallSummary: string,
  openPageCount: number,
): string {
  return [name, onCallSummary, openPageCount > 0 ? openPagesCountLabel(openPageCount) : null]
    .filter(Boolean)
    .join(", ");
}

export type ResourceLoadState = "loading" | "ok" | "unsupported" | "failed";

export interface ScopedPagesView {
  state: ResourceLoadState;
  pages: OncallPageDto[];
  /** True when showing previously loaded pages for the same scope after a transient refresh failure. */
  stale: boolean;
}

/**
 * Selects the open pages for On Call strictly from the active scope.
 * When `teamId` is set, never falls back to personal `personalPages` on error
 * or unsupported routes. On transient refresh failures (`"failed"`), preserves
 * previously loaded pages for the same scope (`stale: true`) so the screen can
 * keep showing them alongside a Retry affordance.
 */
export function resolveScopedOpenPages(params: {
  teamId: string | null;
  personalPages: OncallPageDto[] | null;
  personalState: ResourceLoadState;
  teamPages: OncallPageDto[] | null;
  teamPagesState: ResourceLoadState;
}): ScopedPagesView {
  const activePages = params.teamId !== null ? params.teamPages : params.personalPages;
  const activeState = params.teamId !== null ? params.teamPagesState : params.personalState;

  if (activeState === "ok" && activePages !== null) {
    return {
      state: "ok",
      pages: activePages.filter((page) => page.status !== "resolved"),
      stale: false,
    };
  }
  if (activeState === "failed" && activePages !== null) {
    return {
      state: "failed",
      pages: activePages.filter((page) => page.status !== "resolved"),
      stale: true,
    };
  }
  if (activeState === "loading" && activePages !== null) {
    return {
      state: "loading",
      pages: activePages.filter((page) => page.status !== "resolved"),
      stale: false,
    };
  }
  return {
    state: activeState === "ok" ? "loading" : activeState,
    pages: [],
    stale: false,
  };
}

const PAGE_STATUS_RANK: Record<OncallPageDto["status"], number> = {
  triggered: 0,
  acknowledged: 1,
  resolved: 2,
};

function pageTimestampMs(page: OncallPageDto): number {
  const updatedAt = (page as { updatedAt?: unknown }).updatedAt;
  const candidates = [
    typeof updatedAt === "string" ? updatedAt : null,
    page.resolvedAt,
    page.acknowledgedAt,
    page.createdAt,
  ];
  let best = Number.NEGATIVE_INFINITY;
  for (const value of candidates) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) && ms > best) best = ms;
  }
  return best;
}

/**
 * Monotonic merge for two snapshots of the same on-call page:
 * - Never regress status (`triggered < acknowledged < resolved`).
 * - For the same status, keep the higher `escalationStep`.
 * - For equal status and `escalationStep`, keep the newer timestamp
 *   (`updatedAt`, `resolvedAt`, `acknowledgedAt`, `createdAt`), then higher
 *   `repeatCount`.
 */
export function mergeMonotonicPage(
  current: OncallPageDto | null,
  incoming: OncallPageDto,
): OncallPageDto {
  if (!current || current.id !== incoming.id) return incoming;
  const currentRank = PAGE_STATUS_RANK[current.status];
  const incomingRank = PAGE_STATUS_RANK[incoming.status];
  if (incomingRank < currentRank) return current;
  if (incomingRank > currentRank) return incoming;

  if (incoming.escalationStep < current.escalationStep) return current;
  if (incoming.escalationStep > current.escalationStep) return incoming;

  const currentTs = pageTimestampMs(current);
  const incomingTs = pageTimestampMs(incoming);
  if (incomingTs < currentTs) return current;
  if (incomingTs > currentTs) return incoming;

  if (incoming.repeatCount < current.repeatCount) return current;
  return incoming;
}

/**
 * Merges a full `GET /api/pages/:id` snapshot into the Page sheet's current
 * state: never regresses `status` (`triggered < acknowledged < resolved`),
 * while accepting the server's authoritative fields (including a lower
 * `escalationStep`) when `status` is the same or newer.
 */
export function mergeLoadedPage(
  current: OncallPageDto | null,
  incoming: OncallPageDto,
): OncallPageDto {
  if (!current || current.id !== incoming.id) return incoming;
  if (PAGE_STATUS_RANK[incoming.status] < PAGE_STATUS_RANK[current.status]) return current;
  return incoming;
}

/** Removes a revoked invite from the current invite list (idempotent on reapply). */
export function applyRevokedInvite(invites: TeamInviteDto[], inviteId: string): TeamInviteDto[] {
  return invites.filter((entry) => entry.id !== inviteId);
}

/** Applies a confirmed member role edit to the current member list. */
export function applyMemberRoleChange(
  members: TeamMemberDto[],
  userId: string,
  role: TeamRole,
): TeamMemberDto[] {
  return members.map((entry) => (entry.userId === userId ? { ...entry, role } : entry));
}

export type OncallEndpointOutcome<T> =
  | { state: "ok"; value: T }
  | { state: "unsupported" }
  | { state: "missing" }
  | { state: "failed"; network: boolean };

/** Classifies a single on-call/team API error into unsupported route, resource 404, or transient failure. */
export function classifyOncallEndpointError(
  error: unknown,
  isNetwork: (cause: unknown) => boolean,
): Exclude<OncallEndpointOutcome<never>, { state: "ok" }> {
  if (isResourceNotFound(error)) return { state: "missing" };
  if (isUnsupportedRoute(error)) return { state: "unsupported" };
  return { state: "failed", network: isNetwork(error) };
}

export interface OncallLoadSnapshot {
  me: OncallMeDto | null;
  personalState: ResourceLoadState;
  personalNetworkError: boolean;
  teamName: string | null;
  groups: OncallGroupDto[] | null;
  groupsState: ResourceLoadState;
  groupsNetworkError: boolean;
  teamPages: OncallPageDto[] | null;
  teamPagesState: ResourceLoadState;
  teamPagesNetworkError: boolean;
  teamMissing: boolean;
}

/**
 * Pure state reducer for `oncall.tsx` loads:
 * - Updates personal (`getMyOncall`) and team (`getTeam`/`listOncallGroups`/`listTeamPages`)
 *   sections independently so a failure in one never changes the other's state.
 * - Distinguishes route 404 (`unsupported`) from resource 404 (`missing` -> `teamMissing`).
 * - Preserves previously loaded `me`, `groups`, and `teamPages` for the same scope on
 *   transient failures.
 */
export function reduceOncallLoad(
  prev: OncallLoadSnapshot,
  params: {
    teamId: string | null;
    meOutcome: OncallEndpointOutcome<OncallMeDto>;
    teamOutcome: OncallEndpointOutcome<{ name: string }> | null;
    groupsOutcome: OncallEndpointOutcome<OncallGroupDto[]> | null;
    teamPagesOutcome: OncallEndpointOutcome<OncallPageDto[]> | null;
  },
): OncallLoadSnapshot {
  const next: OncallLoadSnapshot = { ...prev };

  // 1. Personal section — completely independent of team endpoints.
  if (params.meOutcome.state === "ok") {
    next.me = params.meOutcome.value;
    next.personalState = "ok";
    next.personalNetworkError = false;
  } else if (params.meOutcome.state === "unsupported") {
    next.me = null;
    next.personalState = "unsupported";
    next.personalNetworkError = false;
  } else {
    // Keep previously loaded `me` on transient failure.
    next.personalState = "failed";
    next.personalNetworkError = params.meOutcome.state === "failed" && params.meOutcome.network;
  }

  // 2. Team section — completely independent of personal `getMyOncall`.
  if (!params.teamId) {
    next.teamName = null;
    next.groups = null;
    next.groupsState = "ok";
    next.groupsNetworkError = false;
    next.teamPages = null;
    next.teamPagesState = "ok";
    next.teamPagesNetworkError = false;
    next.teamMissing = false;
    return next;
  }

  const teamResourceMissing =
    params.teamOutcome?.state === "missing" ||
    params.groupsOutcome?.state === "missing" ||
    params.teamPagesOutcome?.state === "missing";

  if (teamResourceMissing) {
    next.teamName = null;
    next.groups = null;
    next.groupsState = "ok";
    next.groupsNetworkError = false;
    next.teamPages = null;
    next.teamPagesState = "ok";
    next.teamPagesNetworkError = false;
    next.teamMissing = true;
    return next;
  }

  next.teamMissing = false;
  if (params.teamOutcome?.state === "ok") {
    next.teamName = params.teamOutcome.value.name;
  }

  if (params.groupsOutcome?.state === "ok") {
    next.groups = params.groupsOutcome.value;
    next.groupsState = "ok";
    next.groupsNetworkError = false;
  } else if (params.groupsOutcome?.state === "unsupported") {
    next.groups = null;
    next.groupsState = "unsupported";
    next.groupsNetworkError = false;
  } else if (params.groupsOutcome?.state === "failed") {
    // Keep previously loaded `groups` for the same team on transient failure.
    next.groupsState = "failed";
    next.groupsNetworkError = params.groupsOutcome.network;
  }

  if (params.teamPagesOutcome?.state === "ok") {
    next.teamPages = params.teamPagesOutcome.value;
    next.teamPagesState = "ok";
    next.teamPagesNetworkError = false;
  } else if (params.teamPagesOutcome?.state === "unsupported") {
    next.teamPages = null;
    next.teamPagesState = "unsupported";
    next.teamPagesNetworkError = false;
  } else if (params.teamPagesOutcome?.state === "failed") {
    // Keep previously loaded `teamPages` for the same team on transient failure.
    next.teamPagesState = "failed";
    next.teamPagesNetworkError = params.teamPagesOutcome.network;
  }

  return next;
}

export function pageStatusLabel(page: Pick<OncallPageDto, "status">): string {
  return page.status === "triggered"
    ? "Open"
    : page.status === "acknowledged"
      ? "Acknowledged"
      : "Resolved";
}

export function escalationLabel(
  page: Pick<
    OncallPageDto,
    "status" | "escalationStep" | "nextEscalationAt" | "acknowledgedBy" | "resolvedBy"
  >,
  now = Date.now(),
): string {
  if (page.status === "resolved") {
    return page.resolvedBy ? `Resolved by ${page.resolvedBy.name}` : "Resolved";
  }
  if (page.status === "acknowledged") {
    return page.acknowledgedBy ? `Acknowledged by ${page.acknowledgedBy.name}` : "Acknowledged";
  }
  const step = page.escalationStep > 0 ? `Escalated ${page.escalationStep}×` : "Not escalated";
  if (!page.nextEscalationAt) return `${step} · no further steps`;
  return `${step} · next ${formatTimeUntil(page.nextEscalationAt, now)}`;
}

/** Keeps a phrase on one line ("Priya Shah"), so wrapped text breaks between phrases. */
export function unbroken(text: string): string {
  return text.replace(/ /g, "\u00A0");
}

/** Readable escalation policy: "On call → 5 min → Next in rotation → 10 min → Everyone in the group". */
export function escalationPolicySummary(group: Pick<OncallGroupDto, "escalation">): string {
  const parts = ["On call"];
  for (const step of group.escalation) {
    parts.push(
      `${step.afterMinutes} min`,
      step.target === "next" ? "Next in rotation" : "Everyone in the group",
    );
  }
  return parts.join(" → ");
}

export type PageConflictOutcome =
  | { kind: "still_triggered" }
  | { kind: "handled_by_self" }
  | { kind: "resolved"; who: string | null }
  | { kind: "acknowledged"; who: string | null };

/**
 * Classifies a 409 conflict after reloading the latest page state.
 * Keeps `still_triggered` distinct so manual escalation 409s (e.g. everyone
 * already paged, or delivery still in flight) surface the server's message
 * rather than falsely reporting "Already Acknowledged".
 */
export function classifyPageActionConflict(
  latest: Pick<OncallPageDto, "status" | "acknowledgedBy" | "resolvedBy"> | null,
  viewerId: string | undefined,
): PageConflictOutcome {
  if (!latest || latest.status === "triggered") {
    return { kind: "still_triggered" };
  }
  const responder = latest.status === "resolved" ? latest.resolvedBy : latest.acknowledgedBy;
  if (responder && viewerId && responder.userId === viewerId) {
    return { kind: "handled_by_self" };
  }
  if (latest.status === "resolved") {
    return { kind: "resolved", who: latest.resolvedBy?.name ?? null };
  }
  return { kind: "acknowledged", who: latest.acknowledgedBy?.name ?? null };
}

/** Pulls the join code out of `shark://join/<code>` or `https://…/join/<code>`. */
export function joinCodeFromUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // `shark://join/abc` parses with host "join"; web links carry it in the path.
  const segments =
    url.protocol === "shark:" || url.protocol === "hark:"
      ? [url.host, ...url.pathname.split("/")].filter(Boolean)
      : url.protocol === "https:"
        ? url.pathname.split("/").filter(Boolean)
        : [];
  if (segments.length !== 2 || segments[0] !== "join") return null;
  const code = segments[1] ?? "";
  return /^[A-Za-z0-9_-]{4,128}$/.test(code) ? code : null;
}

/**
 * Recognizes `shark://oncall` (optionally `?team=<id>`) from on-call notices. Returns the team id,
 * `""` for a link without one, or null when the URL is not an on-call link.
 */
export function oncallTeamFromUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "shark:" && url.protocol !== "hark:") return null;
  const segments = [url.host, ...url.pathname.split("/")].filter(Boolean);
  if (segments.length !== 1 || segments[0] !== "oncall") return null;
  const team = url.searchParams.get("team") ?? "";
  return team === "" || /^[A-Za-z0-9_-]{1,128}$/.test(team) ? team : null;
}

export interface PagePush {
  pageId: string;
  responseToken?: string;
}

/** Recognizes an on-call page push (category HARK_PAGE_V1). */
export function pagePushData(data: unknown): PagePush | null {
  if (typeof data !== "object" || data === null) return null;
  if ((data as { categoryId?: unknown }).categoryId !== HARK_PAGE_CATEGORY_ID) return null;
  const parsed = oncallPagePushDataSchema.safeParse(data);
  if (!parsed.success) return null;
  return {
    pageId: parsed.data.pageId,
    ...(parsed.data.responseToken ? { responseToken: parsed.data.responseToken } : {}),
  };
}

/** Recognizes the silent `page.claimed` command. */
export function claimedPageId(candidate: unknown): string | null {
  const parsed = oncallPageClaimedPushDataSchema.safeParse(candidate);
  return parsed.success ? parsed.data.pageId : null;
}

/** SecureStore key holding an invite code opened while signed out. */
export const PENDING_JOIN_CODE_KEY = "hark.team.pendingJoinCode";

type PageClaimedListener = (pageId: string) => void;
const pageClaimedListeners = new Set<PageClaimedListener>();

/** Lets open screens refresh when another responder claims a page. */
export function onPageClaimed(listener: PageClaimedListener): () => void {
  pageClaimedListeners.add(listener);
  return () => pageClaimedListeners.delete(listener);
}

export function emitPageClaimed(pageId: string): void {
  for (const listener of pageClaimedListeners) {
    try {
      listener(pageId);
    } catch {
      // A failing screen must not block the others.
    }
  }
}

/** First letter for an avatar fallback. */
export function initialOf(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "?";
}
