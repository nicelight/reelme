<script lang="ts">
  /** Module contract: sequential setup, material selections, prompt text and the
   * in-memory per-slot test-photo cache. Shared matrix owns valid choices/budgets.
   * Lock is local editor state; only explicit save persists configuration. Prompt
   * requests cannot overwrite newer setup or authored text. The history contains
   * saved versions from this slot. Test status/result remains mounted across
   * resets. Source: docs/slot-setup/matrix.md. */
  import { onMount, onDestroy } from 'svelte';
  import { isVideoMode, providerMode, defaultComposition, models, modelName, retiredKlingEditIds, recastId, wanEditId, promptProblem, slotSchema, MAX_VIDEO_UPLOAD_MB, MAX_VIDEO_UPLOAD_BYTES, videoUploadLimitMessage, type Media, type Mode, type SlotInput, type SlotPromptVersion } from '../../shared/scenarios';
  import { slotSetupMatrix, selectSlotPrompt } from '../../shared/slot-prompt-selection';
  import { allocatePhotoBudget, buildPosePlan, defaultSlotSetup, getSlotSetup, type Orientation } from '../../shared/slot-setup';
  import type { Pose } from '../../shared/capture';
  import ServerUploadStatus from './ServerUploadStatus.svelte';
  import FileButton from './FileButton.svelte';
  import MediaField from './MediaField.svelte';
  import { reportEditorIssues } from './editor-feedback';
  import CompositionFields from './CompositionFields.svelte';
  import SlotTest from './SlotTest.svelte';
  import { api, mediaUrl } from './api';

  let { draft = $bindable(), videoMedia = $bindable(), canSave = $bindable(false), slotId, slotSaveVersion, draftId, cacheKey, photoCaches, disabled, dirty, sourceProblem, onError, onBusy }: {
    draft: SlotInput; videoMedia?: Media; canSave?: boolean; slotId: string | null; slotSaveVersion: number; draftId: string;
    cacheKey: string; photoCaches: Map<string, Record<string, string>>; disabled: boolean; dirty: boolean;
    sourceProblem?: string; onError: (value: unknown) => void; onBusy: (value: boolean) => void;
  } = $props();
  // Initial values are intentional: an open-slot key creates a fresh editor.
  // svelte-ignore state_referenced_locally
  let modelChosen = $state(!!slotId && !retiredKlingEditIds.includes(draft.model));
  // svelte-ignore state_referenced_locally
  let peopleChosen = $state(!!slotId);
  // svelte-ignore state_referenced_locally
  let photosChosen = $state(!!slotId);
  // svelte-ignore state_referenced_locally
  let locked = $state(!!slotId && slotSchema.safeParse(draft).success);
  // svelte-ignore state_referenced_locally
  let everChoseModel = !!slotId;
  let setupError = $state('');
  let testsOpen = $state(false);
  const testsExpanded = $derived(testsOpen || !!draft.simulateGeneration);
  let promptLoading = $state(false);
  let promptError = $state('');
  let promptHistory = $state<SlotPromptVersion[]>([]);
  let historyError = $state(false);
  let promptSourceModel = $state<string>();
  // A saved prompt is protected until comparison with the matching file completes.
  // svelte-ignore state_referenced_locally
  let manualPrompt = $state(!!slotId);
  let referenceNotice = $state('');
  let sourceLoading = $state(false);
  let sourceError = $state('');
  let sourceFromFolder = $state(false);
  let requestRevision = 0;
  let controller: AbortController | undefined;
  const currentModel = $derived(models.find(item => item.id === draft.model)!);
  const matrixModel = $derived(slotSetupMatrix.models.find(item => item.id === draft.model)!);
  const invalidPrompt = $derived(locked && !promptLoading && !promptError
    ? promptProblem(draft.model, draft.prompt, matrixModel.promptMaxLength) : undefined);
  const historyMessage = 'Не удалось загрузить историю промптов. Откройте сюжет заново.';
  reportEditorIssues(() => [setupError, sourceError, sourceProblem, promptError, invalidPrompt, historyError ? historyMessage : undefined]);
  const capabilities = $derived(matrixModel.capabilities);
  const variant = $derived(matrixModel?.captureVariants.find(item => item.participants === draft.participants && item.photosPerParticipant === draft.photosPerParticipant));
  const plan = $derived.by(() => {
    if (!modelChosen || !peopleChosen || !photosChosen || !variant) return [];
    return buildPosePlan({ model: draft.model, mode: draft.mode, participants: draft.participants!, photosPerParticipant: draft.photosPerParticipant! });
  });
  const ratioOptions = $derived(matrixModel.aspectRatios[draft.orientation ?? 'landscape']);
  const photoOptions = $derived(matrixModel.captureVariants.filter(item => item.participants === draft.participants).map(item => item.photosPerParticipant));
  const maxElements = $derived(capabilities.elementLimit ?? capabilities.combinedReferenceLimit);
  // Group positions share guide 5; their ordinal, unlike guide number, is unique.
  function positionKey(pose: Pose) { return pose.participant === 'group' ? `group:${pose.index}` : `${pose.participant}:${pose.guideNumber}`; }
  function initialCache() {
    const saved = { ...(photoCaches.get(cacheKey) ?? {}) };
    if (slotId && draft.participants && draft.photosPerParticipant) {
      // Saved test photos keep their positions even after the model leaves the matrix.
      const count = draft.photosPerParticipant;
      for (const [index, id] of (draft.testPhotoIds ?? []).entries()) {
        const key = draft.participants === 'group' ? `group:${index}` : `${1 + Math.floor(index / count)}:${1 + index % count}`;
        saved[key] = id;
      }
      // A legacy JPEG fills only the first individual position, never an entire set.
      if (!draft.testPhotoIds?.length && draft.testPhotoId) saved['1:1'] = draft.testPhotoId;
    }
    return saved;
  }
  // svelte-ignore state_referenced_locally
  let photoCache = $state<Record<string, string>>(initialCache());
  const completeTestSet = $derived(plan.length > 0 && plan.every(pose => !!photoCache[positionKey(pose)]));
  $effect(() => { photoCaches.set(cacheKey, { ...photoCache }); });
  $effect(() => { canSave = locked && !promptLoading && !promptError; });
  $effect(() => {
    // Refresh from the server after successful saves.
    void slotSaveVersion;
    if (!slotId) return;
    const request = new AbortController();
    historyError = false;
    api<SlotPromptVersion[]>(`/admin/slots/${encodeURIComponent(slotId)}/prompt-history`, { signal: request.signal })
      .then(versions => { if (!request.signal.aborted) promptHistory = versions; })
      .catch(() => { if (!request.signal.aborted) historyError = true; });
    return () => request.abort();
  });

  function cancelPrompt() { requestRevision++; controller?.abort(); controller = undefined; promptLoading = false; }
  function resetLower() {
    sourceError = '';
    draft.composition = draft.mode === 'multiV2V' ? defaultComposition() : undefined;
    cancelPrompt(); draft.referenceIds = []; draft.demoId = undefined; draft.prompt = '';
    draft.simulateGeneration = false; draft.simulationOutput = undefined; draft.testPhotoIds = undefined; draft.testPhotoId = undefined;
    // The fixed V2V source survives unlocking. Its compatibility is checked on save.
    manualPrompt = false; promptError = ''; promptSourceModel = undefined; referenceNotice = ''; setupError = '';
  }
  function unlock() { locked = false; testsOpen = false; resetLower(); }
  function changeMode(mode: Mode) {
    draft.mode = mode; resetLower(); draft.duration = undefined;
    draft.videoId = undefined; videoMedia = undefined;
    draft.model = models.find(item => item.mode === providerMode(mode))!.id;
    modelChosen = false;
    // Retain selected people/count for reconciliation when the new model is chosen.
  }
  function changeModel(id: string) {
    const previousModel = draft.model;
    const model = models.find(item => item.id === id)!;
    const next = slotSetupMatrix.models.find(item => item.id === id)!;
    const firstChoice = !everChoseModel;
    resetLower(); draft.model = id;
    if (firstChoice) {
      Object.assign(draft, defaultSlotSetup(id, model.mode, draft.orientation));
      draft.resolution = model.defaultResolution;
      draft.duration = model.mode === 'P2V' ? 10 : undefined;
    } else {
      if (!next.captureVariants.some(item => item.participants === draft.participants)) peopleChosen = false;
      if (!peopleChosen || !next.captureVariants.some(item => item.participants === draft.participants && item.photosPerParticipant === draft.photosPerParticipant)) photosChosen = false;
      if (!next.resolutionOptions.includes(draft.resolution ?? '')) draft.resolution = undefined;
      if (next.orientationMode === 'source-video') draft.aspectRatio = undefined;
      else {
        const ratios = next.aspectRatios[draft.orientation ?? 'landscape'];
        if (!ratios.includes(draft.aspectRatio ?? '')) draft.aspectRatio = ratios.length === 1 ? ratios[0] : undefined;
      }
      if (model.mode === 'V2V') {
        if (!model.editableVideoDuration || (draft.duration !== undefined && draft.duration > model.maxSeconds)) draft.duration = undefined;
      }
      else if (draft.duration === undefined) draft.duration = 10;
      else if (draft.duration < model.minSeconds || draft.duration > model.maxSeconds || (id !== 'minimax/h3-max/reference-to-video' && !Number.isInteger(draft.duration))) draft.duration = undefined;
    }
    draft.recastShotsConfirmed = id === recastId ? previousModel === id ? draft.recastShotsConfirmed : false : undefined;
    draft.promptExpansionMode = id === 'minimax/h3-max/reference-to-video' ? 'disabled' : undefined;
    modelChosen = true; everChoseModel = true;
  }
  function changePeople(value: string) {
    resetLower(); draft.participants = value === 'group' ? 'group' : Number(value) as 1 | 2;
    peopleChosen = true;
    if (!matrixModel.captureVariants.some(item => item.participants === draft.participants && item.photosPerParticipant === draft.photosPerParticipant)) photosChosen = false;
  }
  function changePhotos(value: string) { resetLower(); draft.photosPerParticipant = Number(value); photosChosen = true; }
  function changeOrientation(value: Orientation) {
    resetLower(); draft.orientation = value;
    draft.videoId = undefined; videoMedia = undefined; sourceError = '';
    draft.recastShotsConfirmed = draft.model === recastId ? false : undefined;
    draft.aspectRatio = matrixModel.orientationMode === 'aspect-ratio' ? matrixModel.aspectRatios[value][0] : undefined;
  }
  const sourceLimits = $derived(`MP4 · ${currentModel.minSeconds}–${currentModel.maxSeconds} с · до ${Math.min(MAX_VIDEO_UPLOAD_MB, currentModel.maxVideoMB ?? MAX_VIDEO_UPLOAD_MB)} МБ${draft.model === wanEditId ? ' · от 16 кадров/с' : ''}`);
  async function importSource(file?: File) {
    sourceFromFolder = !file;
    if (file && file.size > MAX_VIDEO_UPLOAD_BYTES) {
      sourceError = videoUploadLimitMessage;
      return;
    }
    sourceLoading = true; sourceError = ''; onBusy(true);
    try {
      const setup = { orientation: draft.orientation!, model: draft.model };
      let path = `/admin/slots/${draftId}/template-video`;
      let body: FormData | string;
      if (file) {
        body = new FormData();
        body.append('file', file);
        path += '?' + new URLSearchParams(setup);
      } else {
        body = JSON.stringify(setup);
      }
      const media = await api<Media>(path, { method: 'POST', body });
      draft.videoId = media.id; videoMedia = media;
      draft.recastShotsConfirmed = draft.model === recastId ? false : undefined;
    } catch (value) { sourceError = value instanceof Error ? value.message : 'Не удалось подключить исходник'; }
    finally { sourceLoading = false; onBusy(false); }
  }
  function uploadSource(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void importSource(file);
  }
  function syncTestSet() {
    const ids = plan.map(pose => photoCache[positionKey(pose)]);
    draft.testPhotoIds = ids.length && ids.every(Boolean) ? ids : undefined;
    draft.testPhotoId = undefined;
  }
  function assignPhoto(pose: Pose, id?: string) {
    const cache = { ...photoCache };
    if (id) cache[positionKey(pose)] = id; else delete cache[positionKey(pose)];
    photoCache = cache; syncTestSet();
  }
  function lock() {
    setupError = '';
    if (!modelChosen || !peopleChosen || !photosChosen) { setupError = 'Выберите модель, участников и количество кадров.'; return; }
    try {
      if (matrixModel.referenceStrategy === 'flat') {
        const budget = allocatePhotoBudget(capabilities.ordinaryImageLimit!, draft.participants!, draft.photosPerParticipant!);
        if (budget.error) throw new Error(budget.error);
      }
      getSlotSetup({ model: draft.model, mode: draft.mode, participants: draft.participants!, photosPerParticipant: draft.photosPerParticipant! });
      if (matrixModel.resolutionOptions.length && !matrixModel.resolutionOptions.includes(draft.resolution ?? '')) throw new Error('Выберите допустимое разрешение модели.');
      if (matrixModel.orientationMode === 'aspect-ratio' && !ratioOptions.includes(draft.aspectRatio ?? '')) throw new Error('Выберите соотношение сторон.');
      if (draft.mode === 'P2V' && (draft.duration === undefined || draft.duration < currentModel.minSeconds || draft.duration > currentModel.maxSeconds || (draft.model !== 'minimax/h3-max/reference-to-video' && !Number.isInteger(draft.duration)))) throw new Error(`Длительность: ${currentModel.minSeconds}–${currentModel.maxSeconds} с`);
      locked = true; syncTestSet(); void loadPrompt();
    } catch (value) { setupError = (value as Error).message; }
  }
  async function loadPrompt(compareSaved = false) {
    cancelPrompt();
    const revision = requestRevision;
    const request = controller = new AbortController();
    if (!compareSaved) { manualPrompt = false; promptLoading = true; promptError = ''; promptSourceModel = undefined; referenceNotice = ''; }
    try {
      const { url } = selectSlotPrompt({ model: draft.model, mode: draft.mode, participants: draft.participants!, photosPerParticipant: draft.photosPerParticipant!, additionalReferenceCount: draft.referenceIds.length });
      const response = await fetch(url, { signal: request.signal, cache: 'no-cache' });
      if (!response.ok) throw new Error('Не удалось загрузить готовый промпт. Повторите загрузку или введите свой текст.');
      const text = await response.text();
      if (revision !== requestRevision || request.signal.aborted) return;
      if (compareSaved) manualPrompt = (draft.prompt ?? '').trim() !== text.trim();
      else { draft.prompt = text; manualPrompt = false; }
    } catch (value) {
      if (revision !== requestRevision || request.signal.aborted) return;
      if (!compareSaved) promptError = value instanceof Error ? value.message : 'Не удалось загрузить промпт.';
    } finally { if (revision === requestRevision) promptLoading = false; }
  }
  function editPrompt(text: string, sourceModel?: string) {
    cancelPrompt();
    draft.prompt = text;
    manualPrompt = true;
    promptError = '';
    promptSourceModel = sourceModel;
  }
  function promptPreview(text: string) {
    const line = text.trim().replace(/\s+/g, ' ');
    return line.length > 56 ? line.slice(0, 56) + '…' : line;
  }
  function choosePromptVersion(select: HTMLSelectElement) {
    const version = promptHistory[select.selectedIndex - 1];
    if (!version) return;
    editPrompt(version.prompt, version.model);
    select.selectedIndex = 0;
  }
  function changeReferences(ids: string[]) {
    draft.referenceIds = ids;
    if (manualPrompt) { cancelPrompt(); referenceNotice = 'Референсы изменены. Проверьте ссылки на изображения в вашем промпте; текст сохранён.'; }
    else void loadPrompt();
  }
  onMount(() => { if (slotId && locked) void loadPrompt(true); });
  onDestroy(cancelPrompt);
</script>

<section class="form-section" aria-label="Настройки генерации">
  <div class="section-heading"><span>02</span><h3>Настройки генерации</h3></div>
  <fieldset disabled={locked} aria-label="Выбор модели и съёмки">
    <label for="mode">Режим</label><select id="mode" value={draft.mode} onchange={event => changeMode(event.currentTarget.value as Mode)}><option value="V2V">Video2Video — на основе видео</option><option value="multiV2V">multiV2V — монтаж из фрагментов</option><option value="P2V">Photo2Video — на основе фото</option></select>
    <label for="model">Модель</label><select id="model" value={modelChosen ? draft.model : ''} onchange={event => changeModel(event.currentTarget.value)}><option value="" disabled>Выберите модель</option>{#each models.filter(item => item.mode === providerMode(draft.mode)) as model}<option value={model.id}>{model.name}</option>{/each}</select>
    {#if retiredKlingEditIds.includes(draft.model)}<p class="hint">{modelName(draft.model)} снята с выбора. Выберите другую модель для этого сюжета.</p>{/if}
    {#if modelChosen}
      <div class="capacity-note" aria-label="Возможности модели">
        <h4>Возможности API</h4>
        {#if capabilities.peopleLimit}<p>До {capabilities.peopleLimit} человек, по {capabilities.photosPerPerson} фото. Здесь доступны 1 или 2 человека.</p>
        {:else}
          {#if capabilities.ordinaryImageLimit}<p>Обычные изображения: до {capabilities.ordinaryImageLimit}.</p>{/if}
          {#if maxElements}<p>Elements: {maxElements > 3 ? `доступно 3 (max ${maxElements})` : `до ${maxElements}`}. В этой съёмке — до двух индивидуальных персонажей.</p>{:else}<p>Elements не используются. Лимит файлов не определяет число людей в группе.</p>{/if}
          {#if capabilities.combinedReferenceLimit}<p>Elements и обычные изображения вместе: не более {capabilities.combinedReferenceLimit}.</p>{/if}
          {#if capabilities.photosPerElement}<p>На один Element: {capabilities.photosPerElement.min}–{capabilities.photosPerElement.max} разных фото одного человека.</p>{/if}
          {#if capabilities.assetLimit}<p>Общий бюджет: Elements + обычные изображения{isVideoMode(draft.mode) ? ' + 1 исходный ролик' : ''} ≤ {capabilities.assetLimit}. Ракурсы внутри Element отдельно не вычитаются.</p>{/if}
        {/if}
      </div>
      <label for="participants">Участники</label><select id="participants" value={peopleChosen ? String(draft.participants) : ''} onchange={event => changePeople(event.currentTarget.value)}><option value="" disabled>Выберите участников</option>{#each [1, 2, 'group'] as people}<option value={String(people)} disabled={!matrixModel.captureVariants.some(item => item.participants === people)}>{people === 'group' ? '3+ — группа' : `${people} ${people === 1 ? 'человек' : 'человека'}`}{people === 'group' && matrixModel.referenceStrategy === 'recast' ? ' — недоступно для Recast' : ''}</option>{/each}</select>
    {/if}
    {#if modelChosen && peopleChosen}
      <label for="photos-per-person">{draft.participants === 'group' ? 'Групповых кадров' : 'Кадров на человека'}</label><select id="photos-per-person" value={photosChosen ? String(draft.photosPerParticipant) : ''} onchange={event => changePhotos(event.currentTarget.value)}><option value="" disabled>Выберите количество</option>{#each [1, 2, 3, 4] as count}<option value={String(count)} disabled={!photoOptions.includes(count)}>{count}{!photoOptions.includes(count) ? ' — недоступно для этого набора' : ''}</option>{/each}</select>
    {/if}
    {#if modelChosen && peopleChosen && photosChosen && variant}
      <div class="capacity-note selected-budget" aria-label="Распределение фотографий">
        <h4>{currentModel.name} · {draft.mode}</h4>
        {#if draft.participants === 'group'}<p>Группа: {draft.photosPerParticipant} фото.</p>{:else}<p>Первый человек: {draft.photosPerParticipant} фото.{#if draft.participants === 2}{' '}Второй человек: {draft.photosPerParticipant} фото.{/if}</p>{/if}
        <p>Фото камеры: {variant.cameraPhotos}. Elements: {variant.elementsCount}. Дополнительные фото: {variant.additionalReferenceLimit}{variant.additionalReferenceLimit === 0 ? ' (нет места)' : ''}.</p>
      </div>
      <div class="parameter-grid">
        <div><label for="orientation">Ориентация</label><select id="orientation" value={draft.orientation} onchange={event => changeOrientation(event.currentTarget.value as Orientation)}><option value="landscape">Горизонтальная</option><option value="portrait">Вертикальная</option></select></div>
        {#if matrixModel.orientationMode === 'aspect-ratio'}<div><label for="aspect-ratio">Соотношение сторон</label><select id="aspect-ratio" value={draft.aspectRatio ?? ''} onchange={event => { resetLower(); draft.aspectRatio = event.currentTarget.value; }}><option value="" disabled>Выберите соотношение</option>{#each ratioOptions as ratio}<option value={ratio}>{ratio}</option>{/each}</select></div>{/if}
        {#if matrixModel.resolutionOptions.length}<div><label for="resolution">Разрешение</label><select id="resolution" value={draft.resolution ?? ''} onchange={event => { resetLower(); draft.resolution = event.currentTarget.value; }}><option value="" disabled>Выберите разрешение</option>{#if draft.resolution && !matrixModel.resolutionOptions.includes(draft.resolution)}<option value={draft.resolution} disabled>{draft.resolution} — прежнее, выберите доступное</option>{/if}{#each matrixModel.resolutionOptions as resolution}<option value={resolution}>{resolution}</option>{/each}{#if matrixModel.resolutionOptions.length === 1 && matrixModel.resolutionOptions[0] === '720p'}<option value="1080p" disabled>1080p — недоступно для Flash</option>{/if}</select></div>{:else}<p class="hint resolution-note">Разрешение задаёт модель.</p>{/if}
        {#if draft.mode === 'P2V'}<div><label for="duration">Длительность, с</label><input id="duration" type="number" value={draft.duration} min={currentModel.minSeconds} max={currentModel.maxSeconds} step={draft.model === 'minimax/h3-max/reference-to-video' ? '0.01' : '1'} onchange={event => { resetLower(); draft.duration = event.currentTarget.valueAsNumber; }} /><p class="hint">От {currentModel.minSeconds} до {currentModel.maxSeconds} секунд</p></div>{/if}
      </div>
      {#if matrixModel.orientationMode === 'source-video'}<p class="hint">Направление и соотношение сторон определяются исходным роликом. Для другой ориентации нужен соответствующий исходник.</p>{/if}
    {/if}
  </fieldset>
  <div class="setup-actions">
    <div class="generation-lock" class:locked>
      <span class="edit-label">Изменить параметры генерации</span>
      <button type="button" class="lock-switch" role="switch" aria-label="Фиксация параметров генерации" aria-checked={locked}
        disabled={disabled || (!locked && (!modelChosen || !peopleChosen || !photosChosen))}
        onclick={() => locked ? unlock() : lock()}><span class="lock-thumb"></span></button>
      <span class="fix-label">Зафиксировать параметры генерации</span>
    </div>
    {#if locked}<p class="hint">Параметры зафиксированы. Материалы и промпт относятся к этому набору.</p>{/if}
  </div>
  {#if setupError}<p class="error">{setupError}</p>{/if}
  {#if locked}
    <div class="materials">
      {#if draft.mode === 'multiV2V' && draft.composition}
        <div><h4>Фрагменты для монтажа</h4>
          <p class="hint">Загрузите MP4 с одинаковыми пропорциями{draft.aspectRatio ? ` (${draft.aspectRatio})` : ''}, в {draft.orientation === 'portrait' ? 'вертикальной' : 'горизонтальной'} ориентации. Разрешение и частота кадров могут различаться.</p>
        </div>
        <MediaField label="Вступление" kind="video" mp4Only optional id={draft.composition.introId} hint="Воспроизводится перед обработанным фрагментом." onUploaded={media => draft.composition!.introId = media.id} onRemove={() => draft.composition!.introId = undefined} {onError} {onBusy} />
      {/if}
      {#if isVideoMode(draft.mode)}
        <section aria-label={draft.mode === 'multiV2V' ? 'Основной фрагмент' : 'Референсное видео'} class="reference-video">
          <h4>{draft.mode === 'multiV2V' ? 'Основной фрагмент для AI' : 'Референсное видео'}</h4>
          <p class="hint" id="source-limits">{sourceLimits} · {draft.orientation === 'portrait' ? 'вертикальное' : 'горизонтальное'}</p>
          {#if draft.mode === 'multiV2V'}<p class="hint">AI редактирует этот фрагмент по промпту и фотографиям. При монтаже его исходный звук смешивается со звуком результата AI.</p>{/if}
          <FileButton label={draft.mode === 'multiV2V' ? draft.videoId ? 'Заменить основной фрагмент' : 'Добавить основной фрагмент' : draft.videoId ? 'Заменить референсное видео' : 'Добавить референсное видео'} accept="video/mp4,.mp4" disabled={sourceLoading} describedBy="source-limits" onchange={uploadSource} />
          {#if sourceLoading && !sourceFromFolder}<ServerUploadStatus />{/if}
          {#if draft.videoId}<video src={mediaUrl(draft.videoId)} aria-label="Исходный ролик сюжета" controls playsinline preload="metadata"><track kind="captions" /></video>{/if}
          {#if draft.model === wanEditId && videoMedia?.duration}<p class="hint">{draft.mode === 'multiV2V' ? 'Длительность основного фрагмента' : 'Длительность результата'}: {Math.max(2, Math.round(videoMedia.duration))} с</p>{/if}
          {#if currentModel.editableVideoDuration}
            <label for="output-duration">{draft.mode === 'multiV2V' ? 'Длительность основного фрагмента' : 'Длительность результата'}</label>
            <select id="output-duration" value={draft.duration ?? ''} onchange={event => {
              const seconds = event.currentTarget.value;
              draft.duration = seconds ? Number(seconds) : undefined;
            }}>
              <option value="">Как в исходнике</option>
              {#each Array.from({ length: currentModel.maxSeconds - currentModel.minSeconds + 1 }, (_, i) => currentModel.minSeconds + i) as seconds}
                <option value={seconds}>{seconds} с</option>
              {/each}
            </select>
          {/if}
          {#if sourceError && !sourceFromFolder}<p class="error">{sourceError}</p>{/if}
          {#if sourceProblem}<p class="error">{sourceProblem}</p>{/if}
          {#if draft.model === recastId && draft.videoId}<label class="checkbox-label shot-confirmation"><input type="checkbox" bind:checked={draft.recastShotsConfirmed} />Подтверждаю: каждый непрерывный кадр длится не более 15 секунд</label>{/if}
        </section>
      {/if}
      {#if draft.mode === 'multiV2V' && draft.composition}
        <CompositionFields bind:composition={draft.composition} {onBusy} {onError} />
      {/if}
      {#if variant && variant.additionalReferenceLimit > 0}
        <section aria-label="Референсные фото">
          <h4>Референсные фото</h4>
          <p class="hint">До {variant.additionalReferenceLimit}. Фото с камеры сюда загружать не нужно.</p>
          <p class="hint">JPEG, PNG или WebP. Рекомендуем 1024 px по длинной стороне. Сохраните исходные пропорции, лицо и важные детали.</p>
          <div class="references">
            {#each Array.from({ length: Math.min(draft.referenceIds.length + 1, variant.additionalReferenceLimit) }, (_, index) => index) as index}
              <MediaField label={`Референс ${index + 1}`} kind="image" id={draft.referenceIds[index]} buttonLabel={`${draft.referenceIds[index] ? 'Заменить' : 'Добавить'} референс ${index + 1}`} onUploaded={media => { const refs = [...draft.referenceIds]; refs[index] = media.id; changeReferences(refs); }} onRemove={() => changeReferences(draft.referenceIds.filter((_, position) => position !== index))} {onError} {onBusy} />
            {/each}
          </div>
        </section>
      {:else}<p class="hint">Дополнительные фото для этого набора не передаются.</p>{/if}
      {#if isVideoMode(draft.mode)}
        <section class="template-video" aria-label="Исходное видео слота">
          <h4>Исходное видео</h4>
          <p class="hint">ID сюжета: <code data-testid="draft-slot-id">{draftId}</code></p>
          <p class="hint">Файл: <code>{draftId}__{draft.orientation}.mp4</code></p>
          <p class="hint">Подготовьте его в папке шаблонных роликов. {sourceLimits}.</p>
          <button type="button" class="small" disabled={sourceLoading} onclick={() => importSource()}>{sourceLoading && sourceFromFolder ? 'Проверяем исходник…' : draft.videoId ? 'Обновить исходник из файла' : 'Подключить исходник из файла'}</button>
          {#if sourceError && sourceFromFolder}<p class="error">{sourceError}</p>{/if}
          {#if !draft.videoId}<p class="hint">Сюжет можно сохранить как черновик. Для запуска нужен исходный ролик.</p>{/if}
        </section>
      {:else}<MediaField label="Демовидео" kind="video" id={draft.demoId} optional hint="Показывается гостям как пример. В генерацию не передаётся." onUploaded={media => draft.demoId = media.id} onRemove={() => draft.demoId = undefined} {onError} {onBusy} />{/if}
    </div>
    <label for="prompt">Промпт{#if draft.model === recastId}<span class="optional">необязательно</span>{/if}</label>
    {#if draft.model === recastId}<p class="hint recast-warning">РЕКОМЕНДУЕТСЯ ОСТАВИТЬ ПРОМПТ ПУСТЫМ!</p>{/if}
    <textarea id="prompt" rows="7" value={draft.prompt ?? ''} oninput={event => editPrompt(event.currentTarget.value)} required={draft.model !== recastId} aria-invalid={!!invalidPrompt} aria-describedby={invalidPrompt ? 'prompt-hint prompt-error' : 'prompt-hint'}></textarea>
    <p class="hint" id="prompt-hint">{manualPrompt ? 'Ваш текст сохраняется при изменении референсов.' : 'Готовый текст для выбранного набора. Его можно редактировать.'}</p>
    {#if promptLoading}<p class="hint" role="status">Загружаем готовый промпт…</p>{/if}
    {#if invalidPrompt}<p class="error" id="prompt-error">{invalidPrompt}</p>{/if}
    {#if promptError}<p class="error">{promptError}</p>{/if}
    {#if referenceNotice}<p class="hint reference-notice" role="status">{referenceNotice}</p>{/if}
    <button type="button" class="quiet small" onclick={() => loadPrompt()} disabled={promptLoading}>Восстановить готовый промпт</button>
    {#if promptHistory.length}
      <label for="prompt-history">История промптов</label>
      <select id="prompt-history" onchange={event => choosePromptVersion(event.currentTarget)}>
        <option value="">Выберите промпт</option>
        {#each promptHistory as version, index}
          <option value={index}>{modelName(version.model)} · {promptPreview(version.prompt)}</option>
        {/each}
      </select>
      {#if promptSourceModel && promptSourceModel !== draft.model}
        <p class="hint" role="status">Промпт для {modelName(promptSourceModel)}. Проверьте формулировки и ссылки на изображения для текущей модели.</p>
      {/if}
    {/if}
    {#if historyError}
      <p class="error">{historyMessage}</p>
    {/if}
    <label for="slot-comment">Комментарий к слоту <span class="optional">необязательно</span></label>
    <textarea id="slot-comment" rows="2" value={draft.comment ?? ''} oninput={event => draft.comment = event.currentTarget.value || undefined}></textarea>
  {/if}
</section>
<section class="form-section" aria-label="Тестирование сюжета">
  {#if locked}
    <div class="section-heading"><span>03</span><h3>Тесты</h3><button type="button" class="quiet small" aria-expanded={testsExpanded} disabled={draft.simulateGeneration} title={draft.simulateGeneration ? 'Выберите реальную генерацию, чтобы свернуть тесты' : undefined} onclick={() => testsOpen = !testsOpen}>{testsExpanded ? 'Свернуть тесты' : 'Открыть тесты'}</button></div>
    <div hidden={!testsExpanded}>
      <label for="generation-mode">Режим генерации</label>
      <select id="generation-mode" value={!draft.simulateGeneration ? 'fal' : draft.simulationOutput === 'video' ? 'video' : 'inputs'} onchange={event => {
        draft.simulateGeneration = event.currentTarget.value !== 'fal';
        draft.simulationOutput = event.currentTarget.value === 'video' ? 'video' : undefined;
      }}>
        <option value="fal">fal.ai — реальная генерация</option>
        <option value="inputs">Только проверка входных данных</option>
        <option value="video">Тестовое видео — полный проход без fal</option>
      </select>
      {#if !draft.simulateGeneration}<p class="hint">Запрос отправляется в fal.ai. Генерация платная.</p>
      {:else if draft.simulationOutput === 'video'}<p class="hint">После проверки фотографий и запроса возвращается тестовый ролик. Экран результатов, QR, скачивание и отправка email работают как обычно. Письмо отправляется через настроенный SMTP.</p>
      {:else}<p class="hint">Проверяются фотографии, материалы и подготовка запроса. fal не вызывается; видео, QR и письмо не создаются.</p>{/if}
      <p class="hint">Сохранённый режим действует на новые фотосессии с камерой и на запуск теста. Уже начатые сессии не меняются.</p>
      <div class="test-photos">
        {#each plan as pose (positionKey(pose))}
          <MediaField label={pose.participant === 'group' ? `Группа — кадр ${pose.index + 1} (JPEG)` : `Человек ${pose.participant} — кадр ${pose.guideNumber} (JPEG)`} kind="image" jpegOnly id={photoCache[positionKey(pose)]} optional hint={pose.instruction} onUploaded={media => assignPhoto(pose, media.id)} onRemove={() => assignPhoto(pose)} {onError} {onBusy} />
        {/each}
      </div>
      <p class="hint">Каждому кадру нужен отдельный JPEG до 20 MiB. Кеш фото сохраняется при смене настроек. Для теста сохраните полный набор: {plan.filter(pose => photoCache[positionKey(pose)]).length} из {plan.length}.</p>
      {#if !completeTestSet}<p class="hint">Неполный набор остаётся в редакторе; сохранённый сюжет пока нельзя тестировать.</p>{/if}
    </div>
  {/if}
  {#key slotId}<SlotTest {slotId} hasPhotos={completeTestSet && !!draft.testPhotoIds?.length} dirty={dirty || !canSave} showControls={locked && testsExpanded} {disabled} {onError} />{/key}
</section>

<style>
  .materials { display:grid; gap:24px; }
  .template-video { padding-top:16px; border-top:1px solid var(--line); overflow-wrap:anywhere; color:var(--muted); }
  .template-video h4 { font-size:13px; }
  .template-video .hint { font-size:12px; margin-top:4px; }
  .template-video button { margin:8px 0 0; padding-inline:12px; }
  .reference-video .hint { margin:4px 0 12px; }
  .references { margin:12px 0 0; padding:0; border:0; }

  .reference-video video { display:block; width:100%; max-height:360px; margin:16px 0; background:var(--bg); }
  .capacity-note { margin-top:20px; padding:16px; border:1px solid var(--line); border-radius:6px; background:var(--bg); font-size:14px; overflow-wrap:anywhere; }
  .capacity-note p { margin-top:6px; }
  .setup-actions { margin-top:24px; }
  .generation-lock { display:grid; grid-template-columns:minmax(0,1fr) 64px minmax(0,1fr); align-items:center; gap:16px; }
  .generation-lock>span { font-size:15px; line-height:1.4; font-weight:600; color:var(--muted); opacity:.65; transition:color 160ms ease,opacity 160ms ease; }
  .edit-label { text-align:right; }
  .generation-lock:not(.locked) .edit-label,.generation-lock.locked .fix-label { color:var(--text); opacity:1; }
  .generation-lock .lock-switch { position:relative; width:64px; height:44px; min-height:44px; padding:0; border:1px solid var(--line); border-radius:24px; background:var(--input); }
  .generation-lock.locked .lock-switch { background:var(--accent); border-color:var(--accent); }
  .lock-thumb { position:absolute; top:7px; left:7px; width:28px; height:28px; border-radius:50%; background:var(--text); transition:transform 180ms ease,background 180ms ease; }
  .locked .lock-thumb { transform:translateX(20px); background:var(--accent-text); }
  .setup-actions .hint { margin-top:12px; text-align:center; }
  @media(max-width:600px) { .generation-lock { gap:10px; } .generation-lock>span { font-size:13px; } }
  @media(prefers-reduced-motion:reduce) { .generation-lock>span,.lock-thumb { transition:none; } }
  .test-photos { display:grid; gap:24px; margin-top:24px; }
  .reference-notice,.recast-warning { padding:12px; border-left:3px solid var(--accent); background:var(--soft); }
  [hidden] { display:none; }
  @media(min-width:640px) { .test-photos { grid-template-columns:repeat(2,minmax(0,1fr)); } }
</style>
