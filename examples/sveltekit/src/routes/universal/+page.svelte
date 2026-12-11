<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<h1>Universal</h1>
<p data-testid="universal-message">{data.message}</p>
