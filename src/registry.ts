/**
 * Compatibility shim: the registry, lifecycle, and universal dispatch
 * implementations live in `./core/`. Runtime entries should import
 * from there directly; this module keeps existing relative imports
 * working.
 */
export {
  captureException,
  diagnostics,
  logger,
  setEnabled,
  traced,
} from './core/dispatch.js';
export {
  clearActiveInstance,
  clearInstanceRecord,
  getActiveInstance,
  getInstanceRecord,
  getInstanceState,
  notYetImplemented,
  setActiveInstance,
  setInstanceRecord,
} from './core/lifecycle.js';
