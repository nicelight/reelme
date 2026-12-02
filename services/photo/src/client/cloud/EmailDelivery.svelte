<script module lang="ts">
  export interface EmailStatus {
    emailState: 'not_requested' | 'pending' | 'sending' | 'sent' | 'failed';
    canSubmit: boolean;
  }
</script>

<script lang="ts">
  // A lost POST response is resolved by reading the receipt. Only a guest's
  // explicit submission can enqueue or retry a message.
  import { onMount } from 'svelte';
  import { api, ApiError, jsonRequest } from './api';

  let { path, initial }: { path: string; initial: EmailStatus } = $props();
  let latest = $state<EmailStatus>();
  const status = $derived(latest ?? initial);
  let email = $state('');
  let posting = $state(false);
  let checking = $state(false);
  let error = $state('');
  let mounted = false;
  let timer: ReturnType<typeof setTimeout>;
  let request: AbortController | undefined;
  const message = {
    not_requested: '',
    pending: 'Письмо ожидает отправки.',
    sending: 'Отправляем письмо…',
    sent: 'Письмо отправлено. Проверьте входящие и папку «Спам».',
    failed: 'Подтверждение от почтового сервера не получено. Проверьте почту перед повторной отправкой.',
  };

  async function send(url: string, init: RequestInit = {}) {
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try { return await api<EmailStatus>(url, { ...init, signal: controller.signal }); }
    finally { clearTimeout(timeout); }
  }

  function schedule() {
    clearTimeout(timer);
    if (mounted && (checking || status.emailState === 'pending' || status.emailState === 'sending')) {
      timer = setTimeout(refresh, 1500);
    }
  }

  async function refresh() {
    try {
      const next = await send(path);
      if (!mounted) return;
      error = checking && next.emailState === 'not_requested' && next.canSubmit
        ? 'Запрос не принят. Адрес сохранён, можно повторить.' : '';
      checking = false;
      latest = next;
      if (next.emailState === 'sent') email = '';
    } catch {
      if (mounted) {
        checking = true;
        error = 'Не удалось обновить статус письма. Проверяем соединение…';
      }
    } finally { schedule(); }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (posting || checking || !status.canSubmit) return;
    posting = true;
    error = '';
    try {
      const next = await send(path + '/email', jsonRequest('POST', { email: email.trim() }));
      if (mounted) latest = next;
    } catch (cause) {
      if (!mounted) return;
      if (cause instanceof ApiError && cause.status === 400) error = 'Проверьте адрес электронной почты.';
      else { checking = true; error = 'Уточняем, принят ли запрос…'; }
    } finally {
      posting = false;
      if (checking && mounted) void refresh();
      else schedule();
    }
  }

  onMount(() => {
    mounted = true;
    schedule();
    return () => { mounted = false; clearTimeout(timer); request?.abort(); };
  });
</script>

{#if status.canSubmit}
  <form onsubmit={submit}>
    <label>Ваш email<input type="email" autocomplete="email" inputmode="email" required maxlength="254"
      disabled={posting || checking} bind:value={email}></label>
    <button type="submit" disabled={posting || checking}>
      {posting ? 'Отправляем запрос…' : status.emailState === 'failed' ? 'Повторить отправку' : 'Получить фото по email'}
    </button>
  </form>
{/if}
{#if message[status.emailState]}<p role="status">{message[status.emailState]}</p>{/if}
{#if error}<p role="alert">{error}</p>{/if}

<style>
  form { display:grid; gap:.65rem; }
  button { min-height:3rem; }
  p { color:var(--muted); font-size:.95rem; }
</style>
