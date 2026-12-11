import type { SpectroGuard } from '../types.js';
import { SpectroConfigError } from '../types.js';
import type { DiagnosticsStore } from './diagnostics.js';

/**
 * Instance lifecycle: one instance per runtime in a `globalThis`
 * registry under `Symbol.for('@auricvex/spectro/instance')`, so
 * duplicate module copies (HMR, duplicated bundles, symlinked
 * workspaces) share one instance and can never double-register
 * providers or double-wrap `fetch`.
 */

export const REGISTRY_KEY = Symbol.for('@auricvex/spectro/instance');

export type InstanceState = 'uninitialized' | 'active' | 'shutting-down' | 'shutdown';

export interface InstanceRecord {
  guard: SpectroGuard;
  state: Exclude<InstanceState, 'uninitialized'>;
  /** Normalized config identity for duplicate-init comparison. */
  identity: ConfigIdentity;
  diagnostics?: DiagnosticsStore;
  /** Shared in-flight shutdown; concurrent calls coalesce onto it. */
  shutdownPromise?: Promise<void>;
  /** Shared in-flight flush; concurrent flushes coalesce onto it. */
  flushPromise?: Promise<void>;
  /** Which runtime entry created the instance (`node`, `browser`). */
  runtime?: string;
}

interface Registry {
  [REGISTRY_KEY]?: InstanceRecord;
}

function registry(): Registry {
  return globalThis as Registry;
}

/**
 * Shape-check a registry value before trusting it. Duplicate module
 * copies from a different spectro version (version skew) may have
 * written a record this copy does not understand; a malformed record
 * is treated as uninitialized rather than crashing or being trusted.
 */
function isInstanceRecord(value: unknown): value is InstanceRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    record['state'] !== 'active' &&
    record['state'] !== 'shutting-down' &&
    record['state'] !== 'shutdown'
  ) {
    return false;
  }
  if (typeof record['guard'] !== 'object' || record['guard'] === null) {
    return false;
  }
  const identity = record['identity'];
  if (typeof identity !== 'object' || identity === null) {
    return false;
  }
  const identityRecord = identity as Record<string, unknown>;
  return (
    typeof identityRecord['scalars'] === 'object' &&
    identityRecord['scalars'] !== null &&
    typeof identityRecord['functions'] === 'object' &&
    identityRecord['functions'] !== null
  );
}

export function getInstanceRecord(): InstanceRecord | undefined {
  const raw: unknown = registry()[REGISTRY_KEY];
  return isInstanceRecord(raw) ? raw : undefined;
}

export function setInstanceRecord(record: InstanceRecord): void {
  registry()[REGISTRY_KEY] = record;
}

export function clearInstanceRecord(): InstanceRecord | undefined {
  const current = getInstanceRecord();
  delete registry()[REGISTRY_KEY];
  return current;
}

/** The active guard, or undefined before init / during / after shutdown. */
export function getActiveInstance(): SpectroGuard | undefined {
  const record = getInstanceRecord();
  return record !== undefined && record.state === 'active' ? record.guard : undefined;
}

export function getInstanceState(): InstanceState {
  return getInstanceRecord()?.state ?? 'uninitialized';
}

/**
 * Register a guard as the active instance (runtime `init()` path).
 * Refuses to overwrite an existing record in any state: duplicate
 * `init()` must go through {@link decideInit} (return-existing or
 * throw), and only the `/testing` reset may clear a record. A
 * malformed registry value (version skew) does not block registration.
 */
export function setActiveInstance(
  guard: SpectroGuard,
  identity: ConfigIdentity = { scalars: {}, functions: {} },
  options: { diagnostics?: DiagnosticsStore; runtime?: string } = {},
): InstanceRecord {
  const existing = getInstanceRecord();
  if (existing !== undefined) {
    throw new SpectroConfigError(
      `spectro instance is already registered (state: ${existing.state}); ` +
        'duplicate init must be decided before registration',
    );
  }
  const record: InstanceRecord = { guard, state: 'active', identity };
  if (options.diagnostics !== undefined) {
    record.diagnostics = options.diagnostics;
  }
  if (options.runtime !== undefined) {
    record.runtime = options.runtime;
  }
  setInstanceRecord(record);
  return record;
}

/** Clear the registry (the `/testing` reset path). Returns the guard. */
export function clearActiveInstance(): SpectroGuard | undefined {
  return clearInstanceRecord()?.guard;
}

const ALLOWED_TRANSITIONS: Record<InstanceState, readonly InstanceState[]> = {
  uninitialized: ['active'],
  active: ['shutting-down', 'shutdown'],
  'shutting-down': ['shutdown'],
  shutdown: [],
};

export function canTransition(from: InstanceState, to: InstanceState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Move a record through the state machine; illegal moves throw. */
export function transitionInstanceState(
  record: InstanceRecord,
  to: Exclude<InstanceState, 'uninitialized'>,
): void {
  if (record.state === to) {
    return;
  }
  if (!canTransition(record.state, to)) {
    throw new SpectroConfigError(`spectro instance cannot move from ${record.state} to ${to}`);
  }
  record.state = to;
}

/**
 * Fields whose change between duplicate `init()` calls is a bug, not
 * a preference: two different services in one process throws.
 */
export const CRITICAL_CONFIG_FIELDS: readonly string[] = [
  'serviceName',
  'endpoint',
  'relayPath',
  'environment',
  'release',
];

export interface ConfigIdentity {
  /**
   * Plain-data fields flattened to dotted paths (`sveltekit.relayPath`,
   * `propagateTraceHeaderCorsUrls.0`), compared by value. RegExp and
   * other non-plain objects compare by string form.
   */
  scalars: Record<string, unknown>;
  /** Function fields by dotted path, compared by presence, never identity. */
  functions: Record<string, boolean>;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function collectValue(
  entry: unknown,
  path: string,
  identity: ConfigIdentity,
  ancestors: Set<object>,
): void {
  if (entry === undefined) {
    return;
  }
  if (typeof entry === 'function') {
    setOwn(identity.functions, path, true);
    return;
  }
  if (Array.isArray(entry)) {
    if (ancestors.has(entry)) {
      throw new SpectroConfigError(`config contains a circular reference at ${path}`);
    }
    // Length marker so `[]`, `[undefined]`, and an absent field differ.
    setOwn(identity.scalars, path, `\u0000array:${entry.length}`);
    ancestors.add(entry);
    try {
      for (let index = 0; index < entry.length; index += 1) {
        let item: unknown;
        try {
          item = entry[index];
        } catch {
          throw new SpectroConfigError(`config field ${path}.${index} could not be read`);
        }
        collectValue(item, `${path}.${index}`, identity, ancestors);
      }
    } finally {
      ancestors.delete(entry);
    }
    return;
  }
  if (typeof entry === 'object' && entry !== null) {
    if (!isPlainObject(entry)) {
      // RegExp, Date, and friends compare by string form, including
      // when they appear inside arrays.
      let text: string;
      try {
        text = String(entry);
      } catch {
        text = '\u0000unreadable';
      }
      setOwn(identity.scalars, path, text);
      return;
    }
    if (ancestors.has(entry)) {
      throw new SpectroConfigError(`config contains a circular reference at ${path}`);
    }
    setOwn(identity.scalars, path, '\u0000object');
    ancestors.add(entry);
    try {
      collectIdentity(entry as Record<string, unknown>, path, identity, ancestors);
    } finally {
      ancestors.delete(entry);
    }
    return;
  }
  setOwn(identity.scalars, path, typeof entry === 'symbol' ? String(entry) : entry);
}

function collectIdentity(
  value: Record<string, unknown>,
  prefix: string,
  identity: ConfigIdentity,
  ancestors: Set<object>,
): void {
  for (const key of Object.keys(value)) {
    const path = prefix.length > 0 ? `${prefix}.${key}` : key;
    let entry: unknown;
    try {
      entry = value[key];
    } catch {
      throw new SpectroConfigError(`config field ${path} could not be read`);
    }
    collectValue(entry, path, identity, ancestors);
  }
}

/**
 * Build a comparable identity from a normalized config: plain data is
 * flattened to dotted paths for value comparison (nested fields such
 * as `sveltekit.relayPath` included), array items are compared
 * element-wise with RegExp/function items serialized or recorded by
 * presence, and function fields (redactor, relayAuth, consent
 * function) are recorded by presence only. A circular config is a
 * `SpectroConfigError`, never a stack overflow.
 */
export function buildConfigIdentity(config: Record<string, unknown>): ConfigIdentity {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new SpectroConfigError('config must be an object');
  }
  const identity: ConfigIdentity = { scalars: {}, functions: {} };
  collectIdentity(config, '', identity, new Set([config]));
  return identity;
}

function isCriticalPath(path: string): boolean {
  return CRITICAL_CONFIG_FIELDS.includes(path) || path.endsWith('.relayPath');
}

export interface ConfigComparison {
  identical: boolean;
  /** Differing critical fields; duplicate init must throw on these. */
  differingCritical: string[];
  /** Differing non-critical fields; warn once and ignore. */
  differingOther: string[];
}

/** Compare two normalized config identities for duplicate `init()`. */
export function compareConfigIdentity(
  previous: ConfigIdentity,
  next: ConfigIdentity,
): ConfigComparison {
  const differingCritical: string[] = [];
  const differingOther: string[] = [];
  const scalarKeys = new Set([...Object.keys(previous.scalars), ...Object.keys(next.scalars)]);
  for (const key of scalarKeys) {
    if (!Object.is(previous.scalars[key], next.scalars[key])) {
      if (isCriticalPath(key)) {
        differingCritical.push(key);
      } else {
        differingOther.push(key);
      }
    }
  }
  const functionKeys = new Set([
    ...Object.keys(previous.functions),
    ...Object.keys(next.functions),
  ]);
  for (const key of functionKeys) {
    if ((previous.functions[key] ?? false) !== (next.functions[key] ?? false)) {
      differingOther.push(key);
    }
  }
  return {
    identical: differingCritical.length === 0 && differingOther.length === 0,
    differingCritical,
    differingOther,
  };
}

export type InitDecision =
  | { action: 'create' }
  | { action: 'return-existing'; record: InstanceRecord; differingOther: string[] };

/**
 * Decide a duplicate `init()`: no instance creates one; an identical
 * normalized config returns the existing guard (the HMR path, counted
 * as `initIgnored` by the caller); differing critical fields throw
 * naming the field; other differences warn once and are ignored
 * (first init wins); init after shutdown always throws.
 */
export function decideInit(nextIdentity: ConfigIdentity): InitDecision {
  const record = getInstanceRecord();
  if (record === undefined) {
    return { action: 'create' };
  }
  if (record.state === 'shutdown' || record.state === 'shutting-down') {
    throw new SpectroConfigError(
      'spectro has been shut down and cannot be re-initialized in this process',
    );
  }
  const comparison = compareConfigIdentity(record.identity, nextIdentity);
  if (comparison.differingCritical.length > 0) {
    throw new SpectroConfigError(
      `spectro is already initialized with a different ${comparison.differingCritical.join(', ')}; ` +
        'two different services in one process is a bug',
    );
  }
  return {
    action: 'return-existing',
    record,
    differingOther: comparison.differingOther,
  };
}

/**
 * Clear error for entry points whose implementation lands in a later
 * phase. spectro never fakes functionality: an unbuilt feature throws
 * and names the phase that will build it.
 */
export function notYetImplemented(feature: string, phase: string): Error {
  return new Error(
    `${feature} is not yet implemented (${phase} in progress). ` +
      'spectro is pre-release; see https://github.com/auricvex/spectro-js for status.',
  );
}
