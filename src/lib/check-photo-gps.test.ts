import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkPhotos, hasGpsPosition, photoName, report } from "../../scripts/check-photo-gps.mjs";

/** A made-up EXIF block: one directory pointing to a GPS directory that holds `gpsTag`. */
function exif(little: boolean, gpsTag: number | null): Buffer {
  const b = Buffer.alloc(64);
  const u16 = (v: number, o: number) => (little ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
  const u32 = (v: number, o: number) => (little ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));
  b.write(little ? "II" : "MM", 0, "latin1");
  u16(42, 2);
  u32(8, 4);
  u16(1, 8);
  u16(gpsTag === null ? 0x0112 : 0x8825, 10); // orientation only, or a GPS directory
  u32(26, 18);
  u16(1, 26);
  u16(gpsTag ?? 0, 28);
  return b;
}
const photo = (inside: Buffer | string) => Buffer.concat([Buffer.from("....Exif\0\0", "latin1"), Buffer.from(inside as string), Buffer.from("pixels")]);

describe("hasGpsPosition", () => {
  it("finds a latitude or longitude in either byte order, and in XMP text", () => {
    for (const little of [true, false]) for (const tag of [2, 4]) assert.equal(hasGpsPosition(photo(exif(little, tag))), true);
    assert.equal(hasGpsPosition(photo('<rdf exif:GPSLatitude="x"/>')), true);
  });
  it("is false with no GPS, with a GPS block that has no position, and for cut-off or junk data", () => {
    assert.equal(hasGpsPosition(photo(exif(true, null))), false);
    assert.equal(hasGpsPosition(photo(exif(true, 0x1d))), false); // date only
    for (const n of [4, 9, 20, 27]) assert.equal(hasGpsPosition(exif(true, 2).subarray(0, n)), false);
    assert.equal(hasGpsPosition(Buffer.from("II*\0\xff\xff\xff\xff", "latin1")), false);
    assert.equal(hasGpsPosition(Buffer.alloc(0)), false);
  });
});

describe("checkPhotos", () => {
  const base = "https://x.supabase.co/storage/v1/object/public/kitchen-photos/cook";
  const fakeFetch = (async (url: string) => {
    if (url.includes("gone")) return new Response("{}", { status: 404 });
    if (url.includes("page")) return new Response("<html>", { headers: { "content-type": "text/html" } });
    const body = new Uint8Array(photo(exif(true, url.includes("gps") ? 2 : null)));
    return new Response(body, { headers: { "content-type": "image/jpeg" } });
  }) as typeof fetch;

  it("lists only names, and keeps failed downloads apart from clean photos", async () => {
    const urls = [`${base}/gps.jpg?token=abc`, `${base}/ok.jpg`, `${base}/gone.jpg`, `${base}/page.jpg`, "http://x/insecure.jpg", "junk"];
    const result = await checkPhotos(urls, fakeFetch);
    assert.deepEqual(result.withGps, ["kitchen-photos/cook/gps.jpg"]);
    assert.equal(result.notChecked.length, 4);
    const text = report(result);
    assert.match(text, /Photos checked: 2 of 6\nPhotos with a GPS position: 1\n {2}kitchen-photos\/cook\/gps\.jpg\nNOT CHECKED/);
    assert.ok(!text.includes("token"));
  });

  it("names a photo by its storage path", () => {
    assert.equal(photoName(`${base}/hero-1.jpg`), "kitchen-photos/cook/hero-1.jpg");
  });
});
