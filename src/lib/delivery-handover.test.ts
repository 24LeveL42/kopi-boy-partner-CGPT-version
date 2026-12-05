import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  HANDOVER_COPY,
  HANDOVER_ERRORS,
  canShowHandover,
  describeHandoverError,
  formatSgTime,
  handedOverAt,
  handoverInstalled,
  isHandedOver,
  markDeliveryHandedOver,
  riderHandoverState,
} from "./delivery-handover.ts";

const T = "2026-12-05T10:12:00Z"; // 6:12 pm in Singapore
const delivery = { fulfilment: "delivery", order_status: "accepted" };

/** An accepted request with a rider, handover installed, not handed over. */
function req(over: Record<string, unknown> = {}) {
  return { status: "accepted", rider_id: "rider-1", picked_up_at: null, handed_over_at: null, ...over } as {
    status: string;
    rider_id: string | null;
    picked_up_at?: string | null;
    handed_over_at?: string | null;
  };
}

/** Without the column: what a "*" select returns before the SQL is installed. */
function oldReq(over: Record<string, unknown> = {}) {
  const r = req(over);
  delete r.handed_over_at;
  return r;
}

describe("cook: when the 'Handed to rider' button shows", () => {
  it("shows for a delivery order with an accepted rider, not yet handed over", () => {
    assert.equal(canShowHandover(delivery, req()), true);
    assert.equal(canShowHandover({ order_status: "accepted" }, req()), true, "no fulfilment column = delivery");
  });
  it("never for a self collect order", () => {
    assert.equal(canShowHandover({ fulfilment: "pickup", order_status: "accepted" }, req()), false);
  });
  it("never for a cancelled or rejected order", () => {
    assert.equal(canShowHandover({ ...delivery, order_status: "cancelled" }, req()), false);
    assert.equal(canShowHandover({ ...delivery, order_status: "rejected" }, req()), false);
  });
  it("never before a rider accepts, or when the job is no longer accepted", () => {
    assert.equal(canShowHandover(delivery, req({ status: "open", rider_id: null })), false);
    assert.equal(canShowHandover(delivery, req({ rider_id: null })), false);
    for (const status of ["release_requested", "completed", "cancelled"]) {
      assert.equal(canShowHandover(delivery, req({ status })), false, status);
    }
    assert.equal(canShowHandover(delivery, undefined), false);
  });
  it("goes away once handed over", () => {
    assert.equal(canShowHandover(delivery, req({ handed_over_at: T, picked_up_at: T })), false);
  });
  it("a job from before this change (picked up, no handover) doesn't ask again", () => {
    assert.equal(canShowHandover(delivery, req({ picked_up_at: T })), false);
  });
  it("hides cleanly when the column isn't installed", () => {
    assert.equal(handoverInstalled(oldReq()), false);
    assert.equal(canShowHandover(delivery, oldReq()), false);
  });
});

describe("cook: after the handover", () => {
  it("'Handed to rider at 6:12 pm' in Singapore time", () => {
    assert.equal(handedOverAt(req({ handed_over_at: T })), T);
    assert.equal(formatSgTime(T), "6:12 pm");
    assert.equal(HANDOVER_COPY.done(formatSgTime(T)), "Handed to rider at 6:12 pm");
  });
  it("no time line before it, or for an old picked-up job", () => {
    assert.equal(handedOverAt(req()), null);
    assert.equal(handedOverAt(req({ picked_up_at: T })), null);
    assert.equal(handedOverAt(oldReq()), null);
    assert.equal(handedOverAt(undefined), null);
  });
  it("the confirm names the rider when known", () => {
    assert.equal(HANDOVER_COPY.confirm("Ah Seng"), "Confirm: you handed the food to Ah Seng?");
    assert.equal(HANDOVER_COPY.confirm(null), "Confirm: you handed the food to the rider?");
    assert.equal(HANDOVER_COPY.confirm("  "), "Confirm: you handed the food to the rider?");
  });
  it("never says 'assigned'", () => {
    const all = JSON.stringify({ ...HANDOVER_COPY, confirm: HANDOVER_COPY.confirm("x"), done: HANDOVER_COPY.done("x") }) + JSON.stringify(HANDOVER_ERRORS);
    assert.ok(!/assign/i.test(all));
  });
});

type Call = { kind: "rpc" | "select"; name: string; args?: unknown; eq: [string, unknown][] };

function fakeClient(opts: {
  rpcError?: { code?: string; message: string } | null;
  stored?: string | null;
  readError?: { code?: string; message: string } | null;
  noRow?: boolean;
  throws?: boolean;
}) {
  const calls: Call[] = [];
  const client = {
    rpc(name: string, args: unknown) {
      if (opts.throws) throw new Error("network down");
      calls.push({ kind: "rpc", name, args, eq: [] });
      return Promise.resolve({ data: opts.rpcError ? null : T, error: opts.rpcError ?? null });
    },
    from(table: string) {
      const call: Call = { kind: "select", name: table, eq: [] };
      const b = {
        select(cols: string) {
          call.args = cols;
          return b;
        },
        eq(col: string, val: unknown) {
          call.eq.push([col, val]);
          return b;
        },
        maybeSingle() {
          calls.push(call);
          if (opts.readError) return Promise.resolve({ data: null, error: opts.readError });
          return Promise.resolve({ data: opts.noRow ? null : { handed_over_at: opts.stored ?? null }, error: null });
        },
      };
      return b;
    },
  };
  return { client: client as never, calls };
}

describe("cook: pressing it calls the function and reads back", () => {
  it("calls mark_delivery_handed_over, then reads handed_over_at back for this shop's request", async () => {
    const { client, calls } = fakeClient({ stored: T });
    assert.deepEqual(await markDeliveryHandedOver(client, "k1", "d1"), { ok: true, handedOverAt: T });
    assert.deepEqual(calls, [
      { kind: "rpc", name: "mark_delivery_handed_over", args: { p_request_id: "d1" }, eq: [] },
      { kind: "select", name: "delivery_requests", args: "handed_over_at", eq: [["id", "d1"], ["kitchen_id", "k1"]] },
    ]);
  });
  it("no error but handed_over_at still empty on read-back is an error", async () => {
    const { client } = fakeClient({ stored: null });
    assert.deepEqual(await markDeliveryHandedOver(client, "k1", "d1"), { ok: false, message: HANDOVER_ERRORS.notSaved });
  });
  it("no row on read-back is 'not found'", async () => {
    const { client } = fakeClient({ noRow: true });
    assert.deepEqual(await markDeliveryHandedOver(client, "k1", "d1"), { ok: false, message: HANDOVER_ERRORS.notFound });
  });
  it("a failed read-back is an error", async () => {
    const { client } = fakeClient({ readError: { code: "500", message: "boom" } });
    assert.deepEqual(await markDeliveryHandedOver(client, "k1", "d1"), { ok: false, message: HANDOVER_ERRORS.notSaved });
  });
  it("a thrown network error is a friendly error", async () => {
    const { client } = fakeClient({ throws: true });
    assert.deepEqual(await markDeliveryHandedOver(client, "k1", "d1"), { ok: false, message: HANDOVER_ERRORS.notSaved });
  });
});

describe("cook: friendly message for each error", () => {
  const cases: [string, string][] = [
    ["A rider has not accepted this delivery yet.", HANDOVER_ERRORS.noRider],
    ["This order was cancelled.", HANDOVER_ERRORS.cancelled],
    ["This delivery was not found.", HANDOVER_ERRORS.notFound],
    ["permission denied for table delivery_requests", HANDOVER_ERRORS.notSaved],
  ];
  for (const [raw, friendly] of cases) {
    it(`"${raw}"`, async () => {
      assert.equal(describeHandoverError({ code: "P0001", message: raw }), friendly);
      const { client, calls } = fakeClient({ rpcError: { code: "P0001", message: raw }, stored: null });
      const result = await markDeliveryHandedOver(client, "k1", "d1");
      assert.deepEqual(result, { ok: false, message: friendly });
      assert.ok(!(result as { message: string }).message.includes(raw) || raw === friendly);
      assert.equal(calls.length, 1, "no read-back after a refusal");
    });
  }
  it("'already handed over' counts as success after the read-back", async () => {
    const message = "You have already handed this order to the rider.";
    assert.equal(describeHandoverError({ message }), null);
    const { client, calls } = fakeClient({ rpcError: { code: "P0001", message }, stored: T });
    assert.deepEqual(await markDeliveryHandedOver(client, "k1", "d1"), { ok: true, handedOverAt: T });
    assert.equal(calls.length, 2);
  });
  it("function or column missing: 'not switched on yet', not a scary error", async () => {
    for (const code of ["PGRST202", "42883", "42703"]) {
      assert.equal(describeHandoverError({ code, message: "x" }), HANDOVER_ERRORS.notReady);
    }
    const { client } = fakeClient({ rpcError: { code: "PGRST202", message: "Could not find the function" } });
    assert.deepEqual(await markDeliveryHandedOver(client, "k1", "d1"), { ok: false, message: HANDOVER_ERRORS.notReady });
  });
});

describe("rider: waiting for the shop", () => {
  it("installed and not handed over: waiting", () => {
    assert.equal(riderHandoverState(req()), "waiting");
  });
  it("handed over by the shop: handed-over", () => {
    assert.equal(riderHandoverState(req({ handed_over_at: T, picked_up_at: T })), "handed-over");
    assert.equal(riderHandoverState(req({ handed_over_at: T })), "handed-over");
  });
  it("an old job already picked up (no handover) is treated as handed over", () => {
    assert.equal(isHandedOver(req({ picked_up_at: T })), true);
    assert.equal(riderHandoverState(req({ picked_up_at: T })), "handed-over");
  });
  it("column not installed: the old flow exactly", () => {
    assert.equal(riderHandoverState(oldReq()), "legacy");
    assert.equal(riderHandoverState(oldReq({ picked_up_at: T })), "legacy");
  });
  it("the waiting copy", () => {
    assert.equal(HANDOVER_COPY.riderWaiting, "Waiting for the shop to hand over the food. Show them this screen.");
  });
});

// The screens are client components; these check their source so the states stay wired.
const flat = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\s+/g, " ");

describe("rider screen wiring", () => {
  const panel = flat("../components/RiderDeliveriesPanel.tsx");

  it("passes handed_over_at through to the job (undefined when the column is missing)", () => {
    assert.match(panel, /handed_over_at: r\.handed_over_at,/);
  });
  it("waiting shows only the waiting card: no 'I've collected' and no 'Mark delivered'", () => {
    const start = panel.indexOf('riderHandoverState(myDelivery) === "waiting" ?');
    const waitingBranch = panel.slice(start, panel.indexOf(") : riderHandoverState(myDelivery) === \"legacy\"", start));
    assert.ok(start > 0);
    assert.match(waitingBranch, /HANDOVER_COPY\.riderWaiting/);
    assert.ok(!waitingBranch.includes("collected the food"));
    assert.ok(!waitingBranch.includes("Mark delivered"));
    assert.ok(!waitingBranch.includes("setProofOpen"));
  });
  it("the old 'I've collected the food' button only appears in legacy mode", () => {
    assert.match(panel, /riderHandoverState\(myDelivery\) === "legacy" && !isCollected\(myDelivery\) \? \( collectConfirmOpen/);
  });
  it("handed over shows 'Food handed over', then the unchanged Mark delivered flow", () => {
    assert.match(panel, /HANDOVER_COPY\.riderHandedOver/);
    assert.match(panel, /completeDelivery\(delivery\.id, path\)/);
  });
});

describe("cook screen wiring", () => {
  const card = flat("../components/CookOrderCard.tsx");
  const orders = flat("../components/CookOrdersPanel.tsx");

  it("the card shows the handover for delivery orders only, gated by canShowHandover", () => {
    assert.match(card, /!pickup && rider\.request && \(canShowHandover\(o, rider\.request\) \|\| handedOverAt\(rider\.request\)\)/);
  });
  it("asks once before calling, and names the rider from get_delivery_rider", () => {
    assert.match(card, /HANDOVER_COPY\.confirm\(riderName\)/);
    assert.match(card, /riderDetails\[request\.id\]\?\.full_name/);
  });
  it("the panel saves through markDeliveryHandedOver (call + read-back) and reloads only on success", () => {
    assert.match(orders, /const result = await markDeliveryHandedOver\(supabase, kitchenId, requestId\); if \(!result\.ok\) \{ setHandoverErrors/);
  });
});
