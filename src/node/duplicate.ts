import type { WarnFn } from '../core/config.js';
import { envValue, resolveEndpoints } from './config.js';
import type { NodeConfig } from './config-types.js';

/**
 * Duplicate-init identity check that runs before full validation
 * (spec section 4.8): when a second `init()` carries an invalid
 * non-critical option (a bogus logLevel, an out-of-range sampling
 * ratio), the differing options are warn-and-ignored and the
 * existing guard is returned — validation of options that will
 * never take effect must not throw. Only the critical fields
 * (serviceName, endpoint, environment, release, sveltekit
 * relayPath) are compared, leniently, against the stored identity
 * scalars; a critical difference still throws naming the field,
 * even when the rest of the config is invalid.
 */
export function duplicateCriticalDifferences(
  config: unknown,
  env: NodeJS.ProcessEnv,
  scalars: Record<string, unknown>,
  warn: WarnFn,
): string[] {
  const differing: string[] = [];
  const raw: Record<string, unknown> =
    typeof config === 'object' && config !== null && !Array.isArray(config)
      ? (config as Record<string, unknown>)
      : {};
  const trimmed = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

  const serviceName = trimmed(raw['serviceName']) ?? envValue(env, 'OTEL_SERVICE_NAME');
  if (serviceName !== scalars['serviceName']) {
    differing.push('serviceName');
  }
  const environment = trimmed(raw['environment']) ?? envValue(env, 'NODE_ENV');
  if (environment !== scalars['environment']) {
    differing.push('environment');
  }
  if (trimmed(raw['release']) !== scalars['release']) {
    differing.push('release');
  }
  let endpoint: string;
  try {
    endpoint = JSON.stringify(resolveEndpoints(raw as NodeConfig, env, warn));
  } catch {
    // An endpoint that cannot even be normalized cannot be the
    // endpoint the active instance resolved.
    endpoint = '\u0000invalid-endpoint';
  }
  if (endpoint !== scalars['endpoint']) {
    differing.push('endpoint');
  }
  const sveltekit = raw['sveltekit'];
  const relayPath =
    typeof sveltekit === 'object' && sveltekit !== null
      ? trimmed((sveltekit as Record<string, unknown>)['relayPath'])
      : undefined;
  if (relayPath !== scalars['sveltekit.relayPath']) {
    differing.push('sveltekit.relayPath');
  }
  return differing;
}
