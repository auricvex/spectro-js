import { emptyDiagnostics } from './diagnostics.js';
import type {
  Attributes,
  Diagnostics,
  Logger,
  LogLevel,
  SpectroGuard,
  TracedOptions,
} from './types.js';

/**
 * The single active instance lives in a `globalThis` registry so
 * duplicate module copies (HMR, duplicated bundles, symlinked
 * workspaces) share one instance and can never double-register
 * providers. Runtime entries register their guard here on `init()`;
 * the universal helpers below dispatch to it and are safe no-ops when
 * no instance is active.
 */
const REGISTRY_KEY = Symbol.for('@auricvex/spectro/instance');

interface Registry {
  [REGISTRY_KEY]?: SpectroGuard;
}

function registry(): Registry {
  return globalThis as Registry;
}

export function getActiveInstance(): SpectroGuard | undefined {
  return registry()[REGISTRY_KEY];
}

export function setActiveInstance(guard: SpectroGuard): void {
  registry()[REGISTRY_KEY] = guard;
}

export function clearActiveInstance(): SpectroGuard | undefined {
  const current = registry()[REGISTRY_KEY];
  delete registry()[REGISTRY_KEY];
  return current;
}

class DispatchLogger implements Logger {
  readonly #attributes: Attributes;

  constructor(attributes: Attributes = {}) {
    this.#attributes = attributes;
  }

  #emit(level: LogLevel, message: string, attributes?: Attributes): void {
    const instance = getActiveInstance();
    if (instance === undefined) {
      return;
    }
    const merged: Attributes = { ...this.#attributes, ...attributes };
    instance.logger[level](message, merged);
  }

  trace(message: string, attributes?: Attributes): void {
    this.#emit('trace', message, attributes);
  }

  debug(message: string, attributes?: Attributes): void {
    this.#emit('debug', message, attributes);
  }

  info(message: string, attributes?: Attributes): void {
    this.#emit('info', message, attributes);
  }

  warn(message: string, attributes?: Attributes): void {
    this.#emit('warn', message, attributes);
  }

  error(message: string, attributes?: Attributes): void {
    this.#emit('error', message, attributes);
  }

  fatal(message: string, attributes?: Attributes): void {
    this.#emit('fatal', message, attributes);
  }

  child(attributes: Attributes): Logger {
    return new DispatchLogger({ ...this.#attributes, ...attributes });
  }
}

/**
 * Universal logger: dispatches to the active instance (server during
 * SSR, browser after hydration) and discards records before `init()`.
 */
export const logger: Logger = new DispatchLogger();

/**
 * Universal `traced()`: runs `fn` inside a span when an instance is
 * active, and simply runs `fn` otherwise. It rethrows the original
 * error unchanged and never adds its own.
 */
export async function traced<T>(
  name: string,
  fn: () => Promise<T> | T,
  options?: TracedOptions,
): Promise<T> {
  const instance = getActiveInstance();
  if (instance === undefined) {
    return fn();
  }
  return instance.traced(name, fn, options);
}

/** Dispatching `captureException`; a safe no-op before `init()`. */
export function captureException(error: unknown, attributes?: Attributes): void {
  getActiveInstance()?.captureException(error, attributes);
}

/**
 * Dispatching `diagnostics()`. Before `init()` every counter is 0:
 * nothing was started, sampled, dropped, or exported.
 */
export function diagnostics(): Diagnostics {
  return getActiveInstance()?.diagnostics() ?? emptyDiagnostics();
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
