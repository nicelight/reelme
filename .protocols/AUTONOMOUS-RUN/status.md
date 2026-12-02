# photoPrint — точка продолжения

Stage: execute
Последняя карточка: [TASK-048](../../.memory-bank/tasks/TASK-048-T3-FT-008-W45.task.json), done_for_prod.
Следующая: [TASK-049](../../.memory-bank/tasks/TASK-049-T2-FT-009-W46.task.json), in_progress. Возобновлена гостевая съёмка по запросу оператора.

- Ветка photoPrint. TASK-047 закрыта. Реализация в рабочем дереве под services/photo/. setup дважды выполнен, локальная services/photo/var/photo.sqlite исправна, пустой каталог сюжетов. Начальные реквизиты в игнорируемом services/photo/.env с правами 0600.
- Сборка и типы прошли, 4 теста API/очереди/изоляции и 2 Chromium. Muse проверена на управляемом транспорте; натурному тесту нужны отдельный PHOTO_FAL_KEY и публичный HTTPS origin. Сборку Docker-образа остановили перед паузой, результат образа не проверен.
- Пересмотрены TASK-049 (общие startSession/enqueuePhoto), TASK-050 (транзакция publishGuest), TASK-054 (один HTTP submit на запись попытки; fal SDK повторял бы его внутри). После каждой следующей карточки сверять зависимые задачи с реализацией.
- slots, client и testing завершили работу. Для TASK-049 есть существующие Video BoothUsb и Chromium USB fixture, общие WASM-ресурсы в public/cam-test-web-assets/v0.4.1. При выделении общего модуля проверить обе сборки, заголовки COOP/COEP, MIME WASM и прежний видеомаршрут.
