/**
 * spectro root entry: shared types plus the universal `traced()` and
 * `logger` helpers that dispatch to whichever runtime instance is
 * active. Importing this entry has no side effects and references no
 * Node.js or DOM APIs, so universal code (for example a SvelteKit
 * universal `load`) can import it in both environments.
 */
export { logger, traced } from './core/dispatch.js';
export type {
  Attributes,
  AttributeValue,
  Diagnostics,
  Logger,
  LogLevel,
  OtelEscapeHatch,
  Redactor,
  SamplingConfig,
  SamplingRule,
  SpectroGuard,
  TracedOptions,
} from './types.js';
export { SpectroConfigError } from './types.js';
