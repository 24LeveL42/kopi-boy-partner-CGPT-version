import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_EXTRA_CENTS,
  NO_OFFER,
  RIDER_MONEY_COPY,
  RIDER_MONEY_ERRORS,
  RIDER_PICKUP_PAY_TEXT,
  addStep,
  cleanNote,
  describeOfferError,
  distanceText,
  earnsBreakdown,
  formatCents,
  formatSgd,
  hasOffer,
  itemCountText,
  jobMoneyFor,
  loadJobMoney,
  offerEditable,
  offerError,
  offerFromInput,
  offerOf,
  offerPrefill,
  parseExtraInput,
  probeRiderMoney,
  riderMoneyInstalled,
  saveRiderOffer,
  savedOfferText,
  shopPaysRiderCents,
  toCents,
} from "./rider-money.ts";
import { orderTotal } from "./order-amounts.ts";

describe("copy", () => {
  it("calls it an extra, never a tip", () => {
    const all = JSON.stringify(RIDER_MONEY_COPY) + JSON.stringify(RIDER_MONEY_ERRORS) + RIDER_PICKUP_PAY_TEXT;
    assert.doesNotMatch(all, /\btip/i);
    assert.equal(RIDER_MONEY_COPY.extraLabel, "Extra for the rider");
    assert.equal(RIDER_MONEY_COPY.extraHelp, "Extra paid by you to the rider on top of the delivery fee. Riders see it before accepting.");
    assert.equal(RIDER_MONEY_COPY.noteLabel, "Message to riders (optional)");
    assert.equal(RIDER_MONEY_COPY.noteHelp, "Do not put phone numbers or the customer's address here.");
  });
  it("the rider is told the shop pays them, not to agree a fee", () => {
    assert.doesNotMatch(RIDER_PICKUP_PAY_TEXT, /agree/i);
    assert.match(RIDER_PICKUP_PAY_TEXT, /The shop pays you the delivery fee, plus any extra/);
  });
});

describe("amounts", () => {
  it("formats S$ amounts from dollars, numeric strings and cents", () => {
    assert.equal(formatSgd(4.5), "S$4.50");
    assert.equal(formatSgd("12.3"), "S$12.30");
    assert.equal(formatSgd(null), "S$0.00");
    assert.equal(formatCents(1050), "S$10.50");
    assert.equal(toCents("4.35"), 435);
    assert.equal(toCents(0.1 + 0.2), 30);
  });
  it("the shop pays the rider the delivery fee + extra", () => {
    assert.equal(shopPaysRiderCents(4.5, 500), 950);
    assert.equal(shopPaysRiderCents("4.35", 0), 435);
    assert.equal(shopPaysRiderCents(null, 1000), 1000);
  });
  it("the customer's total never includes the extra (it isn't even an order field)", () => {
    const order = { subtotal: 20, food_total: 18, delivery_fee_estimate: 4.5, merchant_extra_cents: 1000 };
    assert.equal(orderTotal(order), 22.5);
  });
  it("Add S$5 more stops at S$50", () => {
    assert.equal(addStep(0), 500);
    assert.equal(addStep(4800), MAX_EXTRA_CENTS);
    assert.equal(addStep(MAX_EXTRA_CENTS), MAX_EXTRA_CENTS);
  });
});

describe("Other amount", () => {
  it("accepts whole dollars and dollars with cents, up to S$50", () => {
    assert.deepEqual(parseExtraInput("8"), { ok: true, cents: 800 });
    assert.deepEqual(parseExtraInput(" 7.50 "), { ok: true, cents: 750 });
    assert.deepEqual(parseExtraInput("S$12.3"), { ok: true, cents: 1230 });
    assert.deepEqual(parseExtraInput("$0.05"), { ok: true, cents: 5 });
    assert.deepEqual(parseExtraInput("50"), { ok: true, cents: 5000 });
    assert.deepEqual(parseExtraInput("0"), { ok: true, cents: 0 });
  });
  it("refuses negative, too much, too many decimals and words", () => {
    assert.deepEqual(parseExtraInput("-5"), { ok: false, error: RIDER_MONEY_ERRORS.negative });
    assert.deepEqual(parseExtraInput("50.01"), { ok: false, error: RIDER_MONEY_ERRORS.tooHigh });
    assert.deepEqual(parseExtraInput("7.505"), { ok: false, error: RIDER_MONEY_ERRORS.tooManyCents });
    assert.deepEqual(parseExtraInput("ten"), { ok: false, error: RIDER_MONEY_ERRORS.notANumber });
    assert.deepEqual(parseExtraInput(""), { ok: false, error: RIDER_MONEY_ERRORS.notANumber });
    assert.deepEqual(parseExtraInput("1e3"), { ok: false, error: RIDER_MONEY_ERRORS.notANumber });
  });
});

describe("the offer (extra + message)", () => {
  it("limits: 0 to S$50, whole cents, message up to 200 characters, never below what riders saw", () => {
    assert.equal(offerError({ extraCents: 0, note: null }), null);
    assert.equal(offerError({ extraCents: 5000, note: "x".repeat(200) }), null);
    assert.equal(offerError({ extraCents: 5001, note: null }), RIDER_MONEY_ERRORS.tooHigh);
    assert.equal(offerError({ extraCents: -1, note: null }), RIDER_MONEY_ERRORS.negative);
    assert.equal(offerError({ extraCents: 1.5, note: null }), RIDER_MONEY_ERRORS.notANumber);
    assert.equal(offerError({ extraCents: 0, note: "x".repeat(201) }), RIDER_MONEY_ERRORS.noteTooLong);
    assert.equal(offerError({ extraCents: 500, note: null }, 1000), RIDER_MONEY_ERRORS.lower);
    assert.equal(offerError({ extraCents: 1000, note: null }, 1000), null);
  });
  it("cleans what the browser sends to the server action", () => {
    assert.deepEqual(offerFromInput(undefined), NO_OFFER);
    assert.deepEqual(offerFromInput({ extraCents: 500, note: "  hi  " }), { extraCents: 500, note: "hi" });
    assert.deepEqual(offerFromInput({ extraCents: 500, note: "   " }), { extraCents: 500, note: null });
    assert.equal(offerFromInput({ extraCents: "500" }), null);
    assert.equal(offerFromInput({ extraCents: 500, note: 3 }), null);
    assert.equal(offerFromInput("x"), null);
  });
  it("blank messages are no message", () => {
    assert.equal(cleanNote("  "), null);
    assert.equal(cleanNote(undefined), null);
    assert.equal(cleanNote(" urgent "), "urgent");
    assert.equal(hasOffer(NO_OFFER), false);
    assert.equal(hasOffer({ extraCents: 0, note: "urgent" }), true);
    assert.equal(hasOffer({ extraCents: 500, note: null }), true);
  });
});

const T1 = "2026-12-08T10:00:00Z";
const T2 = "2026-12-08T10:30:00Z";

describe("the request's offer", () => {
  it("installed only when the column came back", () => {
    assert.equal(riderMoneyInstalled({ merchant_extra_cents: 0 }), true);
    assert.equal(riderMoneyInstalled({}), false);
    assert.equal(riderMoneyInstalled(undefined), false);
  });
  it("editable while open with no rider; locked once a rider accepts", () => {
    assert.equal(offerEditable({ status: "open", rider_id: null, created_at: T1 }), true);
    for (const status of ["accepted", "release_requested", "completed", "cancelled"]) {
      assert.equal(offerEditable({ status, rider_id: "r1", created_at: T1 }), false, status);
    }
    assert.equal(offerEditable({ status: "open", rider_id: "r1", created_at: T1 }), false);
  });
  it("reads the offer, treating a row from before the SQL as no offer", () => {
    assert.deepEqual(offerOf({ status: "open", created_at: T1, merchant_extra_cents: 500, merchant_note: "hi" }), { extraCents: 500, note: "hi" });
    assert.deepEqual(offerOf({ status: "open", created_at: T1 }), NO_OFFER);
  });
  it("after a rider drops the job, the panel starts with the last extra and message", () => {
    const dropped = { status: "release_requested", created_at: T1, merchant_extra_cents: 1000, merchant_note: "Urgent" };
    assert.deepEqual(offerPrefill([dropped]), { extraCents: 1000, note: "Urgent" });
    const newer = { status: "cancelled", created_at: T2, merchant_extra_cents: 1500, merchant_note: null };
    assert.deepEqual(offerPrefill([dropped, newer]), { extraCents: 1500, note: null });
    assert.deepEqual(offerPrefill([]), NO_OFFER);
    assert.deepEqual(offerPrefill(null), NO_OFFER);
    assert.deepEqual(offerPrefill([{ status: "release_requested", created_at: T1 }]), NO_OFFER);
  });
});

describe("saving the offer (set_delivery_extra)", () => {
  function fake(result: { data?: unknown; error?: { code?: string; message?: string } | null } | Error) {
    const calls: { fn: string; args: unknown }[] = [];
    const client = {
      async rpc(fn: string, args: unknown) {
        calls.push({ fn, args });
        if (result instanceof Error) throw result;
        return { data: result.data ?? null, error: result.error ?? null };
      },
    };
    return { client: client as unknown as Parameters<typeof saveRiderOffer>[0], calls };
  }

  it("sends the request, the extra in cents and the cleaned message", async () => {
    const { client, calls } = fake({ data: { extra_cents: 1000, note: "Urgent", realerted: true, realerts_left: 2 } });
    const result = await saveRiderOffer(client, "req-1", { extraCents: 1000, note: " Urgent " }, 500);
    assert.deepEqual(result, { ok: true, extraCents: 1000, note: "Urgent", realerted: true, realertsLeft: 2 });
    assert.deepEqual(calls, [{ fn: "set_delivery_extra", args: { p_request: "req-1", p_extra_cents: 1000, p_note: "Urgent" } }]);
  });
  it("checks the limits before calling the database", async () => {
    const { client, calls } = fake({ data: {} });
    assert.deepEqual(await saveRiderOffer(client, "req-1", { extraCents: 500, note: null }, 1000), { ok: false, message: RIDER_MONEY_ERRORS.lower });
    assert.deepEqual(await saveRiderOffer(client, "req-1", { extraCents: 6000, note: null }), { ok: false, message: RIDER_MONEY_ERRORS.tooHigh });
    assert.equal(calls.length, 0);
  });
  it("turns database refusals into plain messages", async () => {
    const cases: [{ code?: string; message?: string }, string][] = [
      [{ message: "A rider has already accepted this delivery. The extra and message are locked." }, RIDER_MONEY_ERRORS.locked],
      [{ message: "Riders have already been told about this extra. It can only go up." }, RIDER_MONEY_ERRORS.lower],
      [{ message: "This delivery is no longer open." }, RIDER_MONEY_ERRORS.notOpen],
      [{ message: "This delivery was not found." }, RIDER_MONEY_ERRORS.notFound],
      [{ code: "PGRST202", message: "Could not find the function" }, RIDER_MONEY_ERRORS.notReady],
      [{ message: "some raw database text" }, RIDER_MONEY_ERRORS.notSaved],
    ];
    for (const [error, message] of cases) {
      assert.equal(describeOfferError(error), message);
      const { client } = fake({ error });
      assert.deepEqual(await saveRiderOffer(client, "req-1", { extraCents: 500, note: null }), { ok: false, message });
    }
  });
  it("never throws", async () => {
    const { client } = fake(new Error("network"));
    assert.deepEqual(await saveRiderOffer(client, "req-1", { extraCents: 500, note: null }), { ok: false, message: RIDER_MONEY_ERRORS.notSaved });
  });
  it("tells the shop whether riders were alerted again", () => {
    const ok = { ok: true as const, extraCents: 1000, note: null, realertsLeft: 0 };
    assert.equal(savedOfferText({ ...ok, realerted: true }, true), "Saved. On-duty riders were alerted again.");
    assert.match(savedOfferText({ ...ok, realerted: false }, true), /already alerted 3 times/);
    assert.equal(savedOfferText({ ...ok, realerted: false }, false), "Saved.");
  });
});

describe("is the feature installed?", () => {
  const client = (error: unknown, throws = false) =>
    ({
      from: () => ({
        select: () => ({
          limit: async () => {
            if (throws) throw new Error("network");
            return { data: [], error };
          },
        }),
      }),
    }) as unknown as Parameters<typeof probeRiderMoney>[0];
  it("yes when the column can be read; no on any error (old behaviour stays)", async () => {
    assert.equal(await probeRiderMoney(client(null)), true);
    assert.equal(await probeRiderMoney(client({ code: "42703", message: "column does not exist" })), false);
    assert.equal(await probeRiderMoney(client(null, true)), false);
  });
});

describe("the rider's amounts (get_delivery_job_money)", () => {
  const row = {
    delivery_request_id: "req-1",
    food_subtotal: "20.00",
    discount_total: "2.00",
    food_total: "18.00",
    delivery_fee: "4.50",
    order_total: "22.50",
    merchant_extra_cents: 1000,
    rider_earns: "14.50",
    merchant_note: "Please help",
    item_count: 3,
    distance_km: "3.20",
    ready_at: null,
  };
  const rpcClient = (data: unknown, error: unknown = null, throws = false) =>
    ({
      async rpc() {
        if (throws) throw new Error("network");
        return { data, error };
      },
    }) as unknown as Parameters<typeof loadJobMoney>[0];

  it("keys the rows by request; a job with no row is 'none'", async () => {
    const load = await loadJobMoney(rpcClient([row]), ["req-1", "req-2"]);
    assert.equal(load.status, "ok");
    const one = jobMoneyFor(load, "req-1");
    assert.equal(one.status, "ok");
    if (one.status === "ok") {
      assert.equal(one.money.rider_earns, "14.50");
      assert.equal("delivery_request_id" in one.money, false);
    }
    assert.deepEqual(jobMoneyFor(load, "req-2"), { status: "none" });
  });
  it("a failed call is an error (the card says so), never 'no amounts'", async () => {
    assert.deepEqual(await loadJobMoney(rpcClient(null, { code: "PGRST202" }), ["req-1"]), { status: "error" });
    assert.deepEqual(await loadJobMoney(rpcClient(null, null, true), ["req-1"]), { status: "error" });
    assert.deepEqual(jobMoneyFor({ status: "error" }, "req-1"), { status: "error" });
  });
  it("no jobs, no call", async () => {
    assert.deepEqual(await loadJobMoney(rpcClient(null, null, true), []), { status: "ok", byId: {} });
  });
  it("the small print under 'You earn'", () => {
    assert.equal(earnsBreakdown(row), "Delivery fee S$4.50 + Extra S$10.00, paid by the shop");
    assert.equal(earnsBreakdown({ delivery_fee: 4.5, merchant_extra_cents: 0 }), "Delivery fee S$4.50 + Extra S$0.00, paid by the shop");
  });
  it("items and distance", () => {
    assert.equal(itemCountText(1), "1 item");
    assert.equal(itemCountText(3), "3 items");
    assert.equal(distanceText("3.20"), "3.2 km from the shop to the drop-off");
    assert.equal(distanceText(null), null);
    assert.equal(distanceText(0), null);
  });
});

const flat = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\s+/g, " ");

describe("screen wiring", () => {
  const rider = flat("../components/RiderDeliveriesPanel.tsx");
  const money = flat("../components/RiderJobMoney.tsx");
  const card = flat("../components/CookOrderCard.tsx");

  it("the wrong 'agree the fee' text is gone from the rider screen", () => {
    assert.doesNotMatch(rider, /Agree the delivery fee/);
    assert.match(rider, /\{RIDER_PICKUP_PAY_TEXT\}/);
  });
  it("the amounts show on open job cards and on the active job", () => {
    assert.equal(rider.match(/<RiderJobMoney /g)?.length, 2);
  });
  it("the drop-off keeps the existing locked-then-unlocked flow", () => {
    assert.match(rider, /<RiderDropOff/);
    assert.match(rider, /<RiderJobDestination details=\{r\.delivery\} destination=\{destinationFor\(destinations, r\.id\)\} \/>/);
  });
  it("the shop's message is rendered as plain text, never as HTML", () => {
    assert.doesNotMatch(money, /dangerouslySetInnerHTML|href=/);
    assert.match(money, /\{note\}/);
  });
  it("the shop card never adds the extra to the customer's total", () => {
    assert.match(card, /S\$\{orderTotal\(order\)\.toFixed\(2\)\}/);
    assert.doesNotMatch(card, /orderTotal\([^)]*\)\s*\+/);
  });
});
