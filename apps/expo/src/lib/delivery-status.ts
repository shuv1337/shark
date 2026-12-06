import type { EventDto } from "@hark/contracts";

export type DeliveryStatusTone = "accent" | "danger" | "warning" | "placeholder";

/** Status dot colour for an event's delivery/acceptance state. */
export function deliveryStatusColor(status: string): DeliveryStatusTone {
  if (status === "accepted" || status === "delivered") return "accent";
  if (status === "failed") return "danger";
  if (status === "partial" || status === "withdraw_partial") return "warning";
  return "placeholder";
}

/**
 * Formats an event's status line using provider-acceptance wording rather than
 * claiming OS delivery receipts:
 * - `accepted` / `delivered` -> `"Sent to 1 device"` / `"Sent to 2 devices"`
 * - `partial` -> `"Partially accepted"`
 * - `withdrawn` -> `"Withdrawal requested"`
 * - `withdraw_partial` -> `"Withdrawal partially accepted"`
 * - `withdraw_processing` -> `"Withdrawing…"`
 * - `no_devices` -> `"No active devices"`
 * - `processing` -> `"Processing"`
 * - `failed` (or unknown) -> `"Failed · {error}"` / `"Failed"`
 */
export function deliveryStatus(
  event: Pick<EventDto, "status" | "deliveredCount" | "error">,
): string {
  if (event.status === "accepted" || event.status === "delivered") {
    return `Sent to ${event.deliveredCount} ${event.deliveredCount === 1 ? "device" : "devices"}`;
  }
  if (event.status === "withdrawn") return "Withdrawal requested";
  if (event.status === "withdraw_partial") return "Withdrawal partially accepted";
  if (event.status === "withdraw_processing") return "Withdrawing…";
  if (event.status === "partial") return "Partially accepted";
  if (event.status === "no_devices") return "No active devices";
  if (event.status === "processing") return "Processing";
  return event.error ? `Failed · ${event.error}` : "Failed";
}
