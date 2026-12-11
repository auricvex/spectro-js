import type { RequestHandler } from './$types';

// Streaming response: RED duration is measured until the body is
// fully consumed, not until headers are sent (spec section 6.4).
export const GET: RequestHandler = async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < 5; i++) {
        controller.enqueue(encoder.encode(`chunk-${i}\n`));
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/plain' } });
};
