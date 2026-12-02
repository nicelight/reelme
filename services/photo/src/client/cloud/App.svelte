<script lang="ts">
  import { onMount } from 'svelte';
  import Results from './Results.svelte';
  import Archive from './Archive.svelte';
  import SlotEditor from './SlotEditor.svelte';
  import CaptureSettings from './CaptureSettings.svelte';
  import { api, ApiError, errorMessage, jsonRequest } from './api';
  import logo from './assets/reelme.svg';

  type Role = 'admin' | 'operator' | null;
  const archivePage = location.pathname === '/photo/operator';
  const resultsPage = location.pathname === '/photo/results';
  const settingsPage = location.pathname === '/photo/admin/settings';
  let role = $state<Role>(null);
  let loading = $state(true);
  let pending = $state(false);
  let error = $state('');
  let username = $state('');
  let password = $state('');
  let dirty = $state(false);
  let editingBusy = $state(false);
  let light = $state(false);

  $effect(() => {
    if (!dirty) return;
    function protectChanges(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', protectChanges);
    return () => window.removeEventListener('beforeunload', protectChanges);
  });

  onMount(() => {
    light = localStorage.getItem('photo-theme') === 'light';
    void api<{role: Role}>('/photo/api/auth/session')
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
      const session = await api<{role: Role}>('/photo/api/auth/login', jsonRequest('POST', {username, password}));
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
      await api('/photo/api/auth/logout', {method: 'POST'});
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
{:else if resultsPage}
  <Results onunauthorized={() => { role = null; error = 'Войдите в Photo ещё раз.'; }}/>
{:else}
  <div class="shell" class:light>
    <header class="topbar">
      <div class="wordmark"><img src={logo} alt="ReelMe"><span>Photo</span></div>
      <nav class="toolbar" aria-label="Навигация Photo">
        {#if role === 'admin'}
          {#if archivePage || settingsPage}<a href="/photo/admin">Фотослоты</a>{/if}
          <a href="/photo/admin/settings" aria-current={settingsPage ? 'page' : undefined}>Настройки съёмки</a>
          {#if !archivePage}<a href="/photo/operator" target="_blank" rel="noopener">Фотоархив</a>{/if}
        {/if}
        <a href="/photo/results" target="_blank" rel="noopener">Экран результатов</a>
        <button class="quiet" onclick={toggleTheme}>{light ? 'Тёмная тема' : 'Светлая тема'}</button>
        <button class="quiet" disabled={pending || editingBusy} onclick={logout}>Выйти</button>
      </nav>
    </header>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if settingsPage && role === 'admin'}
      <CaptureSettings bind:dirty bind:busy={editingBusy} />
    {:else if settingsPage}
      <main class="restricted"><h1>Нужна учётная запись администратора</h1><a href="/photo/operator">Открыть фотоархив</a></main>
    {:else if role === 'admin' && !archivePage}
      <SlotEditor bind:dirty bind:busy={editingBusy} />
    {:else}
      <Archive {role} onunauthorized={() => { role = null; error = 'Войдите в Photo ещё раз.'; }}/>
    {/if}
  </div>
{/if}

<style>
  .toolbar a {color:var(--ink);text-underline-offset:.22em}
  .toolbar a[aria-current="page"] {font-weight:700;text-decoration:none}
  .topbar,.toolbar {flex-wrap:wrap}
  @media(max-width:720px){.toolbar {gap:.65rem 1rem}}
</style>
