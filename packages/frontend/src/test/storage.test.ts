/**
 * Guards the test environment's Web Storage (see ./setup.ts).
 *
 * Without the setup file `localStorage` is `undefined` on Node 26 and a
 * real object that lives for the whole file on CI's Node 22 — which is how
 * a locale written by one test reached the next one on CI only.
 */
import { describe, expect, it } from 'vitest';

describe('test storage', () => {
  it('exposes a working localStorage', () => {
    expect(typeof localStorage).toBe('object');
    localStorage.setItem('cms.probe', '1');
    expect(localStorage.getItem('cms.probe')).toBe('1');
    expect(localStorage.length).toBe(1);
    expect(localStorage.key(0)).toBe('cms.probe');
    localStorage.removeItem('cms.probe');
    expect(localStorage.getItem('cms.probe')).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('exposes a working sessionStorage', () => {
    expect(typeof sessionStorage).toBe('object');
    sessionStorage.setItem('cms.probe', '1');
    expect(sessionStorage.getItem('cms.probe')).toBe('1');
  });

  it('lets a test write a value', () => {
    localStorage.setItem('cms.leak', 'written-by-the-previous-test');
    expect(localStorage.getItem('cms.leak')).toBe('written-by-the-previous-test');
  });

  it('starts the next test with empty storage', () => {
    expect(localStorage.getItem('cms.leak')).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});
