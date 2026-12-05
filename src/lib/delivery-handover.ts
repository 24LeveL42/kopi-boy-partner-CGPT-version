import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The shop confirms it handed the food to the rider
 * (delivery_requests.handed_over_at, set only by mark_delivery_handed_over).
 * The shop's tap is the proof of pickup, not the rider's own claim.
 *
 * Installed separately. Both screens read delivery_requests with "*", so the
 * column is simply absent (undefined) until the SQL runs: then the shop's
 * button is hidden and the rider keeps the old "I've collected the food" flow.
 * Kept free of React/Next.js imports so it can be tested with node --test.
 */

export const HANDOVER_COPY = {
  button: "Handed to rider",
  hint: "Tap only when the rider is in front of you and has the food.",
  confirm: (riderName: string | null) => `Confirm: you handed the food to ${riderName?.trim() || "the rider"}?`,
  confirmYes: "Yes, handed over",
  confirmNo: "Not yet",
  done: (time: string) => `Handed to rider at ${time}`,
  riderWaiting: "Waiting for the shop to hand over the food. Show them this screen.",
  riderHandedOver: "Food handed over",
} as const;

export const HANDOVER_ERRORS = {
  noRider: "No rider has accepted this delivery yet. Wait for a rider to accept, then try again.",
  cancelled: "This order was cancelled, so there's nothing to hand over.",
  notFound: "We couldn't find this delivery. Refresh and try again.",
  notReady: "Handing over isn't switched on yet. Please message Kopi Boy.",
  notSaved: "Couldn't confirm the handover. Check your connection and try again.",
} as const;

type HandoverFields = {
  status: string;
  rider_id: string | null;
  picked_up_at?: string | null;
  handed_over_at?: string | null;
};

/** The column exists (any value, even null). undefined = the SQL hasn't run. */
export function handoverInstalled(request: { handed_over_at?: string | null }): boolean {
  return request.handed_over_at !== undefined;
}

/**
 * Handed over: the shop confirmed it, or (a job from before this change)
 * the rider already marked it collected, so nobody is stuck.
 */
export function isHandedOver(request: { handed_over_at?: string | null; picked_up_at?: string | null }): boolean {
  return Boolean(request.handed_over_at) || Boolean(request.picked_up_at);
}

/**
 * The shop's "Handed to rider" button: a delivery order that isn't cancelled
 * or rejected, an accepted request with a rider, the column installed, and
 * not handed over yet.
 */
export function canShowHandover(
  order: { fulfilment?: string | null; order_status?: string },
  request: HandoverFields | undefined,
): boolean {
  if (!request) return false;
  if (order.fulfilment === "pickup") return false;
  if (order.order_status === "cancelled" || order.order_status === "rejected") return false;
  if (request.status !== "accepted" || !request.rider_id) return false;
  return handoverInstalled(request) && !isHandedOver(request);
}

/** "Handed to rider at 6:12 pm": only once the shop has confirmed it. */
export function handedOverAt(request: { handed_over_at?: string | null } | undefined): string | null {
  return request?.handed_over_at || null;
}

/**
 * What the rider's own accepted job shows:
 * - legacy: column not installed, the old flow exactly ("I've collected the food");
 * - waiting: wait for the shop, no collect button, no "Mark delivered";
 * - handed-over: "Food handed over", then "Mark delivered".
 */
export type RiderHandoverState = "legacy" | "waiting" | "handed-over";

export function riderHandoverState(request: { handed_over_at?: string | null; picked_up_at?: string | null }): RiderHandoverState {
  if (!handoverInstalled(request)) return "legacy";
  return isHandedOver(request) ? "handed-over" : "waiting";
}

/** "6:12 pm", Singapore time, whatever the device's zone. */
export function formatSgTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-SG", { timeZone: "Asia/Singapore", hour: "numeric", minute: "2-digit" });
}

type DbError = { code?: string; message?: string } | null;

const ALREADY = "You have already handed this order to the rider.";

/** A friendly message for a mark_delivery_handed_over error; null = treat as done (already handed over). */
export function describeHandoverError(error: DbError): string | null {
  const message = error?.message ?? "";
  if (message.includes(ALREADY)) return null;
  if (error?.code === "PGRST202" || error?.code === "42883" || error?.code === "42703") return HANDOVER_ERRORS.notReady;
  if (message.includes("A rider has not accepted this delivery yet.")) return HANDOVER_ERRORS.noRider;
  if (message.includes("This order was cancelled.")) return HANDOVER_ERRORS.cancelled;
  if (message.includes("This delivery was not found.")) return HANDOVER_ERRORS.notFound;
  return HANDOVER_ERRORS.notSaved;
}

export type HandoverResult = { ok: true; handedOverAt: string } | { ok: false; message: string };

/**
 * The shop's tap: calls mark_delivery_handed_over, then reads the row back.
 * It only counts once handed_over_at is really set; "already handed over"
 * goes straight to the read-back. Never throws; never shows raw database text.
 */
export async function markDeliveryHandedOver(
  client: Pick<SupabaseClient, "rpc" | "from">,
  kitchenId: string,
  requestId: string,
): Promise<HandoverResult> {
  try {
    const { error } = await client.rpc("mark_delivery_handed_over", { p_request_id: requestId });
    if (error) {
      const message = describeHandoverError(error);
      if (message) {
        if (message === HANDOVER_ERRORS.notSaved) console.error("Handover: mark_delivery_handed_over failed", error);
        return { ok: false, message };
      }
    }
    const back = await client
      .from("delivery_requests")
      .select("handed_over_at")
      .eq("id", requestId)
      .eq("kitchen_id", kitchenId)
      .maybeSingle<{ handed_over_at?: string | null }>();
    if (back.error) {
      console.error("Handover: couldn't read the delivery back", back.error);
      return { ok: false, message: back.error.code === "42703" ? HANDOVER_ERRORS.notReady : HANDOVER_ERRORS.notSaved };
    }
    if (!back.data) return { ok: false, message: HANDOVER_ERRORS.notFound };
    if (!back.data.handed_over_at) return { ok: false, message: HANDOVER_ERRORS.notSaved };
    return { ok: true, handedOverAt: back.data.handed_over_at };
  } catch (e) {
    console.error("Handover: unexpected error", e);
    return { ok: false, message: HANDOVER_ERRORS.notSaved };
  }
}
