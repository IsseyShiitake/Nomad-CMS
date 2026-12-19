/**
 * Header-only image probe (2026-12-19 large-photo hardening).
 *
 * Very large photos are bounded at decode time so a 48-100 MP source never
 * materialises at full size as RGBA. To compute a non-squashing resize box
 * the shrink needs the image dimensions (and EXIF orientation) before the
 * decode. Only the first 64 KiB is read; the file itself is never loaded.
 *
 * Supported headers: JPEG (SOF dimensions + APP1 EXIF orientation), PNG IHDR
 * plus chunks up to IDAT, WebP VP8/VP8L/VP8X and GIF screen descriptor.
 * WebP/PNG files that may carry EXIF orientation return null rather than
 * reporting "no orientation", so a rotated image is never bounded from its
 * unrotated dimensions. Anything else (AVIF, HEIC, an unknown or malformed
 * header, a truncated JPEG before SOS) also returns null, which leaves the
 * caller on the pre-existing unbounded decode path.
 */

/** Maximum number of leading bytes read by the probe (64 KiB). */
const HEADER_BYTES = 65536;

/** Dimensions and EXIF orientation read from an image header. */
export interface ImageProbe {
  /** Width after applying EXIF orientation (swapped for orientations 5-8). */
  width: number;
  /** Height after applying EXIF orientation. */
  height: number;
  /** EXIF orientation 1-8, or null when none is known. */
  orientation: number | null;
}

/** Reads at most the first 64 KiB of `file` and parses its header. */
export async function probeImageHeader(file: Blob): Promise<ImageProbe | null> {
  const header = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  return parseImageHeader(header);
}

/** Pure header parser; returns null when dimensions or orientation are unreadable. */
export function parseImageHeader(bytes: Uint8Array): ImageProbe | null {
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52 &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0 &&
    bytes[11] === 13
  ) {
    const width = ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
    const height = ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
    if (!width || !height) return null;
    return parsePng(bytes, width, height);
  }
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const width = bytes[6]! | (bytes[7]! << 8);
    const height = bytes[8]! | (bytes[9]! << 8);
    if (!width || !height) return null;
    return { width, height, orientation: null };
  }
  if (
    bytes.length >= 20 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return parseWebp(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return parseJpeg(bytes);
  }
  return null;
}

/**
 * Walks PNG chunks from offset 8 until the first IDAT. Per the PNG
 * specification eXIf precedes IDAT; seeing one means the orientation is not
 * known from the IHDR. A walk that cannot reach IDAT inside the header slice
 * is also treated as unknown (null) rather than bounded by guesswork.
 */
function parsePng(bytes: Uint8Array, width: number, height: number): ImageProbe | null {
  let offset = 8;
  let firstChunk = true;
  while (offset + 8 <= bytes.length) {
    const length =
      ((bytes[offset]! << 24) |
        (bytes[offset + 1]! << 16) |
        (bytes[offset + 2]! << 8) |
        bytes[offset + 3]!) >>>
      0;
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    if (firstChunk) {
      if (type !== 'IHDR') return null;
      firstChunk = false;
    } else if (type === 'eXIf') {
      return null;
    } else if (type === 'IDAT') {
      return { width, height, orientation: null };
    }
    const nextOffset = offset + 12 + length;
    if (nextOffset > bytes.length) return null;
    offset = nextOffset;
  }
  return null;
}

/**
 * Scans JPEG marker segments until SOS. A SOF segment gives the raw
 * dimensions and an APP1 Exif segment gives orientation; a malformed or
 * truncated segment returns null rather than guessing.
 */
function parseJpeg(bytes: Uint8Array): ImageProbe | null {
  let width = 0;
  let height = 0;
  let orientation: number | null = null;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    let markerOffset = offset + 1;
    while (markerOffset < bytes.length && bytes[markerOffset] === 0xff) markerOffset += 1;
    if (markerOffset >= bytes.length) return null;
    const marker = bytes[markerOffset]!;
    offset = markerOffset + 1;
    if (marker === 0xda) {
      if (!width || !height) return null;
      const swap = orientation !== null && orientation >= 5 && orientation <= 8;
      return {
        width: swap ? height : width,
        height: swap ? width : height,
        orientation,
      };
    }
    if (marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (marker === 0xd9) return null;
      continue;
    }
    if (offset + 2 > bytes.length) return null;
    const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segmentLength < 2) return null;
    const segmentEnd = offset + segmentLength;
    if (segmentEnd > bytes.length) return null;
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof) {
      if (segmentLength < 7) return null;
      const payload = offset + 2;
      const segmentHeight = (bytes[payload + 1]! << 8) | bytes[payload + 2]!;
      const segmentWidth = (bytes[payload + 3]! << 8) | bytes[payload + 4]!;
      if (!segmentWidth || !segmentHeight) return null;
      width = segmentWidth;
      height = segmentHeight;
    } else if (
      marker === 0xe1 &&
      segmentLength >= 8 &&
      bytes[offset + 2] === 0x45 &&
      bytes[offset + 3] === 0x78 &&
      bytes[offset + 4] === 0x69 &&
      bytes[offset + 5] === 0x66 &&
      bytes[offset + 6] === 0 &&
      bytes[offset + 7] === 0
    ) {
      const exif = parseExifOrientation(bytes.subarray(offset + 8, segmentEnd));
      if (!exif.readable) return null;
      orientation = exif.orientation;
    }
    offset = segmentEnd;
  }
  return null;
}

/**
 * Reads the IFD0 Orientation tag (0x0112) from a TIFF block. `readable:
 * false` means the block is malformed or truncated; `orientation: null`
 * means it is well-formed but carries no orientation tag.
 */
function parseExifOrientation(data: Uint8Array): {
  readable: boolean;
  orientation: number | null;
} {
  if (data.length < 8) return { readable: false, orientation: null };
  const littleEndian = data[0] === 0x49 && data[1] === 0x49;
  const bigEndian = data[0] === 0x4d && data[1] === 0x4d;
  if (!littleEndian && !bigEndian) return { readable: false, orientation: null };
  const readU16 = (position: number): number =>
    littleEndian
      ? data[position]! | (data[position + 1]! << 8)
      : (data[position]! << 8) | data[position + 1]!;
  const readU32 = (position: number): number =>
    littleEndian
      ? (data[position]! |
          (data[position + 1]! << 8) |
          (data[position + 2]! << 16) |
          (data[position + 3]! << 24)) >>>
        0
      : ((data[position]! << 24) |
          (data[position + 1]! << 16) |
          (data[position + 2]! << 8) |
          data[position + 3]!) >>>
        0;
  if (readU16(2) !== 42) return { readable: false, orientation: null };
  const ifdOffset = readU32(4);
  if (ifdOffset < 8 || ifdOffset + 2 > data.length) {
    return { readable: false, orientation: null };
  }
  const entryCount = readU16(ifdOffset);
  const entriesEnd = ifdOffset + 2 + entryCount * 12;
  if (entriesEnd > data.length) return { readable: false, orientation: null };
  for (let index = 0; index < entryCount; index += 1) {
    const entry = ifdOffset + 2 + index * 12;
    if (readU16(entry) !== 0x0112) continue;
    const type = readU16(entry + 2);
    const count = readU32(entry + 4);
    const value = readU16(entry + 8);
    if (type !== 3 || count !== 1 || value < 1 || value > 8) {
      return { readable: false, orientation: null };
    }
    return { readable: true, orientation: value };
  }
  return { readable: true, orientation: null };
}

/** Reads dimensions from the first WebP image chunk (VP8, VP8L or VP8X). */
function parseWebp(bytes: Uint8Array): ImageProbe | null {
  if (webpHasExifChunk(bytes)) return null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourcc = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const size = (bytes[offset + 4]! |
      (bytes[offset + 5]! << 8) |
      (bytes[offset + 6]! << 16) |
      (bytes[offset + 7]! << 24)) >>>
      0;
    const dataOffset = offset + 8;
    if (fourcc === 'VP8 ') {
      if (dataOffset + 10 > bytes.length) return null;
      if (
        bytes[dataOffset + 3] !== 0x9d ||
        bytes[dataOffset + 4] !== 0x01 ||
        bytes[dataOffset + 5] !== 0x2a
      ) {
        return null;
      }
      const width = (bytes[dataOffset + 6]! | (bytes[dataOffset + 7]! << 8)) & 0x3fff;
      const height = (bytes[dataOffset + 8]! | (bytes[dataOffset + 9]! << 8)) & 0x3fff;
      if (!width || !height) return null;
      return { width, height, orientation: null };
    }
    if (fourcc === 'VP8L') {
      if (dataOffset + 5 > bytes.length || bytes[dataOffset] !== 0x2f) return null;
      const bits = (bytes[dataOffset + 1]! |
        (bytes[dataOffset + 2]! << 8) |
        (bytes[dataOffset + 3]! << 16) |
        (bytes[dataOffset + 4]! << 24)) >>>
        0;
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (!width || !height) return null;
      return { width, height, orientation: null };
    }
    if (fourcc === 'VP8X') {
      if (dataOffset + 10 > bytes.length) return null;
      if ((bytes[dataOffset]! & 0x08) !== 0) return null;
      const width =
        bytes[dataOffset + 4]! |
        (bytes[dataOffset + 5]! << 8) |
        (bytes[dataOffset + 6]! << 16);
      const height =
        bytes[dataOffset + 7]! |
        (bytes[dataOffset + 8]! << 8) |
        (bytes[dataOffset + 9]! << 16);
      return { width: width + 1, height: height + 1, orientation: null };
    }
    const nextOffset = dataOffset + size + (size & 1);
    if (nextOffset > bytes.length) return null;
    offset = nextOffset;
  }
  return null;
}

/** True when an EXIF chunk appears in the WebP chunk list inside the header slice. */
function webpHasExifChunk(bytes: Uint8Array): boolean {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const fourcc = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    if (fourcc === 'EXIF') return true;
    const size = (bytes[offset + 4]! |
      (bytes[offset + 5]! << 8) |
      (bytes[offset + 6]! << 16) |
      (bytes[offset + 7]! << 24)) >>>
      0;
    const nextOffset = offset + 8 + size + (size & 1);
    if (nextOffset > bytes.length) return false;
    offset = nextOffset;
  }
  return false;
}
