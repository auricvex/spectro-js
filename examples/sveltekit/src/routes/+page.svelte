<script lang="ts">
  import { logger } from '@auricvex/spectro/sveltekit/client';

  let count = $state(0);
  let fetchResult = $state('');
  let inputValue = $state('');

  async function callApi() {
    const response = await fetch('./api/ping');
    const body = (await response.json()) as { ok: boolean };
    fetchResult = body.ok ? 'pong' : 'failed';
    logger.info('api call completed', { 'example.endpoint': '/api/ping' });
  }

  function throwClientError() {
    throw new Error('example client failure');
  }
</script>

<h1>Example service</h1>
<p>A SvelteKit application instrumented with spectro.</p>

<!-- User actions record the label only: never text, values, or IDs. -->
<button data-spectro-action="increment-counter" onclick={() => count++}>
  Increment secret-counter-text
</button>
<p>Count: <span data-testid="count">{count}</span></p>

<label>
  Example input
  <input data-testid="secret-input" bind:value={inputValue} placeholder="type here" />
</label>

<button data-spectro-action="call-api" onclick={callApi}>Call API</button>
<p data-testid="fetch-result">{fetchResult}</p>

<button data-spectro-action="throw-client-error" onclick={throwClientError}>
  Throw client error
</button>
