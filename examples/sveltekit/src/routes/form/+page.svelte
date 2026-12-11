<script lang="ts">
  import type { PageProps } from './$types';

  let { form }: PageProps = $props();
</script>

<h1>Form</h1>
<form method="POST">
  <label>
    Name
    <input name="name" data-testid="form-name" />
  </label>
  <button type="submit" data-spectro-action="submit-greeting">Submit</button>
</form>
{#if form?.greeting}
  <p data-testid="greeting">{form.greeting}</p>
{/if}
