import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DROP_OFF_COPY, hasFullAddress, riderDropOff } from "./rider-dropoff.ts";
import { dropOffMapsUrl, kitchenMapsUrl } from "./kitchen-profile.ts";
import { deliveryDestination } from "./order-delivery.ts";

const MAPS = "https://www.google.com/maps/search/?api=1&query=";

// What get_delivery_order_details gives before and after the shop hands over the food.
const LOCKED_ROW = {
  delivery_type: "express",
  scheduled_for: null,
  customer_postal_sector: "31",
  customer_postal_code: null,
  delivery_address_line: null,
  delivery_unit: null,
  delivery_notes: null,
};
const UNLOCKED_ROW = {
  delivery_type: "normal",
  scheduled_for: null,
  customer_postal_sector: "31",
  customer_postal_code: "310123",
  delivery_address_line: "Blk 123 Toa Payoh Lor 1",
  delivery_unit: "#05-12",
  delivery_notes: "Leave at door",
};

describe("dropOffMapsUrl (the rider's drop-off link)", () => {
  it("uses the address line, then Singapore and the postal code", () => {
    assert.equal(dropOffMapsUrl(UNLOCKED_ROW), `${MAPS}${encodeURIComponent("Blk 123 Toa Payoh Lor 1, Singapore 310123")}`);
    assert.equal(dropOffMapsUrl(UNLOCKED_ROW), `${MAPS}Blk%20123%20Toa%20Payoh%20Lor%201%2C%20Singapore%20310123`);
  });

  it("with no address line, uses the postal code alone", () => {
    assert.equal(dropOffMapsUrl({ delivery_address_line: "  ", customer_postal_code: "310123" }), `${MAPS}Singapore%20310123`);
    assert.equal(dropOffMapsUrl({ customer_postal_code: "310123" }), `${MAPS}Singapore%20310123`);
  });

  it("with only an address line, uses it", () => {
    assert.equal(dropOffMapsUrl({ delivery_address_line: "1 Main St" }), `${MAPS}1%20Main%20St`);
  });

  it("URL-encodes special characters, so the link can't be broken or extended", () => {
    const url = dropOffMapsUrl({ delivery_address_line: "Blk 5 #01-02 & Co's / Café?x=1", customer_postal_code: "018956" })!;
    assert.equal(url, `${MAPS}${encodeURIComponent("Blk 5 #01-02 & Co's / Café?x=1, Singapore 018956")}`);
    const query = url.slice(MAPS.length);
    for (const ch of ["#", "&", "?", "=", " ", "/", "é"]) assert.ok(!query.includes(ch), `${ch} is encoded`);
    assert.equal(new URL(url).searchParams.get("query"), "Blk 5 #01-02 & Co's / Café?x=1, Singapore 018956");
    assert.equal(new URL(url).searchParams.get("api"), "1");
  });

  it("never includes the unit number or the notes", () => {
    const query = new URL(dropOffMapsUrl(UNLOCKED_ROW)!).searchParams.get("query")!;
    assert.ok(!query.includes("#05-12"));
    assert.ok(!query.includes("Leave at door"));
  });

  it("no address line and no postal code: no link", () => {
    assert.equal(dropOffMapsUrl(LOCKED_ROW), null);
    assert.equal(dropOffMapsUrl({}), null);
  });

  it("is the same kind of link as the kitchen's", () => {
    const kitchen = kitchenMapsUrl({ business_address: "1 Main St", postal_code: null, latitude: null, longitude: null })!;
    assert.ok(kitchen.startsWith(MAPS));
    assert.equal(dropOffMapsUrl({ delivery_address_line: "1 Main St" }), kitchen);
  });
});

describe("riderDropOff: the three states", () => {
  it("locked: a row without the full address, before the handover", () => {
    const view = riderDropOff({ status: "ok", details: LOCKED_ROW }, false);
    assert.equal(view.state, "locked");
    assert.deepEqual(view, {
      state: "locked",
      area: { delivery_type: "express", scheduled_for: null, customer_postal_sector: "31" },
      showArea: true,
    });
  });

  it("locked with no postal sector: just the note", () => {
    const view = riderDropOff({ status: "ok", details: { ...LOCKED_ROW, customer_postal_sector: null } }, false);
    assert.equal(view.state === "locked" && view.showArea, false);
  });

  it("the locked state never carries an address, unit or notes, even if the row had one", () => {
    // Defensive: a sector-only area is all the locked state passes on.
    const leaky = { ...LOCKED_ROW, delivery_unit: "#05-12", delivery_notes: "Gate code 1234" };
    const view = riderDropOff({ status: "ok", details: leaky }, false);
    assert.equal(view.state, "locked");
    if (view.state !== "locked") return;
    assert.deepEqual(Object.keys(view.area).sort(), ["customer_postal_sector", "delivery_type", "scheduled_for"]);
    const shown = deliveryDestination(view.area);
    assert.equal(shown.address, "Postal sector 31");
    assert.equal(shown.unit, null);
    assert.equal(shown.notes, null);
    assert.ok(!JSON.stringify(view).includes("#05-12"));
    assert.ok(!JSON.stringify(view).includes("1234"));
  });

  it("the locked note itself is not an address", () => {
    assert.equal(DROP_OFF_COPY.locked, "The full delivery address appears after the shop hands over the food.");
    assert.ok(!/\d/.test(DROP_OFF_COPY.locked));
  });

  it("unlocked: the full address and a Maps link", () => {
    const view = riderDropOff({ status: "ok", details: UNLOCKED_ROW }, true);
    assert.deepEqual(view, { state: "unlocked", details: UNLOCKED_ROW, mapsUrl: dropOffMapsUrl(UNLOCKED_ROW) });
  });

  it("unlocked as soon as the full address comes back (only the postal code is enough)", () => {
    const view = riderDropOff({ status: "ok", details: { ...LOCKED_ROW, customer_postal_code: "310123" } }, false);
    assert.equal(view.state, "unlocked");
    assert.equal(view.state === "unlocked" && view.mapsUrl, `${MAPS}Singapore%20310123`);
  });

  it("handed over but an old order with no address: unlocked (its own fallback), no Maps link", () => {
    const view = riderDropOff({ status: "ok", details: LOCKED_ROW }, true);
    assert.deepEqual(view, { state: "unlocked", details: LOCKED_ROW, mapsUrl: null });
  });

  it("failed: the call errored", () => {
    assert.deepEqual(riderDropOff({ status: "error" }, false), { state: "failed" });
    assert.deepEqual(riderDropOff({ status: "error" }, true), { state: "failed" });
  });

  it("failed: no row came back for the rider's own job", () => {
    assert.deepEqual(riderDropOff({ status: "none" }, false), { state: "failed" });
  });

  it("hasFullAddress: address line or full postal code", () => {
    assert.equal(hasFullAddress(LOCKED_ROW), false);
    assert.equal(hasFullAddress(UNLOCKED_ROW), true);
    assert.equal(hasFullAddress({ delivery_address_line: " " }), false);
  });

  it("the failed copy is friendly", () => {
    assert.equal(DROP_OFF_COPY.failed, "Couldn't load the delivery address.");
    assert.equal(DROP_OFF_COPY.retry, "Retry");
  });
});

// The screens are client components; these check their source for the wiring.
const flat = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/g, " ");
const box = flat("../components/RiderDropOff.tsx");
const panel = flat("../components/RiderDeliveriesPanel.tsx");

function section(src: string, from: string, to: string): string {
  const start = src.indexOf(from);
  assert.ok(start >= 0, `${from} found`);
  const end = src.indexOf(to, start + from.length);
  return src.slice(start, end < 0 ? undefined : end);
}

describe("RiderDropOff box", () => {
  it("failed: a visible message with a Retry button, never a silently missing box", () => {
    const failed = section(box, 'dropOff.state === "failed"', 'dropOff.state === "locked"');
    assert.ok(failed.includes("{DROP_OFF_COPY.failed}"));
    assert.ok(failed.includes("onClick={onRetry}"));
    assert.ok(failed.includes("{DROP_OFF_COPY.retry}"));
    assert.ok(failed.includes('role="alert"'));
  });

  it("locked: the note and only the sector-only area (or the postal code and street), no Maps link", () => {
    const locked = section(box, 'dropOff.state === "locked"', 'data-testid="rider-dropoff-unlocked"');
    assert.ok(locked.includes("{DROP_OFF_COPY.locked}"));
    // Only ever the locked area (type, time, sector), plus the postal code and street when loaded.
    assert.ok(locked.includes("details={destination || dropOff.showArea ? dropOff.area : null}"));
    assert.ok(locked.includes("destination={destination ?? null}"));
    assert.ok(!locked.includes("mapsUrl"));
    assert.ok(!locked.includes("dropOff.details"));
  });

  it("unlocked: the address as today plus Open in Google Maps in a new tab", () => {
    const unlocked = box.slice(box.indexOf('data-testid="rider-dropoff-unlocked"'));
    assert.ok(unlocked.includes("<OrderDeliveryInfo details={dropOff.details} />"));
    assert.ok(unlocked.includes('href={dropOff.mapsUrl} target="_blank" rel="noopener noreferrer"'));
    assert.ok(unlocked.includes("{DROP_OFF_COPY.maps}"));
  });
});

describe("RiderDeliveriesPanel wiring", () => {
  it("the rider's own job always gets the drop-off box (no silent hiding)", () => {
    assert.ok(!panel.includes("{myDelivery.delivery && <OrderDeliveryInfo"));
    assert.ok(panel.includes("<RiderDropOff dropOff={riderDropOff(myDetails,"));
  });

  it("Retry reloads that job's details only", () => {
    const retry = section(panel, "function retryDetails(", "const proofPreviewRef");
    assert.ok(retry.includes("loadDeliveryOrderDetails(supabase, [requestId])"));
    assert.ok(retry.includes("setMyDetails(result)"));
    assert.ok(panel.includes("onRetry={() => retryDetails(myDelivery.id)}"));
  });

  it("the full load keeps ok / none / error apart for the rider's job", () => {
    assert.ok(panel.includes("const result = detailsFor(details, mine.id);"));
    assert.ok(panel.includes("setMyDetails(result);"));
  });

  it("open job cards show the area, plus the postal code and street when loaded (rider-destination.ts)", () => {
    assert.ok(panel.includes("toRow(r, detailsOrNull(details, r.id))"));
    assert.ok(panel.includes("<RiderJobDestination details={r.delivery} destination={destinationFor(destinations, r.id)} />"));
  });

  it("the handover waiting card is untouched", () => {
    assert.ok(panel.includes('data-testid="rider-waiting-handover"'));
    assert.ok(panel.includes("{HANDOVER_COPY.riderWaiting}"));
  });
});
