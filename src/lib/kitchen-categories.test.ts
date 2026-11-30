import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BAKERY_MOVED_NOTE,
  MERCHANT_CATEGORIES,
  categoryForBusinessType,
  categoryLabel,
  isRetiredCategory,
  normalizeCategory,
} from "./kitchen-profile.ts";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("the category list", () => {
  it("is Home Cook, Hawker, Restaurant, Vegetarian, Drinks & Desserts, in that order", () => {
    assert.deepEqual(MERCHANT_CATEGORIES, [
      { id: "home-cook", label: "Home Cook" },
      { id: "hawker", label: "Hawker" },
      { id: "restaurant", label: "Restaurant" },
      { id: "vegetarian", label: "Vegetarian" },
      { id: "drinks-desserts", label: "Drinks & Desserts" },
    ]);
  });

  it("does not offer Bakery", () => {
    assert.ok(!MERCHANT_CATEGORIES.some((c) => /bakery/i.test(c.id) || /bakery/i.test(c.label)));
  });
});

describe("both pickers use that list and nothing else", () => {
  const apply = read("../components/ApplyForm.tsx");
  const setup = read("../components/KitchenSetupForm.tsx");

  it("sign-up (ApplyForm): the Business type dropdown is MERCHANT_CATEGORIES' labels", () => {
    const select = apply.slice(apply.indexOf('<select name="business_type"'), apply.indexOf("</select>", apply.indexOf('<select name="business_type"')));
    assert.match(select, /MERCHANT_CATEGORIES\.map\(\(c\) => \(\s*<option key=\{c\.id\}>\{c\.label\}<\/option>/);
  });

  it("Kitchen Setup: the Category picker is MERCHANT_CATEGORIES' slugs and labels", () => {
    const field = setup.slice(setup.indexOf('<Field label="Category">'), setup.indexOf('<Field label="Cuisine">'));
    assert.match(field, /MERCHANT_CATEGORIES\.map\(\(c\) => \(\s*<option key=\{c\.id\} value=\{c\.id\}>\s*\{c\.label\}/);
  });

  it("neither form mentions Bakery as a choice; the sign-up copy names Restaurant", () => {
    assert.doesNotMatch(apply, /bakery/i);
    // Kitchen Setup: no Bakery value anywhere, and the picker itself only names the help-line constant.
    assert.doesNotMatch(setup, /["`]bakery["`]/i);
    const field = setup.slice(setup.indexOf('<Field label="Category">'), setup.indexOf('<Field label="Cuisine">'));
    assert.doesNotMatch(field.replaceAll("BAKERY_MOVED_NOTE", ""), /bakery/i);
    assert.match(apply, /"Home cook, hawker, restaurant, vegetarian, or drinks & desserts"/);
  });

  it("Kitchen Setup starts from the normalised category and shows the note only for a retired one", () => {
    assert.match(setup, /useState<MerchantCategory>\(normalizeCategory\(storedCategory\)\)/);
    assert.match(setup, /\{isRetiredCategory\(storedCategory\) && \(\s*<p[^>]*>\s*\{BAKERY_MOVED_NOTE\}/);
    assert.equal(BAKERY_MOVED_NOTE, "Bakeries now sit under Drinks & Desserts.");
  });

  it("ClaimFlow shows the label through categoryLabel", () => {
    assert.match(read("../components/ClaimFlow.tsx"), /categoryLabel\(shop\.category\)/);
  });
});

describe("old and unknown values keep working", () => {
  it("business type labels map to their slug; Restaurant is restaurant", () => {
    for (const c of MERCHANT_CATEGORIES) assert.equal(categoryForBusinessType(c.label), c.id);
    assert.equal(categoryForBusinessType("Restaurant"), "restaurant");
  });

  it("the old Bakery label moves to Drinks & Desserts", () => {
    assert.equal(categoryForBusinessType("Bakery"), "drinks-desserts");
  });

  it("other old or missing labels fall back to Home Cook", () => {
    for (const t of ["Small Business", "", "bakery", "constructor", "toString", null]) {
      assert.equal(categoryForBusinessType(t), "home-cook");
    }
  });

  it("a stored 'bakery' kitchen opens (and saves) as drinks-desserts and is flagged as retired", () => {
    assert.equal(normalizeCategory("bakery"), "drinks-desserts");
    assert.equal(isRetiredCategory("bakery"), true);
    assert.equal(categoryLabel("bakery"), "Drinks & Desserts");
  });

  it("every offered slug stays itself and is not retired", () => {
    for (const c of MERCHANT_CATEGORIES) {
      assert.equal(normalizeCategory(c.id), c.id);
      assert.equal(isRetiredCategory(c.id), false);
      assert.equal(categoryLabel(c.id), c.label);
    }
  });

  it("an unknown category never throws: Home Cook in the picker, its raw value as a label", () => {
    for (const raw of ["bulk-orders", "drinks", "", "__proto__", "constructor", null, undefined]) {
      assert.doesNotThrow(() => normalizeCategory(raw));
      assert.equal(normalizeCategory(raw), "home-cook");
      assert.equal(isRetiredCategory(raw), false);
      assert.equal(categoryLabel(raw), raw ?? "");
    }
  });
});
