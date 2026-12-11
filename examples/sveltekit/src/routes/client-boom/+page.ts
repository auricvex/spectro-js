// Universal load: renders fine on the server, throws during SPA
// navigation so Kit routes it through the client handleError.
// `typeof window` rather than `browser` from '$app/environment':
// svelte-check cannot resolve that module on Kit 3.5.2 from a clean
// checkout, and this source is shared with the Kit 2 example.
export function load(): Record<string, never> {
  if (typeof window !== 'undefined') {
    throw new Error('example client load failure');
  }
  return {};
}
