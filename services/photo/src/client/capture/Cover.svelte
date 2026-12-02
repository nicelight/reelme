<script lang="ts">
  import { boothRequest } from './api';
  let { path, accessKey, alt = '', retryable = true }: { path:string; accessKey:string; alt?:string; retryable?:boolean } = $props();
  let url = $state('');
  let failed = $state(false);
  let attempt = $state(0);
  $effect(() => {
    const controller = new AbortController();
    let owned = '';
    attempt;
    url = ''; failed = false;
    void boothRequest(accessKey,path,{signal:controller.signal})
      .then(response => response.blob()).then(blob => {
        if (!controller.signal.aborted) url = owned = URL.createObjectURL(blob);
      }).catch(() => { if (!controller.signal.aborted) failed = true; });
    return () => { controller.abort(); if (owned) URL.revokeObjectURL(owned); };
  });
</script>
<div class="media">
  {#if failed}
    <div class="fallback" role="status">Изображение не загрузилось.{#if retryable}<button onclick={() => attempt++}>Повторить загрузку</button>{/if}</div>
  {:else if url}
    <img src={url} {alt} onerror={() => failed = true}>
  {/if}
</div>
<style>
  .media,img {width:100%;height:100%}
  img {display:block;object-fit:cover}
  .fallback {height:100%;display:grid;align-content:center;justify-items:center;gap:12px;color:var(--muted);text-align:center}
</style>
