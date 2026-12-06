import type { InboxProjectSummaryDto } from "@hark/contracts";
import { describe, expect, it } from "vitest";
import { activityKindLabel, isRefusal, outcomeLine, projectNameFor } from "./format";

describe("inbox formatting helpers", () => {
  it("formats every settled request outcome cleanly", () => {
    expect(outcomeLine({ kind: "answered", answer: "approve" })).toEqual({
      text: "Approved",
      symbol: "checkmark.circle.fill",
      done: true,
      note: "Answer sent",
    });
    expect(outcomeLine({ kind: "answered", answer: "deny" })).toEqual({
      text: "Denied",
      symbol: "xmark.circle.fill",
      done: false,
      note: "Answer sent",
    });
    expect(outcomeLine({ kind: "answered", answer: "reply" }).note).toBe("Reply sent");
    expect(outcomeLine({ kind: "queued", answer: "yes", reason: "offline" })).toEqual({
      text: "Yes",
      symbol: "clock.arrow.circlepath",
      done: false,
      note: "Will send when you’re back online",
    });
    expect(outcomeLine({ kind: "queued", answer: "no", reason: "slow" }).note).toBe(
      "Will send when the connection responds",
    );
    expect(outcomeLine({ kind: "answeredElsewhere", result: "Approved" })).toEqual({
      text: "Approved",
      symbol: "checkmark.circle.fill",
      done: true,
      note: "Answered on another device",
    });
    expect(outcomeLine({ kind: "expired" }).text).toBe("Expired");
    expect(outcomeLine({ kind: "withdrawn" })).toEqual({
      text: "Withdrawn",
      symbol: "minus.circle.fill",
      done: false,
      note: "No answer is needed",
    });
    expect(outcomeLine({ kind: "gone" }).text).toBe("No longer waiting");
  });

  it("identifies refusals and labels activity kinds", () => {
    expect(isRefusal("Denied")).toBe(true);
    expect(isRefusal("No")).toBe(true);
    expect(isRefusal("Approved")).toBe(false);
    expect(activityKindLabel("live_activity")).toBe("Live Activity");
    expect(activityKindLabel("response")).toBe("Response");
    expect(activityKindLabel("interaction")).toBe("Interaction");
    expect(activityKindLabel("notification")).toBe("Notification");
  });

  it("matches project names by id or case-insensitive source without repeating identical names", () => {
    const projects: InboxProjectSummaryDto[] = [
      {
        projectId: "proj_1",
        name: "Acme App",
        unreadCount: 1,
        totalCount: 3,
        latestTitle: null,
        latestPreview: null,
        latestImageUrl: null,
        latestAt: null,
      },
      {
        projectId: null,
        name: "Other",
        unreadCount: 0,
        totalCount: 1,
        latestTitle: null,
        latestPreview: null,
        latestImageUrl: null,
        latestAt: null,
      },
    ];
    expect(projectNameFor({ projectId: "proj_1", sourceName: "Release agent" }, projects)).toBe(
      "Acme App",
    );
    expect(projectNameFor({ projectId: "proj_1", sourceName: "acme app" }, projects)).toBeNull();
    expect(projectNameFor({ projectId: null, sourceName: "Other" }, projects)).toBeNull();
  });
});
