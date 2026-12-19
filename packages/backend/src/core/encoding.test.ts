import { describe, expect, it } from 'vitest';
import { base64ToBytes, bytesToBase64 } from './encoding';

describe('base64ToBytes (review 2026-12-19)', () => {
  it('decodes every byte value and round-trips with bytesToBase64', () => {          // test A
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) all[i] = i;
    expect(base64ToBytes(bytesToBase64(all))).toEqual(all);
  });

  it('returns an empty array for an empty string', () => {                          // test B
    expect(base64ToBytes('')).toEqual(new Uint8Array(0));
  });

  it('matches the per-byte form it replaces on a 300 KB payload', () => {            // test C
    const bytes = new Uint8Array(300 * 1024);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = 32 + (i % 90);
    const b64 = bytesToBase64(bytes);
    const reference = Uint8Array.from(atob(b64), (char) => char.charCodeAt(0));
    expect(base64ToBytes(b64)).toEqual(reference);
  });
});
