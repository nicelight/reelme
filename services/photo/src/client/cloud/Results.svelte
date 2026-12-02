<script lang="ts">
  import Display from '../../../../../packages/results-display/Display.svelte';
  import type { TodayDisplay, DisplaySession } from '../../../../../packages/results-display/types';
  import { api } from './api';
  import logo from './assets/reelme.svg';

  let { onunauthorized }: { onunauthorized: () => void } = $props();
  type PhotoEntry = Omit<DisplaySession, 'card'> & {
    card: {thumbnailUrl: string; qrUrl: string; result:{mime:string; url:string}} | null;
  };
  async function today(signal: AbortSignal): Promise<TodayDisplay> {
    const current = await api<Omit<TodayDisplay, 'sessions'> & {sessions: PhotoEntry[]}>('/photo/api/display/today', {signal});
    return {...current, sessions:current.sessions.map(item => ({
      ...item, card:item.card ? {frameUrl:item.card.thumbnailUrl, qrUrl:item.card.qrUrl} : null,
    }))};
  }
  function command(path: string, init: RequestInit) {
    return api('/photo/api' + path, {
      ...init, headers: typeof init.body === 'string' ? {'Content-Type':'application/json'} : undefined,
    });
  }
  function viewHref(id: string, event: string, page: number) {
    return '/photo/results?' + new URLSearchParams({image:id, displayEvent:event, displayPage:String(page)});
  }
  const parameters = new URLSearchParams(location.search);
  const id = parameters.get('image');
  const returnParameters = new URLSearchParams();
  for (const name of ['displayEvent','displayPage']) {
    const value = parameters.get(name);
    if (value !== null) returnParameters.set(name,value);
  }
  const back = '/photo/results' + (returnParameters.size ? '?' + returnParameters : '');
  let failed = $state(false);
</script>

{#if id}
  <main class="photo-viewer">
    <a href={back}>Назад к результатам</a>
    {#if failed}<p role="alert">Фото недоступно на экране результатов.</p>
    {:else}<img src={'/photo/api/display/' + encodeURIComponent(id) + '/image'} alt="Обработанное фото" onerror={() => failed = true}>{/if}
  </main>
{:else}
  <Display medium="фото" {logo} storageKey="reelme.photo.results.pages" publicScreen={true}
    {today} {command} {viewHref} {onunauthorized}/>
{/if}

<style>
  .photo-viewer {min-height:100svh;display:grid;grid-template-rows:auto 1fr;justify-items:center;align-items:center;gap:1rem;padding:1.25rem;background:var(--background)}
  .photo-viewer a {justify-self:start;color:var(--ink);padding:.6rem .8rem}
  .photo-viewer img {display:block;max-width:100%;max-height:calc(100svh - 6rem);object-fit:contain}
</style>
