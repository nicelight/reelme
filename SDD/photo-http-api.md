# HTTP API Photo

Страница установки — `/photobooth`. Все остальные адреса Photo используют `/photo` или `/photo/…`, включая `/photo/admin`, `/photo/results`, `/photo/receive/:token`, статику и входы провайдеров. Это правило действует при общем и при отдельных доменах. Абсолютные ссылки строятся из PHOTO_ORIGIN и полного пути. Административные запросы требуют сессию администратора Photo, изменения — также разрешённый Origin. Capture использует ключ фотоустановки. Учётные данные и ссылки проверяются владельцем ресурса. [Роли](../V2/access_upd.md)

## Редактор и контрольный запуск

| Операция | Контракт |
|---|---|
| GET, PUT /photo/api/admin/capture-settings | 200 с полным объектом `{startMode,countdownSeconds,receiptSeconds,photoMaxEdge,rotateWebUsb180}`. PUT принимает все пять полей. Режим manual или automatic, оба интервала — целые 1–60 секунд, максимальная сторона — 0 (исходный размер), 1024 или 2048, поворот — boolean. Ошибка формата даёт 400 и сохраняет прежние значения. |
| GET /photo/api/admin/models | 200 `{models:[…]}`. Запись содержит id, label, операцию по умолчанию и допустимые пропорции. Дополнительные поля задают поддерживаемые операции, ограничения входа и варианты разрешения выбранной модели. Драйверы перечислены в [контракте обработки](photo-processing.md). |
| POST /photo/api/admin/slot-media | Multipart `file` → 201 `{id,mime,width,height}`. Сохранённый файл неизменяем. Для поля testPhotoId принимается JPEG, для coverId и referenceId — JPEG, PNG или WebP. Учитывать действительный формат при привязке ID. Предел входа 20 MiB и 40 Мп, декодирование обязательно. |
| POST /photo/api/admin/slots, PUT /photo/api/admin/slots/:id | Тело — конфигурация ниже. 201 / 200 возвращают сохранённую конфигурацию с серверным UUID `id`. PUT заменяет конфигурацию целиком. Невалидная конфигурация даёт 400, прошлая версия остаётся доступна. |
| GET /photo/api/admin/slots, GET /photo/api/admin/slots/:id | 200 `{slots:[…]}` со списком слотов, включая скрытые, либо конфигурация с ID для редактирования. |
| POST /photo/api/admin/slots/:id/test-generations | В первом срезе `{startRequestId}` (UUID). Скрытый слот допустим. При отсутствии сохранённого testPhotoId — 409 до платного вызова. При первом принятии — 201 со статусом теста; повтор того же ключа и слота — 200 с текущим статусом ранее созданной сессии, даже после правки слота. Ключ другого слота или гостевого старта — 409. |
| GET /photo/api/admin/slots/:id/sessions/:sessionId | 200 `{sessionId,state,result,errorCode}` для контрольного запуска этого слота. Редактор опрашивает конкретную сессию. Стадии: `submit_pending`, `observing`, `preparing`, `ready`, `failed`. До успеха result равен null; при ошибке errorCode содержит причину, в остальных состояниях — null. |
| GET /photo/api/admin/slots/:id/results/:sessionId/image | 200 с проверенными байтами готового результата, фактическим Content-Type и inline. Неизвестный ID, несовпадение слота или недоступный результат — 404. |
| GET /photo/api/admin/slots/:id/latest-result | При повторном открытии редактора показать последний готовый реальный результат слота, включая оплаченный тест; эмуляции исключены. 200 `{result:null}` либо `{result:{mime,url},sessionId,submittedAt,readyAt,elapsedMs}`. URL ведёт на защищённый файл конкретного запуска. |

Минимальный сохраняемый слот первого среза после загрузки тестового JPEG:

```json
{
  "description": "Портрет на плёнку",
  "visible": false,
  "mode": "PHOTO",
  "model": "meta/muse-image/edit",
  "operation": "image_edit",
  "prompt": "Сохрани выражение лица",
  "parameters": {"aspect_ratio": "auto"},
  "coverId": null,
  "referenceId": null,
  "testPhotoId": "c29ac440-a419-47d0-b5c1-2f5254e1a431"
}
```

UI и Fastify используют одну матрицу полей. Сервер проверяет существование файлов и их роль, обязательность обложки для visible и совместимость параметров с моделью. Чужие поля модели и пустой после удаления крайних пробелов prompt дают 400; валидный авторский текст сохраняется дословно. Превышение размера входа даёт 413. Повтор загрузки создаёт отдельный материал; замена ссылки в слоте сохраняет файлы начатых сессий. [Фотослот и snapshot](photo-slot.md)

Вход в редактор использует POST /photo/api/auth/login с username и password и cookie фотосервиса. GET /photo/api/auth/session восстанавливает роль после обновления страницы. [Начальная настройка](repository-layout.md#первый-запуск-на-пустом-каталоге)

Для проверки из пустой БД загрузить JPEG, сохранить скрытый слот, запустить тест с UUID и опрашивать полученный sessionId. При `ready` ссылка из result открывает локальный PNG. Обновление страницы, чтение статуса и скачивание файла работают без обращения к платной генерации. Привязка к мероприятию выполняется в момент старта. [Контракт контрольного запуска](photo-slot.md#первый-рабочий-слот)

### Тест черновика существующего слота

Для существующего слота тот же POST test-generations дополнительно принимает `{startRequestId,draft}`. Draft содержит полную конфигурацию слота из редактора и ID уже загруженных материалов. Сервер сначала разрешает известный startRequestId в пределах слота, для нового запуска валидирует конфигурацию и закрепляет её в snapshot теста. Исходный тест по одному startRequestId продолжает использовать сохранённую версию. Ошибка валидации возвращает 400 до внешнего вызова. Запись слота меняется только при явном сохранении в редакторе.

## Гостевая съёмка и выдача

| Операция | Контракт |
|---|---|
| GET /photo/api/catalog, GET /photo/api/catalog/:id | Список `{slots:[{id,description,coverUrl}]}` или одна карточка. Обложка по `GET /photo/api/catalog/:id/cover` требует тот же Bearer-ключ установки. Скрытие слота закрывает карточку и обложку (404). |
| POST /photo/api/capture/sessions | `{startRequestId,slotId,eventSetup?}` → сессия и план с одной позицией. PUT /photo/api/capture/sessions/:id/photos/0 принимает JPEG в multipart `file`; POST /photo/api/capture/sessions/:id/finalize подтверждает полный набор. Неверный JPEG или индекс — 400, неизвестная сессия — 404, неполный finalize — 409. |
| GET /photo/api/display/today | Сессии текущего фотомероприятия. Готовая карточка содержит номер, thumbnailUrl, qrUrl и `result:{mime,url}`. URL полноразмерного файла — /photo/api/display/:id/image. Скрытие карточки закрывает этот маршрут. |
| GET /photo/api/events/current, POST /photo/api/events/:key/finish, DELETE /photo/api/events/:key | Текущее событие в `{event}`; завершение доступно сотруднику. Администратор может удалить архивное событие; попытка удалить текущее активное даёт 409. |
| GET /photo/api/events, GET /photo/api/events/:key | Список `{events:[…]}` архивных фотомероприятий и сессии выбранного. По конкретному ключу сотрудник также может открыть активное событие. У сессии номер, описание сюжета, признак теста, thumbnailUrl и nullable result; URL файла — /photo/api/events/:key/:id/image. Учитывать фактические байты итогового фото один раз. |
| GET /photo/api/receive/:token | Гостевая форма получает номер, `photoUrl` исходника, `result:{mime,url}` с url=/photo/download/:downloadToken?inline=1, downloadUrl и состояние письма. GET /photo/download/:token скачивает итог как attachment. POST /photo/api/receive/:token/opened фиксирует открытие; POST /photo/api/receive/:token/email с `{email}` ставит письмо в очередь. Повтор во время отправки или после успеха — 409. |

При старте и восстановлении сессии поле `story` содержит название и `coverUrl` из закреплённого сюжета. Путь `GET /photo/api/capture/sessions/:id/cover` доступен по ключу фотоустановки. Изменение или скрытие слота сохраняет обложку уже начатой съёмки. Опрос сессии не раскрывает промпт и референс. При смене сюжета до отправки кадра установка вызывает `POST /photo/api/capture/sessions/:id/cancel`. Отмена и её повтор дают 204, после начала обработки сервер возвращает 409. Отменённая съёмка не попадает на экран результатов.

Клиент сохраняет startRequestId до выяснения исхода. Повтор старта возвращает тот же sessionId и план; GET /photo/api/capture/sessions/:id возвращает состояние, принятые позиции и finalized. До finalize позицию 0 можно заменить. После него PUT даёт 409, а повтор finalize возвращает актуальное состояние той же сессии без второй работы. Ответы capture содержат `sessionId`, `number`, `captureSettings`, `acceptedPhotoId` (до приёма JPEG — null), `acceptedPoseIndices` и `finalized`. Поле `acceptedPhotoSha256` позволяет установить, какие байты дошли после потери ответа. Будка запоминает SHA-256 выбранного JPEG до PUT и передаёт его в теле finalize. При несовпадении сервер возвращает 409 до постановки в очередь. Настройки съёмки фиксируются при старте. Тесты исключены из /photo/api/display/today. Форму eventSetup и ответ при первом госте реализовать по [контракту старта ReelMe](../src/server/sessions/index.ts), в собственной базе Photo.

Медиа экрана, редактора и архива проверяют роль, видимость и принадлежность сессии выбранному ресурсу. Неизвестная ссылка, отсутствующий файл, несовпадение слота или мероприятия дают 404. [Права доступа](../V2/access_upd.md).

## Временная галерея фотомероприятия

`key` включает дату и номер события за день. Время `expiresAt` — Unix ms.

| Запрос | Успех |
|---|---|
| GET /photo/api/admin/events/:key/gallery-share | 200 `{share:{url,expiresAt} \| null}`. Администратор видит действующую ссылку при повторном открытии архива. Чтение не меняет срок. |
| POST /photo/api/admin/events/:key/gallery-share без тела | 200 `{url,expiresAt}`, url открывает /photo/gallery/:token. Повтор в активном окне возвращает прежние значения. |
| DELETE /photo/api/admin/events/:key/gallery-share | 204, включая повтор для существующего события. |
| GET /photo/api/gallery/:token | 200 `{eventName,expiresAt,items:[{id,number,slotId,slotName,thumbnailUrl,result,downloadUrl}]}`. Допустим пустой массив. |
| GET /photo/api/gallery/:token/:id/thumbnail | 200 JPEG. |
| GET /photo/api/gallery/:token/:id/image | 200 обработанное изображение inline. Параметр `?download=1` задаёт attachment с именем файла. |

Удаляемое событие, неизвестный, отозванный или истёкший токен, чужой ID, тест и недоступный файл дают 404 на соответствующем маршруте. Ответы по токену галереи — `Cache-Control: private, no-store`. Все URL списка принадлежат галерее и проверяются при каждом обращении.
