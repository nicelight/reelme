<script lang="ts">
  // A private link serves the saved result. Prepare a File before the click so
  // the browser's Web Share sheet opens within the original user gesture.
  import { onMount } from 'svelte';
  import { api } from './api';
  import logo from './assets/reelme.svg';
  import EmailDelivery, { type EmailStatus } from './EmailDelivery.svelte';

  let { token }: { token: string } = $props();
  type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp';
  type Receipt = EmailStatus & { number: number; result: { url: string; mime: ImageMime }; downloadUrl: string };
  const receiptPath = $derived('/photo/api/receive/' + encodeURIComponent(token));
  let receipt = $state<Receipt>();
  let error = $state('');
  let preview = $state('');
  let file = $state<File>();
  let sharing = $state(false);
  let shareError = $state('');
  const filename = (r: Receipt) => 'reelme-' + r.number + '.' +
    { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[r.result.mime];

  onMount(() => {
    const controller = new AbortController();
    let localUrl = '';
    let disposed = false;
    let timer = window.setTimeout(() => controller.abort(), 15_000);
    async function load() {
      try {
        const data = await api<Receipt>(receiptPath + '/opened', {
          method: 'POST', signal: controller.signal,
        });
        if (disposed) return;
        receipt = data;
        if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
          preview = data.result.url;
          return;
        }
        try {
          clearTimeout(timer);
          timer = window.setTimeout(() => controller.abort(), 90_000);
          const response = await fetch(data.result.url, { signal: controller.signal });
          if (!response.ok) throw new Error();
          const blob = await response.blob();
          if (!blob.size || blob.type !== data.result.mime) throw new Error();
          if (disposed) return;
          localUrl = URL.createObjectURL(blob);
          preview = localUrl;
          const candidate = new File([blob], filename(data), { type: blob.type });
          if (navigator.canShare({ files: [candidate] })) file = candidate;
        } catch {
          if (!disposed) preview = data.result.url;
        }
      } catch {
        if (!disposed) error = 'Не удалось открыть фото. Проверьте соединение и попробуйте ещё раз.';
      } finally { clearTimeout(timer); }
    }
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.abort();
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  });

  async function share() {
    if (!file || sharing) return;
    sharing = true;
    shareError = '';
    try { await navigator.share({ files: [file] }); }
    catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) shareError = 'Не удалось передать фото. Его можно скачать.';
    } finally { sharing = false; }
  }
</script>

<svelte:head><title>Ваша фотография · ReelMe Photo</title></svelte:head>
<main class="receive">
  <div class="sheet">
    <img class="logo" src={logo} alt="ReelMe">
    {#if receipt}
      <div class="content">
        <a class="frame" href={receipt.result.url} aria-label="Открыть фото в полном размере">
          {#if preview}<img src={preview} alt="Обработанная фотография">{:else}<span role="status">Загружаем фото…</span>{/if}
        </a>
        <section>
          <h1>Фотография № {receipt.number}</h1>
          <div class="actions">
            <a class="download" href={receipt.downloadUrl} download={filename(receipt)}>Скачать фото</a>
            {#if file}<button type="button" onclick={share} disabled={sharing}>Поделиться фото</button>{/if}
          </div>
          {#if shareError}<p role="status">{shareError}</p>{/if}
          <EmailDelivery path={receiptPath} initial={receipt}/>
        </section>
      </div>
    {:else if error}
      <p role="alert">{error}</p>
      <button type="button" onclick={() => location.reload()}>Повторить</button>
    {:else}
      <p role="status">Открываем фотографию…</p>
    {/if}
  </div>
</main>

<style>
  .receive { min-height:100svh; display:grid; align-content:center; padding:clamp(1rem,4vw,3rem); background:radial-gradient(ellipse at 28% 12%,#311b35,transparent 58%),var(--background); }
  .sheet { width:min(100%,60rem); margin:auto; }
  .logo { display:block; width:7rem; margin:0 0 1.25rem; }
  .content { display:grid; grid-template-columns:minmax(0,1.55fr) minmax(0,1fr); align-items:center; gap:clamp(1.25rem,4vw,3rem); }
  .frame { display:grid; place-items:center; min-height:7rem; overflow:hidden; border:1px solid var(--line); border-radius:18px; background:#100d14; color:var(--muted); text-decoration:none; }
  .frame img { display:block; width:100%; max-height:73svh; object-fit:contain; }
  section { display:grid; gap:1.4rem; }
  .actions { display:grid; gap:.65rem; }
  .download, button { display:grid; place-items:center; min-height:3rem; border-radius:10px; }
  .download { background:var(--accent); color:var(--on-accent); text-decoration:none; font-weight:700; }
  p { color:var(--muted); }
  @media(max-width:650px) {
    .receive { align-content:start; }
    .content { grid-template-columns:minmax(0,1fr); }
    .frame img { max-height:62svh; }
  }
</style>
