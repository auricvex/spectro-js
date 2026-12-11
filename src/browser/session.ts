import type { Attributes } from '../types.js';

/**
 * Per-tab session identity and coarse browser resource attributes
 * (spec 7.2, 7.3): a random UUID in sessionStorage, never a
 * cross-tab or persistent identifier, and browser/OS families only —
 * never the full user-agent string or device fingerprints.
 */

const SESSION_STORAGE_KEY = 'spectro.session.id';

export function randomId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
}

/** Per-tab session ID in sessionStorage; memory-only when unavailable. */
export function loadSessionId(): string {
  try {
    const existing = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existing !== null && /^[0-9a-f-]{36}$/i.test(existing)) {
      return existing;
    }
    const created = randomId();
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, created);
    return created;
  } catch {
    return randomId();
  }
}

/** Coarse browser/OS families from the UA; never the full string. */
export function browserResourceAttributes(): Attributes {
  const ua = navigator.userAgent ?? '';
  let browserName: string | undefined;
  let browserVersion: string | undefined;
  const match = (pattern: RegExp, name: string): boolean => {
    const found = pattern.exec(ua);
    if (found === null) {
      return false;
    }
    browserName = name;
    browserVersion = found[1];
    return true;
  };
  if (!match(/Edg\/(\d+)/, 'Edge')) {
    if (!match(/(?:Chrome|Chromium|CriOS)\/(\d+)/, 'Chrome')) {
      if (!match(/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox')) {
        match(/Version\/(\d+).*Safari\//, 'Safari');
      }
    }
  }
  const osName = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iPod/.test(ua)
        ? 'iOS'
        : /CrOS/.test(ua)
          ? 'ChromeOS'
          : /Mac OS X|Macintosh/.test(ua)
            ? 'macOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : undefined;
  const attributes: Attributes = {};
  if (browserName !== undefined) {
    attributes['browser.name'] = browserName;
  }
  if (browserVersion !== undefined) {
    attributes['browser.version'] = browserVersion;
  }
  if (osName !== undefined) {
    attributes['os.name'] = osName;
  }
  return attributes;
}
