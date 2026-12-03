import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Self collect (pickup) orders: the customer collects from the shop and pays
 * cash or PayNow there. Database: docs/supabase-self-collect.sql (+ fix-1).
 *
 * - orders.fulfilment is 'delivery' (default) or 'pickup'. Missing on a read
 *   (older rows or a database without the column) counts as delivery, so
 *   delivery orders behave exactly as before.
 * - orders.collected_at is set by the cook once a ready pickup order is handed over.
 * - The database guard never errors on a change it doesn't allow: it quietly
 *   keeps the old value. So every write here reads the row back and checks
 *   the change really happened, instead of trusting "no error".
 *
 * Kept free of React/Next.js imports so it can be tested with node --test.
 */

export type Fulfilment = "delivery" | "pickup";

export interface SelfCollectFields {
  fulfilment?: string | null;
  collected_at?: string | null;
  order_status?: string;
  payment_status?: string;
  preparation_status?: string;
  cancel_reason?: string | null;
}

export const SELF_COLLECT_COPY = {
  badge: "Self collect",
  paysAtPickup: "Customer pays cash or PayNow at pickup",
  amountLabel: "Customer pays at pickup",
  handedOver: "Handed over and paid",
  cancelNoShow: "Cancel (customer didn't collect)",
  confirmNoShow: "Cancel this order because the customer didn't collect it? The customer will be told it wasn't collected.",
  confirmYes: "Yes, cancel order",
  keep: "Keep order",
  collectedOutcome: "Collected",
} as const;

export const HANDOVER_NOT_SAVED = "Couldn't mark this order as handed over. Make sure it's marked Ready, then refresh and try again.";
export const NO_SHOW_NOT_SAVED = "Couldn't cancel this order. It may already be paid or collected. Refresh and try again.";
export const ORDER_CHANGED = "This order has changed. Refresh and try again.";
export const SELF_COLLECT_NOT_READY = "Self collect isn't switched on yet. Please message Kopi Boy.";

export function isPickup(order: { fulfilment?: string | null }): boolean {
  return order.fulfilment === "pickup";
}

export function isCollected(order: { collected_at?: string | null }): boolean {
  return Boolean(order.collected_at);
}

/** "Handed over and paid": only once the kitchen has marked it Ready (the database insists). */
export function canMarkHandedOver(order: SelfCollectFields): boolean {
  return isPickup(order) && order.order_status === "accepted" && order.preparation_status === "ready" && !isCollected(order);
}

/** "Cancel (customer didn't collect)": accepted, unpaid, not yet handed over. */
export function canCancelNoShow(order: SelfCollectFields): boolean {
  return isPickup(order) && order.order_status === "accepted" && order.payment_status === "unpaid" && !isCollected(order);
}

/**
 * Why an order was cancelled, from orders.cancel_reason. Null when there's no
 * known reason: callers then keep their existing wording.
 */
export function cancelReasonText(reason: string | null | undefined): string | null {
  if (reason === "not_paid_in_time") return "The customer didn't pay in time.";
  if (reason === "pickup_not_collected") return "The customer didn't collect it.";
  return null;
}

type WriteClient = Pick<SupabaseClient, "from">;
type DbError = { code?: string; message: string };

function errorText(error: DbError): string {
  if (error.code === "42703") return SELF_COLLECT_NOT_READY;
  return error.message;
}

/**
 * One update: collected_at and payment_status = 'paid' together. The database
 * stamps both times itself (collected_at, paid_at). Returns null when saved,
 * otherwise the message to show.
 */
export async function markHandedOver(client: WriteClient, kitchenId: string, orderId: string): Promise<string | null> {
  const { data, error } = await client
    .from("orders")
    .update({ collected_at: new Date().toISOString(), payment_status: "paid" })
    .eq("id", orderId)
    .eq("kitchen_id", kitchenId)
    .eq("order_status", "accepted")
    .eq("fulfilment", "pickup")
    .eq("preparation_status", "ready")
    .is("collected_at", null)
    .select("id, collected_at, payment_status")
    .maybeSingle<{ id: string; collected_at: string | null; payment_status: string }>();
  if (error) return errorText(error);
  if (!data) return ORDER_CHANGED;
  if (!data.collected_at || data.payment_status !== "paid") return HANDOVER_NOT_SAVED;
  return null;
}

/** The no-show cancel. The database records cancel_reason 'pickup_not_collected' itself. */
export async function cancelNoShow(client: WriteClient, kitchenId: string, orderId: string): Promise<string | null> {
  const { data, error } = await client
    .from("orders")
    .update({ order_status: "cancelled" })
    .eq("id", orderId)
    .eq("kitchen_id", kitchenId)
    .eq("order_status", "accepted")
    .eq("fulfilment", "pickup")
    .eq("payment_status", "unpaid")
    .is("collected_at", null)
    .select("id, order_status")
    .maybeSingle<{ id: string; order_status: string }>();
  if (error) return errorText(error);
  if (!data) return ORDER_CHANGED;
  if (data.order_status !== "cancelled") return NO_SHOW_NOT_SAVED;
  return null;
}
