import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PHOTO_PREFIX,
  SHOP_ICON_COPY,
  isMissingColumn,
  kitchenPhotoPath,
  loadShopIcon,
  saveShopIcon,
  shopIconPreview,
  toShopIcon,
} from "./shop-icon.ts";
import { KITCHEN_COLUMNS } from "./kitchen-private.ts";

type Err = { code?: string; message: string } | null;
type Call = { op: "select" | "update" | "insert"; table: string; arg?: unknown; eq: [string, unknown][] };

/**
 * A fake of the bits of the Supabase client these helpers use. `store` is the
 * kitchens row's logo_image; `updateStores` false makes updates report success
 * without changing it (what a filtered update does).
 */
function fakeClient(opts: {
  store?: string | null;
  readError?: Err;
  updateError?: Err;
  updateStores?: boolean;
  noRow?: boolean;
  throws?: boolean;
} = {}) {
  const state = { store: opts.store ?? null, calls: [] as Call[] };
  const client = {
    from(table: string) {
      if (opts.throws) throw new Error("network down");
      const call: Call = { op: "select", table, eq: [] };
      const builder = {
        select(cols: string) {
          call.op = "select";
          call.arg = cols;
          return builder;
        },
        update(row: Record<string, unknown>) {
          call.op = "update";
          call.arg = row;
          return builder;
        },
        insert(row: Record<string, unknown>) {
          call.op = "insert";
          call.arg = row;
          return builder;
        },
        eq(col: string, val: unknown) {
          call.eq.push([col, val]);
          return builder;
        },
        maybeSingle() {
          state.calls.push(call);
          if (opts.readError) return Promise.resolve({ data: null, error: opts.readError });
          return Promise.resolve({ data: opts.noRow ? null : { logo_image: state.store }, error: null });
        },
        then(resolve: (v: { error: Err }) => unknown) {
          state.calls.push(call);
          if (call.op === "update" && !opts.updateError && opts.updateStores !== false) {
            state.store = (call.arg as { logo_image: string | null }).logo_image;
          }
          return Promise.resolve({ error: opts.updateError ?? null }).then(resolve);
        },
      };
      return builder;
    },
  };
  return { client: client as never, state };
}

const URL_A = "https://x.supabase.co/storage/v1/object/public/kitchen-photos/u1/logo-aaa.png";
const URL_B = "https://x.supabase.co/storage/v1/object/public/kitchen-photos/u1/logo-bbb.jpg";
const HERO = "https://x.supabase.co/storage/v1/object/public/kitchen-photos/u1/hero-ccc.jpg";

describe("upload path and file naming", () => {
  it("icons go in the cook's own folder as logo-<uuid>.<ext>", () => {
    assert.equal(kitchenPhotoPath("u1", PHOTO_PREFIX.icon, "My Logo.PNG", "abc"), "u1/logo-abc.png");
  });
  it("banners keep their hero-<uuid>.<ext> name, so the two never share a file", () => {
    assert.equal(kitchenPhotoPath("u1", PHOTO_PREFIX.banner, "shop.jpeg", "abc"), "u1/hero-abc.jpeg");
    assert.notEqual(PHOTO_PREFIX.banner, PHOTO_PREFIX.icon);
  });
  it("a file with no extension is stored as .jpg", () => {
    assert.equal(kitchenPhotoPath("u1", "logo", "photo", "abc"), "u1/logo-abc.jpg");
    assert.equal(kitchenPhotoPath("u1", "logo", "photo.", "abc"), "u1/logo-abc.jpg");
  });
  it("only the last dot counts", () => {
    assert.equal(kitchenPhotoPath("u1", "logo", "a.b.WEBP", "abc"), "u1/logo-abc.webp");
  });
});

describe("missing column", () => {
  it("recognises 42703 and PGRST204 only", () => {
    assert.ok(isMissingColumn({ code: "42703", message: "" }));
    assert.ok(isMissingColumn({ code: "PGRST204", message: "" }));
    assert.ok(!isMissingColumn({ code: "42501", message: "" }));
    assert.ok(!isMissingColumn(null));
  });

  it("loading with the column missing hides the box (null), without logging noise", async () => {
    const { client } = fakeClient({ readError: { code: "42703", message: "column kitchens.logo_image does not exist" } });
    assert.equal(await loadShopIcon(client, "u1"), null);
  });

  it("any other read failure also hides the box", async () => {
    const { client } = fakeClient({ readError: { code: "500", message: "boom" } });
    assert.equal(await loadShopIcon(client, "u1"), null);
    assert.equal(await loadShopIcon(fakeClient({ throws: true }).client, "u1"), null);
  });

  it("saving with the column missing says the icon isn't switched on yet", async () => {
    for (const code of ["42703", "PGRST204"]) {
      const { client } = fakeClient({ updateError: { code, message: "no column" } });
      const result = await saveShopIcon(client, "u1", URL_A);
      assert.deepEqual(result, { ok: false, missingColumn: true, message: SHOP_ICON_COPY.notOn });
    }
    assert.equal(SHOP_ICON_COPY.notOn, "Shop icon isn't switched on yet. Please message Kopi Boy.");
  });

  it("the kitchen's main column list never includes logo_image, so the page loads without it", () => {
    assert.ok(!KITCHEN_COLUMNS.split(",").map((c) => c.trim()).includes("logo_image"));
  });
});

describe("loading", () => {
  it("returns the saved icon, or null for no icon", async () => {
    assert.deepEqual(await loadShopIcon(fakeClient({ store: URL_A }).client, "u1"), { logo: URL_A });
    assert.deepEqual(await loadShopIcon(fakeClient({ store: null }).client, "u1"), { logo: null });
    assert.deepEqual(await loadShopIcon(fakeClient({ noRow: true }).client, "u1"), { logo: null });
  });
  it("reads only logo_image of the cook's own kitchen", async () => {
    const { client, state } = fakeClient({ store: URL_A });
    await loadShopIcon(client, "u1");
    assert.deepEqual(state.calls, [{ op: "select", table: "kitchens", arg: "logo_image", eq: [["id", "u1"]] }]);
  });
});

describe("saving and clearing", () => {
  it("saves a new icon with an update of only logo_image, then reads it back", async () => {
    const { client, state } = fakeClient({ store: URL_A });
    assert.deepEqual(await saveShopIcon(client, "u1", URL_B), { ok: true });
    assert.equal(state.store, URL_B);
    assert.deepEqual(state.calls[0], { op: "update", table: "kitchens", arg: { logo_image: URL_B }, eq: [["id", "u1"]] });
    assert.deepEqual(state.calls[1], { op: "select", table: "kitchens", arg: "logo_image", eq: [["id", "u1"]] });
    assert.equal(state.calls.length, 2);
  });

  it("Remove icon saves null", async () => {
    const { client, state } = fakeClient({ store: URL_A });
    assert.deepEqual(await saveShopIcon(client, "u1", null), { ok: true });
    assert.equal(state.store, null);
    assert.deepEqual(state.calls[0].arg, { logo_image: null });
  });

  it("an empty string is saved as null, never as ''", async () => {
    const { client, state } = fakeClient({ store: URL_A });
    assert.deepEqual(await saveShopIcon(client, "u1", "  "), { ok: true });
    assert.deepEqual(state.calls[0].arg, { logo_image: null });
  });

  it("never sends the banner (or any other column)", async () => {
    const { client, state } = fakeClient({ store: null });
    await saveShopIcon(client, "u1", URL_A);
    assert.deepEqual(Object.keys(state.calls[0].arg as object), ["logo_image"]);
  });

  it("a write error is reported as not saved", async () => {
    const { client } = fakeClient({ updateError: { code: "42501", message: "permission denied" } });
    assert.deepEqual(await saveShopIcon(client, "u1", URL_A), { ok: false, missingColumn: false, message: SHOP_ICON_COPY.notSaved });
  });

  it("a thrown network error is reported as not saved", async () => {
    assert.deepEqual(await saveShopIcon(fakeClient({ throws: true }).client, "u1", URL_A), {
      ok: false,
      missingColumn: false,
      message: SHOP_ICON_COPY.notSaved,
    });
  });
});

describe("read-back check", () => {
  it("an update that silently kept the old value is an error", async () => {
    const { client, state } = fakeClient({ store: URL_A, updateStores: false });
    const result = await saveShopIcon(client, "u1", URL_B);
    assert.deepEqual(result, { ok: false, missingColumn: false, message: SHOP_ICON_COPY.notSaved });
    assert.equal(state.store, URL_A);
  });

  it("a remove that silently kept the icon is an error", async () => {
    const { client } = fakeClient({ store: URL_A, updateStores: false });
    assert.equal((await saveShopIcon(client, "u1", null)).ok, false);
  });

  it("no row to read back is an error", async () => {
    const { client } = fakeClient({ noRow: true });
    assert.equal((await saveShopIcon(client, "u1", URL_A)).ok, false);
  });

  it("a failed read-back is an error", async () => {
    const { client } = fakeClient({ readError: { code: "500", message: "boom" } });
    assert.equal((await saveShopIcon(client, "u1", URL_A)).ok, false);
  });
});

describe("banner and icon independence", () => {
  it("toShopIcon keeps real values and turns blanks into null", () => {
    assert.equal(toShopIcon(URL_A), URL_A);
    assert.equal(toShopIcon(""), null);
    assert.equal(toShopIcon(null), null);
    assert.equal(toShopIcon(42), null);
  });

  it("the preview shows the icon when there is one, whatever the banner is", () => {
    assert.deepEqual(shopIconPreview(URL_A, HERO), { src: URL_A, isFallback: false });
    assert.deepEqual(shopIconPreview(URL_A, null), { src: URL_A, isFallback: false });
  });

  it("no icon falls back to the banner picture", () => {
    assert.deepEqual(shopIconPreview(null, HERO), { src: HERO, isFallback: true });
    assert.deepEqual(shopIconPreview("", HERO), { src: HERO, isFallback: true });
    assert.deepEqual(shopIconPreview(null, null), { src: null, isFallback: false });
  });

  // The form itself is a client component; these check its source so the two pictures stay apart.
  const form = readFileSync(new URL("../components/KitchenSetupForm.tsx", import.meta.url), "utf8");

  it("the kitchen form's main save never sends logo_image (a missing column can't break it)", () => {
    const row = form.slice(form.indexOf("saveKitchenRow(supabase, userId, isEdit"), form.indexOf("if (kitchenError) throw kitchenError"));
    assert.ok(row.includes("hero_image: heroImage.trim() || null"));
    assert.ok(!row.includes("logo_image"));
    assert.ok(!row.includes("shopIcon"));
  });

  it("the banner and icon have their own state and upload names", () => {
    assert.match(form, /uploadPhoto\(file, PHOTO_PREFIX\.banner\)/);
    assert.match(form, /uploadPhoto\(file, PHOTO_PREFIX\.icon\)/);
    assert.ok(!/setHeroImage\([^)]*PHOTO_PREFIX\.icon/.test(form));
    assert.ok(!/setShopIcon\([^)]*PHOTO_PREFIX\.banner/.test(form));
  });
});
