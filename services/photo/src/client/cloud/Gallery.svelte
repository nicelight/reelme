<script lang="ts">
  // All URLs come from this grant's projection. The server checks the grant again
  // for each preview and download, including URLs copied from a previously open tab.
  import { onMount } from 'svelte';
  import logo from './assets/reelme.svg';

  let { token }: { token: string } = $props();
  type Photo = {id:string; number:number; slotId:string; slotName:string; thumbnailUrl:string;
    result:{mime:string;url:string}; downloadUrl:string};
  type Gallery = {eventName:string; expiresAt:number; items:Photo[]};
  let gallery = $state<Gallery>();
  let closed = $state(false);
  let error = $state('');
  let ready = $state(false);
  let alive = false;
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let expiry: ReturnType<typeof setTimeout>;
  let deadline = Infinity;
  let groups = $derived.by(() => {
    const bySlot = new Map<string,Photo[]>();
    for (const photo of gallery?.items ?? []) {
      const photos = bySlot.get(photo.slotId);
      if (photos) photos.push(photo); else bySlot.set(photo.slotId,[photo]);
    }
    return [...bySlot.values()];
  });

  function closeGallery() {
    gallery = undefined; closed = true; error = '';
    clearTimeout(timer); clearTimeout(expiry);
  }

  async function refresh() {
    if (!alive || active || closed) return;
    if (Date.now() >= deadline) { closeGallery(); return; }
    clearTimeout(timer);
    const controller = active = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch('/photo/api/gallery/' + encodeURIComponent(token), {signal:controller.signal, cache:'no-store'});
      if (response.status === 404) {
        closeGallery();
        return;
      }
      if (!response.ok) throw new Error();
      const view: Gallery = await response.json();
      if (!alive || closed) return;
      gallery = view;
      error = '';
      // Respect the server clock when a guest phone has the wrong local time.
      const serverTime = Date.parse(response.headers.get('date') ?? '');
      const remaining = view.expiresAt - (Number.isFinite(serverTime) ? serverTime : Date.now());
      deadline = Date.now() + remaining;
      clearTimeout(expiry);
      expiry = setTimeout(closeGallery, Math.max(0, remaining));
    } catch {
      if (alive && !closed) error = 'Не удалось обновить галерею. Проверьте соединение.';
    } finally {
      clearTimeout(timeout);
      active = undefined;
      ready = true;
      if (alive && !closed && !document.hidden) timer = setTimeout(refresh, 30_000);
    }
  }
  onMount(() => {
    alive = true;
    void refresh();
    const onVisible = () => { if (!document.hidden) void refresh(); else clearTimeout(timer); };
    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      active?.abort(); clearTimeout(timer); clearTimeout(expiry);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  });
</script>

<svelte:head><title>Галерея мероприятия · ReelMe Photo</title></svelte:head>
<main>
  <img class="logo" src={logo} alt="ReelMe">
  {#if closed}
    <h1>Галерея закрыта</h1><p role="status">Срок ссылки истёк или доступ отозван.</p>
  {:else}
    {#if error}<p role="alert">{error} <button onclick={refresh}>Повторить</button></p>{/if}
    {#if gallery}
      <header>
        <h1>{gallery.eventName}</h1>
        <p>Доступ до <time datetime={new Date(gallery.expiresAt).toISOString()}>{new Date(gallery.expiresAt).toLocaleTimeString('ru-RU')}</time></p>
      </header>
      {#each groups as photos (photos[0].slotId)}
        <section>
          <h2>{photos[0].slotName}</h2>
          <div class="grid">
            {#each photos as photo (photo.id)}
              <article>
                <a class="frame" href={photo.result.url} aria-label={'Открыть фото № ' + photo.number} target="_blank" rel="noopener">
                  <img src={photo.thumbnailUrl} alt={photo.slotName} loading="lazy">
                </a>
                <div><strong>№ {photo.number}</strong><a href={photo.downloadUrl} download aria-label={'Скачать фото № ' + photo.number}>Скачать</a></div>
              </article>
            {/each}
          </div>
        </section>
      {:else}<p>В галерее пока нет готовых фотографий.</p>{/each}
    {:else if !ready}<p role="status">Открываем галерею…</p>{/if}
  {/if}
</main>

<style>
  main { max-width:78rem; margin:auto; min-height:100svh; padding:clamp(1rem,4vw,3rem); display:grid; align-content:start; gap:1.5rem; overflow-wrap:anywhere; }
  .logo { width:7rem; }
  header,section { display:grid; gap:.7rem; }
  p { color:var(--muted); }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,14rem),1fr)); gap:1rem; }
  article { background:var(--panel); border:1px solid var(--line); border-radius:12px; overflow:hidden; }
  .frame,.frame img { display:block; width:100%; }
  .frame img { height:14rem; object-fit:contain; background:var(--input); }
  article div { padding:.85rem 1rem; display:flex; gap:.75rem; align-items:center; justify-content:space-between; }
  article a { color:var(--ink); text-underline-offset:.22em; }
</style>
