import type { SupabaseClient } from "@supabase/supabase-js";
import { RIDER_MONEY_ERRORS, cleanNote, hasOffer, offerError, type RiderOffer } from "./rider-money.ts";

/**
 * When a cook may request a rider, and the request itself, run on the server
 * (see cook-order-actions.ts) with the cook's own session, so RLS still
 * applies. Kept free of Next.js imports so it can be tested with a fake client.
 *
 * A scheduled order can only get a rider from RIDER_REQUEST_LEAD_MINUTES
 * before its scheduled time: the request is what pings every on-duty rider
 * (notify_on_delivery_change), so asking earlier would ping them hours early.
 * ASAP orders (scheduled_for null) can request a rider any time, as before.
 * The database enforces the same rule (guard_scheduled_delivery_request in
 * docs/supabase-rider-request-window.sql) — keep the two in sync.
 */

export const RIDER_REQUEST_LEAD_MINUTES = 45;

/** When a rider can first be requested, or null for an ASAP order. */
export function riderRequestOpensAt(scheduledFor: string | null | undefined): Date | null {
  if (!scheduledFor?.trim()) return null;
  const scheduled = new Date(scheduledFor).getTime();
  if (Number.isNaN(scheduled)) return null;
  return new Date(scheduled - RIDER_REQUEST_LEAD_MINUTES * 60_000);
}

export function canRequestRiderAt(scheduledFor: string | null | undefined, now: number): boolean {
  const opensAt = riderRequestOpensAt(scheduledFor);
  return !opensAt || now >= opensAt.getTime();
}

/** "5:30 pm" — Singapore time, whatever the device's zone. */
function singaporeTime(date: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Singapore", hour: "numeric", minute: "2-digit", hour12: true })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  return `${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toLowerCase()}`;
}

/** "Rider can be requested from 5:30 pm" — Singapore time, whatever the device's zone. */
export function riderRequestOpensLabel(scheduledFor: string | null | undefined): string {
  const opensAt = riderRequestOpensAt(scheduledFor);
  return opensAt ? `Rider can be requested from ${singaporeTime(opensAt)}` : "";
}

/** "Rider from 5:30 pm" — short enough for a half-width button on a phone. */
export function riderRequestOpensShortLabel(scheduledFor: string | null | undefined): string {
  const opensAt = riderRequestOpensAt(scheduledFor);
  return opensAt ? `Rider from ${singaporeTime(opensAt)}` : "";
}

export type RequestRiderResult = { ok: true } | { ok: false; error: string };

type RequestClient = Pick<SupabaseClient, "from">;

export const SELF_COLLECT_NO_RIDER_MESSAGE = "This is a self collect order. The customer collects it from your shop, so no rider is needed.";

/**
 * Requests a rider for one of the cook's orders. `now` is the server's clock
 * (never the browser's); the database checks again against its own.
 *
 * `offer` is the shop's "Extra for the rider" and message to riders
 * (docs/supabase-rider-money.sql), saved with the request itself so riders
 * see them from the first alert, before anyone is assigned. With no extra and
 * no message the insert is exactly the old one, so a database without the
 * new columns keeps working.
 */
export async function requestRiderAs(
  client: RequestClient,
  kitchenId: string,
  orderId: string,
  now: number,
  offer?: RiderOffer | null
): Promise<RequestRiderResult> {
  try {
    if (!orderId) return { ok: false, error: "This order is missing." };
    const offerProblem = offer ? offerError(offer) : null;
    if (offerProblem) return { ok: false, error: offerProblem };

    // "*" rather than naming scheduled_for, so a database without that column yet still works (as ASAP).
    const { data: order, error: orderError } = await client
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .eq("kitchen_id", kitchenId)
      .maybeSingle<{ scheduled_for?: string | null; fulfilment?: string | null }>();
    if (orderError) return { ok: false, error: "Couldn't check this order. Please try again." };
    if (!order) return { ok: false, error: "This order isn't at your kitchen." };
    // Self collect: the customer comes to the shop, so there's no rider to request.
    if (order.fulfilment === "pickup") return { ok: false, error: SELF_COLLECT_NO_RIDER_MESSAGE };

    if (!canRequestRiderAt(order.scheduled_for, now)) {
      return { ok: false, error: `${riderRequestOpensLabel(order.scheduled_for)}.` };
    }

    const row: Record<string, unknown> = { order_id: orderId, kitchen_id: kitchenId };
    if (offer && hasOffer(offer)) {
      row.merchant_extra_cents = offer.extraCents;
      row.merchant_note = cleanNote(offer.note);
    }
    const { error } = await client.from("delivery_requests").insert(row);
    if (!error) return { ok: true };
    // The extra/message columns aren't installed yet.
    const code = (error as { code?: string }).code;
    if (row.merchant_extra_cents !== undefined && (code === "42703" || code === "PGRST204")) return { ok: false, error: RIDER_MONEY_ERRORS.notReady };
    return { ok: false, error: error.message };
  } catch {
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}
