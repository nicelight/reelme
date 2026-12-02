<script lang="ts">
  import { onMount } from 'svelte';
  import SlotTest from './SlotTest.svelte';
  import type { ModelDefinition, PhotoSlot, SlotConfig } from '../../shared/slots';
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
      prompt: '', parameters: {aspect_ratio: 'auto'}, coverId: null, referenceId: null, testPhotoId: null};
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
        api<{slots: PhotoSlot[]}>('/api/admin/slots'), api<{models: ModelDefinition[]}>('/api/admin/models')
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
      const media = await api<{id: string; mime: string}>('/api/admin/slot-media', {method: 'POST', body});
      if (key === 'testPhotoId' && media.mime !== 'image/jpeg') throw new Error('Для теста выберите JPEG.');
      draft[key] = media.id;
    } catch (reason) { error = errorMessage(reason); }
    finally { busy = false; }
  }

  function changeModel(id: string) {
    const next = models.find(m => m.id === id);
    if (!next || !draft || next.id === draft.model) return;
    draft.model = next.id;
    draft.operation = next.operation;
    draft.parameters = makeDraft(next).parameters;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !draft) return;
    error = '';
    message = '';
    if (draft.visible && !draft.coverId) { error = 'Чтобы показать слот в каталоге, загрузите обложку.'; return; }
    if (!draft.description.trim() || !draft.prompt.trim()) { error = 'Заполните название сюжета и промпт.'; return; }
    busy = true;
    try {
      const slot = await api<PhotoSlot>(selected ? '/api/admin/slots/' + selected : '/api/admin/slots',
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
              {#each models as item (item.id)}<option value={item.id}>{item.id === 'meta/muse-image/edit' ? 'Muse Image' : item.id}</option>{/each}
            </select></label>
            <label>Пропорции<select bind:value={draft.parameters.aspect_ratio}>
              <option value="auto">Авто</option>
              {#each model?.aspectRatios.filter(ratio => ratio !== 'auto') ?? [] as ratio}<option value={ratio}>{ratio}</option>{/each}
            </select></label>
          </div>
          <label>Промпт<textarea required rows="4" bind:value={draft.prompt}></textarea></label>
          <h2>Материалы</h2>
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
                {#if id}<button type="button" class="quiet remove" onclick={() => { if (draft) draft[field.key] = null; }}>Убрать</button>{/if}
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
          <SlotTest slotId={selected} hasTestPhoto={!!draft.testPhotoId} {dirty} {busy} />
        {/key}
      {/if}
    {:else}
      <h1>Фотослоты</h1><p>Нет доступных фотомоделей.</p>
    {/if}
  </section>
</main>
