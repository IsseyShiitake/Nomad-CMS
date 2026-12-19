/**
 * Tests for the save-time browser shrink of oversize photos (plan D9,
 * 2026-12-15 scope change). jsdom has neither createImageBitmap nor a 2D
 * canvas, so both are stubbed with the same shapes the browser provides;
 * the blob sizes are chosen so each ladder rung's outcome is controlled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_IMAGE_BYTES } from '@cms/shared';
import { shrinkOversizeImage } from './shrink';

const MB = 1024 * 1024;

/** One recorded canvas rung: the encode request and the canvas geometry. */
interface RungCall {
  type?: string;
  quality?: unknown;
  width: number;
  height: number;
  fillStyle: string;
}

/**
 * Installs canvas + createImageBitmap stubs. `blobs` are answered either one
 * per encode call in order (the last one repeats if the ladder runs longer)
 * or by a resolver keyed on the requested (type, width).
 */
function stubCanvasApi(
  blobs: Array<Blob | null> | ((type: string | undefined, width: number) => Blob | null),
  bitmapSize = { width: 4000, height: 3000 },
) {
  const calls: RungCall[] = [];
  const context = {
    imageSmoothingQuality: '',
    fillStyle: '',
    fillRect: vi.fn(),
    drawImage: vi.fn(),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => context,
    toBlob: (callback: (blob: Blob | null) => void, type?: string, quality?: unknown) => {
      calls.push({
        type,
        quality,
        width: canvas.width,
        height: canvas.height,
        fillStyle: context.fillStyle,
      });
      const blob =
        typeof blobs === 'function'
          ? blobs(type, canvas.width)
          : (blobs[Math.min(calls.length - 1, blobs.length - 1)] ?? null);
      callback(blob);
    },
  };
  const realCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) =>
    tagName === 'canvas'
      ? (canvas as unknown as HTMLCanvasElement)
      : realCreateElement(tagName)) as typeof document.createElement);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ ...bitmapSize, close: vi.fn() }) as unknown as ImageBitmap),
  );
  return { calls, context };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('shrinkOversizeImage (audit follow-up, D9)', () => {
  it('shrinks an oversize file under the cap, extension taken from the returned blob', async () => {
    // Rung 1 (2000 px) encodes too big; rung 2 (1000 px) fits.
    const { calls, context } = stubCanvasApi([
      new Blob([new Uint8Array(2 * MB)], { type: 'image/jpeg' }),
      new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' }),
    ]);
    const file = new File([new Uint8Array(3 * MB)], 'photo.jpg', { type: 'image/jpeg' });

    const shrunk = await shrinkOversizeImage(file);

    expect(shrunk).not.toBe(file);
    expect(shrunk.size).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    expect(shrunk.name).toBe('photo.jpg');
    expect(shrunk.type).toBe('image/jpeg');
    expect(calls[0]!.width).toBe(2000);
    expect(calls[0]!.height).toBe(1500);
    expect(calls[1]!.width).toBe(1000);
    expect(calls[1]!.height).toBe(750);
    expect(calls.every((call) => call.type === 'image/jpeg')).toBe(true);
    expect(calls[0]!.quality).toBe(0.8);
    expect(context.imageSmoothingQuality).toBe('high');
    // JPEG has no alpha channel: the canvas is filled white first.
    expect(context.fillStyle).toBe('#ffffff');
    expect(context.fillRect).toHaveBeenCalled();
  });

  it('asks the decoder to apply the photo EXIF orientation explicitly', async () => {
    stubCanvasApi([new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' })]);
    const file = new File([new Uint8Array(3 * MB)], 'photo.jpg', { type: 'image/jpeg' });

    await shrinkOversizeImage(file);

    expect(createImageBitmap).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
  });

  it('decodes without the orientation option when the browser rejects that value', async () => {
    // Safari 15 and Firefox 93-110 know the option but not `from-image`, and
    // reject the whole call on the invalid value.
    stubCanvasApi([new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' })]);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (_file: Blob, options?: unknown) => {
        if (options) throw new TypeError('not a valid enum value of type ImageOrientation');
        return { width: 4000, height: 3000, close: vi.fn() } as unknown as ImageBitmap;
      }),
    );
    const file = new File([new Uint8Array(3 * MB)], 'photo.jpg', { type: 'image/jpeg' });

    const shrunk = await shrinkOversizeImage(file);

    expect(shrunk.size).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    expect(createImageBitmap).toHaveBeenLastCalledWith(file);
  });

  it('passes a file at or under the cap through untouched', async () => {
    // No stubs: a pass-through must never touch the canvas or the decoder.
    const atCap = new File([new Uint8Array(MB)], 'photo.jpg', { type: 'image/jpeg' });
    await expect(shrinkOversizeImage(atCap)).resolves.toBe(atCap);
    const under = new File([new Uint8Array(1024)], 'small.png', { type: 'image/png' });
    await expect(shrinkOversizeImage(under)).resolves.toBe(under);
  });

  it('accepts the browser fallback type when WebP was requested (Safari)', async () => {
    const pngBlob = new Blob([new Uint8Array(400 * 1024)], { type: 'image/png' });
    const { calls } = stubCanvasApi([pngBlob]);
    const file = new File([new Uint8Array(3 * MB)], 'shot.png', { type: 'image/png' });

    const shrunk = await shrinkOversizeImage(file);

    // WebP is requested for non-JPEG inputs…
    expect(calls[0]!.type).toBe('image/webp');
    // …but Safari silently returns PNG, and the returned blob wins.
    expect(shrunk.type).toBe('image/png');
    expect(shrunk.name).toBe('shot.png');
    expect(shrunk.size).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
  });

  it('retries a PNG fallback at the same rung as JPEG and keeps 2000 px', async () => {
    const pngTooBig = new Blob([new Uint8Array(2 * MB)], { type: 'image/png' });
    const jpegFits = new Blob([new Uint8Array(400 * 1024)], { type: 'image/jpeg' });
    const { calls } = stubCanvasApi((type) => (type === 'image/jpeg' ? jpegFits : pngTooBig));
    const file = new File([new Uint8Array(3 * MB)], 'shot.png', { type: 'image/png' });

    const shrunk = await shrinkOversizeImage(file);

    expect(shrunk.type).toBe('image/jpeg');
    expect(shrunk.name).toBe('shot.jpg');
    expect(shrunk.size).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    // WebP at 2000 fell back to an oversize PNG, then JPEG retried the SAME rung.
    expect(calls.map((call) => [call.type, call.width, call.height])).toEqual([
      ['image/webp', 2000, 1500],
      ['image/jpeg', 2000, 1500],
    ]);
    expect(calls[1]!.quality).toBe(0.8);
    expect(calls[1]!.fillStyle).toBe('#ffffff');
    // The ladder never descended below 2000 px.
    expect(calls.some((call) => call.width < 2000)).toBe(false);
  });

  it('retries a null WebP encode at the same rung as JPEG', async () => {
    const jpegFits = new Blob([new Uint8Array(400 * 1024)], { type: 'image/jpeg' });
    const { calls } = stubCanvasApi((type) => (type === 'image/jpeg' ? jpegFits : null));
    const file = new File([new Uint8Array(3 * MB)], 'shot.png', { type: 'image/png' });

    const shrunk = await shrinkOversizeImage(file);

    expect(shrunk.type).toBe('image/jpeg');
    expect(shrunk.name).toBe('shot.jpg');
    expect(calls.map((call) => [call.type, call.width])).toEqual([
      ['image/webp', 2000],
      ['image/jpeg', 2000],
    ]);
  });

  it('retries at each rung and lands at 640 px when 2000 and 1000 PNG fallbacks do not fit', async () => {
    const pngTooBig = new Blob([new Uint8Array(2 * MB)], { type: 'image/png' });
    const jpegFits = new Blob([new Uint8Array(400 * 1024)], { type: 'image/jpeg' });
    const { calls } = stubCanvasApi((type, width) =>
      type === 'image/jpeg' && width === 640 ? jpegFits : pngTooBig,
    );
    const file = new File([new Uint8Array(3 * MB)], 'shot.png', { type: 'image/png' });

    const shrunk = await shrinkOversizeImage(file);

    expect(shrunk.type).toBe('image/jpeg');
    expect(shrunk.name).toBe('shot.jpg');
    expect(calls.map((call) => [call.type, call.width, call.height])).toEqual([
      ['image/webp', 2000, 1500],
      ['image/jpeg', 2000, 1500],
      ['image/webp', 1000, 750],
      ['image/jpeg', 1000, 750],
      ['image/webp', 640, 480],
      ['image/jpeg', 640, 480],
    ]);
  });

  it('retries at the 640 px floor and fails with file_too_large when neither format fits', async () => {
    const pngTooBig = new Blob([new Uint8Array(2 * MB)], { type: 'image/png' });
    const jpegTooBig = new Blob([new Uint8Array(2 * MB)], { type: 'image/jpeg' });
    const { calls } = stubCanvasApi((type) =>
      type === 'image/jpeg' ? jpegTooBig : pngTooBig,
    );
    const file = new File([new Uint8Array(3 * MB)], 'shot.png', { type: 'image/png' });

    await expect(shrinkOversizeImage(file)).rejects.toThrow('file_too_large');

    expect(calls.map((call) => [call.type, call.width, call.height])).toEqual([
      ['image/webp', 2000, 1500],
      ['image/jpeg', 2000, 1500],
      ['image/webp', 1000, 750],
      ['image/jpeg', 1000, 750],
      ['image/webp', 640, 480],
      ['image/jpeg', 640, 480],
    ]);
  });

  it('never retries a JPEG input, even when the encode returns another type too big', async () => {
    const pngTooBig = new Blob([new Uint8Array(2 * MB)], { type: 'image/png' });
    const jpegFits = new Blob([new Uint8Array(400 * 1024)], { type: 'image/jpeg' });
    const { calls } = stubCanvasApi((_type, width) => (width === 2000 ? pngTooBig : jpegFits));
    const file = new File([new Uint8Array(3 * MB)], 'photo.jpg', { type: 'image/jpeg' });

    const shrunk = await shrinkOversizeImage(file);

    expect(shrunk.name).toBe('photo.jpg');
    expect(shrunk.type).toBe('image/jpeg');
    expect(calls.map((call) => [call.type, call.width])).toEqual([
      ['image/jpeg', 2000],
      ['image/jpeg', 1000],
    ]);
  });

  it('fails with image_unreadable when the browser cannot decode the file', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new Error('no decoder for this container');
      }),
    );
    const file = new File([new Uint8Array(3 * MB)], 'photo.jpg', { type: 'image/jpeg' });
    await expect(shrinkOversizeImage(file)).rejects.toThrow('image_unreadable');
  });

  it('fails with image_unreadable when createImageBitmap is missing', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const file = new File([new Uint8Array(3 * MB)], 'photo.jpg', { type: 'image/jpeg' });
    await expect(shrinkOversizeImage(file)).rejects.toThrow('image_unreadable');
  });

  it('fails with the too-large error when even the 640 px floor does not fit', async () => {
    const huge = new Blob([new Uint8Array(2 * MB)], { type: 'image/webp' });
    const { calls } = stubCanvasApi([huge, huge, huge]);
    const file = new File([new Uint8Array(3 * MB)], 'noise.webp', { type: 'image/webp' });

    await expect(shrinkOversizeImage(file)).rejects.toThrow('file_too_large');

    // The ladder stops at 640 px — never smaller.
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => call.width)).toEqual([2000, 1000, 640]);
  });
});
