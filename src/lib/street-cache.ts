/**
 * Remembers OneMap's street name for each postal code, so a rider's open-jobs
 * feed (refreshed often, by many riders) doesn't ask OneMap again and again.
 *
 * Two layers: this server instance's memory, then the postal_code_streets
 * table (docs/supabase-rider-postal.sql, server-only) so the answer survives
 * restarts and is shared by every server instance. Only then OneMap.
 *
 * Never throws: a failed table read or write is ignored, and a failed OneMap
 * call just means "no street this time" (the card shows the postal code
 * alone), retried after FAILED_RETRY_MS rather than on every refresh.
 * Kept free of Next.js imports so it can be tested with node --test.
 */
import type { StreetLookup } from "./geocode.ts";

export const FOUND_TTL_MS = 30 * 24 * 60 * 60 * 1000; // a postal code's street doesn't change
export const NONE_TTL_MS = 24 * 60 * 60 * 1000; // OneMap had no street for it
export const FAILED_RETRY_MS = 60 * 1000; // OneMap was down: ask again after a minute
export const MAX_MEMORY_ENTRIES = 5000;
/** At most this many OneMap lookups per call; the rest show the postal code alone this time. */
export const MAX_LOOKUPS_PER_CALL = 20;
const LOOKUP_CONCURRENCY = 4;

export interface StreetStore {
  /** Remembered streets for these postal codes (missing = not remembered). */
  read(codes: string[]): Promise<Record<string, string>>;
  write(code: string, street: string): Promise<void>;
}

export interface StreetResolverOptions {
  lookup: (code: string) => Promise<StreetLookup>;
  /** Called per resolve; null when the table can't be reached (no service key). */
  store?: () => StreetStore | null;
  now?: () => number;
}

export interface StreetResolver {
  /** Street (as OneMap gives it) or null, for every postal code asked about. */
  resolve(codes: string[]): Promise<Record<string, string | null>>;
}

export function createStreetResolver({ lookup, store, now = Date.now }: StreetResolverOptions): StreetResolver {
  const memory = new Map<string, { street: string | null; until: number }>();
  const inflight = new Map<string, Promise<string | null>>();

  function remember(code: string, street: string | null, ttl: number) {
    memory.delete(code); // re-insert so the newest is last
    memory.set(code, { street, until: now() + ttl });
    while (memory.size > MAX_MEMORY_ENTRIES) memory.delete(memory.keys().next().value!);
  }

  function fromOneMap(code: string, table: StreetStore | null): Promise<string | null> {
    const running = inflight.get(code);
    if (running) return running;
    const job = (async () => {
      let result: StreetLookup;
      try {
        result = await lookup(code);
      } catch {
        result = { ok: false, reason: "unavailable" };
      }
      if (!result.ok) {
        remember(code, null, FAILED_RETRY_MS);
        return null;
      }
      remember(code, result.street, result.street ? FOUND_TTL_MS : NONE_TTL_MS);
      if (result.street && table) await table.write(code, result.street).catch(() => undefined);
      return result.street;
    })().finally(() => inflight.delete(code));
    inflight.set(code, job);
    return job;
  }

  return {
    async resolve(codes) {
      const out: Record<string, string | null> = {};
      const unique = [...new Set(codes.filter((c) => /^\d{6}$/.test(c)))];

      let missing: string[] = [];
      for (const code of unique) {
        const hit = memory.get(code);
        if (hit && hit.until > now()) out[code] = hit.street;
        else missing.push(code);
      }
      if (missing.length === 0) return out;

      let table: StreetStore | null = null;
      try {
        table = store?.() ?? null;
      } catch {
        table = null;
      }
      if (table) {
        const saved = await table.read(missing).catch(() => ({}) as Record<string, string>);
        for (const code of missing) {
          if (typeof saved[code] === "string" && saved[code]) {
            out[code] = saved[code];
            remember(code, saved[code], FOUND_TTL_MS);
          }
        }
        missing = missing.filter((code) => !(code in out));
      }

      const toLookUp = missing.slice(0, MAX_LOOKUPS_PER_CALL);
      for (const code of missing.slice(MAX_LOOKUPS_PER_CALL)) out[code] = null;
      for (let i = 0; i < toLookUp.length; i += LOOKUP_CONCURRENCY) {
        const batch = toLookUp.slice(i, i + LOOKUP_CONCURRENCY);
        const streets = await Promise.all(batch.map((code) => fromOneMap(code, table)));
        batch.forEach((code, j) => (out[code] = streets[j]));
      }
      return out;
    },
  };
}
