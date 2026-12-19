/**
 * Save-time browser shrink of oversize photos (plan decision D9, 2026-12-15).
 *
 * The Workers Free plan caps request CPU at ~10 ms, so the backend cannot
 * re-encode anything and uploads are limited to MAX_IMAGE_BYTES (1 MiB) —
 * smaller than an ordinary phone photo. Instead of a dead end at pick time,
 * oversize photos are decoded here (EXIF orientation applied; EXIF, GPS
 * included, is dropped — a privacy plus) and re-encoded down a ladder of
 * long edges until the result fits the cap.
 *
 * Browsers without a WebP canvas encoder (Safari) silently return PNG, which
 * is lossless and often does not fit the cap even at 2000 px. When a WebP
 * request is not honoured and the result does not fit, that same rung is
 * retried as JPEG (white fill) so the photo keeps its resolution instead of
 * walking down to the 640 px floor.
 *
 * The source decode is bounded to a 2000 px long edge only when a header
 * probe finds EXIF orientation 1 or no orientation at all, so a 48-100 MP
 * photo never materialises at full size as RGBA. Photos with EXIF orientation
 * 2-8, WebP/PNG files that may carry EXIF orientation, and photos whose header
 * cannot be probed (AVIF, HEIC, unknown) stay on the unbounded decode with the
 * same orientation fallback as before.
 *
 * Named limits: an animated WebP/AVIF over the cap is flattened to a still
 * (animation detection is not affordable here); a transparent PNG that only
 * fits as JPEG loses its transparency (white background); rotated photos
 * (EXIF orientation 2-8) and WebP/PNG files with EXIF metadata keep the
 * full-size decode; the repository keeps the web-sized image, not the
 * original.
 */

import { MAX_IMAGE_BYTES } from '@cms/shared';
import { probeImageHeader } from './probe';
import type { ImageProbe } from './probe';

/** Long-edge ladder in px: the first rung whose output fits wins; never smaller than the last. */
const LADDER_PX = [2000, 1000, 640];

/** Canvas encode quality for the re-encode. */
const ENCODE_QUALITY = 0.8;

/** File extensions for the blob types browsers actually return from canvas encoders. */
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/png': 'png',
};

/**
 * Returns `file` unchanged when it is at or under the cap — no re-encode, no
 * quality loss. Oversize files are decoded and re-encoded down the ladder;
 * the returned File's name and type reflect the blob the browser ACTUALLY
 * produced (Safari has no WebP canvas encoder and silently returns PNG).
 * Throws the machine code 'image_unreadable' when the browser cannot decode
 * the file (or has no decoder/canvas at all), and 'file_too_large' when even
 * the floor rung does not fit. Both codes are localized by the editor UI
 * (describeSaveError).
 */
export async function shrinkOversizeImage(file: File): Promise<File> {
  if (file.size <= MAX_IMAGE_BYTES) return file;
  const source = await decodeImage(file);
  try {
    // JPEG keeps its format (the input is already in it); anything else
    // asks for WebP — no browser encodes AVIF from a canvas, and Safari's
    // missing WebP encoder falls back to PNG by spec, so the requested type
    // is never trusted: the extension comes from the returned blob. A JPEG
    // input never retries; a WebP request that fell back to PNG (or null)
    // retries ONCE at the same rung as JPEG before descending the ladder.
    const requestedType = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp';
    const basename = file.name.replace(/\.[^.]+$/, '');
    for (const longEdge of LADDER_PX) {
      const scale = Math.min(1, longEdge / Math.max(source.width, source.height));
      const blob = await renderToBlob(source, requestedType, scale);
      if (blob && blob.size <= MAX_IMAGE_BYTES) {
        return toUploadedFile(blob, basename);
      }
      if (requestedType === 'image/webp' && (!blob || blob.type !== 'image/webp')) {
        const jpegBlob = await renderToBlob(source, 'image/jpeg', scale);
        if (jpegBlob && jpegBlob.size <= MAX_IMAGE_BYTES) {
          return toUploadedFile(jpegBlob, basename);
        }
      }
    }
    throw new Error('file_too_large');
  } finally {
    source.close();
  }
}

/**
 * Decodes an image once for the shrink (and the pick-time readability probe).
 * Very large unrotated photos (EXIF orientation 1 or absent) are bounded to a
 * 2000 px long edge with the aspect ratio preserved. Photos with EXIF
 * orientation 2-8, WebP/PNG files that may carry EXIF orientation, and photos
 * whose header cannot be probed keep the existing unbounded decode. When the
 * browser rejects an option the fallback is exactly today's two-step ladder:
 * `{ imageOrientation: 'from-image' }`, then no options at all. The caller
 * owns the bitmap and must close it.
 */
export async function decodeImage(file: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== 'function') throw new Error('image_unreadable');
  let probe: ImageProbe | null = null;
  try {
    probe = await probeImageHeader(file);
  } catch {
    // A failed header read must never refuse the photo: decode as before.
    probe = null;
  }
  const attempts: Array<ImageBitmapOptions | null> = [];
  if (
    probe &&
    (probe.orientation === null || probe.orientation === 1) &&
    Math.max(probe.width, probe.height) > LADDER_PX[0]!
  ) {
    const scale = LADDER_PX[0]! / Math.max(probe.width, probe.height);
    attempts.push({
      imageOrientation: 'from-image',
      resizeWidth: Math.max(1, Math.round(probe.width * scale)),
      resizeHeight: Math.max(1, Math.round(probe.height * scale)),
      resizeQuality: 'high',
    });
  }
  // Safari 15 and Firefox 93-110 reject the `from-image` value itself, so
  // retry without it: a wrongly rotated photo beats a refused one.
  attempts.push({ imageOrientation: 'from-image' }, null);
  for (const options of attempts) {
    try {
      return options ? await createImageBitmap(file, options) : await createImageBitmap(file);
    } catch {
      // Browser rejected this option set (or the image is undecodable);
      // try the next, older fallback.
    }
  }
  throw new Error('image_unreadable');
}

/** Draws the bitmap onto a fresh canvas at `scale` and encodes it. */
async function renderToBlob(
  source: ImageBitmap,
  requestedType: string,
  scale: number,
): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('image_unreadable');
  context.imageSmoothingQuality = 'high';
  if (requestedType === 'image/jpeg') {
    // JPEG has no alpha channel: fill white first so transparency becomes a
    // white background instead of black.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), requestedType, ENCODE_QUALITY);
  });
}

/** Wraps the encoded blob in a File named after the original. */
function toUploadedFile(blob: Blob, basename: string): File {
  const extension = EXTENSIONS[blob.type] ?? 'png';
  return new File([blob], `${basename}.${extension}`, { type: blob.type });
}
