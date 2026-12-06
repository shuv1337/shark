import type { AppDto, OncallGroupDto, OncallPageDto } from "@hark/contracts";
import { describe, expect, it } from "vitest";
import { ApiError, apiErrorFromBody } from "./api-error";
import { formatUpcoming } from "./dates";
import {
  classifyOncallEndpointError,
  classifyPageActionConflict,
  currentShift,
  escalationLabel,
  escalationPolicySummary,
  groupAppsByTeam,
  isResourceNotFound,
  isUnsupportedRoute,
  joinCodeFromUrl,
  mergeLoadedPage,
  mergeMonotonicPage,
  type OncallLoadSnapshot,
  oncallGroupAccessibilityLabel,
  oncallTeamFromUrl,
  openPagesCountLabel,
  pagePushData,
  pagesNeedingResponse,
  pagesNeedYouLabel,
  reduceOncallLoad,
  resolveScopedOpenPages,
  seatsLabel,
  teamInvitePreviewCode,
  unbroken,
} from "./teams";

function app(id: string, team?: { id: string; name: string }): AppDto {
  return {
    id,
    name: id,
    origin: "https://example.com",
    iconUrl: null,
    url: "https://example.com/",
    projectId: null,
    projectName: null,
    shareName: false,
    shareEmail: false,
    consentedAt: null,
    lastOpenedAt: null,
    createdBy: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...(team ? { team } : {}),
  };
}

describe("groupAppsByTeam", () => {
  it("keeps personal apps first, team order from the server, and empty teams", () => {
    const acme = { id: "team_acme", name: "Acme", memberCount: 4 };
    const beta = { id: "team_beta", name: "Beta", memberCount: 1 };
    const result = groupAppsByTeam(
      [app("a"), app("b", acme), app("c"), app("d", { id: "team_new", name: "New" })],
      [acme, beta],
    );
    expect(result.personal.map((item) => item.id)).toEqual(["a", "c"]);
    expect(
      result.teams.map((section) => [section.team.id, section.memberCount, section.apps.length]),
    ).toEqual([
      ["team_acme", 4, 1],
      ["team_beta", 1, 0],
      ["team_new", null, 1],
    ]);
  });
});

describe("seats", () => {
  it("labels team seats", () => {
    expect(seatsLabel({ used: 3, available: 5, billable: 2 })).toBe("3 of 5 seats");
    expect(seatsLabel({ used: 1, available: 1, billable: 0 })).toBe("1 of 1 seat");
    expect(seatsLabel({ used: 7, available: null, billable: 6 })).toBe("7 seats");
    expect(seatsLabel({ used: 1, available: null, billable: 0 })).toBe("1 seat");
  });
});

describe("api error classification", () => {
  it("distinguishes bare and generic 404 {error:'Not found'} (unsupported) from specific resource 404s like {error:'Team not found'}", () => {
    expect(isUnsupportedRoute(new ApiError("x", 404))).toBe(true);
    expect(isResourceNotFound(new ApiError("x", 404))).toBe(false);

    const bareRoute404 = apiErrorFromBody(404, null);
    expect(isUnsupportedRoute(bareRoute404)).toBe(true);
    expect(isResourceNotFound(bareRoute404)).toBe(false);

    // SHark's unknown /api route response: 404 { error: "Not found" } without a code.
    const genericApi404 = apiErrorFromBody(404, { error: "Not found" });
    expect(isUnsupportedRoute(genericApi404)).toBe(true);
    expect(isResourceNotFound(genericApi404)).toBe(false);

    const teamNotFound = apiErrorFromBody(404, { error: "Team not found" });
    expect(isUnsupportedRoute(teamNotFound)).toBe(false);
    expect(isResourceNotFound(teamNotFound)).toBe(true);

    const pageNotFound = apiErrorFromBody(404, { error: "Page not found" });
    expect(isUnsupportedRoute(pageNotFound)).toBe(false);
    expect(isResourceNotFound(pageNotFound)).toBe(true);

    const groupNotFound = apiErrorFromBody(404, { error: "On-call group not found" });
    expect(isUnsupportedRoute(groupNotFound)).toBe(false);
    expect(isResourceNotFound(groupNotFound)).toBe(true);

    const codedNotFound = new ApiError("x", 404, "not_found");
    expect(isUnsupportedRoute(codedNotFound)).toBe(false);
    expect(isResourceNotFound(codedNotFound)).toBe(true);

    expect(isUnsupportedRoute(new ApiError("x", 500))).toBe(false);
    expect(isResourceNotFound(new ApiError("x", 500))).toBe(false);
  });
});

describe("on-call formatting", () => {
  // Thursday, Oct 8 2026, 13:00 local time.
  const now = new Date(2026, 9, 8, 13, 0).getTime();

  it("formats handoffs relative to today", () => {
    expect(formatUpcoming(new Date(2026, 9, 8, 17, 30).toISOString(), now, "en-US")).toBe(
      "5:30 PM",
    );
    expect(formatUpcoming(new Date(2026, 9, 12, 9, 0).toISOString(), now, "en-US")).toBe(
      "Mon at 9:00 AM",
    );
    expect(formatUpcoming(new Date(2026, 9, 20, 9, 0).toISOString(), now, "en-US")).toBe(
      "Oct 20 at 9:00 AM",
    );
  });

  it("finds the current shift", () => {
    const person = { userId: "u", name: "Ryan", image: null };
    const shifts = [
      {
        person,
        override: false,
        groupName: "Platform",
        startsAt: new Date(2026, 9, 5, 9).toISOString(),
        endsAt: new Date(2026, 9, 12, 9).toISOString(),
      },
      {
        person,
        override: false,
        groupName: "Web",
        startsAt: new Date(2026, 9, 19, 9).toISOString(),
        endsAt: new Date(2026, 9, 26, 9).toISOString(),
      },
    ];
    const shift = currentShift(shifts, now);
    expect(shift?.groupName).toBe("Platform");
    expect(currentShift(shifts, new Date(2026, 9, 14).getTime())).toBeNull();
  });

  it("counts pages that still need a responder", () => {
    const pages = [
      { status: "triggered" },
      { status: "acknowledged" },
      { status: "triggered" },
      { status: "resolved" },
    ] as OncallPageDto[];
    expect(pagesNeedingResponse(pages)).toHaveLength(2);
    expect(pagesNeedYouLabel(1)).toBe("1 page needs you");
    expect(pagesNeedYouLabel(2)).toBe("2 pages need you");
  });

  it("describes escalation state and policies", () => {
    const base = {
      status: "triggered" as const,
      escalationStep: 0,
      nextEscalationAt: new Date(now + 4 * 60_000).toISOString(),
      acknowledgedBy: null,
      resolvedBy: null,
    };
    expect(escalationLabel(base, now)).toBe("Not escalated · next in 4 min");
    expect(escalationLabel({ ...base, escalationStep: 2, nextEscalationAt: null }, now)).toBe(
      "Escalated 2× · no further steps",
    );
    expect(
      escalationLabel(
        {
          ...base,
          status: "acknowledged",
          acknowledgedBy: { userId: "m", name: "Maya", image: null },
        },
        now,
      ),
    ).toBe("Acknowledged by Maya");

    expect(
      escalationPolicySummary({
        escalation: [
          { afterMinutes: 5, target: "next" },
          { afterMinutes: 10, target: "group" },
        ],
      }),
    ).toBe("On call → 5 min → Next in rotation → 10 min → Everyone in the group");
    expect(escalationPolicySummary({ escalation: [] })).toBe("On call");
    expect(unbroken("Priya Shah")).toBe("Priya\u00A0Shah");
  });

  it("classifies 409 page conflicts without misreporting still-triggered escalation errors", () => {
    const maya = { userId: "user_maya", name: "Maya", image: null };
    const self = { userId: "user_self", name: "Self", image: null };

    expect(
      classifyPageActionConflict(
        { status: "triggered", acknowledgedBy: null, resolvedBy: null },
        self.userId,
      ),
    ).toEqual({ kind: "still_triggered" });
    expect(classifyPageActionConflict(null, self.userId)).toEqual({ kind: "still_triggered" });
    expect(
      classifyPageActionConflict(
        { status: "acknowledged", acknowledgedBy: self, resolvedBy: null },
        self.userId,
      ),
    ).toEqual({ kind: "handled_by_self" });
    expect(
      classifyPageActionConflict(
        { status: "resolved", acknowledgedBy: maya, resolvedBy: self },
        self.userId,
      ),
    ).toEqual({ kind: "handled_by_self" });
    expect(
      classifyPageActionConflict(
        { status: "acknowledged", acknowledgedBy: maya, resolvedBy: null },
        self.userId,
      ),
    ).toEqual({ kind: "acknowledged", who: "Maya" });
    expect(
      classifyPageActionConflict(
        { status: "resolved", acknowledgedBy: null, resolvedBy: maya },
        self.userId,
      ),
    ).toEqual({ kind: "resolved", who: "Maya" });
  });
});

describe("join links", () => {
  it.each([
    ["shark://join/abc123", "abc123"],
    ["hark://join/abc123", "abc123"],
    ["hark:///join/abc123", "abc123"],
    ["https://shark.shuv.dev/join/Zx_9-k", "Zx_9-k"],
  ])("extracts the code from %s", (url, code) => {
    expect(joinCodeFromUrl(url)).toBe(code);
  });

  it.each([
    "https://shark.shuv.dev/join",
    "https://shark.shuv.dev/join/abc/extra",
    "http://shark.shuv.dev/join/abc123",
    "hark://apps/abc123",
    "hark://join/a b",
    "not a url",
    42,
  ])("rejects %s", (url) => {
    expect(joinCodeFromUrl(url)).toBeNull();
  });
});

describe("team invite preview gating", () => {
  it.each([
    ["while auth is pending without a session", "invite_123", true, false, null],
    ["while auth is pending with a session", "invite_123", true, true, null],
    ["when signed out", "invite_123", false, false, null],
    ["when signed in", "invite_123", false, true, "invite_123"],
    ["when the code is missing", "", false, true, null],
  ])("returns the preview code %s", (_label, code, pending, signedIn, expected) => {
    expect(teamInvitePreviewCode(code, pending, signedIn)).toBe(expected);
  });
});

describe("on-call links", () => {
  it.each([
    ["shark://oncall?team=team_1", "team_1"],
    ["hark://oncall?team=team_1", "team_1"],
    ["shark://oncall", ""],
  ])("extracts the team from %s", (url, team) => {
    expect(oncallTeamFromUrl(url)).toBe(team);
  });

  it.each([
    "https://shark.example/oncall?team=team_1",
    "shark://oncall/extra",
    "shark://join/abc123",
    "shark://oncall?team=a%20b",
    "not a url",
    42,
  ])("rejects %s", (url) => {
    expect(oncallTeamFromUrl(url)).toBeNull();
  });
});

describe("page pushes", () => {
  const push = {
    v: 1,
    pageId: "page_1",
    teamId: "team_1",
    groupName: "Platform",
    categoryId: "HARK_PAGE_V1",
  };

  it("parses page pushes with or without a response token", () => {
    expect(pagePushData(push)).toEqual({ pageId: "page_1" });
    expect(pagePushData({ ...push, responseToken: "t".repeat(43) })).toEqual({
      pageId: "page_1",
      responseToken: "t".repeat(43),
    });
  });

  it("ignores other categories and malformed pages", () => {
    expect(pagePushData({ ...push, categoryId: "HARK_APPROVAL_V1" })).toBeNull();
    expect(pagePushData({ ...push, v: 2 })).toBeNull();
    expect(pagePushData(null)).toBeNull();
  });

  it("includes open-page count in on-call group row accessibility labels at all text sizes (item 8)", () => {
    expect(openPagesCountLabel(1)).toBe("1 open page");
    expect(openPagesCountLabel(3)).toBe("3 open pages");
    expect(oncallGroupAccessibilityLabel("Platform", "Alex Kim until Thu at 5:00 AM", 0)).toBe(
      "Platform, Alex Kim until Thu at 5:00 AM",
    );
    expect(oncallGroupAccessibilityLabel("Platform", "Alex Kim until Thu at 5:00 AM", 1)).toBe(
      "Platform, Alex Kim until Thu at 5:00 AM, 1 open page",
    );
    expect(oncallGroupAccessibilityLabel("Platform", "Nobody on call", 2)).toBe(
      "Platform, Nobody on call, 2 open pages",
    );
  });

  it("never falls back to personal pages when team pages fail or are unsupported, and keeps previously loaded same-team pages on transient refresh failure (items 5 & 6)", () => {
    const personalPage = { id: "page_personal", status: "triggered" } as OncallPageDto;
    const teamPage = { id: "page_team", status: "triggered" } as OncallPageDto;
    const resolvedTeamPage = { id: "page_resolved", status: "resolved" } as OncallPageDto;

    // Team pages failed on first load (null) -> MUST report failed with [] and NEVER leak personalPage.
    expect(
      resolveScopedOpenPages({
        teamId: "team_1",
        personalPages: [personalPage],
        personalState: "ok",
        teamPages: null,
        teamPagesState: "failed",
      }),
    ).toEqual({ state: "failed", pages: [], stale: false });

    // Team pages failed on refresh with previously loaded pages -> keeps same-team pages with stale: true for Retry.
    expect(
      resolveScopedOpenPages({
        teamId: "team_1",
        personalPages: [personalPage],
        personalState: "ok",
        teamPages: [teamPage, resolvedTeamPage],
        teamPagesState: "failed",
      }),
    ).toEqual({ state: "failed", pages: [teamPage], stale: true });

    // Team pages unsupported -> MUST report unsupported with [] and NEVER leak personalPage.
    expect(
      resolveScopedOpenPages({
        teamId: "team_1",
        personalPages: [personalPage],
        personalState: "ok",
        teamPages: null,
        teamPagesState: "unsupported",
      }),
    ).toEqual({ state: "unsupported", pages: [], stale: false });

    // Team pages ok + empty -> ok with [] (distinguished from failed/unsupported).
    expect(
      resolveScopedOpenPages({
        teamId: "team_1",
        personalPages: [personalPage],
        personalState: "ok",
        teamPages: [resolvedTeamPage],
        teamPagesState: "ok",
      }),
    ).toEqual({ state: "ok", pages: [], stale: false });

    // Team pages ok with open pages -> returns only team open pages.
    expect(
      resolveScopedOpenPages({
        teamId: "team_1",
        personalPages: [personalPage],
        personalState: "ok",
        teamPages: [teamPage, resolvedTeamPage],
        teamPagesState: "ok",
      }),
    ).toEqual({ state: "ok", pages: [teamPage], stale: false });

    // Personal scope uses personal pages and keeps stale personal pages on refresh failure.
    expect(
      resolveScopedOpenPages({
        teamId: null,
        personalPages: [personalPage],
        personalState: "ok",
        teamPages: [teamPage],
        teamPagesState: "ok",
      }),
    ).toEqual({ state: "ok", pages: [personalPage], stale: false });

    expect(
      resolveScopedOpenPages({
        teamId: null,
        personalPages: [personalPage],
        personalState: "failed",
        teamPages: [teamPage],
        teamPagesState: "ok",
      }),
    ).toEqual({ state: "failed", pages: [personalPage], stale: true });

    expect(
      resolveScopedOpenPages({
        teamId: null,
        personalPages: null,
        personalState: "failed",
        teamPages: [teamPage],
        teamPagesState: "ok",
      }),
    ).toEqual({ state: "failed", pages: [], stale: false });
  });

  it("reduces On Call personal and team sections independently and classifies resource 404 vs route 404 (items 5 & 6)", () => {
    const emptySnapshot: OncallLoadSnapshot = {
      me: null,
      personalState: "loading",
      personalNetworkError: false,
      teamName: "Acme",
      groups: null,
      groupsState: "loading",
      groupsNetworkError: false,
      teamPages: null,
      teamPagesState: "loading",
      teamPagesNetworkError: false,
      teamMissing: false,
    };
    const group = { id: "grp_1", name: "Platform" } as OncallGroupDto;
    const teamPage = { id: "page_t1", status: "triggered" } as OncallPageDto;
    const personal = { shifts: [], pages: [] };

    // 1. Personal fails while team endpoints succeed -> team sections stay ok!
    const personalFailed = reduceOncallLoad(emptySnapshot, {
      teamId: "team_1",
      meOutcome: classifyOncallEndpointError(new ApiError("boom", 500), () => false),
      teamOutcome: { state: "ok", value: { name: "Acme" } },
      groupsOutcome: { state: "ok", value: [group] },
      teamPagesOutcome: { state: "ok", value: [teamPage] },
    });
    expect(personalFailed.personalState).toBe("failed");
    expect(personalFailed.me).toBeNull();
    expect(personalFailed.teamMissing).toBe(false);
    expect(personalFailed.groupsState).toBe("ok");
    expect(personalFailed.groups).toEqual([group]);
    expect(personalFailed.teamPagesState).toBe("ok");
    expect(personalFailed.teamPages).toEqual([teamPage]);

    // 2. Subsequent transient refresh failure on team pages keeps previously loaded teamPages and groups.
    const teamRefreshFailed = reduceOncallLoad(personalFailed, {
      teamId: "team_1",
      meOutcome: { state: "ok", value: personal },
      teamOutcome: { state: "ok", value: { name: "Acme" } },
      groupsOutcome: { state: "failed", network: true },
      teamPagesOutcome: { state: "failed", network: true },
    });
    expect(teamRefreshFailed.personalState).toBe("ok");
    expect(teamRefreshFailed.me).toEqual(personal);
    expect(teamRefreshFailed.groupsState).toBe("failed");
    expect(teamRefreshFailed.groups).toEqual([group]);
    expect(teamRefreshFailed.teamPagesState).toBe("failed");
    expect(teamRefreshFailed.teamPages).toEqual([teamPage]);

    // 3. Resource 404 `{ error: "Team not found" }` -> teamMissing = true and clears team data, leaving personal intact.
    const missingTeam = reduceOncallLoad(teamRefreshFailed, {
      teamId: "team_1",
      meOutcome: { state: "ok", value: personal },
      teamOutcome: classifyOncallEndpointError(
        apiErrorFromBody(404, { error: "Team not found" }),
        () => false,
      ),
      groupsOutcome: classifyOncallEndpointError(
        apiErrorFromBody(404, { error: "Team not found" }),
        () => false,
      ),
      teamPagesOutcome: classifyOncallEndpointError(
        apiErrorFromBody(404, { error: "Team not found" }),
        () => false,
      ),
    });
    expect(missingTeam.teamMissing).toBe(true);
    expect(missingTeam.groups).toBeNull();
    expect(missingTeam.teamPages).toBeNull();
    expect(missingTeam.personalState).toBe("ok");

    // 4. Bare route 404 and SHark's generic 404 { error: "Not found" } -> unsupported (NOT teamMissing).
    for (const err of [
      apiErrorFromBody(404, null),
      apiErrorFromBody(404, { error: "Not found" }),
    ]) {
      const unsupportedServer = reduceOncallLoad(emptySnapshot, {
        teamId: "team_1",
        meOutcome: classifyOncallEndpointError(err, () => false),
        teamOutcome: classifyOncallEndpointError(err, () => false),
        groupsOutcome: classifyOncallEndpointError(err, () => false),
        teamPagesOutcome: classifyOncallEndpointError(err, () => false),
      });
      expect(unsupportedServer.teamMissing).toBe(false);
      expect(unsupportedServer.personalState).toBe("unsupported");
      expect(unsupportedServer.groupsState).toBe("unsupported");
      expect(unsupportedServer.teamPagesState).toBe("unsupported");
    }
  });

  it("merges full GET loads via mergeLoadedPage: same-status lower escalationStep replaces, older status never regresses", () => {
    const triggeredStep2 = {
      id: "page_1",
      status: "triggered",
      escalationStep: 2,
      repeatCount: 0,
      acknowledgedAt: null,
      resolvedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    } as OncallPageDto;
    const triggeredStep1 = { ...triggeredStep2, escalationStep: 1 } as OncallPageDto;
    const ackedStep2 = {
      ...triggeredStep2,
      status: "acknowledged",
      acknowledgedAt: "2026-12-01T00:02:00.000Z",
    } as OncallPageDto;
    const ackedStep0 = { ...ackedStep2, escalationStep: 0 } as OncallPageDto;
    const resolvedStep0 = {
      ...ackedStep0,
      status: "resolved",
      resolvedAt: "2026-12-01T00:04:00.000Z",
    } as OncallPageDto;

    // Same-status GET with lower escalationStep replaces the sheet's page.
    expect(mergeLoadedPage(triggeredStep2, triggeredStep1)).toBe(triggeredStep1);
    expect(mergeLoadedPage(ackedStep2, ackedStep0)).toBe(ackedStep0);

    // GET with older status never regresses.
    expect(mergeLoadedPage(ackedStep2, triggeredStep2)).toBe(ackedStep2);
    expect(mergeLoadedPage(resolvedStep0, ackedStep2)).toBe(resolvedStep0);

    // GET with newer status advances.
    expect(mergeLoadedPage(triggeredStep2, ackedStep0)).toBe(ackedStep0);
    expect(mergeLoadedPage(ackedStep2, resolvedStep0)).toBe(resolvedStep0);
  });

  it("merges pages monotonically by status rank, escalation step, and timestamp (item 2)", () => {
    const base = {
      id: "page_1",
      status: "triggered",
      escalationStep: 1,
      repeatCount: 0,
      acknowledgedAt: null,
      resolvedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    } as OncallPageDto;
    const escalated = { ...base, escalationStep: 2 } as OncallPageDto;
    const acked = {
      ...base,
      status: "acknowledged",
      escalationStep: 1,
      acknowledgedAt: "2026-12-01T00:02:00.000Z",
    } as OncallPageDto;
    const resolved = {
      ...base,
      status: "resolved",
      escalationStep: 1,
      resolvedAt: "2026-12-01T00:04:00.000Z",
    } as OncallPageDto;
    const olderUpdated = { ...base, updatedAt: "2026-12-01T00:01:00.000Z" } as OncallPageDto;
    const newerUpdated = { ...base, updatedAt: "2026-12-01T00:03:00.000Z" } as OncallPageDto;

    expect(mergeMonotonicPage(acked, escalated)).toBe(acked);
    expect(mergeMonotonicPage(escalated, acked)).toBe(acked);
    expect(mergeMonotonicPage(resolved, acked)).toBe(resolved);
    expect(mergeMonotonicPage(escalated, base)).toBe(escalated);
    expect(mergeMonotonicPage(newerUpdated, olderUpdated)).toBe(newerUpdated);
    expect(mergeMonotonicPage(olderUpdated, newerUpdated)).toBe(newerUpdated);
  });
});
