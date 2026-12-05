/**
 * Shop icon (kitchens.logo_image): the small square picture next to the shop
 * name in the Customer app. Separate from the banner (kitchens.hero_image);
 * null means the Customer app shows the banner picture there instead.
 *
 * The column is added by SQL that's installed separately. Until it exists it
 * is read on its own (never in KITCHEN_COLUMNS) and written on its own (never
 * in the kitchen form's main row), so a missing column only hides the icon
 * box or shows SHOP_ICON_COPY.notOn: Kitchen Setup and the banner never break.
 * Kept free of Next.js imports so it can be tested with a fake client.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { saveKitchenRow } from "./kitchen-private.ts";

export const SHOP_ICON_COPY = {
  label: "Shop icon (optional)",
  help: "The small square picture next to your shop name. Use your logo or a close-up of your food. If you don't add one, your banner picture is used.",
  upload: "Upload icon",
  change: "Change icon",
  remove: "Remove icon",
  usingBanner: "No icon yet: customers see your banner picture here.",
  removed: "Icon removed. Customers will see your banner picture here once you save.",
  notOn: "Shop icon isn't switched on yet. Please message Kopi Boy.",
  notSaved: "Your kitchen was saved, but your shop icon wasn't. Please try saving again.",
} as const;

/** Storage file name prefixes in the kitchen-photos bucket. */
export const PHOTO_PREFIX = { banner: "hero", icon: "logo", dish: "dish" } as const;

/**
 * Where an uploaded picture goes in the kitchen-photos bucket: the cook's own
 * folder (the bucket's storage rules require it), `<user id>/<prefix>-<uuid>.<ext>`.
 */
export function kitchenPhotoPath(userId: string, prefix: string, fileName: string, uuid: string): string {
  const dot = fileName.lastIndexOf(".");
  const ext = (dot >= 0 ? fileName.slice(dot + 1) : "").toLowerCase() || "jpg";
  return `${userId}/${prefix}-${uuid}.${ext}`;
}

type ErrorLike = { code?: string; message?: string } | null;

/** The column isn't there yet: Postgres 42703, or PostgREST's PGRST204 on a write. */
export function isMissingColumn(error: ErrorLike): boolean {
  return error?.code === "42703" || error?.code === "PGRST204";
}

/** A stored value: a non-empty string, or null. */
export function toShopIcon(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The cook's saved icon. `{ logo }` (null = no icon) when the column is
 * there; null when it's not known (column missing, or the read failed), and
 * then the icon box is hidden so nothing is saved over a value we didn't see.
 */
export async function loadShopIcon(
  supabase: Pick<SupabaseClient, "from">,
  kitchenId: string,
): Promise<{ logo: string | null } | null> {
  try {
    const { data, error } = await supabase
      .from("kitchens")
      .select("logo_image")
      .eq("id", kitchenId)
      .maybeSingle<{ logo_image?: unknown }>();
    if (error) {
      if (!isMissingColumn(error)) console.error("Shop icon: couldn't read logo_image", error);
      return null;
    }
    return { logo: toShopIcon(data?.logo_image) };
  } catch (e) {
    console.error("Shop icon: couldn't read logo_image", e);
    return null;
  }
}

export type ShopIconSave = { ok: true } | { ok: false; missingColumn: boolean; message: string };

/**
 * Saves only kitchens.logo_image, through the same kitchen update path as the
 * banner (saveKitchenRow, on a row that exists), then reads it back: the
 * database can keep the old value without an error (e.g. a filtered update),
 * so it only counts as saved if the row now holds what was sent.
 */
export async function saveShopIcon(
  supabase: Pick<SupabaseClient, "from">,
  kitchenId: string,
  logo: string | null,
): Promise<ShopIconSave> {
  const value = toShopIcon(logo);
  const fail = (error: ErrorLike): ShopIconSave => {
    const missingColumn = isMissingColumn(error);
    if (!missingColumn) console.error("Shop icon: couldn't save logo_image", error);
    return { ok: false, missingColumn, message: missingColumn ? SHOP_ICON_COPY.notOn : SHOP_ICON_COPY.notSaved };
  };
  try {
    const { error } = await saveKitchenRow(supabase, kitchenId, true, { logo_image: value });
    if (error) return fail(error);
    const back = await supabase
      .from("kitchens")
      .select("logo_image")
      .eq("id", kitchenId)
      .maybeSingle<{ logo_image?: unknown }>();
    if (back.error) return fail(back.error);
    if (!back.data || toShopIcon(back.data.logo_image) !== value) return fail({ message: "logo_image read back differs from what was saved" });
    return { ok: true };
  } catch (e) {
    return fail(e instanceof Error ? { message: e.message } : null);
  }
}

/** What the icon box previews: the icon, or the banner it falls back to. */
export function shopIconPreview(logo: string | null, banner: string | null): { src: string | null; isFallback: boolean } {
  const icon = toShopIcon(logo);
  if (icon) return { src: icon, isFallback: false };
  const hero = toShopIcon(banner);
  return { src: hero, isFallback: !!hero };
}
