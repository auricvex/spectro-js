// See https://svelte.dev/docs/kit/types#app.d.ts
// spectro's handleError returns a generic message plus the trace ID as
// the user-facing errorId (spec section 10.4); declare it here so the
// error page can show it.
declare global {
  namespace App {
    interface Error {
      message: string;
      errorId?: string;
    }
  }
}

export {};
