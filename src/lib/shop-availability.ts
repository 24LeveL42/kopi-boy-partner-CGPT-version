/**
 * Pause orders (kitchens.accepting_orders) and sold-out dishes
 * (menu_items.sold_out), docs/supabase-shop-pause-and-soldout.sql.
 *
 * Both are cook switches that save straight away, each with its own update
 * of that one column: never through the kitchen form's big save. Until the
 * SQL has run the columns don't exist, and then the switches are simply not
 * shown (the optional-column pattern): nothing else changes.
 *
 * The Customer app and place_order enforce them; here the cook only sets them.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const SHOP_PAUSE_COPY = {
  on: "Taking orders",
  off: "Paused: customers can't order",
  hintOn: "Customers can order from your shop.",
  hintOff: "Your shop stays listed, but customers can't place new orders until you switch this back on.",
  banner: "Your shop is paused. Customers can't order. Switch back on when you're ready.",
  bannerAction: "Manage kitchen",
} as const;

export const DISH_SOLD_OUT_COPY = {
  label: "Sold out",
  hint: "Customers can't order this dish while it's on",
} as const;

/**
 * The cook's own kitchens.accepting_orders. null = not known (the column
 * doesn't exist yet, it can't be read, or there's no kitchen): the switch and
 * the paused banner are then hidden. Read on its own, never with the kitchen's
 * other columns, so a failure here never breaks the page that asks.
 */
export async function loadAcceptingOrders(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
): Promise<boolean | null> {
  try {
    const { data, error } = await supabase
      .from("kitchens")
      .select("accepting_orders")
      .eq("id", userId)
      .maybeSingle<{ accepting_orders?: unknown }>();
    if (error) {
      // 42703: the SQL hasn't run yet. Anything else is logged, and the switch is hidden either way.
      if (error.code !== "42703") console.error("Shop pause: couldn't read accepting_orders", error);
      return null;
    }
    return toAcceptingOrders(data);
  } catch (e) {
    console.error("Shop pause: couldn't read accepting_orders", e);
    return null;
  }
}

/** A real boolean from the row, or null (no row, or no such column). */
export function toAcceptingOrders(row: { accepting_orders?: unknown } | null | undefined): boolean | null {
  return typeof row?.accepting_orders === "boolean" ? row.accepting_orders : null;
}

/** menu_items.sold_out from a select("*") row: a boolean once the SQL has run, otherwise undefined (switch hidden). */
export function toSoldOut(row: { sold_out?: unknown }): boolean | undefined {
  return typeof row.sold_out === "boolean" ? row.sold_out : undefined;
}

/** Only an explicit false is "paused": unknown (null) never shows the banner. */
export function isShopPaused(acceptingOrders: boolean | null | undefined): boolean {
  return acceptingOrders === false;
}

export const QUICK_SAVE_FAILED = "Couldn't save this change. Check your connection and try again.";

/**
 * The result of one quick switch update. An update that RLS filters out
 * returns no error, just no rows, so 0 rows is a failure too.
 */
export function describeQuickSaveResult(
  error: { message?: string; code?: string } | null,
  rows: unknown[] | null,
  notFound: string,
): string | null {
  if (error) {
    if (error.code === "42501" || error.message?.includes("permission denied")) return "This can't be changed here yet. Contact Kopi Boy HQ.";
    if (error.code === "42703") return "This isn't available yet. Reload the page.";
    return QUICK_SAVE_FAILED;
  }
  if (!rows || rows.length === 0) return notFound;
  return null;
}

export const PAUSE_NOT_FOUND = "Your kitchen wasn't found. Reload the page and try again.";
export const DISH_NOT_FOUND = "This dish wasn't found. It may have been removed. Reload the page.";
