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

export function getInstanceRecord(): InstanceRecord | undefined {
  return registry()[REGISTRY_KEY];
}

export function setInstanceRecord(record: InstanceRecord): void {
  registry()[REGISTRY_KEY] = record;
}

export function clearInstanceRecord(): InstanceRecord | undefined {
  const current = registry()[REGISTRY_KEY];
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

/** Register a guard as the active instance (runtime `init()` path). */
export function setActiveInstance(
  guard: SpectroGuard,
  identity: ConfigIdentity = { scalars: {}, functions: {} },
  options: { diagnostics?: DiagnosticsStore; runtime?: string } = {},
): InstanceRecord {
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
  /** Scalar (and plain-data) fields, compared by value after merging. */
  scalars: Record<string, unknown>;
  /** Function fields, compared by presence, never identity. */
  functions: Record<string, boolean>;
}

function collectIdentity(
  value: Record<string, unknown>,
  prefix: string,
  identity: ConfigIdentity,
): Record<string, unknown> {
  const scalars: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const path = prefix.length > 0 ? `${prefix}.${key}` : key;
    if (typeof entry === 'function') {
      identity.functions[path] = true;
    } else if (Array.isArray(entry)) {
      scalars[key] = entry.map((item) =>
        typeof item === 'object' && item !== null && !Array.isArray(item)
          ? collectIdentity(item as Record<string, unknown>, path, identity)
          : item,
      );
    } else if (
      typeof entry === 'object' &&
      entry !== null &&
      Object.getPrototypeOf(entry) !== Object.prototype &&
      Object.getPrototypeOf(entry) !== null
    ) {
      // RegExp and friends compare by string form.
      scalars[key] = String(entry);
    } else if (typeof entry === 'object' && entry !== null) {
      scalars[key] = collectIdentity(entry as Record<string, unknown>, path, identity);
    } else if (entry !== undefined) {
      scalars[key] = entry;
    }
  }
  return scalars;
}

/**
 * Build a comparable identity from a normalized config: plain data is
 * kept for value comparison, function fields (redactor, relayAuth,
 * consent function) are recorded by presence only.
 */
export function buildConfigIdentity(config: Record<string, unknown>): ConfigIdentity {
  const identity: ConfigIdentity = { scalars: {}, functions: {} };
  identity.scalars = collectIdentity(config, '', identity);
  return identity;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (
    typeof a === 'object' &&
    a !== null &&
    typeof b === 'object' &&
    b !== null &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every(
        (key) =>
          key in b &&
          deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
      )
    );
  }
  return false;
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
    if (!deepEqual(previous.scalars[key], next.scalars[key])) {
      if (CRITICAL_CONFIG_FIELDS.includes(key)) {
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
