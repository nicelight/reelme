<script lang="ts">
  // Viewing the archive reads the existing grant. Only the Open button may create one.
  import { onMount } from 'svelte';
  import { api, ApiError, errorMessage } from './api';

  let { eventKey, onunauthorized }: { eventKey: string; onunauthorized: () => void } = $props();
  type Share = {url: string; expiresAt: number};
  const endpoint = $derived('/photo/api/admin/events/' + encodeURIComponent(eventKey) + '/gallery-share');
  let share = $state<Share | null>(null);
  let loading = $state(true);
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  let input = $state<HTMLInputElement>();
  let expiry: ReturnType<typeof setTimeout>;
  let alive = false;

  function setGrant(value: Share | null) {
    clearTimeout(expiry);
    share = value;
    if (value) {
      // Recheck with the server if the staff clock differs from the event host.
      expiry = setTimeout(() => { if (alive) void update(); }, Math.max(5_000, Math.min(900_000, value.expiresAt - Date.now())));
    }
  }
  async function update(method: 'GET' | 'POST' | 'DELETE' = 'GET') {
    if (busy || !alive) return;
    busy = true;
    notice = '';
    error = '';
    try {
      let next: Share | null;
      if (method === 'GET') next = (await api<{share: Share | null}>(endpoint)).share;
      else if (method === 'POST') next = await api<Share>(endpoint, {method});
      else { await api(endpoint, {method}); next = null; }
      if (alive) {
        setGrant(next);
        if (method === 'DELETE') notice = 'Ссылка отозвана.';
      }
    } catch (cause) {
      if (alive) {
        if (cause instanceof ApiError && cause.status === 401) onunauthorized();
        else error = errorMessage(cause);
      }
    } finally { if (alive) { busy = false; loading = false; } }
  }
  async function copy() {
    if (!share) return;
    try { await navigator.clipboard.writeText(share.url); notice = 'Ссылка скопирована.'; }
    catch { input?.focus(); input?.select(); notice = 'Скопируйте выделенную ссылку.'; }
  }
  onMount(() => {
    alive = true;
    void update();
    const refresh = () => { if (!document.hidden) void update(); };
    document.addEventListener('visibilitychange', refresh);
    return () => { alive = false; clearTimeout(expiry); document.removeEventListener('visibilitychange', refresh); };
  });
</script>

<section aria-label="Гостевая галерея">
  <h2>Гостевая галерея</h2>
  {#if error}
    <p role="alert" class="error">{error}</p>
    <button class="quiet" disabled={busy} onclick={() => update()}>Проверить ссылку</button>
  {:else if loading}
    <p role="status">Проверяем ссылку…</p>
  {:else if share}
    <p>Доступ до <time datetime={new Date(share.expiresAt).toISOString()}>{new Date(share.expiresAt).toLocaleTimeString('ru-RU')}</time></p>
    <label>Ссылка на галерею<input bind:this={input} readonly value={share.url} onfocus={() => input?.select()}></label>
    <div class="commands">
      <a href={share.url} target="_blank" rel="noopener">Открыть галерею</a>
      <button disabled={busy} onclick={copy}>Скопировать ссылку</button>
      <button class="quiet" disabled={busy} onclick={() => update('DELETE')}>Отозвать ссылку</button>
    </div>
  {:else}
    <button disabled={busy} onclick={() => update('POST')}>Открыть галерею на 15 минут</button>
  {/if}
  {#if notice}<p role="status">{notice}</p>{/if}
</section>

<style>
  section { display:grid; justify-items:start; gap:.75rem; border-block-start:1px solid var(--line); padding-block:1.25rem; }
  p { color:var(--muted); }
  label { width:min(100%,42rem); }
  .commands { display:flex; gap:.75rem; flex-wrap:wrap; align-items:center; }
  a { color:var(--ink); text-underline-offset:.22em; }
</style>
