import type { SupabaseClient } from "@supabase/supabase-js";
import { businessUenProblem, normalizeBusinessUen, asksForBusinessUen } from "./business-uen.ts";

/**
 * The business UEN in Kitchen Setup, for shops whose approved application
 * isn't Home Cook (e.g. a shop Kopi Boy set up and the owner claimed without
 * a UEN). The UEN is OPTIONAL for every category and never blocks going live
 * (Kopi Boy Boss docs/supabase-uen-optional.sql); PayNow is what a shop needs
 * to go live. The owner may add it with set_my_business_uen(p_uen), which
 * works only while the kitchen is not live; after that, HQ adds or changes
 * it. Kept free of React/Next.js so it can be tested.
 */

export const KITCHEN_UEN_COPY = {
  title: "Business UEN (optional)",
  why: "If your business is registered, you can add your UEN here. Your shop can go live without it.",
  label: "Business Registration Number (UEN)",
  placeholder: "e.g. 53123456X or 201912345K",
  savedLabel: "Business Registration Number (UEN)",
  notAdded: "Not added",
  lockedNote: "Message Kopi Boy HQ to add or change it.",
  /** Top of the form when a typed UEN wasn't accepted: nothing was saved. */
  notSaved: "Nothing was saved yet: please check your UEN, or clear the box to save without it (it's optional).",
  /** On the claim page, for these shops. */
  claimLine: "Your UEN is optional: you can add it in Kitchen Setup.",
  rpcFailed: "We couldn't save your UEN. Please check it and try again.",
} as const;

export type KitchenUenState =
  /** Home Cook, or no approved application: nothing changes. */
  | { kind: "not-needed" }
  /** Can carry a UEN, none saved, kitchen not live: show the optional field. */
  | { kind: "missing" }
  /** UEN saved, kitchen not live yet. */
  | { kind: "saved"; uen: string }
  /** Kitchen is live: read-only, HQ changes it. */
  | { kind: "locked"; uen: string | null };

export function kitchenUenState({
  approvedApp,
  kitchenUen,
  isLive,
}: {
  /** The latest APPROVED cook application; null if there is none. A null type isn't Home Cook, so it can carry a UEN. */
  approvedApp: { business_type: string | null } | null;
  kitchenUen: string | null | undefined;
  isLive: boolean;
}): KitchenUenState {
  if (!approvedApp || !asksForBusinessUen(approvedApp.business_type ?? "")) return { kind: "not-needed" };
  const uen = kitchenUen?.trim() || null;
  if (isLive) return { kind: "locked", uen };
  return uen ? { kind: "saved", uen } : { kind: "missing" };
}

type RpcError = { message?: string; details?: string; code?: string } | null;
export type UenRpc = (fn: "set_my_business_uen", args: { p_uen: string }) => PromiseLike<{ data: unknown; error: RpcError }>;

export type UenStepResult =
  /** Go on with the save (and go live). `savedUen` when a UEN was just added. */
  | { ok: true; savedUen?: string }
  /** A typed UEN wasn't accepted: nothing is saved; `error` goes under the UEN field. */
  | { ok: false; error: string };

/**
 * Runs before anything is written. Only a "missing" UEN with something typed
 * does anything: it's checked with the same rule as the application form,
 * then saved with set_my_business_uen (its plain-words error is shown as is).
 * An empty box never stops the save, and never stops going live.
 */
export async function runUenStep(state: KitchenUenState, input: string, rpc: UenRpc): Promise<UenStepResult> {
  if (state.kind !== "missing") return { ok: true };
  const uen = normalizeBusinessUen(input);
  if (!uen) return { ok: true };
  // Any non-Home Cook type gives the same format check.
  const problem = businessUenProblem("Hawker", uen);
  if (problem) return { ok: false, error: problem };
  try {
    const { data, error } = await rpc("set_my_business_uen", { p_uen: uen });
    if (error) {
      console.error("KitchenSetupForm: set_my_business_uen failed", error);
      return { ok: false, error: error.message?.trim() || error.details?.trim() || KITCHEN_UEN_COPY.rpcFailed };
    }
    return { ok: true, savedUen: typeof data === "string" && data.trim() ? data.trim() : uen };
  } catch (e) {
    console.error("KitchenSetupForm: set_my_business_uen threw", e);
    return { ok: false, error: KITCHEN_UEN_COPY.rpcFailed };
  }
}


/**
 * The latest approved cook application (its business_type), by the same rule as
 * the database's approved_business_uen(): reviewed_at desc (nulls last), then
 * created_at desc. { ok: false } when it couldn't be read.
 */
export async function loadApprovedBusinessType(
  client: Pick<SupabaseClient, "from">,
  userId: string,
  signal: AbortSignal,
): Promise<{ ok: true; approvedApp: { business_type: string | null } | null } | { ok: false }> {
  const { data, error } = await client
    .from("cook_applications")
    .select("business_type")
    .eq("user_id", userId)
    .eq("status", "approved")
    .order("reviewed_at", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .abortSignal(signal)
    .maybeSingle<{ business_type: string | null }>();
  if (error) {
    console.error("Kitchen page: couldn't load the approved application", error);
    return { ok: false };
  }
  return { ok: true, approvedApp: data ? { business_type: data.business_type ?? null } : null };
}

/**
 * The claim page's "Your UEN is optional…" line: a shop that isn't Home Cook
 * and has no UEN yet. The preview carries the kitchen category (set by HQ
 * from the application type), not the application itself.
 */
export function claimShowsUenLine(shop: { category: string; business_uen: string | null }): boolean {
  return shop.category !== "home-cook" && !shop.business_uen?.trim();
}
