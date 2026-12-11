import type { Attributes, Logger, LogLevel } from '../types.js';

/** Severity numbers and ordering shared by browser log emission. */
export const SEVERITY_NUMBERS: Record<LogLevel, number> = {
  trace: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};

export const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

/**
 * The browser logger: a thin level/child-attribute facade over the
 * instance's emit path, which applies consent, log-level filtering,
 * session sampling, and redaction before queueing.
 */
export class BrowserLogger implements Logger {
  readonly #emit: (level: LogLevel, message: string, attributes: Attributes) => void;
  readonly #attributes: Attributes;

  constructor(
    emit: (level: LogLevel, message: string, attributes: Attributes) => void,
    attributes: Attributes = {},
  ) {
    this.#emit = emit;
    this.#attributes = attributes;
  }

  #log(level: LogLevel, message: string, attributes?: Attributes): void {
    let merged: Attributes;
    try {
      merged = { ...this.#attributes, ...attributes };
    } catch {
      merged = { ...this.#attributes };
    }
    this.#emit(level, message, merged);
  }

  trace(message: string, attributes?: Attributes): void {
    this.#log('trace', message, attributes);
  }

  debug(message: string, attributes?: Attributes): void {
    this.#log('debug', message, attributes);
  }

  info(message: string, attributes?: Attributes): void {
    this.#log('info', message, attributes);
  }

  warn(message: string, attributes?: Attributes): void {
    this.#log('warn', message, attributes);
  }

  error(message: string, attributes?: Attributes): void {
    this.#log('error', message, attributes);
  }

  fatal(message: string, attributes?: Attributes): void {
    this.#log('fatal', message, attributes);
  }

  child(attributes: Attributes): Logger {
    try {
      return new BrowserLogger(this.#emit, { ...this.#attributes, ...attributes });
    } catch {
      return new BrowserLogger(this.#emit, { ...this.#attributes });
    }
  }
}
