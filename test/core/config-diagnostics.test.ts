import { describe, expect, it } from 'vitest';

import {
  isLocalOrPrivateHost,
  normalizeEndpoint,
  parseOtlpHeaders,
  resetUnknownKeyWarnings,
  signalEndpoint,
  validateBrowserEndpoint,
  validateRatio,
  validateRelayPath,
  validateSamplingConfig,
  validateServiceName,
  warnUnknownConfigKeys,
} from '../../src/core/config.js';
import { DiagnosticsStore, sanitizeExportError } from '../../src/core/diagnostics.js';
import { SpectroConfigError } from '../../src/types.js';

describe('core/config-validation', () => {
  it('validates service name and ratio, naming the field', () => {
    expect(validateServiceName(' example-service ')).toBe('example-service');
    expect(() => validateServiceName(undefined)).toThrow(SpectroConfigError);
    expect(() => validateServiceName('  ')).toThrow(/serviceName/);
    expect(validateRatio(undefined)).toBe(1);
    expect(validateRatio(0.25)).toBe(0.25);
    expect(() => validateRatio(1.5)).toThrow(/sampling\.ratio/);
    expect(() => validateRatio(-0.1)).toThrow(SpectroConfigError);
    expect(() => validateRatio(Number.NaN)).toThrow(SpectroConfigError);
    expect(() => validateSamplingConfig({ forceKeep: [{}] })).toThrow(/forceKeep/);
    expect(validateSamplingConfig(undefined)).toEqual({ ratio: 1, forceKeep: [] });
  });

  it('normalizes endpoints: prefix preserved, slashes trimmed', () => {
    expect(normalizeEndpoint('https://example.com/otel/')).toBe('https://example.com/otel');
    expect(normalizeEndpoint('https://example.com/')).toBe('https://example.com');
    expect(signalEndpoint('https://example.com/otel', 'traces')).toBe(
      'https://example.com/otel/v1/traces',
    );
    expect(normalizeEndpoint('http://localhost:4318')).toBe('http://localhost:4318');
  });

  it('rejects embedded credentials, query, fragment, and signal suffixes', () => {
    expect(() => normalizeEndpoint('https://user:pass@example.com')).toThrow(
      /embedded credentials/,
    );
    expect(() => normalizeEndpoint('https://example.com/otel?key=abc')).toThrow(/query string/);
    expect(() => normalizeEndpoint('https://example.com/otel#frag')).toThrow(/fragment/);
    expect(() => normalizeEndpoint('https://example.com/v1/traces')).toThrow(/base URL/);
    expect(() => normalizeEndpoint('https://example.com/v1/logs/')).toThrow(SpectroConfigError);
    expect(() => normalizeEndpoint('not a url')).toThrow(/endpoint/);
    expect(() => normalizeEndpoint('ftp://example.com')).toThrow(/http or https/);
  });

  it('browser endpoints must be https or local', () => {
    expect(validateBrowserEndpoint('https://example.com/otel')).toBe('https://example.com/otel');
    expect(validateBrowserEndpoint('http://localhost:4318')).toBe('http://localhost:4318');
    expect(() => validateBrowserEndpoint('http://example.com/otel')).toThrow(/https/);
    expect(isLocalOrPrivateHost('192.168.1.10')).toBe(true);
    expect(isLocalOrPrivateHost('172.16.0.5')).toBe(true);
    expect(isLocalOrPrivateHost('172.32.0.5')).toBe(false);
    expect(isLocalOrPrivateHost('example.com')).toBe(false);
  });

  it('validates relay paths and parses header lists without echoing values', () => {
    expect(validateRelayPath('/__spectro')).toBe('/__spectro');
    expect(() => validateRelayPath('__spectro')).toThrow(/relayPath/);
    expect(() => validateRelayPath('/__spectro/')).toThrow(SpectroConfigError);
    expect(parseOtlpHeaders('Authorization=Bearer%20abc,x-example=1')).toEqual({
      Authorization: 'Bearer abc',
      'x-example': '1',
    });
    expect(parseOtlpHeaders('')).toEqual({});
    expect(() => parseOtlpHeaders('no-equals-here')).toThrow(/OTEL_EXPORTER_OTLP_HEADERS/);
    expect(() => parseOtlpHeaders('key=%E0%A4%A')).toThrow(/percent-encoding/);
  });

  it('unknown keys warn once and never throw', () => {
    resetUnknownKeyWarnings();
    const warnings: string[] = [];
    const warn = (message: string): void => {
      warnings.push(message);
    };
    const config = { serviceName: 'example-service', futureOption: true };
    expect(warnUnknownConfigKeys(config, ['serviceName'], { scope: 'test', warn })).toEqual([
      'futureOption',
    ]);
    warnUnknownConfigKeys(config, ['serviceName'], { scope: 'test', warn });
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('futureOption');
  });
});

describe('core/diagnostics', () => {
  it('counters are monotonic, snapshots are copies, shape is exact', () => {
    const store = new DiagnosticsStore();
    store.increment('spansStarted');
    store.increment('spansStarted', 2);
    store.increment('spansStarted', -5);
    store.add('exportDropped', 3);
    const snapshot = store.snapshot();
    expect(snapshot.spansStarted).toBe(3);
    expect(snapshot.exportDropped).toBe(3);
    expect(snapshot.relayRequests).toBe(0);
    expect(snapshot.lastExportError).toBeUndefined();
    snapshot.spansStarted = 999;
    expect(store.snapshot().spansStarted).toBe(3);
    expect(Object.keys(store.snapshot()).length).toBe(26);
  });

  it('lastExportError is sanitized to name and HTTP status only', () => {
    const store = new DiagnosticsStore();
    const failure = new Error('POST https://example.com/?token=secret failed');
    failure.name = 'ExportError';
    store.setLastExportError(failure, 503);
    expect(store.snapshot().lastExportError).toBe('ExportError HTTP 503');
    expect(sanitizeExportError({ name: 'weird name!', status: 429 })).toBe('Error HTTP 429');
    expect(sanitizeExportError('https://example.com/?token=secret')).toBe('Error');
    expect(sanitizeExportError(new Error('boom'))).toBe('Error');
  });
});
