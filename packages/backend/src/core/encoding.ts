/**
 * Byte-to-base64 encoding shared by the GitHub client and the auth stack.
 *
 * The Workers Free plan allows ~10 ms of CPU per request. Encoding an
 * upload in a JavaScript loop (chunked String.fromCharCode + btoa) spends
 * that whole budget at roughly 300 KB of input — a photo above ~200 KB
 * dies with Cloudflare error 1102. The runtime exposes the native
 * `Uint8Array.prototype.toBase64`, which costs ~5 ms for a whole 1 MiB
 * photo. Node and older runtimes lack it, so the loop stays as a fallback;
 * both paths produce standard base64 with padding and no line breaks.
 */

/** Encodes raw bytes to a standard base64 string (padded, single line). */
export function bytesToBase64(bytes: Uint8Array): string {
  const native = (bytes as { toBase64?: unknown }).toBase64;
  if (typeof native === 'function') {
    return (native as (this: Uint8Array) => string).call(bytes);
  }
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Decodes a base64 string to raw bytes; the per-byte callback form costs about 100× more CPU. */
export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
