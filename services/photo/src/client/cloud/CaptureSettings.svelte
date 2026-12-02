<script lang="ts">
  import { onMount } from 'svelte';
  import type { PhotoCaptureSettings } from '../../shared/capture-settings';
  import { api, ApiError, errorMessage, jsonRequest } from './api';

  let {dirty = $bindable(false), busy = $bindable(false)}: {dirty?:boolean;busy?:boolean} = $props();
  const endpoint = '/photo/api/admin/capture-settings';
  let saved = $state<PhotoCaptureSettings>();
  let draft = $state<PhotoCaptureSettings>();
  let error = $state('');
  let needsLogin = $state(false);
  let notice = $state('');
  $effect(() => { dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(saved); });

  function showError(cause:unknown) {
    needsLogin = cause instanceof ApiError && (cause.status === 401 || cause.status === 403);
    if (!needsLogin) { error = errorMessage(cause); return; }
    const action = draft ? 'повторите сохранение' : 'повторите загрузку';
    error = `Войдите как администратор в новой вкладке, затем вернитесь сюда и ${action}.`;
  }

  async function load(signal?: AbortSignal) {
    busy = true;
    error = ''; needsLogin = false;
    try {
      const value = await api<PhotoCaptureSettings>(endpoint,{signal});
      if (!signal?.aborted) { saved = value; draft = {...value}; }
    } catch (cause) {
      if (!signal?.aborted) showError(cause);
    } finally { if (!signal?.aborted) busy = false; }
  }
  onMount(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  });

  async function save(event:SubmitEvent) {
    event.preventDefault();
    if (!draft || !dirty || busy) return;
    busy = true;
    error = ''; notice = ''; needsLogin = false;
    try {
      const value = await api<PhotoCaptureSettings>(endpoint,jsonRequest('PUT',draft));
      saved = value; draft = {...value};
      notice = 'Параметры сохранены для новых фотосессий.';
    } catch (cause) { showError(cause); }
    finally { busy = false; }
  }
</script>

{#snippet failure()}
  <div role="alert" class="error">{error}
    {#if needsLogin}<a href="/photo/admin" target="_blank" rel="noopener">Войти в Photo</a>{/if}
  </div>
{/snippet}
<main class="settings-page">
  <h1>Настройки съёмки</h1>
  {#if draft}
    <form class="editor" onsubmit={save} oninput={() => { notice = ''; }}>
      <fieldset disabled={busy}>
        <label>Режим запуска
          <select name="startMode" bind:value={draft.startMode}>
            <option value="manual">Ручной</option>
            <option value="automatic">Автоматический</option>
          </select>
        </label>
        <div class="timings">
          <label>Отсчёт перед кадром, сек.
            <input name="countdownSeconds" type="number" min="1" max="60" step="1" required bind:value={draft.countdownSeconds}>
          </label>
          <label>Показ номера посетителя, сек.
            <input name="receiptSeconds" type="number" min="1" max="60" step="1" required bind:value={draft.receiptSeconds}>
          </label>
        </div>
        <label>Размер фото перед отправкой
          <select name="photoMaxEdge" bind:value={draft.photoMaxEdge}>
            <option value={0}>Исходный размер</option>
            <option value={1024}>До 1024 пикселей по длинной стороне</option>
            <option value={2048}>До 2048 пикселей по длинной стороне</option>
          </select>
        </label>
        <label class="check"><input name="rotateWebUsb180" type="checkbox" bind:checked={draft.rotateWebUsb180}>Поворачивать изображение WebUSB-камеры на 180°</label>
      </fieldset>
      <footer class="savebar">
        <div aria-live="polite">
          {#if error}{@render failure()}
          {:else}<p class="status">{dirty ? 'Есть изменения' : notice}</p>{/if}
        </div>
        <button class="primary" disabled={!dirty || busy}>Сохранить параметры съёмки</button>
      </footer>
    </form>
  {:else if error}
    {@render failure()}<button class="retry" onclick={() => load()}>Повторить загрузку</button>
  {:else}
    <p role="status">Загружаем настройки…</p>
  {/if}
</main>

<style>
  .settings-page {max-width:760px;margin:auto;padding:clamp(1rem,4vw,3rem);display:grid;gap:1.4rem}
  .timings {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:1rem}
  .check {align-items:flex-start;line-height:1.5}
  .check input {flex:none;margin:.16rem 0 0}
  .savebar {flex-wrap:wrap}
  .retry {justify-self:start}
  .error a {color:var(--ink);text-underline-offset:.2em}
  @media(max-width:480px){.savebar .primary {width:100%}}
</style>
