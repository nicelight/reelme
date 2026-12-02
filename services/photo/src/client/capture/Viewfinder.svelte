<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { BoothUsb } from '../../../../../packages/canon-webusb/booth-usb.svelte';
  import { pause } from '../../../../../packages/canon-webusb/camera-frame';
  import { ribbonLight } from '../../../../../packages/booth-ui/motion';
  import Cover from './Cover.svelte';
  import PhotoCameraPanel from './PhotoCameraPanel.svelte';
  import wordmark from '../cloud/assets/reelme.svg';
  import './viewfinder.css';

  let { camera, rotate, accessKey, description, coverPath, photoUrl, busy, error, date,
    countdownSeconds = 5, startMode = 'manual', oncapture, onconfirm, onretake, onscenario }: {
    camera: BoothUsb; rotate: boolean; accessKey: string; description: string; coverPath: string;
    photoUrl: string; busy: boolean; error: string; date?: string; countdownSeconds?: number;
    startMode?: 'automatic'|'manual'; oncapture: () => Promise<void>; onconfirm: () => void;
    onretake: () => void; onscenario: () => void;
  } = $props();
  let canvas = $state<HTMLCanvasElement>();
  let dialog: HTMLDialogElement;
  let hidden = $state(document.hidden);
  let live = $state(false);
  let exposing = $state(false);
  let remaining = $state(0);
  let automatic = $state(false);
  let sequence: AbortController | undefined;
  let beepContext: AudioContext | undefined;
  let resumeOnDismiss = false;
  const arcs = ['M410 -60C650 190 870 70 1080 -60','M-80 720C180 535 340 700 600 890','M550 980C960 670 1110 1030 1670 630'];
  const day = $derived(date ? new Date(date + 'T12:00:00').toLocaleDateString('ru-RU', {day:'numeric',month:'long',year:'numeric'}) : '');

  function cancelCountdown() {
    sequence?.abort(); sequence = undefined; remaining = 0; automatic = false;
  }
  onMount(() => {
    automatic = startMode === 'automatic' && !hidden && !error && !photoUrl;
    function visibility() {
      hidden = document.hidden;
      if (hidden) { resumeOnDismiss = false; cancelCountdown(); }
    }
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange',visibility);
      cancelCountdown(); void beepContext?.close().catch(() => {}); camera.park();
    };
  });
  $effect(() => {
    if (!canvas || busy || exposing || photoUrl || hidden || camera.state !== 'ready') return;
    const target = canvas;
    const controller = new AbortController();
    const signal = controller.signal;
    async function preview() {
      const context = target.getContext('2d');
      if (!context) throw new Error('Не удалось открыть Live View.');
      while (!signal.aborted) {
        const jpeg = await camera.preview(signal);
        signal.throwIfAborted();
        const frame = await createImageBitmap(jpeg);
        try {
          signal.throwIfAborted();
          if (target.width !== frame.width || target.height !== frame.height) {
            target.width = frame.width; target.height = frame.height;
          }
          context.drawImage(frame,0,0); live = true;
        } finally { frame.close(); }
        await pause(100,signal);
      }
    }
    void preview().catch(() => {
      if (!signal.aborted && camera.state === 'ready') void camera.release('Не удалось прочитать изображение с камеры.');
    });
    return () => { controller.abort(); live = false; };
  });

  function beep() {
    if (!beepContext || beepContext.state !== 'running') return;
    const oscillator = beepContext.createOscillator();
    const gain = beepContext.createGain();
    oscillator.frequency.value = remaining === 1 ? 950 : 650;
    gain.gain.value = .05;
    oscillator.connect(gain); gain.connect(beepContext.destination);
    oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
    oscillator.start(); oscillator.stop(beepContext.currentTime + .12);
  }
  async function shoot() {
    if (busy || exposing || photoUrl || document.hidden || camera.state !== 'ready') return;
    cancelCountdown(); exposing = true;
    try {
      // Unmount the preview and abort its read loop before dispatching the shutter.
      await tick();
      if (!document.hidden && camera.state === 'ready') await oncapture();
    } finally { exposing = false; }
  }
  async function count(controller: AbortController) {
    try {
      for (let n = countdownSeconds; n > 0; n--) {
        remaining = n; beep();
        await pause(n === 1 ? 700 : 1000,controller.signal);
      }
      controller.signal.throwIfAborted();
      await shoot();
    } catch (cause) { if (!controller.signal.aborted) throw cause; }
  }
  $effect(() => {
    if (camera.state === 'idle' || camera.state === 'closing') {
      if (sequence) cancelCountdown();
      return;
    }
    if (automatic && live && !busy && !exposing && !photoUrl && !hidden && !sequence) {
      sequence = new AbortController(); void count(sequence);
    }
  });
  function toggleTimer() {
    if (automatic) { cancelCountdown(); return; }
    try { beepContext ??= new AudioContext(); void beepContext.resume().catch(() => {}); } catch { /* The visual timer also works without sound. */ }
    automatic = true;
  }
  function chooseStory() {
    resumeOnDismiss = automatic;
    cancelCountdown(); dialog.showModal();
  }
  function dismissStory() {
    dialog.close();
    if (resumeOnDismiss && !document.hidden && camera.state === 'ready' && !photoUrl && !busy) automatic = true;
    resumeOnDismiss = false;
  }
</script>

{#snippet icon(name:'play'|'pause'|'retake'|'photo'|'plus'|'people'|'check')}
  <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {#if name==='play'}<path d="m11 5 16 11-16 11Z" fill="currentColor" stroke="none"/>
    {:else if name==='pause'}<path d="M11 7v18m10-18v18" stroke-width="5"/>
    {:else if name==='retake'}<path d="M25 16H7m9-9-9 9 9 9"/>
    {:else if name==='photo'}<rect x="4" y="9" width="18" height="18" rx="2"/><rect x="10" y="5" width="18" height="18" rx="2" transform="rotate(8 19 14)"/>
    {:else if name==='plus'}<path d="M16 6v20M6 16h20"/>
    {:else if name==='check'}<path d="m6 16 7 7L26 9"/>
    {:else}<circle cx="16" cy="9" r="4"/><circle cx="5" cy="12" r="3"/><circle cx="27" cy="12" r="3"/><path d="M8 27v-3c0-9 16-9 16 0v3ZM1 25v-3c0-4 3-6 7-5m16 0c4-1 7 1 7 5v3"/>{/if}
  </svg>
{/snippet}

<main class="photo-view" aria-label="Фотосессия">
  <div class="view-stage">
    <svg class="view-ribbons" aria-hidden="true" viewBox="0 0 1600 900" preserveAspectRatio="none"><defs>
      <linearGradient id="photo-ribbon"><stop stop-color="#da75ae" stop-opacity="0"/><stop offset=".25" stop-color="#ec85bc"/><stop offset=".45" stop-color="#ffe5c4"/><stop offset=".6" stop-color="#ef9ac4"/><stop offset="1" stop-color="#d76ab5" stop-opacity="0"/></linearGradient>
      <radialGradient id="photo-glint"><stop stop-color="#fff5ed"/><stop offset=".4" stop-color="#ffbcde" stop-opacity=".85"/><stop offset="1" stop-color="#df77b9" stop-opacity="0"/></radialGradient>
    </defs>{#each arcs as path}
      <g fill="none" stroke="url(#photo-ribbon)"><path d={path} class="ribbon-glow"/><path d={path} stroke-width="2.5"/></g>
      <g use:ribbonLight={{path,from:5,to:95}} fill="url(#photo-glint)"><ellipse rx="78" ry="8"/><ellipse rx="36" ry="2"/></g>
    {/each}</svg>
    <header class="view-header">
      <div><img class="view-wordmark" src={wordmark} alt="ReelMe"><p class="view-date">{@render icon('people')} Фотосессия{day ? ' · ' + day : ''}</p></div>
      <PhotoCameraPanel {camera} showBattery disabled={busy || exposing} onopen={cancelCountdown}/>
    </header>
    <div class="view-composition">
      <article class="view-story edge">
        {#if coverPath}<Cover path={coverPath} {accessKey} retryable={false}/>{/if}
        <span class="view-story-shade"></span>
        <button class="view-story-trigger" disabled={busy || exposing} onclick={chooseStory} aria-label="Выбрать другой сюжет" title={description}>
          <span class="view-story-title">{description || 'Выбранный сюжет'}</span>
        </button>
      </article>
      <section class="view-live edge" aria-label="Предпросмотр камеры" aria-busy={exposing}>
        <div class="view-surface">
          {#if photoUrl}<img class="view-shot" src={photoUrl} alt="Снятый кадр">
          {:else if exposing}<div class="view-flash" aria-hidden="true"></div>
          {:else if camera.state === 'ready'}<canvas bind:this={canvas} class:rotate aria-label="Изображение с камеры"></canvas>{/if}
          <span class="view-corners" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
          {#if photoUrl}<p class="view-note">Проверьте кадр перед отправкой</p>
          {:else if exposing}<p class="view-note" role="status">Получаем снимок…</p>
          {:else if camera.state !== 'ready'}
            <div class="view-connection"><h1>{camera.state === 'connecting' ? 'Подключаем камеру…' : camera.state === 'closing' ? 'Отключаем камеру…' : 'Подключите камеру Canon'}</h1>
              {#if camera.support || camera.detail || camera.stage}<p role="status">{camera.support || camera.detail || camera.stage}</p>{/if}
              {#if camera.state === 'idle'}<button class="view-action" disabled={!!camera.support || busy} onclick={() => camera.connect()}>Подключить камеру</button>
              {:else if camera.state === 'connecting'}<button onclick={() => void camera.release()}>Отменить подключение</button>{/if}
            </div>
          {:else if remaining > 0}<div class="view-count" aria-live="off">{#key remaining}<strong>{remaining}</strong>{/key}</div>
          {:else if automatic}<p class="view-note" role="status">Подключаем превью…</p>
          {:else}
            <button class="view-shutter" aria-label="Снять фото" disabled={busy} onclick={shoot}><span class="view-note">Коснитесь экрана для снимка</span></button>
          {/if}
        </div>
      </section>
    </div>
    {#if error}<p class="view-error" role="alert">{error}{camera.uncertain && !photoUrl ? ' Камера могла сделать снимок. Проверьте её перед повтором.' : ''}</p>{/if}
    <footer class="view-controls">
      <div class="view-thumb" aria-label={photoUrl ? 'Кадр 1 снят' : 'Ожидается кадр 1'}>{#if photoUrl}<img src={photoUrl} alt="Миниатюра кадра 1">{:else}{@render icon('plus')}{/if}</div>
      <div class="view-progress">{@render icon('photo')}<div><span>{photoUrl ? 'Снято' : 'Кадр'}</span><strong>1 из 1</strong></div><i></i></div>
      {#if photoUrl}
        <button class="view-retake" disabled={busy} onclick={onretake}>{@render icon('retake')} Переснять</button>
        <button class="view-action view-confirm" disabled={busy} onclick={onconfirm}>{@render icon('check')} Подтвердить фото</button>
      {:else}
        <button class="view-play" aria-pressed={automatic} aria-label={automatic ? 'Пауза' : 'Начать съёмку с таймером'} title={automatic ? 'Остановить отсчёт' : `Таймер · ${countdownSeconds} с`} disabled={busy || exposing || camera.state !== 'ready'} onclick={toggleTimer}>{@render icon(automatic ? 'pause' : 'play')}</button>
      {/if}
    </footer>
  </div>
  <dialog class="view-dialog" bind:this={dialog} oncancel={event => { event.preventDefault(); dismissStory(); }} aria-labelledby="change-photo-story"><h2 id="change-photo-story">Выбрать другой сюжет?</h2>
    {#if photoUrl}<p>Снятый кадр будет сброшен.</p>{/if}
    <div><button onclick={dismissStory}>Отмена</button><button class="view-action" onclick={() => { resumeOnDismiss = false; dialog.close(); onscenario(); }}>Выбрать сюжет</button></div>
  </dialog>
</main>
