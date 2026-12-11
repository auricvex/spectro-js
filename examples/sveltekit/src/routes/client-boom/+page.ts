import { browser } from '$app/environment';

// Universal load: renders fine on the server, throws during SPA
// navigation so Kit routes it through the client handleError.
export function load(): Record<string, never> {
  if (browser) {
    throw new Error('example client load failure');
  }
  return {};
}
