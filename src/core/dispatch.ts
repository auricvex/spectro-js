import type { Attributes, Diagnostics, Logger, LogLevel, TracedOptions } from '../types.js';
import { emptyDiagnostics } from './diagnostics.js';
import { getActiveInstance } from './lifecycle.js';

/**
 * Universal helpers: dispatch to whichever instance is active in the
 * global registry (server during SSR, browser after hydration) and
 * are safe no-ops when none is active. Importing spectro never
 * throws, and after init telemetry failures never throw into
 * application code.
 */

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
    try {
      const merged: Attributes = { ...this.#attributes, ...attributes };
      instance.logger[level](message, merged);
    } catch {
      // Telemetry never crashes the app.
    }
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
 * Universal logger: dispatches to the active instance and discards
 * records before `init()` and after shutdown.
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
  try {
    getActiveInstance()?.captureException(error, attributes);
  } catch {
    // Telemetry never crashes the app.
  }
}

/**
 * Dispatching `diagnostics()`. Before `init()` every counter is 0:
 * nothing was started, sampled, dropped, or exported.
 */
export function diagnostics(): Diagnostics {
  try {
    const snapshot = getActiveInstance()?.diagnostics();
    return snapshot === undefined ? emptyDiagnostics() : { ...snapshot };
  } catch {
    return emptyDiagnostics();
  }
}

/** Dispatching `setEnabled`; a safe no-op before `init()`. */
export function setEnabled(enabled: boolean): void {
  try {
    getActiveInstance()?.setEnabled(enabled);
  } catch {
    // Telemetry never crashes the app.
  }
}
