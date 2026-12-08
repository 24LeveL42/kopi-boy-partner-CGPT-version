import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  HANDOVER_NOT_SAVED,
  NO_SHOW_NOT_SAVED,
  ORDER_CHANGED,
  SELF_COLLECT_COPY,
  SELF_COLLECT_NOT_READY,
  cancelNoShow,
  cancelReasonText,
  canCancelNoShow,
  canMarkHandedOver,
  isCollected,
  isPickup,
  markHandedOver,
} from "./self-collect.ts";
import { canShowRequestRider, cookCardStage } from "./cook-order-card.ts";
import {
  cookOrderFinishedAt,
  cookOrderOutcome,
  hideAllCookOrdersAs,
  hideCookOrderAs,
  isCookOrderFinished,
} from "./past-orders.ts";
import { SELF_COLLECT_NO_RIDER_MESSAGE, requestRiderAs } from "./rider-request.ts";

const src = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

type DbError = { code?: string; message: string } | null;

/** An orders update that records its payload and filters, then answers with `row`. */
function fakeWriteClient(row: unknown, error: DbError = null) {
  const calls = { table: "", payload: null as unknown, filters: [] as [string, string, unknown][], columns: "" };
  const q = {
    update(payload: unknown) {
      calls.payload = payload;
      return q;
    },
    eq(col: string, val: unknown) {
      calls.filters.push(["eq", col, val]);
      return q;
    },
    is(col: string, val: unknown) {
      calls.filters.push(["is", col, val]);
      return q;
    },
    select(columns: string) {
      calls.columns = columns;
      return q;
    },
    maybeSingle: async () => ({ data: row, error }),
  };
  const client = {
    from(table: string) {
      calls.table = table;
      return q;
    },
  };
  return { client: client as unknown as Parameters<typeof markHandedOver>[0], calls };
}

const pickup = (over: Record<string, unknown> = {}) => ({
  fulfilment: "pickup",
  order_status: "accepted",
  payment_status: "unpaid",
  preparation_status: "ready",
  collected_at: null as string | null,
  created_at: "2026-12-04T01:00:00Z",
  delivery_requests: [] as { status: string; completed_at?: string | null }[],
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Badge; no address, delivery fee, rider-fee line or Request rider
// ---------------------------------------------------------------------------
describe("1. self collect card: badge, and nothing about delivery", () => {
  const info = flat(src("../components/OrderDeliveryInfo.tsx"));
  const card = flat(src("../components/CookOrderCard.tsx"));

  it("isPickup is true only for 'pickup' (missing = delivery, as before)", () => {
    assert.equal(isPickup({ fulfilment: "pickup" }), true);
    assert.equal(isPickup({ fulfilment: "delivery" }), false);
    assert.equal(isPickup({ fulfilment: null }), false);
    assert.equal(isPickup({}), false);
  });

  it("the delivery box shows the Self collect badge and returns before the address", () => {
    assert.equal(SELF_COLLECT_COPY.badge, "Self collect");
    const pickupBranch = info.slice(info.indexOf("if (isPickup(details))"), info.indexOf("const destination = deliveryDestination(details);"));
    assert.ok(pickupBranch.length > 0);
    assert.match(pickupBranch, /SELF_COLLECT_COPY\.badge/);
    assert.doesNotMatch(pickupBranch, /Deliver to|address|Express|Normal delivery/);
    // Delivery orders keep their address block exactly as before.
    assert.match(info, /Deliver to/);
  });

  it("the amounts box hides the delivery fee and the rider-fee line for self collect", () => {
    assert.match(card, /\{!pickup && \( <> <div className="mt-1 flex justify-between" style=\{\{ color: "var\(--kb-ink-soft\)" \}\}> <span>Delivery fee<\/span>/);
    assert.match(card, /You pay this fee \(plus any extra you offer\) to the rider at pickup\.<\/p> <\/> \)\}/);
    assert.match(card, /\{pickup \? SELF_COLLECT_COPY\.amountLabel : "Customer pays in total"\}/);
  });

  it("Request rider never shows for self collect, at any stage", () => {
    for (const stage of ["not_started", "preparing", "ready"] as const) {
      for (const rider of ["none", "released"] as const) {
        assert.equal(canShowRequestRider(stage, rider, true), false);
        assert.equal(canShowRequestRider(stage, rider), true); // delivery unchanged
      }
    }
    assert.match(card, /canShowRequestRider\(stage, rider\.stage, pickup\)/);
    assert.doesNotMatch(card.slice(card.indexOf("function SelfCollectActions"), card.indexOf("function RequestRiderButton")), /RequestRider/);
  });

  it("the server action refuses a rider for a self collect order and never inserts", async () => {
    const inserts: unknown[] = [];
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { scheduled_for: null, fulfilment: "pickup" }, error: null }) };
    const client = {
      from: (table: string) => (table === "orders" ? q : { insert: async (row: unknown) => (inserts.push(row), { error: null }) }),
    } as unknown as Parameters<typeof requestRiderAs>[0];
    assert.deepEqual(await requestRiderAs(client, "k1", "o1", Date.now()), { ok: false, error: SELF_COLLECT_NO_RIDER_MESSAGE });
    assert.equal(inserts.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 2. Start Cooking straight away; no payment buttons or PayNow hints
// ---------------------------------------------------------------------------
describe("2. self collect: cook first, pay at the shop", () => {
  const card = flat(src("../components/CookOrderCard.tsx"));
  const panel = flat(src("../components/CookOrdersPanel.tsx"));
  const actions = card.slice(card.indexOf("function SelfCollectActions"), card.indexOf("function RequestRiderButton"));

  it("an unpaid pickup order is not stuck at 'unpaid': it follows preparation", () => {
    for (const preparation_status of ["not_started", "preparing", "ready"]) {
      assert.equal(cookCardStage({ fulfilment: "pickup", payment_status: "unpaid", preparation_status }), preparation_status);
      // Delivery orders still wait for Payment received.
      assert.equal(cookCardStage({ fulfilment: "delivery", payment_status: "unpaid", preparation_status }), "unpaid");
      assert.equal(cookCardStage({ payment_status: "unpaid", preparation_status }), "unpaid");
    }
  });

  it("the card takes the self collect branch before any payment step", () => {
    assert.match(card, /\{pickup \? \( <SelfCollectActions \{\.\.\.props\} \/> \) : stage === "unpaid" \? \(/);
    assert.match(actions, /stage === "not_started" && \( <button onClick=\{onStartCooking\}/);
    assert.match(actions, /stage === "preparing" && \( <button onClick=\{onMarkReady\}/);
  });

  it("no Payment received / Not received / proof wording; says how the customer pays", () => {
    assert.equal(SELF_COLLECT_COPY.paysAtPickup, "Customer pays cash or PayNow at pickup");
    assert.match(actions, /SELF_COLLECT_COPY\.paysAtPickup/);
    assert.doesNotMatch(actions, /Payment received|Not received|proof|bank app|onMarkPaid|onRejectProof/);
  });

  it("the header says Pay at pickup until it's paid", () => {
    assert.match(card, /pickup \? \(paid \? "Paid" : "Pay at pickup"\) : stage === "unpaid" \? "You should receive" : "Paid"/);
  });

  it("the panel's 'Needs attention' and proof signing skip self collect; its counts include it", () => {
    assert.match(panel, /const awaitingPayment = useMemo\(\(\) => activeOrders\.filter\(\(o\) => cookCardStage\(o\) === "unpaid"\), \[activeOrders\]\);/);
    assert.match(panel, /const workableOrders = activeOrders\.filter\(\(o\) => cookCardStage\(o\) !== "unpaid"\);/);
    assert.doesNotMatch(panel, /paidOrders/);
  });
});

// ---------------------------------------------------------------------------
// 3. Mark Ready, then "Handed over and paid" → Past orders
// ---------------------------------------------------------------------------
describe("3. Handed over and paid", () => {
  it("is offered only on an accepted, ready, not yet collected pickup order", () => {
    assert.equal(SELF_COLLECT_COPY.handedOver, "Handed over and paid");
    assert.equal(canMarkHandedOver(pickup()), true);
    assert.equal(canMarkHandedOver(pickup({ payment_status: "paid" })), true);
    assert.equal(canMarkHandedOver(pickup({ preparation_status: "preparing" })), false);
    assert.equal(canMarkHandedOver(pickup({ collected_at: "2026-12-04T02:00:00Z" })), false);
    assert.equal(canMarkHandedOver(pickup({ order_status: "cancelled" })), false);
    assert.equal(canMarkHandedOver(pickup({ fulfilment: "delivery" })), false);
  });

  it("is one guarded update of collected_at and payment_status, read back", async () => {
    const { client, calls } = fakeWriteClient({ id: "o1", collected_at: "2026-12-04T02:00:00Z", payment_status: "paid" });
    assert.equal(await markHandedOver(client, "k1", "o1"), null);
    assert.equal(calls.table, "orders");
    assert.deepEqual(Object.keys(calls.payload as object).sort(), ["collected_at", "payment_status"]);
    assert.equal((calls.payload as { payment_status: string }).payment_status, "paid");
    assert.deepEqual(calls.filters, [
      ["eq", "id", "o1"],
      ["eq", "kitchen_id", "k1"],
      ["eq", "order_status", "accepted"],
      ["eq", "fulfilment", "pickup"],
      ["eq", "preparation_status", "ready"],
      ["is", "collected_at", null],
    ]);
    assert.match(calls.columns, /collected_at/);
  });

  it("fails when the database quietly kept the old values, or no row matched", async () => {
    assert.equal(await markHandedOver(fakeWriteClient({ id: "o1", collected_at: null, payment_status: "paid" }).client, "k1", "o1"), HANDOVER_NOT_SAVED);
    assert.equal(await markHandedOver(fakeWriteClient({ id: "o1", collected_at: "x", payment_status: "unpaid" }).client, "k1", "o1"), HANDOVER_NOT_SAVED);
    assert.equal(await markHandedOver(fakeWriteClient(null).client, "k1", "o1"), ORDER_CHANGED);
    assert.equal(await markHandedOver(fakeWriteClient(null, { code: "42703", message: "column orders.fulfilment does not exist" }).client, "k1", "o1"), SELF_COLLECT_NOT_READY);
    assert.equal(await markHandedOver(fakeWriteClient(null, { message: "Failed to fetch" }).client, "k1", "o1"), "Failed to fetch");
  });

  it("a collected pickup order is finished: Past orders, 'Collected', at its collected time", () => {
    const done = pickup({ collected_at: "2026-12-04T02:00:00Z", payment_status: "paid" });
    assert.equal(isCollected(done), true);
    assert.equal(isCookOrderFinished(done), true);
    assert.equal(cookOrderOutcome(done), "Collected");
    assert.equal(cookOrderFinishedAt(done), "2026-12-04T02:00:00Z");
  });

  it("a pickup order is never stuck: active until collected or cancelled, with no rider needed", () => {
    for (const preparation_status of ["not_started", "preparing", "ready"]) {
      assert.equal(isCookOrderFinished(pickup({ preparation_status })), false);
    }
    assert.equal(isCookOrderFinished(pickup({ order_status: "cancelled" })), true);
    // Delivery orders unchanged: collected_at means nothing without a completed delivery.
    assert.equal(isCookOrderFinished(pickup({ fulfilment: "delivery", collected_at: "x", payment_status: "paid" })), false);
    assert.equal(cookOrderOutcome(pickup({ fulfilment: "delivery", delivery_requests: [{ status: "completed" }] })), "Delivered");
  });

  it("the panel wires the button through the read-back write", () => {
    const panel = flat(src("../components/CookOrdersPanel.tsx"));
    assert.match(panel, /actChecked\(`\$\{orderId\}:collected`, \(\) => markHandedOverWrite\(supabase, kitchenId, orderId\)\)/);
    assert.match(panel, /onHandedOver=\{\(\) => markHandedOver\(o\.id\)\}/);
  });

  it("a collected pickup order can be removed from the list, like a delivered one", async () => {
    const done = pickup({ collected_at: "2026-12-04T02:00:00Z", payment_status: "paid" });
    const rpcs: { fn: string; args: unknown }[] = [];
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: done, error: null }) };
    const profileQ = { select: () => profileQ, eq: () => profileQ, maybeSingle: async () => ({ data: { role: "cook", is_active: true }, error: null }) };
    const client = {
      from: (table: string) => (table === "profiles" ? profileQ : q),
      rpc: async (fn: string, args: unknown) => (rpcs.push({ fn, args }), { error: null }),
    } as unknown as Parameters<typeof hideCookOrderAs>[0];
    assert.deepEqual(await hideCookOrderAs(client, "k1", "o1"), { ok: true });
    assert.deepEqual(rpcs, [{ fn: "hide_cook_order", args: { p_order_id: "o1" } }]);
    // "Clear all" lets the database pick (it now includes collected pickup orders).
    assert.deepEqual(await hideAllCookOrdersAs(client, "k1"), { ok: true });
    assert.deepEqual(rpcs[1], { fn: "hide_all_cook_past_orders", args: undefined });
  });

  it("a pickup order that isn't collected yet still can't be removed", async () => {
    const rpcs: unknown[] = [];
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: pickup(), error: null }) };
    const profileQ = { select: () => profileQ, eq: () => profileQ, maybeSingle: async () => ({ data: { role: "cook", is_active: true }, error: null }) };
    const client = {
      from: (table: string) => (table === "profiles" ? profileQ : q),
      rpc: async (fn: string) => (rpcs.push(fn), { error: null }),
    } as unknown as Parameters<typeof hideCookOrderAs>[0];
    assert.equal((await hideCookOrderAs(client, "k1", "o1")).ok, false);
    assert.equal(rpcs.length, 0);
  });

  it("past-orders.ts has no self collect removal gate any more", () => {
    assert.doesNotMatch(src("./past-orders.ts"), /isCookOrderRemovable|PICKUP_NOT_REMOVABLE_MESSAGE|can't be removed from your list yet/);
  });
});

// ---------------------------------------------------------------------------
// Panel writes and load work for an accepted UNPAID pickup order
// ---------------------------------------------------------------------------
describe("panel: an unpaid pickup order can be cooked, readied and shown", () => {
  const panel = flat(src("../components/CookOrdersPanel.tsx"));
  // From "function name(" up to the next function in the panel.
  const fn = (name: string) => {
    const start = panel.indexOf(`function ${name}(`);
    return panel.slice(start, panel.indexOf(" function ", start + 10));
  };

  it("Start Cooking filters only on accepted + not_started, never on payment", () => {
    const body = fn("startCooking");
    assert.match(body, /\.update\(\{ preparation_status: "preparing" \}\) \.eq\("id", orderId\) \.eq\("order_status", "accepted"\) \.eq\("preparation_status", "not_started"\)/);
    assert.doesNotMatch(body, /payment_status/);
  });

  it("Mark Ready filters only on accepted + preparing, never on payment", () => {
    const body = fn("markReady");
    assert.match(body, /\.update\(\{ preparation_status: "ready", ready_at: new Date\(\)\.toISOString\(\) \}\) \.eq\("id", orderId\) \.eq\("order_status", "accepted"\) \.eq\("preparation_status", "preparing"\)/);
    assert.doesNotMatch(body, /payment_status/);
  });

  it("the load reads every order of the kitchen (no payment or fulfilment filter) and splits it by isCookOrderFinished", () => {
    const load = panel.slice(panel.indexOf("const query = (hiddenFilter"), panel.indexOf("let hiddenFilter = true;"));
    assert.match(load, /\.select\(withOptions \? "\*, order_items/);
    assert.match(load, /\.eq\("kitchen_id", kitchenId\);/);
    assert.doesNotMatch(load, /payment_status|fulfilment|collected_at/);
    assert.match(panel, /const rows = all\.filter\(\(o\) => !isCookOrderFinished\(o\)\);/);
    assert.match(panel, /setPastOrders\(newestFirst\(all\.filter\(\(o\) => isCookOrderFinished\(o\)\), cookOrderFinishedAt\)\);/);
    assert.match(panel, /setActiveOrders\(rows\.filter\(\(o\) => o\.order_status === "accepted"\)\);/);
  });

  it("so an accepted unpaid pickup order is in progress at every stage, and in Past orders once collected", () => {
    for (const preparation_status of ["not_started", "preparing", "ready"]) {
      const o = pickup({ preparation_status });
      assert.equal(isCookOrderFinished(o), false);
      assert.notEqual(cookCardStage(o as never), "unpaid");
    }
    assert.equal(isCookOrderFinished(pickup({ collected_at: "2026-12-04T02:00:00Z", payment_status: "paid" })), true);
  });
});

// ---------------------------------------------------------------------------
// 4. No-show
// ---------------------------------------------------------------------------
describe("4. Cancel (customer didn't collect)", () => {
  it("is offered only on an accepted, unpaid, not collected pickup order", () => {
    assert.equal(SELF_COLLECT_COPY.cancelNoShow, "Cancel (customer didn't collect)");
    for (const preparation_status of ["not_started", "preparing", "ready"]) {
      assert.equal(canCancelNoShow(pickup({ preparation_status })), true);
    }
    assert.equal(canCancelNoShow(pickup({ payment_status: "paid" })), false);
    assert.equal(canCancelNoShow(pickup({ collected_at: "x" })), false);
    assert.equal(canCancelNoShow(pickup({ order_status: "placed" })), false);
    assert.equal(canCancelNoShow(pickup({ fulfilment: "delivery" })), false);
  });

  it("updates order_status only, guarded, and checks it really changed", async () => {
    const { client, calls } = fakeWriteClient({ id: "o1", order_status: "cancelled" });
    assert.equal(await cancelNoShow(client, "k1", "o1"), null);
    assert.deepEqual(calls.payload, { order_status: "cancelled" });
    assert.deepEqual(calls.filters, [
      ["eq", "id", "o1"],
      ["eq", "kitchen_id", "k1"],
      ["eq", "order_status", "accepted"],
      ["eq", "fulfilment", "pickup"],
      ["eq", "payment_status", "unpaid"],
      ["is", "collected_at", null],
    ]);
    assert.equal(await cancelNoShow(fakeWriteClient({ id: "o1", order_status: "accepted" }).client, "k1", "o1"), NO_SHOW_NOT_SAVED);
    assert.equal(await cancelNoShow(fakeWriteClient(null).client, "k1", "o1"), ORDER_CHANGED);
  });

  it("asks to confirm first, and only the confirm button cancels", () => {
    const card = flat(src("../components/CookOrderCard.tsx"));
    const actions = card.slice(card.indexOf("function SelfCollectActions"), card.indexOf("function RequestRiderButton"));
    assert.match(actions, /\{canCancelNoShow\(o\) && \(confirmingNoShow \? \(/);
    assert.match(actions, /onClick=\{\(\) => setConfirmingNoShow\(true\)\}/);
    assert.equal((actions.match(/onClick=\{onCancelNoShow\}/g) ?? []).length, 1);
    assert.ok(actions.indexOf("onClick={onCancelNoShow}") > actions.indexOf("confirmingNoShow ? ("));
    assert.ok(actions.indexOf("onClick={onCancelNoShow}") < actions.indexOf(") : ("));
    const panel = flat(src("../components/CookOrdersPanel.tsx"));
    assert.match(panel, /actChecked\(`\$\{orderId\}:no-show`, \(\) => cancelNoShowWrite\(supabase, kitchenId, orderId\)\)/);
  });
});

// ---------------------------------------------------------------------------
// 5. Cancel wording from cancel_reason
// ---------------------------------------------------------------------------
describe("5. why it was cancelled", () => {
  it("words each reason, and leaves the existing text when there's none", () => {
    assert.equal(cancelReasonText("not_paid_in_time"), "The customer didn't pay in time.");
    assert.equal(cancelReasonText("pickup_not_collected"), "The customer didn't collect it.");
    assert.equal(cancelReasonText(null), null);
    assert.equal(cancelReasonText(undefined), null);
    assert.equal(cancelReasonText("something_else"), null);
  });

  it("a cancelled past order shows the reason under its Cancelled badge", () => {
    const panel = flat(src("../components/CookOrdersPanel.tsx"));
    assert.match(panel, /const reason = outcome === "Cancelled" \? cancelReasonText\(order\.cancel_reason\) : null;/);
    assert.match(panel, /outcome === "Delivered" \|\| outcome === "Collected"/);
  });

  it("the app itself never says 'cancelled by the customer' (the cook's notices come from the database)", () => {
    for (const f of ["../components/CookOrdersPanel.tsx", "../components/CookOrderCard.tsx", "./past-orders.ts", "./self-collect.ts"]) {
      assert.doesNotMatch(src(f), /cancelled by the customer/i, f);
    }
  });
});

// ---------------------------------------------------------------------------
// 6–7. Types, schema section, the three database files
// ---------------------------------------------------------------------------
describe("6–7. types, schema and database files", () => {
  const schema = src("../../docs/supabase-schema.sql");
  const section = schema.slice(schema.indexOf("-- 38. SELF COLLECT"));

  it("the Order type carries fulfilment, collected_at and cancel_reason (all optional)", () => {
    const types = flat(src("./types-orders.ts"));
    assert.match(types, /fulfilment\?: "delivery" \| "pickup" \| null;/);
    assert.match(types, /collected_at\?: string \| null;/);
    assert.match(types, /cancel_reason\?: string \| null;/);
  });

  it("schema section 38 has the columns, cancel reasons, grants, guard notes and get_pickup_address", () => {
    assert.ok(section.length > 100);
    assert.match(section, /add column if not exists fulfilment text not null default 'delivery'/);
    assert.match(section, /add column if not exists collected_at timestamptz/);
    assert.match(section, /check \(fulfilment in \('delivery', 'pickup'\)\)/);
    assert.match(section, /cancel_reason in \('not_paid_in_time', 'pickup_not_collected'\)/);
    assert.match(section, /grant select \(fulfilment, collected_at\) on public\.orders to authenticated;/);
    assert.match(section, /grant update \(collected_at\) on public\.orders to authenticated;/);
    assert.match(section, /orders_client_guard/);
    assert.match(section, /create or replace function public\.get_pickup_address\(p_order_id uuid\)/);
    assert.match(section, /revoke all on function public\.get_pickup_address\(uuid\) from public, anon;/);
  });

  it("the schema's grants and get_pickup_address match the install file exactly", () => {
    const install = src("../../docs/supabase-self-collect.sql").replace(/\r/g, "");
    const fn = (s: string) => s.slice(s.indexOf("create or replace function public.get_pickup_address"), s.indexOf("grant execute on function public.get_pickup_address"));
    assert.equal(fn(section.replace(/\r/g, "")), fn(install));
    for (const line of ["grant select (fulfilment, collected_at) on public.orders to authenticated;", "grant update (collected_at) on public.orders to authenticated;"]) {
      assert.ok(install.includes(line), line);
    }
  });

  it("all three database files are in docs/", () => {
    for (const f of ["supabase-self-collect.sql", "supabase-self-collect-live-test.sql", "supabase-self-collect-fix-1.sql"]) {
      assert.ok(existsSync(new URL(`../../docs/${f}`, import.meta.url)), f);
    }
  });
});
