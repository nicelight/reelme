# HTTP API фотосервиса

Все пути ниже относительны к **фото-origin**. Фотосервис ведёт собственные каталоги, сессии, события и токены. Прототипы операций съёмки и выдачи — [HTTP API видеосервиса](../.memory-bank/contracts/http-api.md); видео обслуживается своим исходным API. Контракт фотографии — [SDD](../SDD/photo-delivery.md).

| Операция на фото-origin | Запрос и ответ |
|---|---|
| POST /api/admin/slots, PUT /api/admin/slots/:id | Сохранить [фотоконфигурацию](../SDD/photo-slot.md). GET /api/admin/models выбирает из подключённых фотомоделей. Неподдерживаемое сочетание отклоняется валидацией. GET /api/catalog отдаёт только видимые сюжеты и обложки установки. |
| POST /api/admin/slots/:id/test-generations | `{startRequestId}` запускает сессию на одном сохранённом тестовом JPEG. Повтор возвращает ту же сессию. GET /api/admin/slots/:id/latest-result → `{result:null}` либо `{result:{mime,url},sessionId,submittedAt,readyAt,elapsedMs}`. URL — /api/admin/slots/:id/results/:sessionId/image. Выборка включает оплаченный тест, исключает эмуляцию. |
| POST /api/capture/sessions | `{startRequestId,slotId,eventSetup?}` → сессия и план с одной позицией. PUT /api/capture/sessions/:id/photos/0 принимает JPEG в multipart `file`; POST /api/capture/sessions/:id/finalize подтверждает полный набор. Неверный JPEG или индекс — 400, неизвестная сессия — 404, неполный finalize — 409. |
| GET /api/display/today | Сессии текущего фотомероприятия. Готовая карточка содержит номер, thumbnailUrl, qrUrl и `result:{mime,url}`. URL полноразмерного файла — /api/display/:id/image. Скрытие карточки закрывает этот маршрут. |
| GET /api/events, GET /api/events/:key | Список архивных фотомероприятий и сессии выбранного. У сессии номер, описание сюжета, признак теста, thumbnailUrl и nullable result; URL файла — /api/events/:key/:id/image. Учитывать фактические байты итогового фото один раз. |
| GET /api/receive/:token | Гостевая форма получает номер, `photoUrl` исходника, `result:{mime,url}` с url=/download/:downloadToken?inline=1, downloadUrl и состояние письма. GET /download/:token скачивает итог как attachment. POST /api/receive/:token/opened фиксирует открытие; POST /api/receive/:token/email с `{email}` ставит письмо в очередь. Повтор во время отправки или после успеха — 409. |

Медиа экрана, редактора и архива проверяют роль, видимость и принадлежность сессии выбранному ресурсу. Неизвестная ссылка, отсутствующий файл, несовпадение слота или мероприятия дают 404. [Права доступа](access_upd.md).

## Временная галерея фотомероприятия

`key` включает дату и номер события за день. Время `expiresAt` — Unix ms.

| Запрос | Успех |
|---|---|
| POST /api/admin/events/:key/gallery-share без тела | 200 `{url,expiresAt}`, url открывает /gallery/:token. Повтор в активном окне возвращает прежние значения. |
| DELETE /api/admin/events/:key/gallery-share | 204, включая повтор для существующего события. |
| GET /api/gallery/:token | 200 `{eventName,expiresAt,items:[{id,number,slotId,slotName,thumbnailUrl,result,downloadUrl}]}`. Допустим пустой массив. |
| GET /api/gallery/:token/:id/thumbnail | 200 JPEG. |
| GET /api/gallery/:token/:id/image | 200 обработанное изображение inline. Параметр `?download=1` задаёт attachment с именем файла. |

Удаляемое событие, неизвестный, отозванный или истёкший токен, чужой ID, тест и недоступный файл дают 404 на соответствующем маршруте. Ответы по токену галереи — `Cache-Control: private, no-store`. Все URL списка принадлежат галерее и проверяются при каждом обращении.
