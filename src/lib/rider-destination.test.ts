import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DESTINATION_NOTE,
  DESTINATIONS_URL,
  MAX_DESTINATION_IDS,
  cleanRequestIds,
  destinationFor,
  destinationLabel,
  fetchJobDestinations,
  formatStreetName,
  postalCodesOf,
  toDestinations,
} from "./rider-destination.ts";
import { loadDestinationsFor, type DestinationSession } from "./rider-destination-load.ts";
import type { StreetResolver } from "./street-cache.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("rider destination: wording", () => {
  it("the note is exactly the owner's text", () => {
    assert.equal(DESTINATION_NOTE, "You'll see the full address (block, unit and notes) after the shop hands you the food.");
  });

  it("'090001 · Telok Blangah Crescent', or just the postal code when the street isn't known", () => {
    assert.equal(destinationLabel({ postalCode: "090001", street: "TELOK BLANGAH CRESCENT" }), "090001 · Telok Blangah Crescent");
    assert.equal(destinationLabel({ postalCode: "090001", street: null }), "090001");
    assert.equal(destinationLabel({ postalCode: "090001", street: "NIL" }), "090001");
    assert.equal(destinationLabel({ postalCode: "090001", street: "   " }), "090001");
  });

  it("street names read naturally", () => {
    assert.equal(formatStreetName("ST. GEORGE'S ROAD"), "St. George's Road");
    assert.equal(formatStreetName("ANG MO KIO AVENUE 3"), "Ang Mo Kio Avenue 3");
    assert.equal(formatStreetName("  LORONG   1 TOA PAYOH "), "Lorong 1 Toa Payoh");
    assert.equal(formatStreetName("JALAN BUKIT HO SWEE-TIONG"), "Jalan Bukit Ho Swee-Tiong");
    assert.equal(formatStreetName("x".repeat(101)), null);
    assert.equal(formatStreetName(undefined), null);
  });
});

describe("rider destination: data", () => {
  it("cleanRequestIds keeps unique, well-formed ids, at most 50", () => {
    assert.deepEqual(cleanRequestIds([id(1), id(1).toUpperCase(), "nope", 7, null, id(2)]), [id(1), id(2)]);
    assert.equal(cleanRequestIds(Array.from({ length: 80 }, (_, i) => id(i))).length, MAX_DESTINATION_IDS);
    assert.deepEqual(cleanRequestIds("not an array"), []);
  });

  it("only valid postal codes are kept; a row without one gets no destination (the card shows the sector)", () => {
    const rows = [
      { delivery_request_id: id(1), customer_postal_code: "090001" },
      { delivery_request_id: id(2), customer_postal_code: "090001" },
      { delivery_request_id: id(3), customer_postal_code: null },
      { delivery_request_id: id(4), customer_postal_code: "1 Secret Road" },
    ];
    assert.deepEqual(postalCodesOf(rows), ["090001"]);
    const byId = toDestinations(rows, { "090001": "TELOK BLANGAH CRESCENT" });
    assert.deepEqual(Object.keys(byId), [id(1), id(2)]);
    assert.deepEqual(byId[id(1)], { postalCode: "090001", street: "TELOK BLANGAH CRESCENT" });
    assert.deepEqual(toDestinations(rows, {})[id(1)], { postalCode: "090001", street: null });
  });

  it("destinationFor: the row, or null when missing or the load failed", () => {
    const load = { status: "ok" as const, byId: { [id(1)]: { postalCode: "090001", street: null } } };
    assert.deepEqual(destinationFor(load, id(1)), { postalCode: "090001", street: null });
    assert.equal(destinationFor(load, id(2)), null);
    assert.equal(destinationFor({ status: "error" }, id(1)), null);
  });
});

describe("fetchJobDestinations (the rider's browser)", () => {
  const reply = (body: unknown, status = 200) =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

  it("posts the ids and keeps only postal code and street from the answer", async () => {
    let sent: { url: string; body: unknown } | null = null;
    const fetcher = (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)) };
      return new Response(
        JSON.stringify({ status: "ok", byId: { [id(1)]: { postalCode: "090001", street: "TELOK BLANGAH CRESCENT", unit: "#05-12" }, [id(2)]: { postalCode: "bad" } } }),
      );
    }) as unknown as typeof fetch;
    const load = await fetchJobDestinations([id(1), id(2)], fetcher);
    assert.deepEqual(sent, { url: DESTINATIONS_URL, body: { ids: [id(1), id(2)] } });
    assert.deepEqual(load, { status: "ok", byId: { [id(1)]: { postalCode: "090001", street: "TELOK BLANGAH CRESCENT" } } });
  });

  it("no ids: no call", async () => {
    let called = false;
    const fetcher = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    assert.deepEqual(await fetchJobDestinations([], fetcher), { status: "ok", byId: {} });
    assert.equal(called, false);
  });

  it("anything wrong is { status: 'error' }, never a throw", async () => {
    assert.deepEqual(await fetchJobDestinations([id(1)], reply({ status: "error" }, 401)), { status: "error" });
    assert.deepEqual(await fetchJobDestinations([id(1)], reply({ status: "error" })), { status: "error" });
    assert.deepEqual(await fetchJobDestinations([id(1)], (async () => new Response("<html>")) as unknown as typeof fetch), { status: "error" });
    assert.deepEqual(
      await fetchJobDestinations([id(1)], (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch),
      { status: "error" },
    );
  });
});

describe("loadDestinationsFor (POST /api/rider/destinations)", () => {
  function session(user: { id: string } | null, answer: { data: unknown; error: { code?: string } | null }) {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    const s: DestinationSession = {
      auth: { getUser: async () => ({ data: { user } }) },
      rpc: (fn, args) => {
        calls.push({ fn, args });
        return Promise.resolve(answer);
      },
    };
    return { s, calls };
  }
  function resolver(streets: Record<string, string | null>) {
    const asked: string[][] = [];
    const r: StreetResolver = {
      resolve: async (codes) => {
        asked.push(codes);
        return Object.fromEntries(codes.map((c) => [c, streets[c] ?? null]));
      },
    };
    return { r, asked };
  }

  it("signed out: 401, the database isn't asked", async () => {
    const { s, calls } = session(null, { data: [], error: null });
    const result = await loadDestinationsFor(s, resolver({}).r, [id(1)]);
    assert.deepEqual(result, { status: 401, body: { status: "error" } });
    assert.equal(calls.length, 0);
  });

  it("asks get_delivery_job_destination with the rider's session, and streets only for the postal codes it returned", async () => {
    const { s, calls } = session({ id: id(9) }, { data: [{ delivery_request_id: id(1), customer_postal_code: "090001" }], error: null });
    const { r, asked } = resolver({ "090001": "TELOK BLANGAH CRESCENT" });
    const result = await loadDestinationsFor(s, r, [id(1), id(2), "'; drop table x"]);
    assert.deepEqual(calls, [{ fn: "get_delivery_job_destination", args: { p_delivery_request_ids: [id(1), id(2)] } }]);
    assert.deepEqual(asked, [["090001"]]);
    assert.deepEqual(result, { status: 200, body: { status: "ok", byId: { [id(1)]: { postalCode: "090001", street: "TELOK BLANGAH CRESCENT" } } } });
  });

  it("SQL not installed (or any database error): { status: 'error' }, logging only the code", async () => {
    const logs: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    try {
      const { s } = session({ id: id(9) }, { data: null, error: { code: "PGRST202" } });
      assert.deepEqual(await loadDestinationsFor(s, resolver({}).r, [id(1)]), { status: 200, body: { status: "error" } });
    } finally {
      console.error = realError;
    }
    assert.deepEqual(logs, ["rider destinations: get_delivery_job_destination failed (PGRST202)"]);
  });
});

describe("the rider screen uses it (source checks)", () => {
  const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

  it("open job cards show the destination; the rider's own job passes it to the locked drop-off", () => {
    const panel = src("components/RiderDeliveriesPanel.tsx");
    assert.match(panel, /<RiderJobDestination details=\{r\.delivery\} destination=\{destinationFor\(destinations, r\.id\)\} \/>/);
    assert.match(panel, /destination=\{destinationFor\(destinations, myDelivery\.id\)\}/);
    // After handover it isn't even loaded: the full address flow takes over.
    assert.match(panel, /unlocked \? Promise\.resolve<JobDestinationLoad>\(\{ status: "ok", byId: \{\} \}\) : fetchJobDestinations\(\[mine\.id\]\)/);
  });

  it("the unlocked (handed over) drop-off doesn't use the destination at all", () => {
    const dropOff = src("components/RiderDropOff.tsx");
    const unlocked = dropOff.slice(dropOff.indexOf('data-testid="rider-dropoff-unlocked"'));
    assert.doesNotMatch(unlocked, /destination/i);
  });

  it("with a destination, OrderDeliveryInfo leaves out the unit and notes", () => {
    const info = src("components/OrderDeliveryInfo.tsx");
    assert.match(info, /const unit = deliverTo \? null : destination\.unit;/);
    assert.match(info, /const deliveryNotes = deliverTo \? null : destination\.notes;/);
  });
});
