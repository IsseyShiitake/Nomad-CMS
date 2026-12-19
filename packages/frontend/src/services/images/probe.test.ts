/**
 * Tests for the header-only image probe (2026-12-19 large-photo hardening).
 * Headers are hand-built byte arrays: only the first 64 KiB is ever read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseImageHeader, probeImageHeader } from './probe';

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

function be16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

function be32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function le16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function le32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

function exifSegment(orientation: number, littleEndian: boolean): Uint8Array<ArrayBuffer> {
  const tiff = littleEndian
    ? bytes(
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
      )
    : bytes(
        ascii('MM'),
        be16(42),
        be32(8),
        be16(1),
        be16(0x0112),
        be16(3),
        be32(1),
        be16(orientation),
        be16(0),
        be32(0),
      );
  const payload = bytes(ascii('Exif\0\0'), tiff);
  return bytes([0xff, 0xe1], be16(payload.length + 2), payload);
}

function jpegHeader(width: number, height: number, orientation?: number): Uint8Array<ArrayBuffer> {
  return bytes(
    [0xff, 0xd8],
    orientation === undefined ? [] : exifSegment(orientation, true),
    [0xff, 0xc0],
    be16(11),
    [8],
    be16(height),
    be16(width),
    [1, 1, 0x11, 0],
    [0xff, 0xda],
  );
}

function pngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  return bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    be32(13),
    ascii('IHDR'),
    be32(width),
    be32(height),
    [8, 2, 0, 0, 0],
    be32(0),
  );
}

function gifHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  return bytes(ascii('GIF89a'), le16(width), le16(height), [0, 0, 0]);
}

function webpHeader(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes(ascii('RIFF'), le32(chunk.length + 4), ascii('WEBP'), chunk);
}

function vp8Chunk(width: number, height: number): Uint8Array<ArrayBuffer> {
  return bytes(
    ascii('VP8 '),
    le32(10),
    [0, 0, 0],
    [0x9d, 0x01, 0x2a],
    le16(width),
    le16(height),
  );
}

function vp8lChunk(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return bytes(ascii('VP8L'), le32(5), [0x2f], le32(bits));
}

function vp8xChunk(width: number, height: number): Uint8Array<ArrayBuffer> {
  const w = width - 1;
  const h = height - 1;
  return bytes(
    ascii('VP8X'),
    le32(10),
    [0],
    [0, 0, 0],
    [w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff],
    [h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff],
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseImageHeader', () => {
  it('reads a JPEG without EXIF orientation as unrotated', () => {
    expect(parseImageHeader(jpegHeader(4000, 3000))).toEqual({
      width: 4000,
      height: 3000,
      orientation: null,
    });
  });

  it('reads EXIF orientation 6 and reports the oriented dimensions', () => {
    expect(parseImageHeader(jpegHeader(4000, 3000, 6))).toEqual({
      width: 3000,
      height: 4000,
      orientation: 6,
    });
  });

  it('reads an explicit EXIF orientation 1', () => {
    expect(parseImageHeader(jpegHeader(4000, 3000, 1))).toEqual({
      width: 4000,
      height: 3000,
      orientation: 1,
    });
  });

  it('reads big-endian EXIF orientation too', () => {
    const header = bytes(
      [0xff, 0xd8],
      exifSegment(8, false),
      [0xff, 0xc0],
      be16(11),
      [8],
      be16(3000),
      be16(4000),
      [1, 1, 0x11, 0],
      [0xff, 0xda],
    );
    expect(parseImageHeader(header)).toEqual({
      width: 3000,
      height: 4000,
      orientation: 8,
    });
  });

  it('rejects a malformed EXIF block instead of guessing the orientation', () => {
    const truncated = jpegHeader(4000, 3000, 6).slice(0, 26);
    expect(parseImageHeader(truncated)).toBeNull();
  });

  it('reads PNG IHDR dimensions', () => {
    expect(parseImageHeader(pngHeader(1200, 800))).toEqual({
      width: 1200,
      height: 800,
      orientation: null,
    });
  });

  it('reads GIF screen descriptor dimensions', () => {
    expect(parseImageHeader(gifHeader(500, 400))).toEqual({
      width: 500,
      height: 400,
      orientation: null,
    });
  });

  it('reads WebP VP8 (lossy) dimensions', () => {
    expect(parseImageHeader(webpHeader(vp8Chunk(1600, 900)))).toEqual({
      width: 1600,
      height: 900,
      orientation: null,
    });
  });

  it('reads WebP VP8L (lossless) dimensions', () => {
    expect(parseImageHeader(webpHeader(vp8lChunk(1600, 900)))).toEqual({
      width: 1600,
      height: 900,
      orientation: null,
    });
  });

  it('reads WebP VP8X (extended) canvas dimensions', () => {
    expect(parseImageHeader(webpHeader(vp8xChunk(1600, 900)))).toEqual({
      width: 1600,
      height: 900,
      orientation: null,
    });
  });

  it('returns null for an unprobeable container (AVIF/HEIC or random bytes)', () => {
    expect(
      parseImageHeader(bytes([0, 0, 0, 24], ascii('ftypavif'), new Uint8Array(32))),
    ).toBeNull();
    expect(parseImageHeader(new Uint8Array(128))).toBeNull();
  });
});

describe('probeImageHeader', () => {
  it('reads only the first 64 KiB of the file', async () => {
    const header = jpegHeader(4000, 3000, 6);
    const file = new Blob([header, new Uint8Array(128 * 1024)]);
    const sliceSpy = vi.spyOn(file, 'slice');

    await expect(probeImageHeader(file)).resolves.toEqual({
      width: 3000,
      height: 4000,
      orientation: 6,
    });
    expect(sliceSpy).toHaveBeenCalledWith(0, 65536);
  });

  it('returns null for an unprobeable blob', async () => {
    await expect(probeImageHeader(new Blob([new Uint8Array(64)]))).resolves.toBeNull();
  });
});
