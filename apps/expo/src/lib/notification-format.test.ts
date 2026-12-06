import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn(async () => undefined) },
  Alert: { alert: vi.fn() },
}));
vi.mock("./navigation", () => ({
  goTo: vi.fn(),
}));

import {
  appDestinationLabel,
  deliverySummaryLabel,
  distinctProjectName,
  notificationStatusLabel,
  openLinkLabel,
  timelineEventLabel,
} from "./notification-format";

describe("notification formatting helpers", () => {
  it("formats open-link labels with the destination host or scheme", () => {
    expect(openLinkLabel("https://ci.example.com/builds/185")).toBe("Open Link · ci.example.com");
    expect(openLinkLabel("shortcuts://run-shortcut?name=Deploy")).toBe(
      "Open Link · shortcuts://run-shortcut",
    );
    expect(openLinkLabel("not a url")).toBe("Open Link");
  });

  it("formats app destination host and path only when URL matches app origin", () => {
    expect(
      appDestinationLabel("https://app.example.com", "https://app.example.com/builds/185"),
    ).toBe("app.example.com/builds/185");
    expect(appDestinationLabel("https://app.example.com", "https://app.example.com/")).toBe(
      "app.example.com",
    );
    expect(appDestinationLabel("https://app.example.com", "https://evil.example.net/steal")).toBe(
      "app.example.com",
    );
    expect(appDestinationLabel("https://app.example.com", null)).toBe("app.example.com");
    expect(appDestinationLabel("not-a-url", null)).toBe("not-a-url");
  });

  it("drops project name when it duplicates source name case-insensitively", () => {
    expect(distinctProjectName("Acme App", "acme app")).toBeNull();
    expect(distinctProjectName(null, "Deploy bot")).toBeNull();
    expect(distinctProjectName("", "Deploy bot")).toBeNull();
    expect(distinctProjectName("Acme App", "Deploy bot")).toBe("Acme App");
  });

  it("maps delivery statuses and timeline event kinds to human-readable labels", () => {
    expect(notificationStatusLabel("accepted")).toBe("Delivered");
    expect(notificationStatusLabel("partial")).toBe("Partially Delivered");
    expect(notificationStatusLabel("no_devices")).toBe("No Devices");
    expect(notificationStatusLabel("failed")).toBe("Failed");
    expect(notificationStatusLabel("withdrawn")).toBe("Withdrawn");
    expect(notificationStatusLabel("withdraw_partial")).toBe("Withdrawn");
    expect(notificationStatusLabel("custom_status")).toBe("custom_status");

    expect(timelineEventLabel("delivery_accepted")).toBe("Delivery Accepted");
    expect(timelineEventLabel("interaction_started")).toBe("Interaction Started");
    expect(timelineEventLabel("created")).toBe("Created");

    expect(deliverySummaryLabel(2, 0)).toBe("Accepted 2");
    expect(deliverySummaryLabel(1, 2)).toBe("Accepted 1 · Failed 2");
  });
});
