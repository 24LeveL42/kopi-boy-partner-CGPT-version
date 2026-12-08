/**
 * The work behind POST /api/rider/destinations: who may see which postal code
 * is decided by the database (get_delivery_job_destination, run with the
 * rider's own session, so its rules apply exactly), then the street names
 * come from the remembered-streets resolver (street-cache.ts).
 *
 * Postal codes only ever come from that function's rows, never from the
 * request, so nobody can use this to look up arbitrary addresses.
 * Kept free of Next.js imports so it can be tested with node --test.
 */
import { cleanRequestIds, postalCodesOf, toDestinations, type JobDestinationLoad } from "./rider-destination.ts";
import type { StreetResolver } from "./street-cache.ts";

export interface DestinationSession {
  auth: { getUser(): Promise<{ data: { user: { id: string } | null } }> };
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { code?: string } | null }>;
}

export async function loadDestinationsFor(
  session: DestinationSession,
  resolver: StreetResolver,
  requestIds: unknown,
): Promise<{ status: number; body: JobDestinationLoad }> {
  const ids = cleanRequestIds(requestIds);
  const { data: auth } = await session.auth.getUser();
  if (!auth.user) return { status: 401, body: { status: "error" } };
  if (ids.length === 0) return { status: 200, body: { status: "ok", byId: {} } };

  const { data, error } = await session.rpc("get_delivery_job_destination", { p_delivery_request_ids: ids });
  if (error || !Array.isArray(data)) {
    // Only the code: never row data (a postal code) in a log line.
    console.error(`rider destinations: get_delivery_job_destination failed (${error?.code ?? "no rows array"})`);
    return { status: 200, body: { status: "error" } };
  }
  const rows = data as { delivery_request_id?: unknown; customer_postal_code?: unknown }[];
  const streets = await resolver.resolve(postalCodesOf(rows));
  return { status: 200, body: { status: "ok", byId: toDestinations(rows, streets) } };
}
