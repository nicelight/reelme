<script lang="ts">
  import { boothRequest } from './api';
  let { path, accessKey }: { path: string; accessKey: string } = $props();
  let url = $state('');
  $effect(() => {
    const controller = new AbortController();
    let owned = '';
    url = '';
    void boothRequest(accessKey, path, {signal: controller.signal})
      .then(r => r.blob()).then(blob => {
        if (!controller.signal.aborted) url = owned = URL.createObjectURL(blob);
      }).catch(() => {});
    return () => { controller.abort(); if (owned) URL.revokeObjectURL(owned); };
  });
</script>

{#if url}<img src={url} alt="">{/if}
<style>
  img { width:100%; height:100%; object-fit:cover; display:block; }
</style>
