import { describe, expect, it } from "vitest";
import { deliveryStatus, deliveryStatusColor } from "./delivery-status";

describe("deliveryStatus and deliveryStatusColor", () => {
  it.each([
    {
      status: "accepted",
      deliveredCount: 1,
      error: null,
      expectedLabel: "Sent to 1 device",
      expectedColor: "accent",
    },
    {
      status: "accepted",
      deliveredCount: 3,
      error: null,
      expectedLabel: "Sent to 3 devices",
      expectedColor: "accent",
    },
    {
      status: "delivered",
      deliveredCount: 1,
      error: null,
      expectedLabel: "Sent to 1 device",
      expectedColor: "accent",
    },
    {
      status: "delivered",
      deliveredCount: 2,
      error: null,
      expectedLabel: "Sent to 2 devices",
      expectedColor: "accent",
    },
    {
      status: "partial",
      deliveredCount: 1,
      error: null,
      expectedLabel: "Partially accepted",
      expectedColor: "warning",
    },
    {
      status: "withdrawn",
      deliveredCount: 0,
      error: null,
      expectedLabel: "Withdrawal requested",
      expectedColor: "placeholder",
    },
    {
      status: "withdraw_partial",
      deliveredCount: 0,
      error: null,
      expectedLabel: "Withdrawal partially accepted",
      expectedColor: "warning",
    },
    {
      status: "withdraw_processing",
      deliveredCount: 0,
      error: null,
      expectedLabel: "Withdrawing…",
      expectedColor: "placeholder",
    },
    {
      status: "no_devices",
      deliveredCount: 0,
      error: null,
      expectedLabel: "No active devices",
      expectedColor: "placeholder",
    },
    {
      status: "processing",
      deliveredCount: 0,
      error: null,
      expectedLabel: "Processing",
      expectedColor: "placeholder",
    },
    {
      status: "failed",
      deliveredCount: 0,
      error: "No push token",
      expectedLabel: "Failed · No push token",
      expectedColor: "danger",
    },
    {
      status: "failed",
      deliveredCount: 0,
      error: null,
      expectedLabel: "Failed",
      expectedColor: "danger",
    },
    {
      status: "unknown_future_status",
      deliveredCount: 0,
      error: null,
      expectedLabel: "Failed",
      expectedColor: "placeholder",
    },
  ])(
    "maps $status (count=$deliveredCount) to '$expectedLabel' ($expectedColor) without claiming delivery receipts",
    ({ status, deliveredCount, error, expectedLabel, expectedColor }) => {
      const label = deliveryStatus({ status, deliveredCount, error });
      expect(label).toBe(expectedLabel);
      expect(label.toLowerCase()).not.toContain("delivered");
      expect(deliveryStatusColor(status)).toBe(expectedColor);
    },
  );
});
