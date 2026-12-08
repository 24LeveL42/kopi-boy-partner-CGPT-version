"use server";

import { createClient } from "@/lib/supabase/server";
import { requestRiderAs, type RequestRiderResult } from "@/lib/rider-request";
import { RIDER_MONEY_ERRORS, offerFromInput, type RiderOffer } from "@/lib/rider-money";

/**
 * Server Actions are reachable by direct POST, so the kitchen is always the
 * session's user — never an id sent by the browser — and the time check uses
 * the server's clock.
 */
// offer: the shop's "Extra for the rider" and message to riders (optional).
// Checked again here, and by the database's limits, whatever the browser sent.
export async function requestRider(orderId: string, offer?: RiderOffer | null): Promise<RequestRiderResult> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return { ok: false, error: "You're signed out. Please sign in again." };

  const cleanOffer = offerFromInput(offer);
  if (!cleanOffer) return { ok: false, error: RIDER_MONEY_ERRORS.notANumber };
  return requestRiderAs(supabase, data.user.id, String(orderId ?? ""), Date.now(), cleanOffer);
}
