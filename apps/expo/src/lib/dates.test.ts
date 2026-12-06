import { afterEach, describe, expect, it } from "vitest";
import {
  formatAgo,
  formatListDate,
  formatTimeLeft,
  formatTimeUntil,
  setHourCycle,
  spokenTime,
} from "./dates";

const NOW = Date.parse("2026-12-05T18:30:00.000Z");

afterEach(() => {
  setHourCycle(undefined);
});

describe("dates formatting", () => {
  it("formats elapsed times with now, minutes, hours, and fallback list dates", () => {
    expect(formatAgo(NOW - 20_000, NOW, "en-US")).toBe("now");
    expect(formatAgo(NOW - 4 * 60_000, NOW, "en-US")).toBe("4 min ago");
    expect(formatAgo(NOW - 2 * 3_600_000, NOW, "en-US")).toBe("2 hr ago");
    expect(formatAgo(NOW - 24 * 3_600_000, NOW, "en-US")).toBe("Yesterday");
  });

  it("formats countdowns and upcoming durations", () => {
    expect(formatTimeLeft(NOW + 13 * 60_000, NOW)).toBe("13 min left");
    expect(formatTimeLeft(NOW + 5 * 3_600_000, NOW)).toBe("5 hr left");
    expect(formatTimeLeft(NOW + 72 * 3_600_000, NOW)).toBe("3 days left");
    expect(formatTimeUntil(NOW + 10_000, NOW)).toBe("now");
    expect(formatTimeUntil(NOW + 4 * 60_000, NOW)).toBe("in 4 min");
  });

  it("formats list dates for yesterday and respects explicit hour cycles", () => {
    expect(formatListDate(NOW - 24 * 3_600_000, NOW, "en-US")).toBe("Yesterday");
    setHourCycle("h23");
    const clock = formatListDate(NOW, NOW, "en-US");
    expect(clock).not.toMatch(/AM|PM/i);
  });

  it("expands abbreviations for VoiceOver", () => {
    expect(spokenTime("1 min ago")).toBe("1 minute ago");
    expect(spokenTime("4 min ago")).toBe("4 minutes ago");
    expect(spokenTime("1 hr left")).toBe("1 hour left");
    expect(spokenTime("3 hr left")).toBe("3 hours left");
  });
});
