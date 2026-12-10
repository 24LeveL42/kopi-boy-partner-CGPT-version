import type { SupabaseClient } from "@supabase/supabase-js";
import { READ_TIMEOUT_MS, withTimeout } from "./load-timeout.ts";

/**
 * "Bring customers": a merchant's own referral link (/bring-customers).
 *
 * The database part is installed separately (live). This app only READS,
 * through two functions:
 * - get_my_referral_stats(): ONLY numbers as JSON (enabled, code, waiting,
 *   successes, months_earned, months_granted). No customer name or detail
 *   ever reaches a merchant.
 * - get_my_referral_code(): the merchant's code like KB-AB12 (made on first
 *   use). While the feature is switched off it raises 'referrals_off'
 *   (SQLSTATE 55000): that is the friendly "Coming soon" state, never an error.
 *
 * Nothing here writes to any table.
 *
 * Kept free of Next.js imports so it can be tested with a fake client.
 */

export const BRING_CUSTOMERS_PATH = "/bring-customers";
export const MENU_LABEL = "Bring customers";
export const CODE_RPC = "get_my_referral_code";
export const STATS_RPC = "get_my_referral_stats";
export const SHARE_BASE_URL = "https://kopi-boy.com/r/";

export const PAGE_TITLE = "Bring customers";
export const NOT_MERCHANT_MESSAGE = "This page is for merchants";
export const COMING_SOON_TITLE = "Coming soon";
export const COMING_SOON_MESSAGE = "Coming soon: your own link to bring your regulars to Kopi Boy";

/**
 * The agreed wording, kept exactly as written. The numbers (5 counted
 * customers, up to 6 extra months, $10 first order) match the agreed
 * settings; get_my_referral_stats does not return them, so they are not
 * read from the database.
 */
export const EXPLANATION =
  "Bring your regulars. Share your link. When a new customer signs up with it and finishes their first order of $10 or more (food only, at any Kopi Boy shop except yours), it counts. Every 5 counted customers adds 1 extra month to your free period, up to 6 extra months. Kopi Boy never holds or pays you any money for this, checks every referral, and may refuse fake sign-ups.";

export const TILES = [
  { key: "waiting", label: "Waiting", note: "Waiting = signed up, no qualifying order yet" },
  { key: "successes", label: "Counted", note: "Counted = signed up and finished a qualifying first order" },
  { key: "monthsEarned", label: "Months earned", note: "Months earned = extra free months your counted customers have earned" },
  { key: "monthsGranted", label: "Months granted", note: "Months granted = extra free months already added to your free period" },
] as const;

export interface ReferralStats {
  waiting: number;
  successes: number;
  monthsEarned: number;
  monthsGranted: number;
}

/** A referral code as the app accepts it: letters, digits and dashes, e.g. KB-AB12. */
export function normalizeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9-]{1,31}$/.test(code) ? code : null;
}

export function shareLink(code: string): string {
  return `${SHARE_BASE_URL}${encodeURIComponent(code)}`;
}

export function shareMessage(code: string): string {
  return `Order my food on Kopi Boy! Sign up with my link and get your meals from me and other home cooks nearby: ${shareLink(code)}`;
}

export function whatsappUrl(code: string): string {
  return `https://wa.me/?text=${encodeURIComponent(shareMessage(code))}`;
}

function count(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Reads the stats JSON. Only the known number fields are kept: anything
 * else the function might return is dropped, so it can never be shown.
 */
export function parseStats(raw: unknown): { enabled: boolean; code: string | null; stats: ReferralStats } | null {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) value = value[0];
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    code: normalizeCode(v.code),
    stats: {
      waiting: count(v.waiting),
      successes: count(v.successes),
      monthsEarned: count(v.months_earned),
      monthsGranted: count(v.months_granted),
    },
  };
}

type DbError = { code?: string; message?: string; details?: string; hint?: string };

/** The feature is switched off: 'referrals_off' / SQLSTATE 55000. */
export function isReferralsOff(error: DbError | null | undefined): boolean {
  if (!error) return false;
  return error.code === "55000" || /referrals_off/i.test(`${error.message ?? ""} ${error.details ?? ""} ${error.hint ?? ""}`);
}

/** The function isn't there (not installed on this database): shown as "Coming soon" too. */
function isMissingFunction(error: DbError): boolean {
  return error.code === "PGRST202" || error.code === "42883" || /could not find the function/i.test(error.message ?? "");
}

export type BringCustomersState =
  | { kind: "not-merchant" }
  /** Couldn't read the profile or the numbers (network, timeout): "Try again". */
  | { kind: "error" }
  /** Feature switched off (or not installed): the friendly "Coming soon" card. */
  | { kind: "off" }
  | { kind: "on"; code: string; stats: ReferralStats };

type Client = Pick<SupabaseClient, "from" | "rpc">;

/**
 * Everything /bring-customers shows for a signed-in user. Never throws.
 * A non-merchant is turned away before any referral function is called.
 * When the stats say the feature is off, the code function isn't called
 * at all (so no code is made while it is off).
 */
export async function loadBringCustomers(client: Client, userId: string, timeoutMs: number = READ_TIMEOUT_MS): Promise<BringCustomersState> {
  try {
    const profile = await withTimeout(
      async (signal) => client.from("profiles").select("role").eq("id", userId).abortSignal(signal).maybeSingle<{ role: string }>(),
      timeoutMs,
    );
    if (profile.error) return { kind: "error" };
    if (profile.data?.role !== "cook") return { kind: "not-merchant" };
  } catch {
    return { kind: "error" };
  }

  try {
    const stats = await withTimeout(async (signal) => client.rpc(STATS_RPC).abortSignal(signal), timeoutMs);
    if (stats.error) return isReferralsOff(stats.error) || isMissingFunction(stats.error) ? { kind: "off" } : { kind: "error" };
    const parsed = parseStats(stats.data);
    if (!parsed) return { kind: "error" };
    if (!parsed.enabled) return { kind: "off" };

    const codeResult = await withTimeout(async (signal) => client.rpc(CODE_RPC).abortSignal(signal), timeoutMs);
    if (codeResult.error) return isReferralsOff(codeResult.error) || isMissingFunction(codeResult.error) ? { kind: "off" } : { kind: "error" };
    const code = normalizeCode(codeResult.data) ?? parsed.code;
    if (!code) return { kind: "error" };
    return { kind: "on", code, stats: parsed.stats };
  } catch {
    return { kind: "error" };
  }
}
