<script lang="ts">
  import { onMount } from 'svelte';
  import { BoothUsb } from '../../../../../packages/canon-webusb/booth-usb.svelte';
  import { prepareUploadPhoto } from '../../../../../packages/canon-webusb/photos';
  import { boothRequest, BoothError, captureBase, readSession, type CaptureSession, type EventSetup, type Story } from './api';
  import Cover from './Cover.svelte';
  import Viewfinder from './Viewfinder.svelte';
  import wordmark from '../cloud/assets/reelme.svg';

  type Stage = 'loading' | 'pair' | 'catalog' | 'starting' | 'event' | 'camera' | 'sending' | 'number' | 'conflict';
  type Pending = { startRequestId: string; slotId: string; description: string; eventSetup: EventSetup; sessionId?: string; confirmedSha256?: string };
  const keyStorage = 'reelme.photo.installationKey';
  const sessionStorageKey = 'reelme.photo.capture';
  const camera = new BoothUsb({assetBase: '/photo/cam-test-web-assets'});
  const lifetime = new AbortController();
  let key = $state('');
  let enteredKey = $state('');
  let stage = $state<Stage>('loading');
  let busy = $state(false);
  let error = $state('');
  let stories = $state<Story[]>([]);
  let pending = $state<Pending>();
  let session = $state<CaptureSession>();
  let photo = $state<Blob>();
  let photoUrl = $state('');
  let eventName = $state('');
  let locationName = $state('Новосибирск');
  let participantRange = $state('');

  function keep(value: Pending | undefined) {
    if (value) sessionStorage.setItem(sessionStorageKey, JSON.stringify(value));
    else sessionStorage.removeItem(sessionStorageKey);
    pending = value;
  }
  function replacePhoto(next?: Blob) {
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photo = next;
    photoUrl = next ? URL.createObjectURL(next) : '';
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = '';
    try { await action(); }
    catch (cause) {
      if (cause instanceof BoothError && cause.status === 401) {
        localStorage.removeItem(keyStorage);
        key = '';
        stage = 'pair';
      }
      error = cause instanceof TypeError ? 'Нет связи с фотосервисом. Проверьте подключение и повторите.' :
        cause instanceof Error ? cause.message : 'Не удалось выполнить запрос.';
    } finally { busy = false; }
  }
  async function catalog() {
    stage = 'catalog';
    const response = await boothRequest(key, '/photo/api/catalog');
    stories = (await response.json()).slots;
  }
  function applySession(value: CaptureSession) {
    session = value;
    if (value.finalized) {
      stage = pending?.confirmedSha256 === value.acceptedPhotoSha256 ? 'number' : 'conflict';
      replacePhoto();
    }
    else {
      const confirmed = pending?.confirmedSha256;
      stage = confirmed && confirmed === value.acceptedPhotoSha256 ? 'sending' : 'camera';
      if (confirmed && stage === 'camera' && !photo) error = 'Кадр не подтверждён сервером. Снимите фото ещё раз.';
    }
  }

  // Check the accepted bytes before committing. A delayed upload from an
  // earlier attempt must never become the new guest-approved shot.
  async function finalize() {
    const path = captureBase + '/' + session!.sessionId;
    try {
      applySession(await readSession(key, path + '/finalize', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({acceptedPhotoSha256: pending!.confirmedSha256}),
      }));
    } catch (cause) {
      const current = await readSession(key, path);
      applySession(current);
      if (!current.finalized) throw cause;
    }
  }
  async function continueSession(value: CaptureSession) {
    applySession(value);
    if (!value.finalized && stage === 'sending') await finalize();
  }
  async function recover() {
    await continueSession(await readSession(key, captureBase + '/' + pending!.sessionId));
  }
  async function start() {
    if (!pending) return;
    stage = 'starting';
    const { startRequestId, slotId, eventSetup } = pending;
    try {
      const value = await readSession(key, captureBase, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({startRequestId, slotId, eventSetup}),
      });
      keep({...pending, sessionId: value.sessionId});
      await continueSession(value);
    } catch (cause) {
      if (cause instanceof BoothError && cause.status === 400 && eventSetup.action === 'save') { stage = 'event'; throw cause; }
      if (cause instanceof BoothError && cause.code === 'EVENT_SETUP_REQUIRED') { stage = 'event'; return; }
      if (cause instanceof BoothError && cause.status === 404) { keep(undefined); await catalog(); }
      throw cause;
    }
  }
  function choose(story: Story) {
    void run(async () => {
      keep({startRequestId: crypto.randomUUID(), slotId: story.id, description: story.description, eventSetup: {action: 'check'}});
      await start();
    });
  }
  async function resume() {
    if (!key) { stage = 'pair'; return; }
    if (!pending) { await catalog(); return; }
    if (!pending.sessionId) { await start(); return; }
    stage = 'sending';
    try { await recover(); }
    catch (cause) {
      if (cause instanceof BoothError && cause.status === 404) { keep(undefined); await catalog(); }
      throw cause;
    }
  }
  function pair(event: SubmitEvent) {
    event.preventDefault();
    void run(async () => {
      key = enteredKey.trim();
      localStorage.setItem(keyStorage, key);
      enteredKey = '';
      await resume();
    });
  }
  function setEvent(eventSetup: EventSetup) {
    void run(async () => { keep({...pending!, eventSetup}); await start(); });
  }
  async function takePhoto() {
    const {sessionId, captureSettings} = session!;
    const raw = await camera.capture(sessionId, 0, true, lifetime.signal);
    replacePhoto(await prepareUploadPhoto(raw, captureSettings.photoMaxEdge, captureSettings.rotateWebUsb180));
  }
  async function sendPhoto() {
    if (!photo || !session) return;
    const path = captureBase + '/' + session.sessionId;
    const digest = await crypto.subtle.digest('SHA-256', await photo.arrayBuffer());
    const confirmedSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    keep({...pending!, confirmedSha256});
    const file = new FormData();
    file.append('file', photo, 'photo.jpg');
    stage = 'sending';
    let current: CaptureSession;
    try { current = await readSession(key, path + '/photos/0', {method: 'PUT', body: file}); }
    catch (cause) {
      current = await readSession(key, path);
      if (!current.finalized && current.acceptedPhotoSha256 !== confirmedSha256) { applySession(current); throw cause; }
    }
    await continueSession(current);
  }
  function nextGuest() {
    void run(async () => {
      keep(undefined); session = undefined; replacePhoto();
      eventName = ''; locationName = 'Новосибирск'; participantRange = '';
      await catalog();
    });
  }
  onMount(() => {
    const detach = camera.listen();
    key = localStorage.getItem(keyStorage) || '';
    try { pending = JSON.parse(sessionStorage.getItem(sessionStorageKey) || 'null') || undefined; }
    catch { keep(undefined); }
    void run(resume);
    return () => { lifetime.abort(); detach(); replacePhoto(); };
  });
</script>

<div class="booth">
  <header><img src={wordmark} alt="ReelMe"><span>Photo</span></header>
  <main>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if stage === 'pair'}
      <form class="narrow" onsubmit={pair}>
        <h1>Подключение фотоустановки</h1>
        <label>Ключ установки<input type="password" bind:value={enteredKey} required autocomplete="off" spellcheck="false"></label>
        <button class="primary" disabled={busy}>Подключить установку</button>
      </form>
    {:else if stage === 'catalog'}
      <h1>Выберите фотосюжет</h1>
      <div class="stories">
        {#each stories as story (story.id)}
          <button class="story" disabled={busy} onclick={() => choose(story)}>
            <span class="cover"><Cover path={story.coverUrl} accessKey={key}/></span>
            <strong>{story.description}</strong>
          </button>
        {/each}
      </div>
      {#if !stories.length}
        <p role="status">{busy ? 'Открываем каталог…' : 'Пока нет опубликованных фотосюжетов.'}</p>
      {/if}
      {#if !stories.length || error}<button disabled={busy} onclick={() => run(catalog)}>Обновить каталог</button>{/if}
    {:else if stage === 'event'}
      <form class="narrow" onsubmit={e => {e.preventDefault(); setEvent({action:'save', name:eventName, location:locationName, participantRange});}}>
        <h1>Новое мероприятие</h1>
        <label>Название<input bind:value={eventName} required maxlength="120"></label>
        <label>Количество участников<select bind:value={participantRange} required>
          <option disabled value="">Выберите диапазон</option>
          {#each ['0–50','50–100','100–300','300–1000'] as range}<option value={range}>{range}</option>{/each}
        </select></label>
        <label>Локация<input bind:value={locationName} maxlength="160" required></label>
        <div class="actions"><button class="primary" disabled={busy}>Сохранить</button>
          <button type="button" disabled={busy} onclick={() => setEvent({action:'skip'})}>Пропустить</button></div>
      </form>
    {:else if stage === 'camera' && session}
      <h1>{pending?.description}</h1>
      <div class="frame">
        {#if photoUrl}<img src={photoUrl} alt="Снятый кадр">
        {:else if camera.state === 'ready' && !busy}<Viewfinder {camera} rotate={session.captureSettings.rotateWebUsb180}/>
        {:else}<p role="status">{busy ? 'Получаем кадр…' : camera.support || camera.detail || camera.stage || 'Подключите камеру Canon по USB.'}</p>{/if}
      </div>
      <div class="actions">
        {#if photo}
          <button class="primary" disabled={busy} onclick={() => run(sendPhoto)}>Подтвердить фото</button>
          <button disabled={busy} onclick={() => { error = ''; keep({...pending!, confirmedSha256: undefined}); replacePhoto(); }}>Переснять</button>
        {:else if camera.state === 'ready'}
          <button class="primary" disabled={busy} onclick={() => run(takePhoto)}>Снять фото</button>
        {:else}
          <button class="primary" disabled={busy || !!camera.support || camera.state !== 'idle'} onclick={() => camera.connect()}>Подключить камеру</button>
          {#if camera.state === 'connecting'}<button onclick={() => camera.release()}>Отменить подключение</button>{/if}
        {/if}
      </div>
    {:else if stage === 'conflict'}
      <div class="narrow"><h1>Эта сессия уже завершена с другим кадром</h1>
        <button class="primary" disabled={busy} onclick={nextGuest}>Начать новую съёмку</button></div>
    {:else if stage === 'number' && session}
      <div class="ticket"><h1>Ваш номер</h1><strong>{session.number}</strong><p>Фото отправлено на обработку.</p>
        <button class="primary" disabled={busy} onclick={nextGuest}>Следующий гость</button></div>
    {:else}
      <div class="narrow" aria-live="polite">
        <h1>{stage === 'sending' ? 'Подтверждение кадра' : 'Открытие фотосессии'}</h1>
        {#if busy}<p>Подождите…</p>{:else}<button onclick={() => run(resume)}>Проверить и продолжить</button>{/if}
      </div>
    {/if}
  </main>
</div>

<style>
  .booth {min-height:100svh;background:radial-gradient(ellipse at 15% 0%,#322036,transparent 48%),var(--background)}
  header,main {width:min(100%,1100px);margin:auto;padding:1.25rem clamp(1.25rem,5vw,4rem)}
  header {display:flex;align-items:center;gap:.75rem;color:var(--muted)}
  header img {width:96px}
  main {display:grid;align-content:center;gap:1.5rem;min-height:calc(100svh - 5rem);padding-block:2rem 4rem}
  .narrow,.ticket {display:grid;gap:1.3rem;margin-inline:auto;width:min(100%,440px)}
  .stories {display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr))}
  .story {padding:0;overflow:hidden;text-align:left;max-width:440px}
  .story strong {display:block;font-size:1.2rem;padding:.9rem 1rem;overflow-wrap:anywhere}
  .cover {display:block;aspect-ratio:4/3;background:var(--input)}
  .frame {height:min(56svh,570px);min-height:180px;display:grid;place-items:center;background:#09080b;border-radius:14px;overflow:hidden}
  .frame img {width:100%;height:100%;object-fit:contain}
  .frame p {padding:1.25rem;color:var(--muted)}
  .actions {display:flex;flex-wrap:wrap;gap:.75rem}
  button {min-height:48px}
  .ticket {text-align:center}
  .ticket strong {font-size:clamp(5rem,20vw,11rem);line-height:1;color:var(--accent)}
</style>
