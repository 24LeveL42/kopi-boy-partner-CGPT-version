import type { MerchantCategory } from "./types-kitchen";

// Must stay in sync with docs/supabase-schema.sql sections 28–33 (the
// kitchens_category_check / *_postal_code_check constraints, the private
// kitchen_addresses table, the derived public location and the
// acknowledged_terms_at trigger).

/**
 * The five business types a cook can pick, in display order. `label` is what
 * the cook sees and what cook_applications.business_type stores (section 26's
 * UEN trigger compares against 'Home Cook'); `id` is the kitchens.category slug.
 * Bakery is no longer offered: bakeries sit under Drinks & Desserts.
 */
export const MERCHANT_CATEGORIES: { id: MerchantCategory; label: string }[] = [
  { id: "home-cook", label: "Home Cook" },
  { id: "hawker", label: "Hawker" },
  { id: "restaurant", label: "Restaurant" },
  { id: "vegetarian", label: "Vegetarian" },
  { id: "drinks-desserts", label: "Drinks & Desserts" },
];

/** Retired categories and where they now sit (the database still accepts 'bakery' until phase 2). */
const RETIRED_CATEGORIES = new Map<string, MerchantCategory>([["bakery", "drinks-desserts"]]);
/** Retired business type labels on older applications. */
const RETIRED_BUSINESS_TYPES = new Map<string, MerchantCategory>([["Bakery", "drinks-desserts"]]);

/** Shown under the Kitchen Setup picker for a kitchen still stored as 'bakery'. */
export const BAKERY_MOVED_NOTE = "Bakeries now sit under Drinks & Desserts.";

/**
 * A pickable category for whatever kitchens.category holds: itself if it is
 * offered, 'bakery' -> 'drinks-desserts', anything else (or nothing) -> Home Cook.
 */
export function normalizeCategory(raw: string | null | undefined): MerchantCategory {
  const found = MERCHANT_CATEGORIES.find((c) => c.id === raw)?.id;
  if (found) return found;
  return (raw != null ? RETIRED_CATEGORIES.get(raw) : undefined) ?? "home-cook";
}

/** True for a stored category nobody can pick any more (today: 'bakery'). */
export function isRetiredCategory(raw: string | null | undefined): boolean {
  return raw != null && RETIRED_CATEGORIES.has(raw);
}

/**
 * The label to show for a stored category: its own label, the label it moved
 * to for a retired one, or the raw value for anything unknown (never throws).
 */
export function categoryLabel(raw: string | null | undefined): string {
  const id = isRetiredCategory(raw) ? normalizeCategory(raw) : raw;
  return MERCHANT_CATEGORIES.find((c) => c.id === id)?.label ?? (raw ?? "");
}

/**
 * Kitchen category for an application's business type label. "Bakery" (no
 * longer offered) moves to Drinks & Desserts; any other older label (e.g.
 * "Small Business") falls back to Home Cook.
 */
export function categoryForBusinessType(businessType: string | null): MerchantCategory {
  const found = MERCHANT_CATEGORIES.find((c) => c.label === businessType)?.id;
  if (found) return found;
  return (businessType != null ? RETIRED_BUSINESS_TYPES.get(businessType) : undefined) ?? "home-cook";
}

export function isValidPostalCode(raw: string): boolean {
  return /^\d{6}$/.test(raw.trim());
}

/**
 * A kitchen's exact location — a kitchen_addresses row. Only the owning cook
 * can read it directly; the rider currently assigned to a delivery there
 * gets it from get_delivery_kitchen_location
 * (schema sections 28 and 30). Everyone else only sees the coarse public
 * values on kitchens: postal_sector and rounded latitude/longitude (section 29).
 */
export interface KitchenLocation {
  business_address: string | null;
  postal_code: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** What anyone may see: "Postal sector 31". */
export function publicKitchenArea(postalSector: string | null | undefined): string {
  return postalSector ? `Postal sector ${postalSector}` : "";
}

/** "Blk 123 Toa Payoh Lor 1, #01-23, Singapore 310123" — whichever parts exist. */
export function formatKitchenAddress(loc: KitchenLocation): string {
  return [loc.business_address, loc.postal_code && `Singapore ${loc.postal_code}`].filter(Boolean).join(", ");
}

/** Google Maps link to the exact spot, falling back to the address text. */
export function kitchenMapsUrl(loc: KitchenLocation): string | null {
  const query = loc.latitude != null && loc.longitude != null ? `${loc.latitude},${loc.longitude}` : formatKitchenAddress(loc);
  return query ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}` : null;
}

/**
 * Google Maps search for the rider's drop-off: "address line, Singapore 310123",
 * or "Singapore 310123" with no address line. Never the unit or notes. Null
 * when there's neither (locked or very old orders). Built on the device only.
 */
export function dropOffMapsUrl(details: { delivery_address_line?: string | null; customer_postal_code?: string | null }): string | null {
  const line = details.delivery_address_line?.trim();
  const postal = details.customer_postal_code?.trim();
  const query = [line, postal && `Singapore ${postal}`].filter(Boolean).join(", ");
  return query ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}` : null;
}

export const KITCHEN_TERMS =
  "I acknowledge that Kopi Boy only connects customers with cooks. I am responsible for food safety, hygiene, pricing, and fulfilling orders I accept. Kopi Boy does not process payments or guarantee income.";
