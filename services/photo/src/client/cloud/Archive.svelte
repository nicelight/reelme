<script lang="ts">
  // The event's complete server-issued key survives navigation and reloads.
  // Staff media use archive URLs; a guest's personal receipt is never opened here.
  import { onMount } from 'svelte';
  import { api, ApiError, errorMessage } from './api';
  import GalleryShare from './GalleryShare.svelte';

  let { role, onunauthorized }: { role: 'admin' | 'operator'; onunauthorized: () => void } = $props();
  type Summary = { key: string; date: string; eventNo: number; name: string; location: string;
    participantRange: string | null; active: boolean; photoBytes: number; sessionCount: number };
  type Session = { id: string; number: number; description: string; test: boolean; state: string;
    thumbnailUrl: string | null; result: { url: string; mime: string } | null; resultBytes: number };
  type EventDetail = Summary & { sessions: Session[] };
  const key = new URLSearchParams(location.search).get('event');
  const eventsUrl = '/photo/api/events';
  const path = (id: string) => eventsUrl + '/' + encodeURIComponent(id);
  const href = (id: string) => '/photo/operator?' + new URLSearchParams({event:id});
  const dateFormat = new Intl.DateTimeFormat('ru-RU', {day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});
  const size = (bytes: number) => bytes.toLocaleString('ru-RU') + ' Б';
  const detailLine = (item: Summary) => [
    dateFormat.format(new Date(item.date + 'T12:00:00Z')), 'событие № ' + item.eventNo, item.location,
  ].filter(Boolean).join(' · ');

  let events = $state<Summary[]>([]);
  let current = $state<Summary | null>(null);
  let detail = $state<EventDetail>();
  let loading = $state(true);
  let error = $state('');
  let action = $state<'finish' | 'delete'>();
  let saving = $state(false);

  function fail(cause: unknown) {
    if (cause instanceof ApiError && cause.status === 401) onunauthorized();
    else error = errorMessage(cause);
  }
  async function load() {
    loading = true;
    error = '';
    try {
      if (key) detail = await api<EventDetail>(path(key));
      else {
        const [archive, active] = await Promise.all([
          api<{events: Summary[]}>(eventsUrl), api<{event: Summary | null}>(eventsUrl + '/current'),
        ]);
        current = active.event;
        events = archive.events.filter(item => item.key !== current?.key);
      }
    } catch (cause) { fail(cause); }
    finally { loading = false; }
  }
  async function confirmAction() {
    if (!detail || !action || saving) return;
    saving = true;
    error = '';
    try {
      const deleting = action === 'delete';
      await api(path(detail.key) + (deleting ? '' : '/finish'), {method:deleting ? 'DELETE' : 'POST'});
      action = undefined;
      if (deleting) location.replace('/photo/operator');
      else await load();
    } catch (cause) { fail(cause); }
    finally { saving = false; }
  }
  onMount(() => { void load(); });
</script>

<svelte:head><title>Фотоархив · ReelMe Photo</title></svelte:head>
{#snippet eventLink(item: Summary)}
  <a href={href(item.key)} class="event">
    <strong>{item.name}</strong>
    <span>{detailLine(item)}</span>
    <span>Сессий {item.sessionCount} · {size(item.photoBytes)}</span>
  </a>
{/snippet}
<main class="archive">
  {#if key}<a href="/photo/operator">Все мероприятия</a>{/if}
  <h1>{detail?.name ?? 'Фотомероприятия'}</h1>
  {#if error && !action}
    <p role="alert" class="error">{error}</p><button onclick={load}>Повторить</button>
  {:else if loading}<p role="status">Загружаем архив…</p>
  {:else if detail}
    <p class="meta">{detailLine(detail)} · {detail.active ? 'Идёт съёмка' : 'Завершено'}</p>
    <p class="meta">Сессий {detail.sessionCount} · {size(detail.photoBytes)}{detail.participantRange ? ' · ' + detail.participantRange + ' участников' : ''}</p>
    <div class="commands">
      {#if detail.active}
        <button onclick={() => action = 'finish'}>Завершить мероприятие</button>
      {:else if role === 'admin'}
        <button class="quiet" onclick={() => action = 'delete'}>Удалить мероприятие</button>
      {/if}
    </div>
    {#if role === 'admin'}<GalleryShare eventKey={detail.key} {onunauthorized}/>{/if}
    {#if detail.sessions.length}
      <div class="photos">
        {#each detail.sessions as session (session.id)}
          <article>
            {#if session.result && session.thumbnailUrl}
              <a class="image" href={session.result.url} target="_blank" rel="noopener" aria-label={'Открыть фото № ' + session.number}>
                <img src={session.thumbnailUrl} alt={session.description} loading="lazy">
              </a>
            {/if}
            <div class="caption">
              <h2>№ {session.number}</h2>
              <p>{session.description}</p>
              {#if session.test}<small>Тест администратора</small>{/if}
              {#if session.result}<small>{size(session.resultBytes)}</small>
              {:else}<small>{session.state === 'cancelled' ? 'Съёмка отменена' : session.state === 'failed' ? 'Ошибка обработки' : 'Готового фото пока нет'}</small>{/if}
            </div>
          </article>
        {/each}
      </div>
    {:else}<p class="meta">В этом мероприятии пока нет съёмок.</p>{/if}
  {:else}
    {#if current}<section><h2>Текущее мероприятие</h2><div class="events">{@render eventLink(current)}</div></section>{/if}
    <section>
      <h2>Архив</h2>
      {#if events.length}
        <div class="events">{#each events as item (item.key)}{@render eventLink(item)}{/each}</div>
      {:else}<p class="meta">Завершённых мероприятий пока нет.</p>{/if}
    </section>
  {/if}
  {#if action && detail}
    <dialog use:modal aria-labelledby="confirm-title" oncancel={event => {
      if (saving) event.preventDefault(); else { action = undefined; error = ''; }
    }}>
      <h2 id="confirm-title">{action === 'delete' ? 'Удалить' : 'Завершить'} мероприятие «{detail.name}»?</h2>
      <p>{action === 'delete' ? 'Будут удалены фотографии события и ссылки гостей. Отменить удаление нельзя.' : 'Фотографии останутся в архиве. Следующая съёмка начнёт новое мероприятие.'}</p>
      {#if error}<p role="alert" class="error">{error}</p>{/if}
      <div class="commands">
        <button disabled={saving} onclick={() => { action = undefined; error = ''; }}>Отмена</button>
        <button class="primary" disabled={saving} onclick={confirmAction}>{action === 'delete' ? 'Удалить' : 'Завершить'}</button>
      </div>
    </dialog>
  {/if}
</main>

<script module lang="ts">
  function modal(node: HTMLDialogElement) { node.showModal(); }
</script>

<style>
  .archive { max-width:74rem; padding:clamp(1.25rem,4vw,3rem); margin:auto; display:grid; align-content:start; gap:1rem; }
  .archive a { color:var(--ink); text-underline-offset:.22em; }
  section { display:grid; gap:.85rem; margin-top:1rem; }
  .events,.photos { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,15rem),1fr)); gap:.85rem; }
  .event,article { border:1px solid var(--line); border-radius:12px; background:var(--panel); overflow:hidden; }
  .event { display:grid; gap:.5rem; text-decoration:none; padding:1.1rem; }
  .event:hover { border-color:var(--accent); }
  .event strong { font-size:1.16rem; }
  .event span,.meta,small { color:var(--muted); font-size:.92rem; }
  .commands { display:flex; flex-wrap:wrap; gap:.6rem; }
  .commands:empty { display:none; }
  .image,.image img { width:100%; display:block; }
  .image img { height:11rem; object-fit:contain; background:var(--input); }
  .caption { padding:1rem; display:grid; gap:.4rem; overflow-wrap:anywhere; }
  dialog { width:min(calc(100% - 2rem),28rem); border-radius:14px; border:1px solid var(--line); padding:1.4rem; color:var(--ink); background:var(--panel); }
  dialog::backdrop { background:#08050ad9; }
  dialog p { margin:1rem 0; }
</style>
