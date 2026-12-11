/**
 * Internal shared core. Not a public entry point: runtime entries
 * import these modules by relative path, and the root entry exports
 * only the documented public API. Nothing here references Node.js or
 * DOM APIs, and importing it has no side effects.
 */
export * from './attributes.js';
export * from './config.js';
export * from './diagnostics.js';
export * from './dispatch.js';
export * from './fingerprint.js';
export * from './lifecycle.js';
export * from './redaction.js';
export * from './sampling.js';
export * from './url.js';
