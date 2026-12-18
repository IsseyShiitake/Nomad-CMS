/**
 * Vitest setup: one in-memory Web Storage per test file, cleared after
 * every test.
 *
 * CI runs Node 22, where `localStorage` works and lives for the whole
 * file: a test that wrote `cms.locale` leaked French into every later test
 * of that file (run 50337212618). Locally Node 26 exposes a `localStorage`
 * accessor that yields `undefined` unless `--localstorage-file` is passed,
 * so the same leak was invisible — and that flag backs storage with a real
 * file, which leaks across runs instead.
 *
 * Installing the same in-memory Storage everywhere makes local and CI
 * behave identically; clearing it after each test makes a leak between
 * tests impossible.
 */
import { afterEach } from 'vitest';

/** A minimal Web Storage backed by a Map. */
function createMemoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(entries.keys())[index] ?? null;
    },
    removeItem(key: string) {
      entries.delete(key);
    },
    setItem(key: string, value: string) {
      entries.set(key, String(value));
    },
  } as unknown as Storage;
}

const local = createMemoryStorage();
const session = createMemoryStorage();

for (const [name, storage] of [
  ['localStorage', local],
  ['sessionStorage', session],
] as const) {
  // `globalThis` is the jsdom window under Vitest; `window` is listed too so
  // the two can never disagree if that ever changes.
  for (const target of [globalThis, (globalThis as { window?: Window }).window]) {
    if (!target) continue;
    Object.defineProperty(target, name, {
      value: storage,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
}

/** Clears a storage-like value, tolerating stubs without `clear`. */
function clearQuietly(storage: unknown): void {
  try {
    if (typeof (storage as Storage | null | undefined)?.clear === 'function') {
      (storage as Storage).clear();
    }
  } catch {
    /* a stubbed storage that throws is the test's business, not cleanup's */
  }
}

afterEach(() => {
  clearQuietly(local);
  clearQuietly(session);
  // A test may have swapped a global for its own stub; clear that too when
  // it can, and never let cleanup fail the test that just passed.
  clearQuietly(localStorage);
  clearQuietly(sessionStorage);
});
