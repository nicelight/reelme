<script lang="ts">
  import { onMount } from 'svelte';
  import '../../../../../packages/booth-ui/fonts/weights.css';
  import { BoothUsb } from '../../../../../packages/canon-webusb/booth-usb.svelte';
  import { prepareUploadPhoto } from '../../../../../packages/canon-webusb/photos';
  import { boothRequest, BoothError, captureBase, readSession, type CaptureSession, type EventSetup, type Story } from './api';
  import EventForm from '../../../../../packages/booth-ui/EventForm.svelte';
  import Receipt from '../../../../../packages/booth-ui/Receipt.svelte';
  import PhotoCatalog from './PhotoCatalog.svelte';
  import Viewfinder from './Viewfinder.svelte';
  import wordmark from '../cloud/assets/reelme.svg';

  type Stage = 'loading' | 'pair' | 'catalog' | 'starting' | 'event' | 'camera' | 'sending' | 'number' | 'conflict' | 'cancelling';
  type Pending = { startRequestId: string; slotId: string; description: string; eventSetup: EventSetup; sessionId?: string; confirmedSha256?: string; cancelling?: true };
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
  const preferredStoryKey = 'reelme.photo.lastStory';
  let activeId = $state('');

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
    const hash = new URLSearchParams(location.hash.slice(1));
    const requested = hash.get('slot');
    const preferred = requested || activeId || localStorage.getItem(preferredStoryKey);
    activeId = stories.find(story => story.id === preferred)?.id ?? stories[0]?.id ?? '';
    if (requested && requested !== activeId) {
      history.replaceState(null, '', '#catalog');
      if (stories.length) error = 'Этот сюжет больше недоступен. Выберите другой в каталоге.';
    }
  }
  async function applySession(value: CaptureSession) {
    if (value.state === 'cancelled') { await resetToCatalog(); return; }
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
      await applySession(await readSession(key, path + '/finalize', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({acceptedPhotoSha256: pending!.confirmedSha256}),
      }));
    } catch (cause) {
      const current = await readSession(key, path);
      await applySession(current);
      if (!current.finalized) throw cause;
    }
  }
  async function continueSession(value: CaptureSession) {
    await applySession(value);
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
  function browse(story: Story) {
    activeId = story.id;
    localStorage.setItem(preferredStoryKey, story.id);
    const hash = '#slot=' + encodeURIComponent(story.id);
    if (location.hash.startsWith('#slot=')) history.replaceState(null, '', hash);
    else history.pushState(null, '', hash);
  }
  function backToCatalog() {
    history.replaceState(null, '', '#catalog');
    void run(catalog);
  }
  function choose(story: Pick<Story,'id'|'description'>) {
    void run(async () => {
      activeId = story.id;
      localStorage.setItem(preferredStoryKey, story.id);
      session = undefined; replacePhoto();
      keep({startRequestId: crypto.randomUUID(), slotId: story.id, description: story.description, eventSetup: {action: 'check'}});
      await start();
    });
  }
  async function resume() {
    if (!key || (!pending && location.hash === '#setup')) { stage = 'pair'; return; }
    if (!pending) { await catalog(); return; }
    if (!pending.sessionId) { await start(); return; }
    if (pending.cancelling) { await cancelCapture(); return; }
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
      const candidate = enteredKey.trim();
      try { await boothRequest(candidate, '/photo/api/catalog'); }
      catch (cause) {
        if (cause instanceof BoothError && cause.status === 401) throw new Error('Ключ фотоустановки не принят.');
        throw cause;
      }
      localStorage.setItem(keyStorage, candidate);
      key = candidate;
      if (location.hash === '#setup') history.replaceState(null, '', '#catalog');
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
      if (!current.finalized && current.acceptedPhotoSha256 !== confirmedSha256) { await applySession(current); throw cause; }
    }
    await continueSession(current);
  }
  async function resetToCatalog() {
    keep(undefined);
    session = undefined;
    replacePhoto();
    history.replaceState(null, '', '#catalog');
    await catalog();
  }
  function nextGuest() { void run(resetToCatalog); }

  async function cancelCapture() {
    if (!pending?.sessionId) return;
    const path = captureBase + '/' + pending.sessionId;
    stage = 'cancelling';
    keep({...pending,cancelling:true});
    try {
      await boothRequest(key,path + '/cancel',{method:'POST'});
    } catch (cause) {
      if (!(cause instanceof BoothError)) throw cause;
      if (cause.status === 409) {
        const current = await readSession(key,path);
        if (!current.finalized) throw cause;
        keep({...pending,cancelling:undefined});
        await applySession(current);
        return;
      }
      if (cause.status !== 404) throw cause;
    }
    await resetToCatalog();
  }
  onMount(() => {
    const detach = camera.listen();
    function refresh() { if (stage === 'catalog' && key && !busy) void run(catalog); }
    function route() {
      if (busy || pending) return;
      if (location.hash === '#setup') { error = ''; stage = 'pair'; }
      else if (key) void run(catalog);
    }
    window.addEventListener('hashchange',route);
    window.addEventListener('focus',refresh);
    key = localStorage.getItem(keyStorage) || '';
    try { pending = JSON.parse(sessionStorage.getItem(sessionStorageKey) || 'null') || undefined; }
    catch { keep(undefined); }
    void run(resume);
    return () => {
      window.removeEventListener('hashchange',route);
      window.removeEventListener('focus',refresh);
      lifetime.abort(); detach(); replacePhoto();
    };
  });
  $effect(() => {
    if (stage !== 'number' || !session?.finalized) return;
    const timer = setTimeout(nextGuest, session.captureSettings.receiptSeconds * 1000);
    return () => clearTimeout(timer);
  });
  function repeatStory() {
    if (pending) choose({id:pending.slotId, description:session?.story.description ?? pending.description});
  }
  function retake() {
    if (!pending) return;
    error = '';
    keep({...pending,confirmedSha256:undefined});
    replacePhoto();
  }
</script>

<svelte:head><title>ReelMe Photo — {stage === 'catalog' ? 'Выберите фотосюжет' : stage === 'event' ? 'Новое мероприятие' : 'Фотосессия'}</title></svelte:head>
{#snippet logo()}<img class="brand" src={wordmark} alt="ReelMe" width="576" height="126">{/snippet}
{#if stage === 'catalog'}
  <PhotoCatalog items={stories} accessKey={key} {activeId} {busy} {error} {camera} onbrowse={browse} onbegin={choose} onback={backToCatalog} onrefresh={() => run(catalog)}/>
{:else if stage === 'event'}
  <EventForm {busy} {error} {logo} photo initial={pending?.eventSetup.action === 'save' ? pending.eventSetup : undefined}
    participantRanges={['0–50','50–100','100–300','300–1000']} onsave={setEvent} onskip={() => setEvent({action:'skip'})} />
{:else if stage === 'camera' && session}
  <Viewfinder {camera} rotate={session.captureSettings.rotateWebUsb180} date={session.date} description={session.story.description}
    coverPath={session.story.coverUrl} accessKey={key} {photoUrl} {busy} {error} countdownSeconds={session.captureSettings.countdownSeconds}
    startMode={session.captureSettings.startMode} oncapture={()=>run(takePhoto)} onconfirm={()=>run(sendPhoto)} onretake={retake} onscenario={() => run(cancelCapture)} />
{:else if stage === 'number' && session}
  <main class="receipt-state"><Receipt photo number={session.number} onrepeat={repeatStory} onnext={nextGuest}/></main>
{:else}
  <main class="installation-page">
    <div class="installation-content">
      <header>{@render logo()}</header>
      {#if stage === 'pair'}
        <h1>Подключение фотоустановки</h1>
        <form onsubmit={pair}>
          <label for="installation-key">Ключ установки</label>
          <input id="installation-key" type="password" bind:value={enteredKey} required autocomplete="off" spellcheck="false">
          <button class="primary" disabled={busy}>Подключить установку</button>
        </form>
      {:else if stage === 'conflict'}
        <h1>Эта сессия уже завершена с другим кадром</h1>
        <button class="primary" disabled={busy} onclick={nextGuest}>Начать новую съёмку</button>
      {:else}
        <h1>{stage === 'cancelling' ? 'Смена сюжета' : stage === 'sending' ? 'Подтверждение кадра' : 'Открытие фотосессии'}</h1>
        {#if busy}<p role="status">Подождите…</p>{:else}<button onclick={() => run(resume)}>Проверить и продолжить</button>{/if}
      {/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
    </div>
  </main>
{/if}
<style>
  .installation-page {min-height:100svh;display:grid;place-items:center;padding:40px 24px;background:radial-gradient(ellipse at 6% 0%,#3d1b39,transparent 40%),radial-gradient(ellipse at 97% 100%,#27112f,transparent 43%),#0d0a13;color:#fff4fb}
  .installation-content {width:min(100%,560px);line-height:1.55}
  header {margin-bottom:40px;font-size:24px}
  .brand {display:inline-block;width:auto;height:1.24em;vertical-align:middle}
  h1 {font-size:clamp(30px,5vw,40px);font-weight:700;letter-spacing:-.035em}
  form {margin:32px 0 24px}
  label {margin-bottom:8px;font-size:15px}
  .installation-content input {min-height:52px;padding:12px 14px;border:1px solid #75566f;border-radius:10px;background:#1d1423}
  button {min-height:52px;margin-top:24px}
  form button {width:100%}
  p {margin-top:16px}
  .receipt-state {width:100%;min-height:100svh;margin:0;padding:clamp(16px,4svh,48px) 24px;display:grid;place-items:center;background:radial-gradient(ellipse at 50% 10%,#402139,#0d0a13 65%);color:#fff4fb}
</style>
