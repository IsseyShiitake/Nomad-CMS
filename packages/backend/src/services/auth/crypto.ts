/**
 * Shared crypto helpers for at-rest encryption.
 *
 * Used by both the session store and the client access store so the
 * AES-GCM scheme (random 12-byte IV prepended to the ciphertext,
 * base64-encoded) stays identical in one place.
 */

import type { Env } from '../../env';
import { bytesToBase64 } from '../../core/encoding';

// One encoder everywhere (core/encoding: the native
// `Uint8Array.prototype.toBase64` when the runtime provides it, the
// chunked-btoa loop otherwise) so large payloads never spend the Free
// plan's CPU budget in a JS loop. Re-exported here because password.ts
// and the stores import it from this module.
export { bytesToBase64 };

/** AES-GCM IV length in bytes. */
const IV_BYTES = 12;

/** Required key length in bytes (AES-256). */
const KEY_BYTES = 32;

/** Decodes a base64 string into a byte array. */
export function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

/**
 * Parses the SESSION_ENCRYPTION_KEY secret into raw key bytes.
 *
 * Accepts either a base64 string (recommended, 32 bytes encoded) or a
 * hex string. Throws if the key is missing or not 32 bytes — fail closed.
 */
function parseKey(secret: string): Uint8Array {
  if (!secret) {
    throw new Error('SESSION_ENCRYPTION_KEY is not configured');
  }
  const trimmed = secret.trim();
  // base64 path: a valid 44-char base64 of 32 bytes, or any string with
  // characters outside the hex alphabet.
  const isHex = /^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length === KEY_BYTES * 2;
  const raw = isHex
    ? Uint8Array.from(trimmed.match(/.{2}/g)!, (hex) => parseInt(hex, 16))
    : base64ToBytes(trimmed);
  if (raw.byteLength !== KEY_BYTES) {
    throw new Error(
      `SESSION_ENCRYPTION_KEY must be ${KEY_BYTES} bytes (got ${raw.byteLength})`,
    );
  }
  return raw;
}

/** Imports the AES-GCM key from the secret. */
export function importAesKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', parseKey(secret), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/** KV key holding the self-provisioned session encryption key (base64). */
const BOOTSTRAP_KEY = 'bootstrap:session-key';

/**
 * Resolves the session encryption key, self-provisioning when the secret is
 * absent (implements.md §4.3 — the setup script then handles exactly one
 * secret, the GitHub one).
 *
 * Precedence: an explicitly set SESSION_ENCRYPTION_KEY secret always wins.
 * Otherwise the key stored under the KV bootstrap key is used; when that is
 * also absent, 32 random bytes are generated, stored, and used thereafter.
 *
 * Tradeoff (documented for self-hosters): the generated key lives in the
 * same KV namespace as the data it encrypts — it protects data at rest but
 * NOT against someone who can read that namespace. Two concurrent first-boot
 * requests could each generate a key (last write wins in KV); the loser's
 * single request still succeeds with its local key, and every later request
 * reads the winner.
 *
 * CACHE (audit 2026-12-14, B5): the resolution (the config-change guard
 * read, the stored bootstrap read, the self-provisioning) happens at most
 * ONCE per isolate per (namespace, secret). This function runs at the top
 * of every auth-family request, and the per-call KV read it used to spend —
 * even with the secret set — let an anonymous request loop burn the Free
 * plan's 100,000 reads/day on nothing.
 *
 * Consequence of the per-isolate cache (audit 2026-12-17, item 13): in the
 * two-concurrent-first-boot race above, the LOSING isolate keeps its own
 * generated key until that isolate ends — it never re-reads KV to discover
 * the winner's key. Any record the loser encrypts before it dies is
 * unreadable to the winner (and every later isolate), and vice versa.
 */
const resolvedKeyCache = new Map<KVNamespace, { secret: string | null; key: string }>();
/** Namespaces already warned about running on a self-provisioned key. */
const warnedSelfProvisioned = new Set<KVNamespace>();

/** Test seam: forget every cached key and warning (per-isolate state). */
export function resetEncryptionKeyCache(): void {
  resolvedKeyCache.clear();
  warnedSelfProvisioned.clear();
}

export async function resolveEncryptionKey(env: Env): Promise<string> {
  const secret = env.SESSION_ENCRYPTION_KEY?.trim() || null;
  const cached = resolvedKeyCache.get(env.SESSION_KV);
  if (cached && cached.secret === secret) {
    return cached.key;
  }
  const resolved = await resolveEncryptionKeyUncached(env, secret);
  resolvedKeyCache.set(env.SESSION_KV, { secret, key: resolved });
  return resolved;
}

/** One cold resolution for a (namespace, secret) pair. */
async function resolveEncryptionKeyUncached(env: Env, secret: string | null): Promise<string> {
  if (secret) {
    // Config change guard: when a bootstrap key was provisioned earlier and
    // a secret is configured NOW, every record encrypted under the old key
    // becomes undecryptable (sessions vanish, client logins fail closed).
    // Fail loud in the logs — the data cannot be migrated automatically.
    const stored = await env.SESSION_KV.get(BOOTSTRAP_KEY);
    if (stored && stored.trim() && stored !== secret) {
      console.error(
        'SESSION_ENCRYPTION_KEY is set but records were previously encrypted with a self-provisioned key — existing sessions/client accesses/connections will fail to decrypt. Remove the secret (or re-create the records) to recover.',
      );
    }
    return secret;
  }
  const stored = await env.SESSION_KV.get(BOOTSTRAP_KEY);
  if (stored && stored.trim()) {
    warnSelfProvisionedOnce(env.SESSION_KV);
    return stored;
  }
  const generated = bytesToBase64(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
  await env.SESSION_KV.put(BOOTSTRAP_KEY, generated);
  warnSelfProvisionedOnce(env.SESSION_KV);
  return generated;
}

/** Warns once per isolate that the key offers no protection against
 * namespace readers (no secret material in the message). */
function warnSelfProvisionedOnce(namespace: KVNamespace): void {
  if (warnedSelfProvisioned.has(namespace)) return;
  warnedSelfProvisioned.add(namespace);
  console.warn(
    'Running on a self-provisioned session encryption key (SESSION_ENCRYPTION_KEY not set). The key is stored in the same KV namespace as the data it encrypts — set the secret for full at-rest protection.',
  );
}

/** Encrypts a plaintext string as base64(iv || ciphertext). */
export async function encryptSecret(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = new TextEncoder().encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  const combined = new Uint8Array(iv.byteLength + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.byteLength);
  return bytesToBase64(combined);
}

/** Decrypts a base64(iv || ciphertext) value back to plaintext. */
export async function decryptSecret(key: CryptoKey, payload: string): Promise<string> {
  const combined = base64ToBytes(payload);
  const iv = combined.subarray(0, IV_BYTES);
  const ciphertext = combined.subarray(IV_BYTES);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
}
