import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FAILED_RETRY_MS, FOUND_TTL_MS, MAX_LOOKUPS_PER_CALL, NONE_TTL_MS, createStreetResolver, type StreetStore } from "./street-cache.ts";
import type { StreetLookup } from "./geocode.ts";

function oneMap(answers: Record<string, StreetLookup>) {
  const asked: string[] = [];
  const lookup = async (code: string): Promise<StreetLookup> => {
    asked.push(code);
    return answers[code] ?? { ok: true, street: null };
  };
  return { lookup, asked };
}

function table(saved: Record<string, string> = {}, { failRead = false, failWrite = false } = {}) {
  const writes: [string, string][] = [];
  const reads: string[][] = [];
  const store: StreetStore = {
    read: async (codes) => {
      reads.push(codes);
      if (failRead) throw new Error("table missing");
      return Object.fromEntries(codes.filter((c) => c in saved).map((c) => [c, saved[c]]));
    },
    write: async (code, street) => {
      if (failWrite) throw new Error("no permission");
      writes.push([code, street]);
    },
  };
  return { store, writes, reads };
}

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("street names: remembered so OneMap isn't asked again", () => {
  it("asks OneMap once, then answers from memory", async () => {
    const { lookup, asked } = oneMap({ "090001": { ok: true, street: "TELOK BLANGAH CRESCENT" } });
    const r = createStreetResolver({ lookup });
    assert.deepEqual(await r.resolve(["090001", "090001"]), { "090001": "TELOK BLANGAH CRESCENT" });
    assert.deepEqual(await r.resolve(["090001"]), { "090001": "TELOK BLANGAH CRESCENT" });
    assert.deepEqual(asked, ["090001"]);
  });

  it("a street remembered in the table is used without asking OneMap", async () => {
    const { lookup, asked } = oneMap({});
    const { store } = table({ "090001": "TELOK BLANGAH CRESCENT" });
    const r = createStreetResolver({ lookup, store: () => store });
    assert.deepEqual(await r.resolve(["090001"]), { "090001": "TELOK BLANGAH CRESCENT" });
    assert.deepEqual(asked, []);
  });

  it("a new OneMap answer is saved to the table for every server", async () => {
    const { lookup } = oneMap({ "090001": { ok: true, street: "TELOK BLANGAH CRESCENT" } });
    const { store, writes } = table();
    await createStreetResolver({ lookup, store: () => store }).resolve(["090001"]);
    assert.deepEqual(writes, [["090001", "TELOK BLANGAH CRESCENT"]]);
  });

  it("the same postal code asked at the same moment is looked up once", async () => {
    const { lookup, asked } = oneMap({ "090001": { ok: true, street: "TELOK BLANGAH CRESCENT" } });
    const r = createStreetResolver({ lookup });
    await Promise.all([r.resolve(["090001"]), r.resolve(["090001"]), r.resolve(["090001"])]);
    assert.deepEqual(asked, ["090001"]);
  });

  it("memory expires: found after 30 days, 'no street' after a day", async () => {
    const c = clock();
    const { lookup, asked } = oneMap({ "090001": { ok: true, street: "TELOK BLANGAH CRESCENT" } });
    const r = createStreetResolver({ lookup, now: c.now });
    await r.resolve(["090001", "999999"]);
    c.advance(NONE_TTL_MS + 1);
    await r.resolve(["090001", "999999"]);
    assert.deepEqual(asked, ["090001", "999999", "999999"]);
    c.advance(FOUND_TTL_MS);
    await r.resolve(["090001"]);
    assert.deepEqual(asked.filter((a) => a === "090001").length, 2);
  });
});

describe("street names: failures never break the card", () => {
  it("OneMap down: null (the card shows the postal code alone), asked again only after a minute", async () => {
    const c = clock();
    const { lookup, asked } = oneMap({ "090001": { ok: false, reason: "unavailable" } });
    const { store, writes } = table();
    const r = createStreetResolver({ lookup, store: () => store, now: c.now });
    assert.deepEqual(await r.resolve(["090001"]), { "090001": null });
    assert.deepEqual(await r.resolve(["090001"]), { "090001": null });
    assert.equal(asked.length, 1);
    c.advance(FAILED_RETRY_MS + 1);
    await r.resolve(["090001"]);
    assert.equal(asked.length, 2);
    assert.deepEqual(writes, []);
  });

  it("a lookup that throws is treated as OneMap being down", async () => {
    const r = createStreetResolver({
      lookup: async () => {
        throw new Error("boom");
      },
    });
    assert.deepEqual(await r.resolve(["090001"]), { "090001": null });
  });

  it("a table that can't be read or written (SQL not installed, no key) is ignored", async () => {
    const { lookup } = oneMap({ "090001": { ok: true, street: "TELOK BLANGAH CRESCENT" } });
    const { store } = table({}, { failRead: true, failWrite: true });
    assert.deepEqual(await createStreetResolver({ lookup, store: () => store }).resolve(["090001"]), { "090001": "TELOK BLANGAH CRESCENT" });
    assert.deepEqual(await createStreetResolver({ lookup, store: () => null }).resolve(["090001"]), { "090001": "TELOK BLANGAH CRESCENT" });
    const throwing = () => {
      throw new Error("env");
    };
    assert.deepEqual(await createStreetResolver({ lookup, store: throwing }).resolve(["090001"]), { "090001": "TELOK BLANGAH CRESCENT" });
  });

  it(`at most ${MAX_LOOKUPS_PER_CALL} OneMap lookups per call; the rest show the postal code alone this time`, async () => {
    const codes = Array.from({ length: MAX_LOOKUPS_PER_CALL + 5 }, (_, i) => String(100000 + i));
    const { lookup, asked } = oneMap({});
    const out = await createStreetResolver({ lookup }).resolve(codes);
    assert.equal(asked.length, MAX_LOOKUPS_PER_CALL);
    assert.equal(Object.keys(out).length, codes.length);
  });

  it("anything that isn't a 6-digit postal code is never looked up", async () => {
    const { lookup, asked } = oneMap({});
    assert.deepEqual(await createStreetResolver({ lookup }).resolve(["1 Secret Road", "12345", ""]), {});
    assert.deepEqual(asked, []);
  });
});
