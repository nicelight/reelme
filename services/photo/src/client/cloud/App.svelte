<script lang="ts">
  import { onMount } from 'svelte';
  import SlotEditor from './SlotEditor.svelte';
  import { api, ApiError, errorMessage, jsonRequest } from './api';
  import logo from './assets/reelme.svg';

  type Role = 'admin' | 'operator' | null;
  let role = $state<Role>(null);
  let loading = $state(true);
  let pending = $state(false);
  let error = $state('');
  let username = $state('');
  let password = $state('');
  let dirty = $state(false);
  let editingBusy = $state(false);
  let light = $state(false);

  onMount(() => {
    light = localStorage.getItem('photo-theme') === 'light';
    void api<{role: Role}>('/api/auth/session')
      .then(session => { role = session.role; })
      .catch(reason => {
        if (!(reason instanceof ApiError && reason.status === 401)) error = errorMessage(reason);
      })
      .finally(() => { loading = false; });
  });

  async function login(event: SubmitEvent) {
    event.preventDefault();
    if (pending) return;
    pending = true;
    error = '';
    try {
      const session = await api<{role: Role}>('/api/auth/login', jsonRequest('POST', {username, password}));
      password = '';
      role = session.role;
    } catch (reason) {
      error = reason instanceof ApiError && reason.status === 401 ? 'Неверный логин или пароль.' : errorMessage(reason);
    } finally { pending = false; }
  }

  async function logout() {
    if (dirty && !confirm('Выйти без сохранения изменений?')) return;
    pending = true;
    error = '';
    try {
      await api('/api/auth/logout', {method: 'POST'});
      role = null;
      dirty = false;
      editingBusy = false;
    } catch (reason) { error = errorMessage(reason); }
    finally { pending = false; }
  }

  function toggleTheme() {
    light = !light;
    localStorage.setItem('photo-theme', light ? 'light' : 'dark');
  }
</script>

{#if loading}
  <main class="login-page"><p role="status">Загрузка…</p></main>
{:else if !role}
  <main class="login-page">
    <form class="login-card" onsubmit={login} aria-label="Вход в ReelMe Photo">
      <img src={logo} class="login-brand" alt="ReelMe">
      <label>Логин<input required autocomplete="username" bind:value={username}></label>
      <label>Пароль<input required type="password" autocomplete="current-password" bind:value={password}></label>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <button class="primary" disabled={pending}>{pending ? 'Входим…' : 'Войти'}</button>
    </form>
  </main>
{:else}
  <div class="shell" class:light>
    <header class="topbar">
      <div class="wordmark"><img src={logo} alt="ReelMe"><span>Photo</span></div>
      <div class="toolbar">
        <button class="quiet" onclick={toggleTheme}>{light ? 'Тёмная тема' : 'Светлая тема'}</button>
        <button class="quiet" disabled={pending || editingBusy} onclick={logout}>Выйти</button>
      </div>
    </header>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if role === 'admin'}
      <SlotEditor bind:dirty bind:busy={editingBusy} />
    {:else}
      <main class="restricted"><h1>Фотослоты</h1><p>Для редактирования войдите как администратор.</p></main>
    {/if}
  </div>
{/if}
