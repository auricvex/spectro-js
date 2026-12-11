<script lang="ts">
  import { afterNavigate, beforeNavigate } from '$app/navigation';
  import { spectroNavigation } from '@auricvex/spectro/sveltekit/client';
  import type { Snippet } from 'svelte';

  // Optional helper for exact route IDs in navigation events
  // (spec section 10.6). The app passes its own navigation functions;
  // spectro never imports $app aliases itself.
  spectroNavigation(beforeNavigate, afterNavigate);

  let { children }: { children: Snippet } = $props();
</script>

<nav>
  <a href="./">Home</a>
  <a href="./users/example-user-42">User</a>
  <a href="./form">Form</a>
  <a href="./universal">Universal</a>
  <a href="./secret">Secret</a>
  <a href="./client-boom">Client boom</a>
</nav>
<main>
  {@render children()}
</main>
