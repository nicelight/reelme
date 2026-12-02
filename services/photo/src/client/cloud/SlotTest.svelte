<script lang="ts">
  /** A run belongs to one saved slot. Keep its start key across an uncertain POST,
   * and resume only the acknowledged session when the editor is reopened. */
  import { onMount } from 'svelte';
  import { api, ApiError, errorMessage, jsonRequest } from './api';

  let { slotId, hasTestPhoto, dirty, busy }: {
    slotId: string; hasTestPhoto: boolean; dirty: boolean; busy: boolean
  } = $props();

  type Result = {mime: string; url: string};
  type Status = {
    sessionId: string; state: 'submit_pending' | 'observing' | 'preparing' | 'ready' | 'failed';
    result: Result | null; errorCode: string | null;
  };
  type Run = {startRequestId: string; sessionId?: string};
  const labels: Record<Status['state'], string> = {
    submit_pending: 'Тест в очереди', observing: 'Модель обрабатывает снимок',
    preparing: 'Подготовка файла', ready: 'Обработка завершена', failed: 'Обработка завершилась ошибкой'
  };
  let run = $state<Run | null>(null);
  let result = $state<Result | null>(null);
  let status = $state('');
  let error = $state('');
  let loading = $state(true);
  let sending = $state(false);
  const base = $derived('/api/admin/slots/' + encodeURIComponent(slotId));
  const storageKey = $derived('photo:slot-test:' + slotId);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;

  function remember(next: Run | null) {
    if (next) sessionStorage.setItem(storageKey, JSON.stringify(next));
    else sessionStorage.removeItem(storageKey);
    run = next;
  }

  function accept(update: Status) {
    error = '';
    status = labels[update.state];
    if (update.state === 'ready' || update.state === 'failed') {
      result = update.result;
      if (update.errorCode) error = update.errorCode;
      remember(null);
      return;
    }
    remember({startRequestId: run!.startRequestId, sessionId: update.sessionId});
    timer = setTimeout(() => void poll(update.sessionId), 1200);
  }

  async function poll(sessionId: string) {
    try {
      const update = await api<Status>(base + '/sessions/' + encodeURIComponent(sessionId), {signal: controller.signal});
      if (!controller.signal.aborted) accept(update);
    } catch (reason) {
      if (controller.signal.aborted) return;
      error = errorMessage(reason);
      if (reason instanceof ApiError && reason.status === 404) {
        status = 'Тест больше недоступен';
        remember(null);
      } else {
        timer = setTimeout(() => void poll(sessionId), 3500);
      }
    }
  }

  async function submit() {
    if (sending || loading || run?.sessionId) return;
    sending = true;
    error = '';
    result = null;
    status = 'Отправка теста…';
    try {
      const request = run ?? {startRequestId: crypto.randomUUID()};
      remember(request);
      const update = await api<Status>(base + '/test-generations', {
        ...jsonRequest('POST', {startRequestId: request.startRequestId}), signal: controller.signal
      });
      if (!controller.signal.aborted) accept(update);
    } catch (reason) {
      if (controller.signal.aborted) return;
      error = errorMessage(reason);
      if (reason instanceof ApiError && [400, 401, 403, 404, 409].includes(reason.status)) {
        remember(null);
        status = 'Не удалось запустить тест';
      } else {
        status = 'Подтверждение запуска не получено';
      }
    } finally { sending = false; }
  }

  async function restore() {
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved) {
        run = JSON.parse(saved) as Run;
        if (run?.sessionId) await poll(run.sessionId);
        else status = 'Подтверждение запуска не получено';
      } else {
        const latest = await api<{result: Result | null}>(base + '/latest-result', {signal: controller.signal});
        if (!controller.signal.aborted) {
          result = latest.result;
          if (result) status = 'Последний готовый результат';
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted) error = errorMessage(reason);
    } finally { loading = false; }
  }

  onMount(() => {
    void restore();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  });
</script>

<section class="slot-test" aria-label="Тест фотослота">
  <h2>Тест фотослота</h2>
  {#if !run && !hasTestPhoto}<p>Для теста сохраните слот с тестовым JPEG.</p>
  {:else if !run && dirty}<p>Для теста сохраните изменения слота.</p>{/if}
  {#if run && !run.sessionId}
    <button type="button" disabled={loading || sending || busy} onclick={submit}>{sending ? 'Отправка…' : 'Повторить запрос'}</button>
  {:else}
    <button type="button" disabled={loading || sending || busy || !!run || dirty || !hasTestPhoto} onclick={submit}>Запустить платный тест</button>
  {/if}
  {#if status}<p role="status">{status}</p>{/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if result}
    <a href={result.url} target="_blank" rel="noopener noreferrer">
      <img src={result.url} alt="Результат обработки"><span>Открыть результат</span>
    </a>
  {/if}
</section>

<style>
  .slot-test {display:grid;gap:.75rem;justify-items:start;border-top:1px solid var(--line);margin-top:1.6rem;padding-top:1.2rem}
  .slot-test p {font-size:.9rem}
  a {display:grid;gap:.5rem;color:var(--accent);max-width:100%}
  img {display:block;max-width:100%;max-height:22rem;object-fit:contain;border-radius:8px}
</style>
