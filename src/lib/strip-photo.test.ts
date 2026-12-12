import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PHOTO_JPEG_QUALITY, PHOTO_MAX_SIDE, PhotoReadError, fitWithin, stripPhotoMetadata, uploadStrippedPhoto } from "./strip-photo.ts";
import { uploadChatPhoto, uploadOrderChatPhoto } from "./order-chat-photo.ts";
import { uploadRiderPhoto } from "./rider-photo.ts";

// Node has no canvas, so the browser side is faked here: these check what the helper asks the
// browser to do and what gets uploaded, not the pixels.
type Fake = { width: number; height: number; loads: boolean; blob: Blob | null; noContext: boolean };
let fake: Fake;
let calls: unknown[][];
const CLEAN = new Blob(["clean"], { type: "image/jpeg" });
const original = { Image: globalThis.Image, document: globalThis.document, create: URL.createObjectURL, revoke: URL.revokeObjectURL };

beforeEach(() => {
  fake = { width: 4000, height: 3000, loads: true, blob: CLEAN, noContext: false };
  calls = [];
  class FakeImage {
    onload?: () => void;
    onerror?: () => void;
    naturalWidth = fake.width;
    naturalHeight = fake.height;
    set src(_url: string) {
      queueMicrotask(() => (fake.loads ? this.onload?.() : this.onerror?.()));
    }
  }
  const canvas = {
    width: 0,
    height: 0,
    getContext: () =>
      fake.noContext
        ? null
        : {
            set fillStyle(v: string) {
              calls.push(["fillStyle", v]);
            },
            fillRect: (...a: unknown[]) => calls.push(["fillRect", ...a]),
            drawImage: (_img: unknown, ...a: unknown[]) => calls.push(["drawImage", ...a]),
          },
    toBlob: (cb: (b: Blob | null) => void, type: string, quality: number) => {
      calls.push(["toBlob", type, quality]);
      cb(fake.blob);
    },
  };
  Object.assign(globalThis, { Image: FakeImage, document: { createElement: () => canvas } });
  URL.createObjectURL = () => "blob:photo";
  URL.revokeObjectURL = (u) => void calls.push(["revoke", u]);
});
afterEach(() => {
  Object.assign(globalThis, { Image: original.Image, document: original.document });
  URL.createObjectURL = original.create;
  URL.revokeObjectURL = original.revoke;
});

function fakeStorage(error: { message: string } | null = null) {
  const uploads: { bucket: string; path: string; body: unknown; options: unknown }[] = [];
  const supabase = {
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, body: unknown, options: unknown) => {
          uploads.push({ bucket, path, body, options });
          return { error };
        },
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://x/${bucket}/${path}` } }),
      }),
    },
  } as unknown as SupabaseClient;
  return { supabase, uploads };
}

const picked = (type = "image/jpeg", name = "IMG_1.JPG") => new File(["original with GPS"], name, { type });

describe("fitWithin", () => {
  it("brings the longest side down to 1600, either way up, keeping the shape", () => {
    assert.deepEqual(fitWithin(4000, 3000), { width: 1600, height: 1200 });
    assert.deepEqual(fitWithin(3000, 4000), { width: 1200, height: 1600 });
  });
  it("never enlarges, and never reaches 0", () => {
    assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
    assert.deepEqual(fitWithin(PHOTO_MAX_SIDE, 10), { width: PHOTO_MAX_SIDE, height: 10 });
    assert.deepEqual(fitWithin(100_000, 1), { width: 1600, height: 1 });
  });
});

describe("stripPhotoMetadata", () => {
  it("returns the canvas's new JPEG, drawn over white at the reduced size", async () => {
    assert.equal(await stripPhotoMetadata(picked()), CLEAN);
    assert.deepEqual(calls, [
      ["fillStyle", "#ffffff"],
      ["fillRect", 0, 0, 1600, 1200],
      ["drawImage", 0, 0, 1600, 1200],
      ["toBlob", "image/jpeg", PHOTO_JPEG_QUALITY],
      ["revoke", "blob:photo"],
    ]);
  });

  const failures: [string, Partial<Fake>][] = [
    ["the browser can't open it", { loads: false }],
    ["it has no size", { width: 0 }],
    ["there is no canvas", { noContext: true }],
    ["the canvas gives nothing back", { blob: null }],
    ["the canvas gives back something other than a JPEG", { blob: new Blob(["x"], { type: "image/png" }) }],
  ];
  for (const [name, change] of failures) {
    it(`refuses, uploads nothing and frees the photo when ${name}`, async () => {
      Object.assign(fake, change);
      const { supabase, uploads } = fakeStorage();
      await assert.rejects(uploadStrippedPhoto(supabase, "b", "u/p.jpg", picked()), PhotoReadError);
      assert.equal(uploads.length, 0);
      assert.deepEqual(calls.at(-1), ["revoke", "blob:photo"]);
    });
  }
});

describe("every upload function sends the clean copy, never the picked file", () => {
  const options = { contentType: "image/jpeg", upsert: false };

  it("rider photo", async () => {
    const { supabase, uploads } = fakeStorage();
    const url = await uploadRiderPhoto(supabase, "rider", picked("image/png", "me.png"));
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].body, CLEAN);
    assert.equal(uploads[0].bucket, "rider-photos");
    assert.match(uploads[0].path, /^rider\/photo-[0-9a-f-]{36}\.jpg$/);
    assert.deepEqual(uploads[0].options, options);
    assert.equal(url, `https://x/rider-photos/${uploads[0].path}`);
  });

  it("chat and delivery proof photos, including HEIC", async () => {
    const { supabase, uploads } = fakeStorage();
    assert.ok((await uploadChatPhoto(supabase, "partner-rider-chat-photos", "thread", "user", picked("image/heic", "a.heic"))).path);
    assert.ok(await uploadOrderChatPhoto(supabase, "order", "user", picked()));
    assert.deepEqual(uploads.map((u) => u.bucket), ["partner-rider-chat-photos", "order-chat-photos"]);
    for (const u of uploads) {
      assert.equal(u.body, CLEAN);
      assert.match(u.path, /^(thread|order)\/user\/[0-9a-f-]{36}\.jpg$/);
      assert.deepEqual(u.options, options);
    }
  });

  it("the size and type limits still apply to the picked file, with the same messages", async () => {
    const { supabase, uploads } = fakeStorage();
    await assert.rejects(uploadRiderPhoto(supabase, "r", picked("image/gif")), { message: "Please choose a JPG, PNG or WebP photo." });
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.jpg", { type: "image/jpeg" });
    await assert.rejects(uploadRiderPhoto(supabase, "r", big), { message: "That photo is too large — please choose one under 10 MB." });
    assert.equal(uploads.length, 0);
  });

  it("storage errors come through as before; an unreadable chat photo says what to do", async () => {
    const { supabase } = fakeStorage({ message: "Bucket is full" });
    assert.deepEqual(await uploadChatPhoto(supabase, "b", "t", "u", picked()), { path: null, error: "Bucket is full" });
    await assert.rejects(uploadRiderPhoto(supabase, "r", picked()), { message: "Bucket is full" });
    fake.loads = false;
    const result = await uploadChatPhoto(supabase, "b", "t", "u", picked("image/heic", "a.heic"));
    assert.deepEqual(result, { path: null, error: "This photo couldn't be opened. Please try a JPG or PNG photo." });
  });
});

describe("no upload path skips the helper", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f) && !/\.test\.\w+$/.test(f))
    .map((f) => ({ file: f, text: readFileSync(root + f, "utf8") }));
  const filesMatching = (re: RegExp) => sources.filter((s) => re.test(s.text)).map((s) => s.file).sort();

  it("strip-photo.ts is the only file that writes to storage", () => {
    const writes = /\.\s*upload\s*\(|uploadToSignedUrl|createSignedUploadUrl|\/storage\/v1\/|\/upload\/resumable|storage\s*\.\s*from\([^)]*\)\s*\.\s*update\s*\(/;
    assert.deepEqual(filesMatching(writes), ["lib/strip-photo.ts"]);
  });

  it("and it uploads only what stripPhotoMetadata returned", () => {
    const { text } = sources.find((s) => s.file === "lib/strip-photo.ts")!;
    assert.equal(text.match(/\.upload\(/g)?.length, 1);
    assert.match(text, /const clean = await stripPhotoMetadata\(file\);\s*const \{ error \} = await supabase\.storage\.from\(bucket\)\.upload\(path, clean,/);
  });

  it("kitchen banner, icon and dish photos go through it", () => {
    const { text } = sources.find((s) => s.file === "components/KitchenSetupForm.tsx")!;
    assert.match(text, /await uploadStrippedPhoto\(supabase, "kitchen-photos", path, file\)/);
    assert.equal(text.match(/await uploadPhoto\(file, PHOTO_PREFIX\.(banner|icon|dish)\)/g)?.length, 3);
  });

  it("the file pickers are the ones we know about (a new one must be checked, then added here)", () => {
    assert.deepEqual(filesMatching(/type=["'{]+file/), [
      "components/KitchenSetupForm.tsx",
      "components/PhotoPicker.tsx",
      "components/RiderDeliveriesPanel.tsx",
      "components/ThreadChat.tsx",
    ]);
  });
});
