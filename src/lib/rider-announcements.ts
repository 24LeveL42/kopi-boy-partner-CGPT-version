import type { SupabaseClient } from "@supabase/supabase-js";
import { safeRedirectPath } from "./safe-redirect.ts";
import { READ_TIMEOUT_MS, withTimeout } from "./load-timeout.ts";

/**
 * Rider announcements (tables public.rider_announcements and
 * public.rider_announcement_acks, installed separately).
 *
 * - RLS gives a rider only PUBLISHED announcements meant for them; any other
 *   id simply returns no row.
 * - A rider can only READ their own ack rows. The ONLY write is the RPC
 *   public.acknowledge_rider_announcement(p_announcement_id), which returns
 *   the acknowledgement time (the first one, if called again). Nothing here
 *   ever inserts into rider_announcement_acks.
 *
 * Kept free of Next.js imports so it can be tested with a fake client.
 */

export const ANNOUNCEMENTS_TABLE = "rider_announcements";
export const ACKS_TABLE = "rider_announcement_acks";
export const ACKNOWLEDGE_RPC = "acknowledge_rider_announcement";

/** The button label: exactly this, nothing added. */
export const ACK_BUTTON_LABEL = "I HAVE READ & ACKNOWLEDGED";
export const NOT_RIDER_MESSAGE = "This page is for riders";
export const NOT_AVAILABLE_MESSAGE = "This announcement isn't available.";
export const ACK_FAILED_MESSAGE = "Couldn't save your acknowledgement. Please check your connection and try again.";

export interface RiderAnnouncement {
  id: string;
  title: string;
  body: string | null;
  published_at: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAnnouncementId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function announcementPath(id: string): string {
  return `/announcements/${encodeURIComponent(id)}`;
}

/**
 * Where a signed-out visitor is sent: the existing sign-in page, carrying
 * this page as ?next= (the login page and /auth/callback check it again with
 * safeRedirectPath). Only an internal path is ever carried; anything else
 * becomes plain /login, which lands on "/".
 */
export function loginPathFor(returnTo: unknown): string {
  const safe = safeRedirectPath(returnTo, "/");
  return safe === "/" ? "/login" : `/login?next=${encodeURIComponent(safe)}`;
}

/* ------------------------------------------------------------------ */
/* Markdown subset: # ## ### headings, **bold**, blank-line paragraphs */
/* ------------------------------------------------------------------ */

export type InlinePart = { kind: "text" | "bold"; text: string };
export type BodyBlock =
  | { kind: "h1" | "h2" | "h3"; parts: InlinePart[] }
  /** One entry per source line; lines inside a paragraph keep their breaks. */
  | { kind: "p"; lines: InlinePart[][] };

const BOLD = /\*\*(.+?)\*\*/g;

/** Plain text and **bold** runs. Everything is text: nothing is ever read as HTML. */
export function parseInline(text: string): InlinePart[] {
  const out: InlinePart[] = [];
  let last = 0;
  for (const m of text.matchAll(BOLD)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    out.push({ kind: "bold", text: m[1] });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

const HEADING = /^(#{1,3})\s+(.*)$/;

export function parseAnnouncementBody(source: string | null | undefined): BodyBlock[] {
  if (typeof source !== "string") return [];
  const blocks: BodyBlock[] = [];
  let para: InlinePart[][] | null = null;
  const flush = () => {
    if (para && para.length > 0) blocks.push({ kind: "p", lines: para });
    para = null;
  };
  for (const raw of source.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (line === "") {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length as 1 | 2 | 3;
      blocks.push({ kind: `h${level}`, parts: parseInline(heading[2].trim()) });
      continue;
    }
    (para ??= []).push(parseInline(line));
  }
  flush();
  return blocks;
}

/* ------------------------------------------------------------------ */
/* Singapore time                                                       */
/* ------------------------------------------------------------------ */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Singapore is UTC+8 all year (no daylight saving). */
const SGT_OFFSET_MS = 8 * 3_600_000;

/**
 * "3 Dec 2026, 4:05 pm" in Singapore time whatever the device's zone.
 * Built by hand (not Intl) so the server and the browser print exactly the
 * same text.
 */
export function formatSgtDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const d = new Date(ms + SGT_OFFSET_MS);
  const h24 = d.getUTCHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${h12}:${mm} ${h24 < 12 ? "am" : "pm"}`;
}

export function acknowledgedLine(iso: string): string {
  return `Acknowledged on ${formatSgtDateTime(iso)}`;
}

/* ------------------------------------------------------------------ */
/* The page                                                             */
/* ------------------------------------------------------------------ */

export type AnnouncementPageState =
  | { kind: "not-rider" }
  /** Wrong id, not published, not for this rider, or the table isn't there yet. */
  | { kind: "unavailable" }
  /** The profile couldn't be read: the page offers "Try again". */
  | { kind: "error" }
  | { kind: "ok"; announcement: RiderAnnouncement; acknowledgedAt: string | null };

type Reader = Pick<SupabaseClient, "from">;

/**
 * Everything /announcements/[id] shows for a signed-in user. Never throws:
 * any failure reading the announcement (missing table included) is
 * "unavailable"; a failed ack read just shows the button (the RPC returns the
 * first time anyway).
 */
export async function loadAnnouncementPage(
  client: Reader,
  userId: string,
  id: string,
  timeoutMs: number = READ_TIMEOUT_MS,
): Promise<AnnouncementPageState> {
  let role: string | null;
  try {
    const { data, error } = await withTimeout(
      async (signal) => client.from("profiles").select("role").eq("id", userId).abortSignal(signal).maybeSingle<{ role: string }>(),
      timeoutMs,
    );
    if (error) return { kind: "error" };
    role = data?.role ?? null;
  } catch {
    return { kind: "error" };
  }
  if (role !== "rider") return { kind: "not-rider" };
  if (!isAnnouncementId(id)) return { kind: "unavailable" };

  try {
    const [announcement, ack] = await withTimeout(
      (signal) =>
        Promise.all([
          client
            .from(ANNOUNCEMENTS_TABLE)
            .select("id, title, body, published_at")
            .eq("id", id)
            .abortSignal(signal)
            .maybeSingle<RiderAnnouncement>(),
          client
            .from(ACKS_TABLE)
            .select("acknowledged_at")
            .eq("announcement_id", id)
            .eq("rider_id", userId)
            .abortSignal(signal)
            .maybeSingle<{ acknowledged_at: string }>(),
        ]),
      timeoutMs,
    );
    if (announcement.error || !announcement.data) return { kind: "unavailable" };
    const acknowledgedAt = !ack.error && typeof ack.data?.acknowledged_at === "string" ? ack.data.acknowledged_at : null;
    return { kind: "ok", announcement: announcement.data, acknowledgedAt };
  } catch {
    return { kind: "unavailable" };
  }
}

/* ------------------------------------------------------------------ */
/* Acknowledge: the RPC only                                            */
/* ------------------------------------------------------------------ */

export type AcknowledgeResult = { ok: true; acknowledgedAt: string } | { ok: false };

/**
 * Calls public.acknowledge_rider_announcement. Calling it twice returns the
 * first time, so a retry is always safe. This is the only write; the acks
 * table is never written to directly.
 */
export async function acknowledgeAnnouncement(client: Pick<SupabaseClient, "rpc">, id: string): Promise<AcknowledgeResult> {
  if (!isAnnouncementId(id)) return { ok: false };
  try {
    const { data, error } = await client.rpc(ACKNOWLEDGE_RPC, { p_announcement_id: id });
    if (error || typeof data !== "string" || Number.isNaN(Date.parse(data))) return { ok: false };
    return { ok: true, acknowledgedAt: data };
  } catch {
    return { ok: false };
  }
}

/* ------------------------------------------------------------------ */
/* The home banner                                                      */
/* ------------------------------------------------------------------ */

export type BannerAnnouncement = Pick<RiderAnnouncement, "id" | "title" | "published_at">;

/** The newest announcement not yet acknowledged, or null. */
export function pickUnacknowledged(
  announcements: readonly BannerAnnouncement[] | null | undefined,
  acknowledgedIds: Iterable<string> | null | undefined,
): BannerAnnouncement | null {
  if (!announcements || announcements.length === 0) return null;
  const acked = new Set(acknowledgedIds ?? []);
  const time = (a: BannerAnnouncement) => {
    const t = a.published_at ? Date.parse(a.published_at) : NaN;
    return Number.isNaN(t) ? -Infinity : t;
  };
  const open = announcements.filter((a) => isAnnouncementId(a.id) && !acked.has(a.id));
  if (open.length === 0) return null;
  return open.reduce((best, a) => (time(a) > time(best) ? a : best));
}

/**
 * For the rider home banner. RLS returns only published announcements meant
 * for this rider. Any failure (missing tables, network, timeout) is null:
 * the banner just doesn't show.
 */
export async function loadUnacknowledgedAnnouncement(
  client: Reader,
  timeoutMs: number = READ_TIMEOUT_MS,
): Promise<BannerAnnouncement | null> {
  try {
    const [announcements, acks] = await withTimeout(
      (signal) =>
        Promise.all([
          client
            .from(ANNOUNCEMENTS_TABLE)
            .select("id, title, published_at")
            .order("published_at", { ascending: false })
            .limit(50)
            .abortSignal(signal)
            .returns<BannerAnnouncement[]>(),
          client.from(ACKS_TABLE).select("announcement_id").abortSignal(signal).returns<{ announcement_id: string }[]>(),
        ]),
      timeoutMs,
    );
    if (announcements.error || acks.error) return null;
    return pickUnacknowledged(announcements.data, (acks.data ?? []).map((a) => a.announcement_id));
  } catch {
    return null;
  }
}
