<script lang="ts">
  import { onMount } from 'svelte';
  import SlotTest from './SlotTest.svelte';
  import type { PhotoSlot, SlotConfig } from '../../shared/slots';
  import { promptTooLong, referenceRequired, TURBOTEXT_MODEL, TURBOTEXT_REFERENCE_FIELD, type ModelDefinition } from '../../shared/models';
  import { api, errorMessage, jsonRequest, mediaUrl } from './api';

  let { dirty = $bindable(false), busy = $bindable(false) }: {dirty?: boolean; busy?: boolean} = $props();
  let slots = $state<PhotoSlot[]>([]);
  let models = $state<ModelDefinition[]>([]);
  let selected = $state<string | null>(null);
  let draft = $state<SlotConfig | null>(null);
  let baseline = $state('');
  let error = $state('');
  let message = $state('');
  let loaded = $state(false);
  let model = $derived(models.find(m => m.id === draft?.model));
  const fields = [
    {key: 'coverId', label: 'Обложка', kind: 'image/jpeg,image/png,image/webp'},
    {key: 'referenceId', label: 'Референс', kind: 'image/jpeg,image/png,image/webp'},
    {key: 'testPhotoId', label: 'Тестовый JPEG', kind: 'image/jpeg'}
  ] as const;
  type MediaKey = typeof fields[number]['key'];

  $effect(() => { dirty = draft !== null && JSON.stringify(draft) !== baseline; });
  onMount(() => { void load(); });

  function makeDraft(definition: ModelDefinition): SlotConfig {
    return {description: '', visible: false, mode: 'PHOTO', model: definition.id, operation: definition.operation,
      prompt: '', parameters: definition.id === TURBOTEXT_MODEL ? {} : {aspect_ratio: 'auto'}, coverId: null, referenceId: null, testPhotoId: null};
  }

  function open(slot?: PhotoSlot) {
    selected = slot?.id ?? null;
    if (slot) {
      const {id, ...config} = slot;
      draft = {...config, parameters: {...config.parameters}};
    } else {
      draft = models[0] ? makeDraft(models[0]) : null;
    }
    baseline = JSON.stringify(draft);
    error = '';
    message = '';
  }

  function select(slot?: PhotoSlot) {
    if (slot && slot.id === selected) return;
    if (dirty && !window.confirm('Перейти к другому слоту без сохранения изменений?')) return;
    open(slot);
  }

  async function load() {
    busy = true;
    error = '';
    try {
      const [catalog, available] = await Promise.all([
        api<{slots: PhotoSlot[]}>('/photo/api/admin/slots'), api<{models: ModelDefinition[]}>('/photo/api/admin/models')
      ]);
      slots = catalog.slots;
      models = available.models;
      open(slots[0]);
      loaded = true;
    } catch (reason) { error = errorMessage(reason); }
    finally { busy = false; }
  }

  async function upload(key: MediaKey, input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file || !draft || busy) return;
    error = '';
    message = '';
    if (file.size > 20 * 1024 * 1024) { error = 'Файл должен быть не больше 20 МиБ.'; return; }
    const body = new FormData();
    body.append('file', file);
    busy = true;
    try {
      const media = await api<{id: string; mime: string}>('/photo/api/admin/slot-media', {method: 'POST', body});
      if (key === 'testPhotoId' && media.mime !== 'image/jpeg') throw new Error('Для теста выберите JPEG.');
      setMaterial(key, media.id);
    } catch (reason) { error = errorMessage(reason); }
    finally { busy = false; }
  }

  function setMaterial(key: MediaKey, id: string | null) {
    if (!draft) return;
    draft[key] = id;
    if (key === 'referenceId' && draft.model === TURBOTEXT_MODEL) {
      if (id) draft.parameters.form_field = TURBOTEXT_REFERENCE_FIELD;
      else delete draft.parameters.form_field;
    }
  }

  function changeModel(id: string) {
    const next = models.find(m => m.id === id);
    if (!next || !draft || next.id === draft.model) return;
    draft.model = next.id;
    if (!next.operations?.includes(draft.operation)) draft.operation = next.operation;
    if (next.id === TURBOTEXT_MODEL) {
      draft.parameters = draft.referenceId ? {form_field:TURBOTEXT_REFERENCE_FIELD} : {};
    } else {
      const ratio = draft.parameters.aspect_ratio ?? 'auto';
      setRatio(next.aspectRatios.includes(ratio) ? ratio : 'auto', next);
    }
  }

  function setRatio(ratio: string, definition: ModelDefinition | undefined) {
    if (!draft) return;
    const sizes = definition?.imageSizes;
    const previous = draft.parameters.image_size;
    draft.parameters = sizes && ratio !== 'auto'
      ? {aspect_ratio:ratio, image_size:previous && sizes.includes(previous) ? previous : sizes[0]}
      : {aspect_ratio:ratio};
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !draft) return;
    error = '';
    message = '';
    if (draft.visible && !draft.coverId) { error = 'Чтобы показать слот в каталоге, загрузите обложку.'; return; }
    if (!draft.description.trim() || !draft.prompt.trim()) { error = 'Заполните название сюжета и промпт.'; return; }
    if (referenceRequired(draft.model, draft.operation) && !draft.referenceId) {
      error = 'Для этой операции загрузите референс.';
      return;
    }
    if (model && promptTooLong(model, draft.prompt)) {
      error = 'Для ' + model.label + ' промпт ограничен ' + model.maxPromptChars + ' символами.';
      return;
    }
    busy = true;
    try {
      const slot = await api<PhotoSlot>(selected ? '/photo/api/admin/slots/' + selected : '/photo/api/admin/slots',
        jsonRequest(selected ? 'PUT' : 'POST', draft));
      slots = selected ? slots.map(item => item.id === selected ? slot : item) : [...slots, slot];
      open(slot);
      message = 'Слот сохранён';
    } catch (reason) { error = errorMessage(reason); }
    finally { busy = false; }
  }
</script>

<main class="workspace">
  <aside class="collection" aria-label="Коллекция фотослотов">
    <h2>Фотослоты</h2>
    <button class="new" disabled={busy || !models.length} onclick={() => select()}>Новый слот</button>
    <div class="collection-list">
      {#each slots as slot (slot.id)}
        <button class="slot" aria-pressed={selected === slot.id} disabled={busy} onclick={() => select(slot)}>
          {#if slot.coverId}<img src={mediaUrl(slot.coverId)} alt="">{/if}
          <span><strong>{slot.description}</strong><small>{slot.visible ? 'В каталоге' : 'Скрыт'}</small></span>
        </button>
      {/each}
    </div>
  </aside>
  <section class="editor" aria-label="Редактор фотослота">
    {#if !loaded}
      {#if error}<p role="alert" class="error">{error}</p><button onclick={load} disabled={busy}>Повторить загрузку</button>
      {:else}<p role="status">Загрузка фотослотов…</p>{/if}
    {:else if draft}
      <form onsubmit={save}>
        <fieldset disabled={busy}>
          <h1>{selected ? 'Редактирование слота' : 'Новый фотослот'}</h1>
          <label>Название сюжета<input required bind:value={draft.description}></label>
          <div class="two-col">
            <label>Модель<select value={draft.model} onchange={e => changeModel(e.currentTarget.value)}>
              {#each models as item (item.id)}<option value={item.id}>{item.label}</option>{/each}
            </select></label>
            {#if model?.operations}
              <label>Операция<select bind:value={draft.operation}>
                {#each model.operations as operation}<option value={operation}>{operation === 'style_transfer' ? 'Перенос стиля' : operation === 'identity_transfer' ? 'Перенос внешности' : 'Редактирование изображения'}</option>{/each}
              </select></label>
            {/if}
            {#if model?.aspectRatios.length}
            <label>Пропорции<select value={draft.parameters.aspect_ratio} onchange={e => setRatio(e.currentTarget.value,model)}>
              <option value="auto">Авто</option>
              {#each model?.aspectRatios.filter(ratio => ratio !== 'auto') ?? [] as ratio}<option value={ratio}>{ratio}</option>{/each}
            </select></label>
            {/if}
            {#if model?.imageSizes && draft.parameters.aspect_ratio !== 'auto'}
              <label>Разрешение<select bind:value={draft.parameters.image_size}>
                {#each model.imageSizes as value}<option {value}>{value}</option>{/each}
              </select></label>
            {/if}
          </div>
          <label>Промпт<textarea required rows="4" bind:value={draft.prompt}></textarea></label>
          {#if model?.id === TURBOTEXT_MODEL}
            <details>
              <summary>Параметры TurboText</summary>
              <div class="two-col turbo-fields">
                <label>Степень изменения (strength)<input type="number" min="0" max="80" step="1" placeholder="40" bind:value={draft.parameters.strength}></label>
                <label>Влияние промпта (scale)<input type="number" min="0.1" max="20" step="any" placeholder="7.5" bind:value={draft.parameters.scale}></label>
                <label>Seed<input type="number" min="1" max="10000000000" step="1" bind:value={draft.parameters.seed}></label>
                <label>ID пользователя<input type="number" step="1" placeholder="1" bind:value={draft.parameters.user_id}></label>
                <label>Язык промпта<input placeholder="ru" value={draft.parameters.original_language ?? ''} oninput={e => {
                  if (draft) draft.parameters.original_language = e.currentTarget.value || undefined;
                }}></label>
              </div>
              <label>Негативный промпт<textarea rows="2" placeholder="До 80 слов" value={draft.parameters.negative_prompt ?? ''} oninput={e => {
                if (draft) draft.parameters.negative_prompt = e.currentTarget.value || undefined;
              }}></textarea></label>
            </details>
          {/if}
          <h2>Материалы</h2>
          {#if referenceRequired(draft.model, draft.operation) && !draft.referenceId}<p class="status">Для выбранной операции нужен референс.</p>{/if}
          {#if model?.minInputSide}<p class="status">Для {model.label} обе стороны снимка и референса должны быть не меньше {model.minInputSide} px.</p>{/if}
          <div class="materials">
            {#each fields as field (field.key)}
              {@const id = draft[field.key]}
              <div class="material">
                <label for={field.key}>{field.label}</label>
                {#if id}
                  <a class="preview" href={mediaUrl(id)} target="_blank" rel="noopener noreferrer" aria-label={'Открыть: ' + field.label}>
                    <img src={mediaUrl(id)} alt={field.label}>
                  </a>
                {/if}
                <input type="file" id={field.key} accept={field.kind} onchange={e => upload(field.key, e.currentTarget)}>
                {#if id}<button type="button" class="quiet remove" onclick={() => setMaterial(field.key,null)}>Убрать</button>{/if}
              </div>
            {/each}
          </div>
          <label class="check"><input type="checkbox" bind:checked={draft.visible}>Показывать в каталоге</label>
        </fieldset>
        <footer class="savebar">
          {#if error}<span class="error" role="alert">{error}</span>
          {:else}<span class="status" role="status">{dirty ? 'Есть изменения' : message}</span>{/if}
          <button type="submit" class="primary" disabled={busy || (!dirty && !!selected)}>Сохранить</button>
        </footer>
      </form>
      {#if selected}
        {#key selected}
          <SlotTest slotId={selected} {draft} {dirty} {busy} />
        {/key}
      {/if}
    {:else}
      <h1>Фотослоты</h1><p>Нет доступных фотомоделей.</p>
    {/if}
  </section>
</main>

<style>
  details summary { cursor:pointer; font-weight:600; }
  .turbo-fields { margin:.8rem 0; }
</style>
