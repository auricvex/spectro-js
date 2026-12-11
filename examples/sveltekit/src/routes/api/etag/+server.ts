export function GET(): Response {
  return new Response('cached example body', {
    headers: { etag: '"example-etag"', 'content-type': 'text/plain' },
  });
}
