/**
 * The "Deliver to" area on the rider's own accepted job, from
 * get_delivery_order_details (which only gives the full address once the shop
 * has handed over the food):
 * - locked: a row came back without the full address: a calm note, plus the
 *   postal sector the way open jobs show it;
 * - unlocked: the full address (OrderDeliveryInfo) and "Open in Google Maps";
 * - failed: the call errored or gave no row: a message and Retry, never a
 *   silently missing box.
 * Kept free of React/Next.js imports so it can be tested with node --test.
 */
import { dropOffMapsUrl } from "./kitchen-profile.ts";
import type { DeliveryDetailsResult, OrderDeliveryDetails } from "./order-delivery.ts";

export const DROP_OFF_COPY = {
  locked: "The full delivery address appears after the shop hands over the food.",
  failed: "Couldn't load the delivery address.",
  retry: "Retry",
  maps: "Open in Google Maps",
} as const;

export type RiderDropOff =
  | { state: "locked"; area: OrderDeliveryDetails; showArea: boolean }
  | { state: "unlocked"; details: OrderDeliveryDetails; mapsUrl: string | null }
  | { state: "failed" };

function has(value: string | null | undefined): boolean {
  return Boolean(value?.trim());
}

/** The full address is there: an address line or the full postal code. */
export function hasFullAddress(details: OrderDeliveryDetails): boolean {
  return has(details.delivery_address_line) || has(details.customer_postal_code);
}

/**
 * `handedOver`: the shop confirmed the handover (or an older job the rider
 * marked collected). Then an order that never had an address still shows
 * OrderDeliveryInfo's own fallback instead of waiting forever.
 */
export function riderDropOff(result: DeliveryDetailsResult, handedOver: boolean): RiderDropOff {
  if (result.status !== "ok") return { state: "failed" };
  const details = result.details;
  if (hasFullAddress(details) || handedOver) {
    return { state: "unlocked", details, mapsUrl: dropOffMapsUrl(details) };
  }
  // Only the fields an open job shows: never an address, unit or notes.
  const area: OrderDeliveryDetails = {
    delivery_type: details.delivery_type ?? null,
    scheduled_for: details.scheduled_for ?? null,
    customer_postal_sector: details.customer_postal_sector ?? null,
  };
  return { state: "locked", area, showArea: has(details.customer_postal_sector) };
}
