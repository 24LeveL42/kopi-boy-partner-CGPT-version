/**
 * Counts which already-uploaded public photos still carry a GPS position.
 *
 *   node scripts/check-photo-gps.mjs <file with one https photo URL per line>
 *
 * It only downloads. It prints how many photos have a GPS position and their
 * storage names, never the position itself, and saves nothing to disk. Photos
 * that couldn't be downloaded are listed as NOT CHECKED, never counted as fine.
 *
 * Looks for a GPS latitude/longitude in EXIF (JPEG, PNG, WebP, HEIC) and in
 * plain-text XMP. Not covered: metadata that is itself compressed inside a PNG
 * (some desktop editors do this; phones don't).
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const GPS_IFD_TAG = 0x8825;
const GPS_LATITUDE = 2;
const GPS_LONGITUDE = 4;
const MAX_IFD_ENTRIES = 512;

/** Entries of the TIFF directory at `offset` as [tag, value offset], or [] if it isn't a valid one. */
function readDirectory(tiff, offset, little) {
  const u16 = (o) => (little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o) => (little ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (offset < 8 || offset + 2 > tiff.length) return [];
  const count = u16(offset);
  if (count === 0 || count > MAX_IFD_ENTRIES || offset + 2 + count * 12 > tiff.length) return [];
  return Array.from({ length: count }, (_, i) => {
    const entry = offset + 2 + i * 12;
    return [u16(entry), u32(entry + 8)];
  });
}

function tiffHasPosition(tiff, little) {
  if (tiff.length < 8) return false;
  const first = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  const gps = readDirectory(tiff, first, little).find(([tag]) => tag === GPS_IFD_TAG);
  return !!gps && readDirectory(tiff, gps[1], little).some(([tag]) => tag === GPS_LATITUDE || tag === GPS_LONGITUDE);
}

/** True if the image holds a GPS latitude or longitude. Never returns the value. */
export function hasGpsPosition(bytes) {
  const buf = Buffer.from(bytes);
  // EXIF is a small TIFF file inside the image, whatever the image format, so look for TIFF headers.
  for (const [header, little] of [["II*\0", true], ["MM\0*", false]]) {
    for (let at = buf.indexOf(header, 0, "latin1"); at >= 0; at = buf.indexOf(header, at + 1, "latin1")) {
      if (tiffHasPosition(buf.subarray(at), little)) return true;
    }
  }
  return buf.includes("GPSLatitude") || buf.includes("GPSLongitude"); // XMP
}

/** "<bucket>/<folder>/<file>" for a Supabase public URL, else the URL's path. Never the query string. */
export function photoName(url) {
  const path = decodeURIComponent(new URL(url).pathname);
  return path.split("/storage/v1/object/public/")[1] ?? path;
}

export async function checkPhotos(urls, fetchImpl = fetch) {
  const withGps = [];
  const notChecked = [];
  for (const url of urls) {
    let name = "(a line that is not an https URL)";
    try {
      if (new URL(url).protocol !== "https:") throw new Error("not https");
      name = photoName(url);
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
      const type = res.headers.get("content-type") ?? "";
      // An error page or a non-image must not be reported as a photo without GPS.
      if (!res.ok || !/^(image\/|application\/octet-stream)/.test(type)) throw new Error("not a photo");
      if (hasGpsPosition(await res.arrayBuffer())) withGps.push(name);
    } catch {
      notChecked.push(name);
    }
  }
  return { total: urls.length, withGps, notChecked };
}

export function report({ total, withGps, notChecked }) {
  return [
    `Photos checked: ${total - notChecked.length} of ${total}`,
    `Photos with a GPS position: ${withGps.length}`,
    ...withGps.map((n) => `  ${n}`),
    ...(notChecked.length ? [`NOT CHECKED (couldn't be downloaded as a photo): ${notChecked.length}`, ...notChecked.map((n) => `  ${n}`)] : []),
  ].join("\n");
}

async function main() {
  const listFile = process.argv[2];
  if (!listFile) {
    console.error("Usage: node scripts/check-photo-gps.mjs <file with one https photo URL per line>");
    process.exitCode = 2;
    return;
  }
  const lines = (await readFile(listFile, "utf8")).replace(/^﻿/, "").split(/\r?\n/);
  // The SQL Editor may wrap copied values in quotes.
  const urls = [...new Set(lines.map((l) => l.trim().replace(/^"|"$/g, "")).filter(Boolean))];
  const result = await checkPhotos(urls);
  console.log(report(result));
  if (result.notChecked.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
