import {
  type AppDto,
  HARK_PAGE_CATEGORY_ID,
  type OncallGroupDto,
  type OncallPageDto,
  type OncallShiftDto,
  oncallPageClaimedPushDataSchema,
  oncallPagePushDataSchema,
  type TeamDto,
  type TeamRole,
  type TeamSummaryDto,
} from "@hark/contracts";
import { ApiError } from "./api-error";
import { formatTimeUntil } from "./dates";

/**
 * Pure helpers for teams and on-call. Kept free of React Native imports so
 * they stay unit-testable.
 */

/** A bare 404 without a server code: the server predates teams / on-call. */
export function isUnsupportedRoute(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === undefined;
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
}

/**
 * Selects the open pages for On Call strictly from the active scope.
 * When `teamId` is set, never falls back to personal `personalPages` on error
 * or unsupported routes.
 */
export function resolveScopedOpenPages(params: {
  teamId: string | null;
  personalPages: OncallPageDto[] | null;
  personalState: ResourceLoadState;
  teamPages: OncallPageDto[] | null;
  teamPagesState: ResourceLoadState;
}): ScopedPagesView {
  if (params.teamId !== null) {
    if (params.teamPagesState === "ok" && params.teamPages !== null) {
      return {
        state: "ok",
        pages: params.teamPages.filter((page) => page.status !== "resolved"),
      };
    }
    return {
      state: params.teamPagesState === "ok" ? "loading" : params.teamPagesState,
      pages: [],
    };
  }
  if (params.personalState === "ok" && params.personalPages !== null) {
    return {
      state: "ok",
      pages: params.personalPages.filter((page) => page.status !== "resolved"),
    };
  }
  return {
    state: params.personalState === "ok" ? "loading" : params.personalState,
    pages: [],
  };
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
