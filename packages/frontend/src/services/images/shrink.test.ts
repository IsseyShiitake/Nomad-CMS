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

function bytes(...chunks: Array<number[] | Uint8Array>): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function ascii(text: string): number[] {
  return Array.from(text, (character) => character.charCodeAt(0));
}

function be32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function le16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function le24(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
}

function le32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

function exifTiff(orientation: number): Uint8Array<ArrayBuffer> {
  return bytes(
    ascii('II'),
    le16(42),
    le32(8),
    le16(1),
    le16(0x0112),
    le16(3),
    le32(1),
    le16(orientation),
    le16(0),
    le32(0),
  );
}

function pngChunk(type: string, data: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  return bytes(be32(data.length), ascii(type), data, be32(0));
}

function pngHeaderFile(
  name: string,
  width: number,
  height: number,
  options: { exif?: boolean } = {},
): File {
  const parts: Uint8Array<ArrayBuffer>[] = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', bytes(be32(width), be32(height), [8, 2, 0, 0, 0])),
  ];
  if (options.exif) parts.push(pngChunk('eXIf', exifTiff(6)));
  parts.push(pngChunk('IDAT', new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])));
  parts.push(new Uint8Array(3 * MB));
  return new File(parts, name, { type: 'image/png' });
}

function webpHeaderFile(
  name: string,
  width: number,
  height: number,
  options: { exifFlag?: boolean; exifChunk?: boolean } = {},
): File {
  const flags = options.exifFlag ? 0x08 : 0;
  const chunks: Uint8Array<ArrayBuffer>[] = [
    bytes(
      ascii('VP8X'),
      le32(10),
      [flags],
      [0, 0, 0],
      le24(width - 1),
      le24(height - 1),
    ),
  ];
  if (options.exifChunk) {
    const tiff = exifTiff(6);
    chunks.push(bytes(ascii('EXIF'), le32(tiff.length), tiff));
  }
  const body = bytes(...chunks);
  const header = bytes(ascii('RIFF'), le32(body.length + 4), ascii('WEBP'), body);
  return new File([header, new Uint8Array(3 * MB)], name, { type: 'image/webp' });
}

/** Builds a JPEG whose header carries the dimensions and optional orientation. */
function jpegHeaderFile(
  name: string,
  width: number,
  height: number,
  orientation?: number,
): File {
  const parts: Uint8Array<ArrayBuffer>[] = [new Uint8Array([0xff, 0xd8])];
  if (orientation !== undefined) {
    const payload = new Uint8Array(32);
    payload.set([0x45, 0x78, 0x69, 0x66, 0, 0], 0);
    payload.set([0x49, 0x49, 42, 0, 8, 0, 0, 0], 6);
    payload.set([1, 0], 14);
    payload.set([0x12, 0x01, 3, 0, 1, 0, 0, 0], 16);
    payload.set([orientation, 0], 24);
    parts.push(new Uint8Array([0xff, 0xe1, 0, payload.length + 2]), payload);
  }
  parts.push(
    new Uint8Array([
      0xff,
      0xc0,
      0,
      11,
      8,
      (height >> 8) & 0xff,
      height & 0xff,
      (width >> 8) & 0xff,
      width & 0xff,
      1,
      1,
      0x11,
      0,
      0xff,
      0xda,
    ]),
  );
  const padding = new Uint8Array(3 * MB);
  return new File([...parts, padding], name, { type: 'image/jpeg' });
}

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
  decoder?: (file: Blob, options?: ImageBitmapOptions) => Promise<ImageBitmap>,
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
  const decode = vi.fn(
    decoder ??
      (async () => ({ ...bitmapSize, close: vi.fn() }) as unknown as ImageBitmap),
  );
  vi.stubGlobal('createImageBitmap', decode);
  return { calls, context, decode };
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

  it('bounds the decode of a very large unrotated JPEG to a 2000 px long edge', async () => {
    const jpegFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' });
    const { calls, decode } = stubCanvasApi(
      [jpegFits],
      { width: 4000, height: 3000 },
      async (_file, options) => ({
        width: options?.resizeWidth ?? 4000,
        height: options?.resizeHeight ?? 3000,
        close: vi.fn(),
      }) as unknown as ImageBitmap,
    );
    const file = jpegHeaderFile('photo.jpg', 4000, 3000);

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, {
      imageOrientation: 'from-image',
      resizeWidth: 2000,
      resizeHeight: 1500,
      resizeQuality: 'high',
    });
    expect(calls.map((call) => [call.width, call.height])).toEqual([[2000, 1500]]);
  });

  it('bounds the decode when the EXIF orientation is explicitly 1', async () => {
    const jpegFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' });
    const { decode } = stubCanvasApi(
      [jpegFits],
      { width: 4000, height: 3000 },
      async (_file, options) => ({
        width: options?.resizeWidth ?? 4000,
        height: options?.resizeHeight ?? 3000,
        close: vi.fn(),
      }) as unknown as ImageBitmap,
    );
    const file = jpegHeaderFile('photo.jpg', 4000, 3000, 1);

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, {
      imageOrientation: 'from-image',
      resizeWidth: 2000,
      resizeHeight: 1500,
      resizeQuality: 'high',
    });
  });

  it('leaves a VP8X WebP with the EXIF flag set on the full decode (no resize options)', async () => {
    const webpFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/webp' });
    const { decode } = stubCanvasApi([webpFits]);
    const file = webpHeaderFile('rotated.webp', 4000, 3000, { exifFlag: true });

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    const options = decode.mock.calls[0]?.[1];
    expect(options).not.toHaveProperty('resizeWidth');
    expect(options).not.toHaveProperty('resizeHeight');
  });

  it('leaves a WebP carrying an EXIF chunk on the full decode (no resize options)', async () => {
    const webpFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/webp' });
    const { decode } = stubCanvasApi([webpFits]);
    const file = webpHeaderFile('tagged.webp', 4000, 3000, { exifChunk: true });

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    const options = decode.mock.calls[0]?.[1];
    expect(options).not.toHaveProperty('resizeWidth');
    expect(options).not.toHaveProperty('resizeHeight');
  });

  it('leaves a PNG carrying an eXIf chunk on the full decode (no resize options)', async () => {
    const pngFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/png' });
    const { decode } = stubCanvasApi([pngFits]);
    const file = pngHeaderFile('rotated.png', 4000, 3000, { exif: true });

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    const options = decode.mock.calls[0]?.[1];
    expect(options).not.toHaveProperty('resizeWidth');
    expect(options).not.toHaveProperty('resizeHeight');
  });

  it('bounds the decode of a large unflagged VP8X WebP', async () => {
    const webpFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/webp' });
    const { decode, calls } = stubCanvasApi(
      [webpFits],
      { width: 4000, height: 3000 },
      async (_file, options) => ({
        width: options?.resizeWidth ?? 4000,
        height: options?.resizeHeight ?? 3000,
        close: vi.fn(),
      }) as unknown as ImageBitmap,
    );
    const file = webpHeaderFile('plain.webp', 4000, 3000);

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, {
      imageOrientation: 'from-image',
      resizeWidth: 2000,
      resizeHeight: 1500,
      resizeQuality: 'high',
    });
    expect(calls.map((call) => [call.width, call.height])).toEqual([[2000, 1500]]);
  });

  it('bounds the decode of a plain PNG without eXIf', async () => {
    const pngFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/png' });
    const { decode, calls } = stubCanvasApi(
      [pngFits],
      { width: 4000, height: 3000 },
      async (_file, options) => ({
        width: options?.resizeWidth ?? 4000,
        height: options?.resizeHeight ?? 3000,
        close: vi.fn(),
      }) as unknown as ImageBitmap,
    );
    const file = pngHeaderFile('plain.png', 4000, 3000);

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, {
      imageOrientation: 'from-image',
      resizeWidth: 2000,
      resizeHeight: 1500,
      resizeQuality: 'high',
    });
    expect(calls.map((call) => [call.width, call.height])).toEqual([[2000, 1500]]);
  });

  it('leaves a rotated photo (orientation 6) on the full decode and unchanged ladder', async () => {
    const tooBig = new Blob([new Uint8Array(2 * MB)], { type: 'image/jpeg' });
    const jpegFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' });
    const { calls, decode } = stubCanvasApi((_type, width) =>
      width === 640 ? jpegFits : tooBig,
    );
    const file = jpegHeaderFile('portrait.jpg', 4000, 3000, 6);

    await shrinkOversizeImage(file);

    // Rotation 5-8 swaps the axes, so a resize box computed from raw
    // dimensions could squash the photo: orientation 2-8 keeps today's path.
    expect(decode).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    const options = decode.mock.calls[0]?.[1];
    expect(options).not.toHaveProperty('resizeWidth');
    expect(options).not.toHaveProperty('resizeHeight');
    expect(calls.map((call) => [call.width, call.height])).toEqual([
      [2000, 1500],
      [1000, 750],
      [640, 480],
    ]);
  });

  it('falls back to the unchanged two-step decode when resize options are rejected', async () => {
    const jpegFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' });
    const seenOptions: Array<ImageBitmapOptions | undefined> = [];
    const { calls } = stubCanvasApi(
      [jpegFits],
      { width: 4000, height: 3000 },
      async (_file, options) => {
        seenOptions.push(options);
        if (options && ('resizeWidth' in options || 'resizeHeight' in options)) {
          throw new TypeError('resize options not supported');
        }
        return { width: 4000, height: 3000, close: vi.fn() } as unknown as ImageBitmap;
      },
    );
    const file = jpegHeaderFile('photo.jpg', 4000, 3000);

    await shrinkOversizeImage(file);

    expect(seenOptions).toHaveLength(2);
    expect(seenOptions[0]).toMatchObject({
      imageOrientation: 'from-image',
      resizeWidth: 2000,
      resizeHeight: 1500,
      resizeQuality: 'high',
    });
    expect(seenOptions[1]).toEqual({ imageOrientation: 'from-image' });
    expect(calls[0]).toMatchObject({ width: 2000, height: 1500 });
  });

  it('decodes an unprobeable oversize file the way it did before (no bounding)', async () => {
    const jpegFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' });
    const { calls, decode } = stubCanvasApi([jpegFits]);
    const file = new File([new Uint8Array(3 * MB)], 'photo.heic', { type: 'image/heic' });

    await shrinkOversizeImage(file);

    expect(decode).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    const options = decode.mock.calls[0]?.[1];
    expect(options).not.toHaveProperty('resizeWidth');
    expect(options).not.toHaveProperty('resizeHeight');
    expect(calls[0]).toMatchObject({ width: 2000, height: 1500 });
  });

  it('decodes unbounded when the probe header read rejects', async () => {
    const jpegFits = new Blob([new Uint8Array(315 * 1024)], { type: 'image/jpeg' });
    const { decode } = stubCanvasApi([jpegFits]);
    const file = jpegHeaderFile('photo.jpg', 4000, 3000);
    vi.spyOn(file, 'slice').mockReturnValue({
      arrayBuffer: () => Promise.reject(new Error('header read failed')),
    } as unknown as Blob);

    const shrunk = await shrinkOversizeImage(file);

    expect(shrunk.size).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    expect(decode).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    const options = decode.mock.calls[0]?.[1];
    expect(options).not.toHaveProperty('resizeWidth');
    expect(options).not.toHaveProperty('resizeHeight');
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
