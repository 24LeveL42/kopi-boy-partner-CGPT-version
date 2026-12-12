import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The one way an image leaves the Partner app. Phone photos carry hidden
 * metadata (EXIF), which can include the GPS position of a cook's home, so
 * every picture is re-drawn on a canvas and saved as a new JPEG first: only
 * the visible pixels survive.
 *
 * If a photo can't be re-drawn it is refused. The original is never uploaded
 * as a fallback. strip-photo.test.ts checks that nothing else in src/ uploads
 * to storage.
 */

/** Longest side of an uploaded photo, in pixels. Smaller photos keep their size. */
export const PHOTO_MAX_SIDE = 1600;
export const PHOTO_JPEG_QUALITY = 0.85;

/** Uploads are always JPEG now, so storage paths are built from this name, not the picked file's. */
export const STRIPPED_PHOTO_NAME = "photo.jpg";

/** This browser can't open the photo (e.g. HEIC outside Safari, or a damaged file). Safe to show as-is. */
export class PhotoReadError extends Error {
  constructor() {
    super("This photo couldn't be opened. Please try a JPG or PNG photo.");
    this.name = "PhotoReadError";
  }
}

/** Scales width x height down so the longest side is at most `max`. Never scales up. */
export function fitWithin(width: number, height: number, max = PHOTO_MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new PhotoReadError());
    img.src = url;
  });
}

/** A new JPEG with the same picture and no metadata. Throws PhotoReadError if that isn't possible. */
export async function stripPhotoMetadata(file: Blob): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    // An <img> applies the photo's EXIF orientation itself: naturalWidth/Height and
    // drawImage are already the right way up, so no rotation is needed here.
    const img = await loadImage(url);
    if (!img.naturalWidth || !img.naturalHeight) throw new PhotoReadError();

    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new PhotoReadError();
    // JPEG has no transparency: without this, a see-through logo would turn black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", PHOTO_JPEG_QUALITY));
    if (!blob || blob.type !== "image/jpeg") throw new PhotoReadError();
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Strips the photo, then uploads the clean copy to `path`, which must end in
 * .jpg. Never overwrites an existing object. Throws PhotoReadError, or the
 * storage error.
 */
export async function uploadStrippedPhoto(
  supabase: Pick<SupabaseClient, "storage">,
  bucket: string,
  path: string,
  file: Blob
): Promise<void> {
  const clean = await stripPhotoMetadata(file);
  const { error } = await supabase.storage.from(bucket).upload(path, clean, { contentType: "image/jpeg", upsert: false });
  if (error) throw error;
}
