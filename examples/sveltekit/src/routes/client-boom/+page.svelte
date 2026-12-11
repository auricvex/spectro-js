<script lang="ts">
  function boom() {
    throw new Error('example client render failure');
  }
</script>

<h1>Client boom</h1>
<button data-spectro-action="client-boom" onclick={boom}>Boom</button>
