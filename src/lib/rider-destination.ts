/**
 * The drop-off a rider sees BEFORE the shop hands over the food: the postal
 * code and the street name, e.g. "090001 · Telok Blangah Crescent", with a
 * note that the rest comes later. Shown on open job cards and on the rider's
 * own accepted job until "Handed to rider"; after that the full address flow
 * (rider-dropoff.ts) takes over exactly as before.
 *
 * The postal code comes from get_delivery_job_destination
 * (docs/supabase-rider-postal.sql); the street from OneMap's street name
 * field, looked up from the postal code on the server (street-cache.ts). The
 * block number, unit, notes, phone and customer name are never part of it.
 * Kept free of React/Next.js imports so it can be tested with node --test.
 */

export const DESTINATION_NOTE = "You'll see the full address (block, unit and notes) after the shop hands you the food.";

/** Most request ids one load may ask about (the open-jobs feed is one call). */
export const MAX_DESTINATION_IDS = 50;

export interface JobDestination {
  postalCode: string;
  /** OneMap's street name as it came (capitals), or null when it isn't known. */
  street: string | null;
}

/**
 * "error" = the destinations couldn't be loaded (SQL not installed yet,
 * network, signed out): cards then show what they showed before this
 * feature, the postal sector. Never a raw error.
 */
export type JobDestinationLoad =
  | { status: "ok"; byId: Record<string, JobDestination> }
  | { status: "error" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPostalCode(value: unknown): value is string {
  return typeof value === "string" && /^\d{6}$/.test(value);
}

/** Unique, well-formed request ids, at most MAX_DESTINATION_IDS. Anything else is dropped. */
export function cleanRequestIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && UUID.test(id)) seen.add(id.toLowerCase());
    if (seen.size >= MAX_DESTINATION_IDS) break;
  }
  return [...seen];
}

/**
 * "TELOK BLANGAH CRESCENT" -> "Telok Blangah Crescent";
 * "ST. GEORGE'S ROAD" -> "St. George's Road". Null for nothing usable.
 */
export function formatStreetName(raw: string | null | undefined): string | null {
  const street = raw?.replace(/\s+/g, " ").trim();
  if (!street || street.toUpperCase() === "NIL" || street.length > 100) return null;
  return street.toLowerCase().replace(/(^|[\s\-/(])([a-z])/g, (_, before: string, letter: string) => before + letter.toUpperCase());
}

/** "090001 · Telok Blangah Crescent", or just "090001" when the street isn't known. */
export function destinationLabel(destination: JobDestination): string {
  const street = formatStreetName(destination.street);
  return street ? `${destination.postalCode} · ${street}` : destination.postalCode;
}

/** One request's destination out of a load, or null (no row, no postal code, or the load failed). */
export function destinationFor(load: JobDestinationLoad, requestId: string): JobDestination | null {
  if (load.status !== "ok") return null;
  return load.byId[requestId.toLowerCase()] ?? null;
}

type DestinationRow = { delivery_request_id?: unknown; customer_postal_code?: unknown };

/** The postal codes in get_delivery_job_destination's rows (valid ones only, once each). */
export function postalCodesOf(rows: DestinationRow[]): string[] {
  return [...new Set(rows.map((r) => r.customer_postal_code).filter(isPostalCode))];
}

/**
 * Rows plus remembered streets -> destinations keyed by request id. A row
 * without a valid postal code gets no destination (the card falls back to
 * the postal sector, as before).
 */
export function toDestinations(rows: DestinationRow[], streets: Record<string, string | null>): Record<string, JobDestination> {
  const byId: Record<string, JobDestination> = {};
  for (const row of rows) {
    if (typeof row.delivery_request_id !== "string" || !isPostalCode(row.customer_postal_code)) continue;
    byId[row.delivery_request_id.toLowerCase()] = {
      postalCode: row.customer_postal_code,
      street: streets[row.customer_postal_code] ?? null,
    };
  }
  return byId;
}

export const DESTINATIONS_URL = "/api/rider/destinations";

/**
 * The destinations for these jobs, from POST /api/rider/destinations. Never
 * throws: anything that goes wrong is { status: "error" }, and the cards then
 * show the postal sector, as before this feature.
 */
export async function fetchJobDestinations(
  requestIds: string[],
  fetcher: typeof fetch = fetch,
): Promise<JobDestinationLoad> {
  const ids = cleanRequestIds(requestIds);
  if (ids.length === 0) return { status: "ok", byId: {} };
  try {
    const res = await fetcher(DESTINATIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
      cache: "no-store",
    });
    const body = (await res.json().catch(() => null)) as { status?: unknown; byId?: unknown } | null;
    if (!res.ok || body?.status !== "ok" || !body.byId || typeof body.byId !== "object") return { status: "error" };
    const byId: Record<string, JobDestination> = {};
    for (const [id, value] of Object.entries(body.byId as Record<string, { postalCode?: unknown; street?: unknown }>)) {
      if (!value || !isPostalCode(value.postalCode)) continue;
      byId[id.toLowerCase()] = { postalCode: value.postalCode, street: typeof value.street === "string" ? value.street : null };
    }
    return { status: "ok", byId };
  } catch {
    return { status: "error" };
  }
}
