import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DISH_NOT_FOUND,
  DISH_SOLD_OUT_COPY,
  PAUSE_NOT_FOUND,
  QUICK_SAVE_FAILED,
  SHOP_PAUSE_COPY,
  describeQuickSaveResult,
  isShopPaused,
  loadAcceptingOrders,
  toAcceptingOrders,
  toSoldOut,
} from "./shop-availability.ts";
import { planMenuSave } from "./menu-save.ts";

const src = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

/** A fake supabase whose kitchens read answers with `result` (or throws). */
function fakeSupabase(result: { data: unknown; error: { code?: string; message: string } | null } | Error) {
  const calls: { table?: string; columns?: string; eq?: [string, unknown] } = {};
  const query = {
    select(columns: string) {
      calls.columns = columns;
      return query;
    },
    eq(column: string, value: unknown) {
      calls.eq = [column, value];
      return query;
    },
    async maybeSingle() {
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return {
    calls,
    client: {
      from(table: string) {
        calls.table = table;
        return query;
      },
    } as unknown as Parameters<typeof loadAcceptingOrders>[0],
  };
}

describe("loadAcceptingOrders (optional column)", () => {
  it("reads only accepting_orders of the cook's own kitchen", async () => {
    const { client, calls } = fakeSupabase({ data: { accepting_orders: true }, error: null });
    assert.equal(await loadAcceptingOrders(client, "u1"), true);
    assert.deepEqual(calls, { table: "kitchens", columns: "accepting_orders", eq: ["id", "u1"] });
  });

  it("false when paused", async () => {
    const { client } = fakeSupabase({ data: { accepting_orders: false }, error: null });
    assert.equal(await loadAcceptingOrders(client, "u1"), false);
  });

  it("null (switch hidden) when the column doesn't exist yet: 42703", async () => {
    const { client } = fakeSupabase({ data: null, error: { code: "42703", message: 'column kitchens.accepting_orders does not exist' } });
    assert.equal(await loadAcceptingOrders(client, "u1"), null);
  });

  it("null on any other error, a throw, no row, or a non-boolean", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      assert.equal(await loadAcceptingOrders(fakeSupabase({ data: null, error: { code: "42501", message: "permission denied" } }).client, "u1"), null);
      assert.equal(await loadAcceptingOrders(fakeSupabase(new Error("Failed to fetch")).client, "u1"), null);
      assert.equal(await loadAcceptingOrders(fakeSupabase({ data: null, error: null }).client, "u1"), null);
      assert.equal(await loadAcceptingOrders(fakeSupabase({ data: { accepting_orders: "false" }, error: null }).client, "u1"), null);
    } finally {
      console.error = original;
    }
  });
});

describe("toAcceptingOrders / toSoldOut / isShopPaused", () => {
  it("only real booleans count", () => {
    assert.equal(toAcceptingOrders({ accepting_orders: false }), false);
    assert.equal(toAcceptingOrders({}), null);
    assert.equal(toAcceptingOrders(null), null);
    assert.equal(toSoldOut({ sold_out: true }), true);
    assert.equal(toSoldOut({ sold_out: false }), false);
    assert.equal(toSoldOut({}), undefined);
    assert.equal(toSoldOut({ sold_out: null }), undefined);
  });

  it("only an explicit false is paused (unknown never shows the banner)", () => {
    assert.equal(isShopPaused(false), true);
    assert.equal(isShopPaused(true), false);
    assert.equal(isShopPaused(null), false);
    assert.equal(isShopPaused(undefined), false);
  });
});

describe("describeQuickSaveResult", () => {
  it("is fine when a row was updated", () => {
    assert.equal(describeQuickSaveResult(null, [{ id: "x" }], DISH_NOT_FOUND), null);
  });

  it("treats 0 rows (filtered out by RLS) as a failure", () => {
    assert.equal(describeQuickSaveResult(null, [], DISH_NOT_FOUND), DISH_NOT_FOUND);
    assert.equal(describeQuickSaveResult(null, null, PAUSE_NOT_FOUND), PAUSE_NOT_FOUND);
  });

  it("explains a missing grant, a missing column and other errors", () => {
    assert.match(describeQuickSaveResult({ code: "42501", message: "permission denied for table kitchens" }, null, DISH_NOT_FOUND) ?? "", /can't be changed here yet/);
    assert.match(describeQuickSaveResult({ code: "42703", message: "column does not exist" }, null, DISH_NOT_FOUND) ?? "", /Reload/);
    assert.equal(describeQuickSaveResult({ message: "Failed to fetch" }, null, DISH_NOT_FOUND), QUICK_SAVE_FAILED);
  });
});

describe("copy", () => {
  it("uses the agreed wording", () => {
    assert.equal(SHOP_PAUSE_COPY.on, "Taking orders");
    assert.equal(SHOP_PAUSE_COPY.off, "Paused: customers can't order");
    assert.equal(SHOP_PAUSE_COPY.banner, "Your shop is paused. Customers can't order. Switch back on when you're ready.");
    assert.equal(DISH_SOLD_OUT_COPY.label, "Sold out");
    assert.equal(DISH_SOLD_OUT_COPY.hint, "Customers can't order this dish while it's on");
  });
});

describe("the menu save never writes sold_out", () => {
  it("planMenuSave updates and inserts carry only name, price and photo_url", () => {
    const plan = planMenuSave(
      [{ id: "a", name: "Laksa", price: 6, photo_url: null }],
      [
        { id: "a", name: "Laksa", price: 6.5, photo_url: "" },
        { key: "n", name: "Teh", price: 1.2, photo_url: "" },
      ],
    );
    for (const row of [...plan.updates, ...plan.inserts]) assert.ok(!("sold_out" in row));
  });
});

describe("Pause switch and Sold out switch (source)", () => {
  const form = flat(src("../components/KitchenSetupForm.tsx"));
  const pause = flat(src("../components/ShopPauseSwitch.tsx"));
  const kitchenPage = flat(src("../app/kitchen/page.tsx"));
  const home = flat(src("../app/page.tsx"));
  const shell = flat(src("../components/PartnerShell.tsx"));

  it("the pause switch updates accepting_orders only, on the cook's own row, and counts rows", () => {
    assert.match(pause, /\.from\("kitchens"\) \.update\(\{ accepting_orders: next \}\) \.eq\("id", userId\) \.select\("id"\)/);
    assert.match(pause, /describeQuickSaveResult\(updateError, data, PAUSE_NOT_FOUND\)/);
  });

  it("the kitchen form's big save never sends accepting_orders or sold_out", () => {
    const save = form.match(/saveKitchenRow\(supabase, userId, isEdit, \{.*?\}\);/)?.[0] ?? "";
    assert.ok(save.length > 0);
    assert.doesNotMatch(save, /accepting_orders/);
    assert.doesNotMatch(form, /insert\([^)]*sold_out/);
  });

  it("the pause switch sits outside the form, only for a saved kitchen whose value is known", () => {
    assert.match(form, /\{isEdit && acceptingOrders !== null && <ShopPauseSwitch userId=\{userId\} initial=\{acceptingOrders\} \/>\}/);
    assert.ok(form.indexOf("<ShopPauseSwitch") < form.indexOf("<form onSubmit"));
  });

  it("the dish switch shows only on saved dishes whose sold_out was read", () => {
    assert.match(form, /\{it\.id && it\.sold_out !== undefined && \(/);
    assert.match(form, /describeQuickSaveResult\(updateError, data, DISH_NOT_FOUND\)/);
  });

  it("the kitchen page and the dashboard read accepting_orders on their own, never failing the page", () => {
    assert.match(kitchenPage, /withTimeout\(\(\) => loadAcceptingOrders\(supabase, user\.id\)\)\.catch\(\(\) => null\)/);
    assert.match(kitchenPage, /acceptingOrders=\{acceptingOrders\}/);
    assert.match(home, /isShopPaused\(await withTimeout\(\(\) => loadAcceptingOrders\(supabase, user\.id\)\)\.catch\(\(\) => null\)\)/);
    assert.match(home, /shopPaused=\{shopPaused\}/);
    assert.match(shell, /\{isCook && shopPaused && \(/);
    assert.match(shell, /SHOP_PAUSE_COPY\.banner/);
  });

  it("KITCHEN_COLUMNS stays as it was (accepting_orders is never read with the kitchen's other columns)", () => {
    assert.doesNotMatch(src("./kitchen-private.ts"), /accepting_orders/);
  });
});
