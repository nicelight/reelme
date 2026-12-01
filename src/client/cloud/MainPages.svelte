<script lang="ts">
  let { role }: { role: 'admin' | 'operator' } = $props();
</script>

<main class="main-pages">
  <h1>Основные страницы</h1>

  <section aria-labelledby="guest-pages">
    <h2 id="guest-pages">Гостям</h2>
    <ul>
      <li><a href="/">Сюжеты и превью</a><p>Можно посмотреть сюжеты и примеры видео. Съёмка с этой страницы не запускается.</p></li>
      <li><strong>Получение видео</strong><p>Гость открывает свой ролик по персональному QR-коду и может отправить видео себе на email.</p></li>
    </ul>
  </section>

  <section aria-labelledby="team-pages">
    <h2 id="team-pages">Оператору и администратору</h2>
    <ul>
      <li><a href="/operator">Сегодня и архив</a><p>Видео текущего мероприятия и архив прошедших мероприятий.</p></li>
      <li><a href="/statuses">Статусы видео</a><p>Ход съёмки и генерации, ошибки и стоимость. При настроенном ключе здесь виден баланс fal.</p></li>
      <li><a href="/results">Экран результатов</a><p>Готовые видео и персональные QR-коды на общем экране.</p></li>
    </ul>
  </section>

  {#if role === 'admin'}
    <section aria-labelledby="admin-pages">
      <h2 id="admin-pages">Администратору</h2>
      <ul>
        <li><a href="/admin">Админка</a><p>Сюжеты, параметры съёмки, экран результатов и почта.</p></li>
      </ul>
    </section>
  {/if}

  <section aria-labelledby="booth-pages">
    <h2 id="booth-pages">Фотобудка</h2>
    <ul>
      <li><a href="/booth">Подключение камеры</a><p>Настройка и запуск фотобудки на компьютере с камерой.</p></li>
    </ul>
  </section>
</main>

<style>
  .main-pages { max-width: 1100px; margin: 0 auto; padding: clamp(20px, 4vw, 40px); }
  h1 { margin: 0; }
  section { margin-top: 28px; }
  h2 { font-size: 18px; margin: 0 0 8px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { border-top: 1px solid var(--line); padding: 12px 0; }
  a { color: var(--accent); font-weight: 700; text-underline-offset: 3px; }
  a:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
  p { margin: 4px 0 0; color: var(--muted); line-height: 1.5; }
</style>
