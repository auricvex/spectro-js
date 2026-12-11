/**
 * Compatibility shim: diagnostics counters live in `./core/diagnostics.ts`.
 */

export type { CounterName } from './core/diagnostics.js';
export {
  createDiagnosticsStore,
  DiagnosticsStore,
  emptyDiagnostics,
  sanitizeExportError,
} from './core/diagnostics.js';
