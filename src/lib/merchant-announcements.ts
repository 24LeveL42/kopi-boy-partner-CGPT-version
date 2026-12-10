import type { SupabaseClient } from "@supabase/supabase-js";
import { READ_TIMEOUT_MS, withTimeout } from "./load-timeout.ts";
import { formatSgtDateTime, isAnnouncementId } from "./rider-announcements.ts";

/**
 * Merchant announcements (tables public.merchant_announcements and
 * public.merchant_announcement_dismissals, installed separately by Boss's
 * docs/supabase-merchant-announcements.sql).
 *
 * - RLS gives an approved, active merchant only PUBLISHED announcements
 *   meant for them (all / live / not live yet); any other id simply returns
 *   no row. Applicants who aren't approved see none.
 * - A merchant can only READ their own dismissal rows. The ONLY write is the
 *   RPC public.dismiss_merchant_announcement(p_announcement_id), which
 *   returns the dismissal time (the first one, if called again). Nothing
 *   here ever inserts into merchant_announcement_dismissals.
 * - Dismissing only moves an announcement to "Past announcements"; it stays
 *   readable.
 *
 * The Markdown subset, Singapore time and the id check are shared with the
 * rider announcements (rider-announcements.ts).
 *
 * Kept free of Next.js imports so it can be tested with a fake client.
 */

export const MERCHANT_ANNOUNCEMENTS_TABLE = "merchant_announcements";
export const DISMISSALS_TABLE = "merchant_announcement_dismissals";
export const DISMISS_RPC = "dismiss_merchant_announcement";

export const DISMISS_BUTTON_LABEL = "Dismiss";
export const NOT_MERCHANT_MESSAGE = "This page is for merchants";
export const NOT_AVAILABLE_MESSAGE = "This announcement isn't available.";
export const DISMISS_FAILED_MESSAGE = "Couldn't dismiss it. Please check your connection and try again.";
export const LIST_TITLE = "Announcements";
export const PAST_TITLE = "Past announcements";
export const NOTHING_NEW_MESSAGE = "No new announcements.";
export const NOTHING_PAST_MESSAGE = "Announcements you dismiss will appear here.";

export interface MerchantAnnouncement {
  id: string;
  title: string;
  body: string | null;
  published_at: string | null;
}

export const MERCHANT_ANNOUNCEMENTS_PATH = "/merchant-announcements";

export function merchantAnnouncementPath(id: string): string {
  return `${MERCHANT_ANNOUNCEMENTS_PATH}/${encodeURIComponent(id)}`;
}

export function dismissedLine(iso: string): string {
  return `Dismissed on ${formatSgtDateTime(iso)}`;
}

type Reader = Pick<SupabaseClient, "from">;

/** profiles.role of the signed-in user, or "error" when it couldn't be read. */
async function roleOf(client: Reader, userId: string, timeoutMs: number): Promise<string | null | "error"> {
  try {
    const { data, error } = await withTimeout(
      async (signal) => client.from("profiles").select("role").eq("id", userId).abortSignal(signal).maybeSingle<{ role: string }>(),
      timeoutMs,
    );
    if (error) return "error";
    return data?.role ?? null;
  } catch {
    return "error";
  }
}

/* ------------------------------------------------------------------ */
/* One announcement: /merchant-announcements/[id]                       */
/* ------------------------------------------------------------------ */

export type MerchantAnnouncementPageState =
  | { kind: "not-merchant" }
  /** Wrong id, not published, not for this merchant, or the table isn't there yet. */
  | { kind: "unavailable" }
  /** The profile couldn't be read: the page offers "Try again". */
  | { kind: "error" }
  | { kind: "ok"; announcement: MerchantAnnouncement; dismissedAt: string | null };

/**
 * Everything /merchant-announcements/[id] shows for a signed-in user. Never
 * throws: any failure reading the announcement (missing table included) is
 * "unavailable"; a failed dismissal read just shows the button (the RPC
 * returns the first time anyway).
 */
export async function loadMerchantAnnouncementPage(
  client: Reader,
  userId: string,
  id: string,
  timeoutMs: number = READ_TIMEOUT_MS,
): Promise<MerchantAnnouncementPageState> {
  const role = await roleOf(client, userId, timeoutMs);
  if (role === "error") return { kind: "error" };
  if (role !== "cook") return { kind: "not-merchant" };
  if (!isAnnouncementId(id)) return { kind: "unavailable" };

  try {
    const [announcement, dismissal] = await withTimeout(
      (signal) =>
        Promise.all([
          client
            .from(MERCHANT_ANNOUNCEMENTS_TABLE)
            .select("id, title, body, published_at")
            .eq("id", id)
            .abortSignal(signal)
            .maybeSingle<MerchantAnnouncement>(),
          client
            .from(DISMISSALS_TABLE)
            .select("dismissed_at")
            .eq("announcement_id", id)
            .eq("merchant_id", userId)
            .abortSignal(signal)
            .maybeSingle<{ dismissed_at: string }>(),
        ]),
      timeoutMs,
    );
    if (announcement.error || !announcement.data) return { kind: "unavailable" };
    const dismissedAt = !dismissal.error && typeof dismissal.data?.dismissed_at === "string" ? dismissal.data.dismissed_at : null;
    return { kind: "ok", announcement: announcement.data, dismissedAt };
  } catch {
    return { kind: "unavailable" };
  }
}

/* ------------------------------------------------------------------ */
/* Dismiss: the RPC only                                                */
/* ------------------------------------------------------------------ */

export type DismissResult = { ok: true; dismissedAt: string } | { ok: false };

/**
 * Calls public.dismiss_merchant_announcement. Calling it twice returns the
 * first time, so a retry is always safe. This is the only write; the
 * dismissals table is never written to directly.
 */
export async function dismissMerchantAnnouncement(client: Pick<SupabaseClient, "rpc">, id: string): Promise<DismissResult> {
  if (!isAnnouncementId(id)) return { ok: false };
  try {
    const { data, error } = await client.rpc(DISMISS_RPC, { p_announcement_id: id });
    if (error || typeof data !== "string" || Number.isNaN(Date.parse(data))) return { ok: false };
    return { ok: true, dismissedAt: data };
  } catch {
    return { ok: false };
  }
}

/* ------------------------------------------------------------------ */
/* The list: new and past                                               */
/* ------------------------------------------------------------------ */

export type ListedAnnouncement = Pick<MerchantAnnouncement, "id" | "title" | "published_at"> & { dismissedAt: string | null };

const publishedTime = (a: Pick<MerchantAnnouncement, "published_at">) => {
  const t = a.published_at ? Date.parse(a.published_at) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
};

/** Newest first, split into not dismissed (new) and dismissed (past). Bad ids are dropped. */
export function splitAnnouncements(
  announcements: readonly Pick<MerchantAnnouncement, "id" | "title" | "published_at">[] | null | undefined,
  dismissals: readonly { announcement_id: string; dismissed_at: string }[] | null | undefined,
): { current: ListedAnnouncement[]; past: ListedAnnouncement[] } {
  const dismissedAt = new Map((dismissals ?? []).map((d) => [d.announcement_id, d.dismissed_at]));
  const rows = (announcements ?? [])
    .filter((a) => isAnnouncementId(a.id))
    .map((a) => ({ id: a.id, title: a.title, published_at: a.published_at, dismissedAt: dismissedAt.get(a.id) ?? null }))
    .sort((a, b) => publishedTime(b) - publishedTime(a));
  return { current: rows.filter((a) => !a.dismissedAt), past: rows.filter((a) => a.dismissedAt) };
}

export type MerchantAnnouncementListState =
  | { kind: "not-merchant" }
  | { kind: "error" }
  | { kind: "ok"; current: ListedAnnouncement[]; past: ListedAnnouncement[] };

/**
 * The /merchant-announcements list. RLS returns only what this merchant may
 * see. A missing table (not installed yet) is an empty list, not an error.
 */
export async function loadMerchantAnnouncementList(
  client: Reader,
  userId: string,
  timeoutMs: number = READ_TIMEOUT_MS,
): Promise<MerchantAnnouncementListState> {
  const role = await roleOf(client, userId, timeoutMs);
  if (role === "error") return { kind: "error" };
  if (role !== "cook") return { kind: "not-merchant" };
  try {
    const [announcements, dismissals] = await withTimeout(
      (signal) =>
        Promise.all([
          client
            .from(MERCHANT_ANNOUNCEMENTS_TABLE)
            .select("id, title, published_at")
            .order("published_at", { ascending: false })
            .limit(100)
            .abortSignal(signal)
            .returns<Pick<MerchantAnnouncement, "id" | "title" | "published_at">[]>(),
          client
            .from(DISMISSALS_TABLE)
            .select("announcement_id, dismissed_at")
            .eq("merchant_id", userId)
            .abortSignal(signal)
            .returns<{ announcement_id: string; dismissed_at: string }[]>(),
        ]),
      timeoutMs,
    );
    if (announcements.error) {
      return isMissingTable(announcements.error) ? { kind: "ok", current: [], past: [] } : { kind: "error" };
    }
    if (dismissals.error) return { kind: "error" };
    return { kind: "ok", ...splitAnnouncements(announcements.data, dismissals.data) };
  } catch {
    return { kind: "error" };
  }
}

function isMissingTable(error: { code?: string; message?: string }): boolean {
  return error.code === "42P01" || error.code === "PGRST205" || /does not exist|could not find/i.test(error.message ?? "");
}

/* ------------------------------------------------------------------ */
/* The dashboard banner                                                 */
/* ------------------------------------------------------------------ */

/** newest/count: not dismissed yet. pastCount: dismissed (for the quiet "Past announcements" link). */
export type MerchantBanner = { newest: ListedAnnouncement | null; count: number; pastCount: number };

/**
 * For the merchant dashboard banner: the newest announcement not yet
 * dismissed, how many there are, and how many are past. Null when there is
 * nothing at all, and on any failure (missing tables, network, timeout): the
 * banner just doesn't show.
 */
export async function loadMerchantBanner(client: Reader, timeoutMs: number = READ_TIMEOUT_MS): Promise<MerchantBanner | null> {
  try {
    const [announcements, dismissals] = await withTimeout(
      (signal) =>
        Promise.all([
          client
            .from(MERCHANT_ANNOUNCEMENTS_TABLE)
            .select("id, title, published_at")
            .order("published_at", { ascending: false })
            .limit(50)
            .abortSignal(signal)
            .returns<Pick<MerchantAnnouncement, "id" | "title" | "published_at">[]>(),
          client
            .from(DISMISSALS_TABLE)
            .select("announcement_id, dismissed_at")
            .abortSignal(signal)
            .returns<{ announcement_id: string; dismissed_at: string }[]>(),
        ]),
      timeoutMs,
    );
    if (announcements.error || dismissals.error) return null;
    const { current, past } = splitAnnouncements(announcements.data, dismissals.data);
    if (current.length === 0 && past.length === 0) return null;
    return { newest: current[0] ?? null, count: current.length, pastCount: past.length };
  } catch {
    return null;
  }
}

export function bannerLabel(count: number): string {
  return count > 1 ? `${count} new announcements` : "New announcement";
}
