import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The money on a delivery job, and the shop's "Extra for the rider" and
 * message to riders (docs/supabase-rider-money.sql).
 *
 * Rules: the customer pays the shop (food + delivery fee). The SHOP pays the
 * rider the delivery fee plus any extra, at pickup. The extra is never added
 * to what the customer pays, and Kopi Boy never holds money.
 *
 * The extra (0 to S$50) and the message (up to 200 characters) are set when
 * the shop asks for a rider, before any rider is assigned. While no rider has
 * accepted, the message can be edited and the extra raised (never lowered:
 * riders were already alerted with it). Once a rider accepts, both are locked.
 *
 * Until the SQL is installed the columns are absent (undefined on a "*" read):
 * the shop's panel stays hidden and Request rider works exactly as before.
 * Kept free of React/Next.js imports so it can be tested with node --test.
 */

export const MAX_EXTRA_CENTS = 5000;
export const EXTRA_STEP_CENTS = 500;
export const EXTRA_PRESETS_CENTS = [0, 500, 1000, 1500] as const;
export const NOTE_MAX_CHARS = 200;
export const MAX_REALERTS = 3;

export const RIDER_MONEY_COPY = {
  extraLabel: "Extra for the rider",
  extraHelp: "Extra paid by you to the rider on top of the delivery fee. Riders see it before accepting.",
  noExtra: "No extra",
  otherAmount: "Other amount",
  otherPlaceholder: "e.g. 8 or 7.50",
  addMore: "Add S$5 more",
  noteLabel: "Message to riders (optional)",
  notePlaceholder: "Please help, urgent, customer is waiting",
  noteHelp: "Do not put phone numbers or the customer's address here.",
  customerUnchanged: "The customer's total does not change.",
  send: "Send to riders",
  save: "Save changes",
  cancel: "Cancel",
  change: "Change extra or message",
  looking: "Looking for a rider",
  raiseOnly: "Riders have already seen this extra, so it can only go up.",
  locked: "Locked: a rider has accepted.",
  youPayRider: "You pay the rider",
  riderEarns: "You earn",
  paidByShop: "paid by the shop",
  orderHeading: "Order",
  foodSubtotal: "Food subtotal",
  deal: "Deal",
  deliveryFee: "Delivery fee",
  orderTotal: "Order total",
  orderTotalHint: "What the customer pays the shop",
  shopMessage: "Message from the shop",
  loadFailed: "We couldn't load the amounts for this job. Check with the shop before accepting, or tap Retry.",
  unavailable: "The amounts for this job aren't available.",
  retry: "Retry",
} as const;

/** Replaces the old "Agree the delivery fee directly with the cook" on the rider's active job. */
export const RIDER_PICKUP_PAY_TEXT =
  "Collect the food from the shop. The shop pays you the delivery fee, plus any extra, when you pick up. The customer has already paid the shop.";

export const RIDER_MONEY_ERRORS = {
  tooHigh: "The extra can be at most S$50.",
  negative: "The extra can't be below S$0.",
  notANumber: "Type an amount like 8 or 7.50.",
  tooManyCents: "Use at most 2 decimal places, like 7.50.",
  noteTooLong: `The message to riders can be at most ${NOTE_MAX_CHARS} characters.`,
  lower: "Riders have already been told about this extra. It can only go up.",
  locked: "A rider has already accepted this delivery. The extra and message are locked.",
  notOpen: "This delivery is no longer open.",
  notFound: "We couldn't find this delivery. Refresh and try again.",
  notReady: "Extra for the rider isn't switched on yet. Please message Kopi Boy.",
  notSaved: "Couldn't save. Check your connection and try again.",
} as const;

export type RiderOffer = { extraCents: number; note: string | null };

export const NO_OFFER: RiderOffer = { extraCents: 0, note: null };

/** "S$4.50". Takes dollars (numbers or Postgres numeric strings). */
export function formatSgd(dollars: number | string | null | undefined): string {
  const n = Number(dollars ?? 0);
  return `S$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

/** "S$5.00" from cents. */
export function formatCents(cents: number): string {
  return formatSgd(cents / 100);
}

/** Dollars (number or numeric string) to whole cents, without float drift. */
export function toCents(dollars: number | string | null | undefined): number {
  const n = Number(dollars ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** An empty or blank message is no message. */
export function cleanNote(text: string | null | undefined): string | null {
  const trimmed = text?.trim();
  return trimmed ? trimmed : null;
}

/** "Other amount": whole dollars or dollars and cents, 0 to 50. */
export function parseExtraInput(text: string): { ok: true; cents: number } | { ok: false; error: string } {
  const value = text.trim().replace(/^S\$/i, "").replace(/^\$/, "").trim();
  if (value.startsWith("-")) return { ok: false, error: RIDER_MONEY_ERRORS.negative };
  if (!/^\d+(\.\d+)?$/.test(value) && !/^\.\d+$/.test(value)) return { ok: false, error: RIDER_MONEY_ERRORS.notANumber };
  const [, decimals = ""] = value.split(".");
  if (decimals.length > 2) return { ok: false, error: RIDER_MONEY_ERRORS.tooManyCents };
  const cents = toCents(value);
  if (cents > MAX_EXTRA_CENTS) return { ok: false, error: RIDER_MONEY_ERRORS.tooHigh };
  return { ok: true, cents };
}

/**
 * Why an offer can't be saved, or null. floorCents = the extra riders were
 * already alerted with (0 when asking for a rider for the first time).
 */
export function offerError(offer: RiderOffer, floorCents = 0): string | null {
  if (!Number.isInteger(offer.extraCents)) return RIDER_MONEY_ERRORS.notANumber;
  if (offer.extraCents < 0) return RIDER_MONEY_ERRORS.negative;
  if (offer.extraCents > MAX_EXTRA_CENTS) return RIDER_MONEY_ERRORS.tooHigh;
  if (offer.extraCents < floorCents) return RIDER_MONEY_ERRORS.lower;
  if ((offer.note ?? "").length > NOTE_MAX_CHARS) return RIDER_MONEY_ERRORS.noteTooLong;
  return null;
}

/** Whatever the browser sent to a server action, as a RiderOffer (or null when it isn't one). */
export function offerFromInput(input: unknown): RiderOffer | null {
  if (input == null) return NO_OFFER;
  if (typeof input !== "object") return null;
  const { extraCents, note } = input as { extraCents?: unknown; note?: unknown };
  if (typeof extraCents !== "number") return null;
  if (note != null && typeof note !== "string") return null;
  return { extraCents, note: cleanNote(note as string | null | undefined) };
}

/** True when the offer has something to save (an extra or a message). */
export function hasOffer(offer: RiderOffer): boolean {
  return offer.extraCents > 0 || cleanNote(offer.note) !== null;
}

/** "Add S$5 more", capped at S$50. */
export function addStep(currentCents: number): number {
  return Math.min(currentCents + EXTRA_STEP_CENTS, MAX_EXTRA_CENTS);
}

/** Delivery fee + extra: what the shop pays the rider, in cents. */
export function shopPaysRiderCents(deliveryFeeDollars: number | string | null | undefined, extraCents: number): number {
  return toCents(deliveryFeeDollars) + extraCents;
}

type MoneyFields = {
  status: string;
  created_at: string;
  rider_id?: string | null;
  merchant_extra_cents?: number;
  merchant_note?: string | null;
  merchant_realert_count?: number;
};

/** The columns exist on this row (the SQL ran). undefined = not installed. */
export function riderMoneyInstalled(request: { merchant_extra_cents?: number } | null | undefined): boolean {
  return request?.merchant_extra_cents !== undefined;
}

/** The request's offer (0 / no message on a row from before the SQL). */
export function offerOf(request: MoneyFields): RiderOffer {
  return { extraCents: request.merchant_extra_cents ?? 0, note: cleanNote(request.merchant_note) };
}

/** Riders can still be won over: open, no rider yet. Otherwise the offer is locked. */
export function offerEditable(request: MoneyFields): boolean {
  return request.status === "open" && !request.rider_id;
}

/**
 * What the shop's "Request rider" panel starts with: the last extra and
 * message the shop used on this order (e.g. the rider dropped the job), so
 * it doesn't have to type them again. Nothing before that.
 */
export function offerPrefill(requests: MoneyFields[] | null | undefined): RiderOffer {
  const withOffer = (requests ?? []).filter(riderMoneyInstalled);
  const newest = [...withOffer].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];
  return newest ? offerOf(newest) : NO_OFFER;
}

type DbError = { code?: string; message?: string } | null;

/** A friendly message for a set_delivery_extra error. Never shows raw database text. */
export function describeOfferError(error: DbError): string {
  const message = error?.message ?? "";
  if (error?.code === "PGRST202" || error?.code === "42883" || error?.code === "42703" || error?.code === "PGRST204") return RIDER_MONEY_ERRORS.notReady;
  if (message.includes("It can only go up.")) return RIDER_MONEY_ERRORS.lower;
  if (message.includes("The extra and message are locked.")) return RIDER_MONEY_ERRORS.locked;
  if (message.includes("This delivery is no longer open.")) return RIDER_MONEY_ERRORS.notOpen;
  if (message.includes("This delivery was not found.")) return RIDER_MONEY_ERRORS.notFound;
  if (message.includes("between S$0 and S$50")) return RIDER_MONEY_ERRORS.tooHigh;
  if (message.includes("at most 200 characters")) return RIDER_MONEY_ERRORS.noteTooLong;
  return RIDER_MONEY_ERRORS.notSaved;
}

export type SaveOfferResult =
  | { ok: true; extraCents: number; note: string | null; realerted: boolean; realertsLeft: number }
  | { ok: false; message: string };

/** What the shop is told after a save. */
export function savedOfferText(result: Extract<SaveOfferResult, { ok: true }>, raised: boolean): string {
  if (result.realerted) return "Saved. On-duty riders were alerted again.";
  if (raised) return "Saved. Riders see the new amount in their list (they were already alerted 3 times).";
  return "Saved.";
}

/**
 * The shop changes the extra / message while no rider has accepted
 * (set_delivery_extra checks the owner, the lock and the limits again).
 * Never throws; never shows raw database text.
 */
export async function saveRiderOffer(
  client: Pick<SupabaseClient, "rpc">,
  requestId: string,
  offer: RiderOffer,
  floorCents = 0,
): Promise<SaveOfferResult> {
  const problem = offerError(offer, floorCents);
  if (problem) return { ok: false, message: problem };
  try {
    const { data, error } = await client.rpc("set_delivery_extra", {
      p_request: requestId,
      p_extra_cents: offer.extraCents,
      p_note: cleanNote(offer.note),
    });
    if (error) {
      const message = describeOfferError(error);
      if (message === RIDER_MONEY_ERRORS.notSaved) console.error("Rider money: set_delivery_extra failed", error);
      return { ok: false, message };
    }
    const r = (data ?? {}) as { extra_cents?: number; note?: string | null; realerted?: boolean; realerts_left?: number };
    if (typeof r.extra_cents !== "number") return { ok: false, message: RIDER_MONEY_ERRORS.notSaved };
    return { ok: true, extraCents: r.extra_cents, note: r.note ?? null, realerted: Boolean(r.realerted), realertsLeft: r.realerts_left ?? 0 };
  } catch (e) {
    console.error("Rider money: unexpected error", e);
    return { ok: false, message: RIDER_MONEY_ERRORS.notSaved };
  }
}

/**
 * Is the feature installed? One empty read of the new column (the shop may
 * have no request yet to look at). Any error = treat as not installed, so
 * Request rider keeps working exactly as before.
 */
export async function probeRiderMoney(client: Pick<SupabaseClient, "from">): Promise<boolean> {
  try {
    const { error } = await client.from("delivery_requests").select("merchant_extra_cents").limit(1);
    return !error;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The rider's side: get_delivery_job_money
// ---------------------------------------------------------------------------

export interface JobMoney {
  food_subtotal: number | string;
  discount_total: number | string;
  food_total: number | string;
  delivery_fee: number | string;
  /** Food + delivery fee: what the customer pays the shop. Never includes the extra. */
  order_total: number | string;
  merchant_extra_cents: number;
  /** Delivery fee + extra: what the shop pays the rider. */
  rider_earns: number | string;
  merchant_note: string | null;
  item_count: number;
  distance_km: number | string | null;
  ready_at: string | null;
}

export type JobMoneyLoad = { status: "ok"; byId: Record<string, JobMoney> } | { status: "error" };
export type JobMoneyResult = { status: "ok"; money: JobMoney } | { status: "none" } | { status: "error" };

/**
 * One call for every job on screen. A failed call (function not installed,
 * network, permission) is { status: "error" }, never the same as "no row",
 * so the card says the amounts couldn't be loaded instead of hiding them.
 */
export async function loadJobMoney(client: Pick<SupabaseClient, "rpc">, requestIds: string[]): Promise<JobMoneyLoad> {
  if (requestIds.length === 0) return { status: "ok", byId: {} };
  try {
    const { data, error } = await client.rpc("get_delivery_job_money", { p_delivery_request_ids: requestIds });
    if (error || !Array.isArray(data)) {
      console.error("Rider money: get_delivery_job_money failed", error ?? "no rows array");
      return { status: "error" };
    }
    const byId: Record<string, JobMoney> = {};
    for (const { delivery_request_id, ...money } of data as (JobMoney & { delivery_request_id: string })[]) byId[delivery_request_id] = money;
    return { status: "ok", byId };
  } catch (e) {
    console.error("Rider money: get_delivery_job_money failed", e);
    return { status: "error" };
  }
}

export function jobMoneyFor(load: JobMoneyLoad, requestId: string): JobMoneyResult {
  if (load.status === "error") return { status: "error" };
  const money = load.byId[requestId];
  return money ? { status: "ok", money } : { status: "none" };
}

/** "3 items" / "1 item". */
export function itemCountText(count: number): string {
  return `${count} item${count === 1 ? "" : "s"}`;
}

/** "3.2 km from the shop to the drop-off", or null when the order has no distance. */
export function distanceText(km: number | string | null | undefined): string | null {
  if (km === null || km === undefined || km === "") return null;
  const n = Number(km);
  return Number.isFinite(n) && n > 0 ? `${n.toFixed(1)} km from the shop to the drop-off` : null;
}

/** "Delivery fee S$4.50 + Extra S$5.00, paid by the shop". */
export function earnsBreakdown(money: Pick<JobMoney, "delivery_fee" | "merchant_extra_cents">): string {
  return `${RIDER_MONEY_COPY.deliveryFee} ${formatSgd(money.delivery_fee)} + Extra ${formatCents(money.merchant_extra_cents)}, ${RIDER_MONEY_COPY.paidByShop}`;
}
