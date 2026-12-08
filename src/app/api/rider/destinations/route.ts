import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { lookupStreetName } from "@/lib/geocode";
import { createStreetResolver, type StreetStore } from "@/lib/street-cache";
import { loadDestinationsFor, type DestinationSession } from "@/lib/rider-destination-load";

/**
 * POST { ids: [delivery request ids] } -> { status: "ok", byId: { id: { postalCode, street } } }
 * for the jobs the signed-in rider may see (open jobs, their own accepted
 * job). The database decides who sees what; see src/lib/rider-destination-load.ts.
 *
 * The service-role client is used only for postal_code_streets (postal code ->
 * street name, public map data, server-only table), never for customer data.
 */

/** The remembered street names table; null without the service-role key (memory only then). */
function streetTable(): StreetStore | null {
  const admin = createAdminClient();
  if (!admin) return null;
  return {
    async read(codes) {
      const { data, error } = await admin.from("postal_code_streets").select("postal_code, street").in("postal_code", codes);
      if (error || !Array.isArray(data)) return {};
      const out: Record<string, string> = {};
      for (const row of data as { postal_code: string; street: string }[]) out[row.postal_code] = row.street;
      return out;
    },
    async write(code, street) {
      await admin
        .from("postal_code_streets")
        .upsert({ postal_code: code, street: street.slice(0, 100), looked_up_at: new Date().toISOString() });
    },
  };
}

// One per server instance, so its memory is shared by every rider on it.
const resolver = createStreetResolver({ lookup: lookupStreetName, store: streetTable });

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { ids?: unknown } | null;
  try {
    const session = await createClient();
    const result = await loadDestinationsFor(session as unknown as DestinationSession, resolver, body?.ids);
    return Response.json(result.body, { status: result.status, headers: NO_STORE });
  } catch {
    console.error("rider destinations: failed");
    return Response.json({ status: "error" }, { status: 500, headers: NO_STORE });
  }
}
