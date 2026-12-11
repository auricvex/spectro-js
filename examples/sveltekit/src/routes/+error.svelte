<script lang="ts">
  import { page } from '$app/state';
</script>

<h1>Error {page.status}</h1>
<p data-testid="error-message">{page.error?.message}</p>
{#if page.error?.errorId}
  <p>Error ID: <span data-testid="error-id">{page.error.errorId}</span></p>
{/if}
