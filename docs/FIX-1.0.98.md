# 1.0.98: общий модуль yandex/webdav/folder (аудит 23, пункт 7)

Убраны тройные копии утилит облачных бэкендов; протоколы остались раздельными.

## Общий модуль

Новый `lib/yandex-webdav.mjs` (183 строки, только `node:*`, без циклов) —
импортируют `yandex.mjs`, `webdav.mjs`, `folder.mjs`:

| Дубль (было 3×) | Стало |
|---|---|
| `walkFiles` | `walkFiles(dir, base, out, options)` (skipDirs/skipFile/onReaddirError) |
| `mapLimit` | один `mapLimit` |
| корень папки `/${path…}` | `normalizeRootPath` |
| rel → URL-путь | `remotePath` |
| облачный путь → rel | `relativeRemotePath` |
| rel → локальный путь | `localPath` |
| `statOrNull` | общий (в yandex намеренно try/catch — комментарий) |
| 401/403/404/507/429 и «квота» | `cloudStatusKind` + `isQuotaText`; тексты 401 разные (токен vs логин/пароль) |
| `normalizeRel` | общий модуль + реэкспорт из webdav.mjs (публичный API сохранён) |

Намеренно **не** слиты (разные протоколы/среда, отмечено комментариями):
`listRemote` (REST `?path=` / PROPFIND depth:1 / readdir), создание папки
(PUT resources / MKCOL / mkdir+copy), auth/retry/throttle, upload/download
(REST href+Buffer vs WebDAV stream+Range), пробы, `.part`-очистка, retryIo
только для folder.

## Строки

`yandex.mjs` 214 → 202, `webdav.mjs` 1498 → 1493, `folder.mjs` 280 → 260,
`yandex-webdav.mjs` 183 (новый); бэкенды в сумме +123/−160.

## Проверки

- Полный прогон `--test-concurrency=1`: **555/555** (532 + 23 новых).
- `test/yandex-webdav.test.mjs` (15): пути/URL, walkFiles-фильтры, mapLimit,
  статусы 401/403/404/429/507/500, квота, контракт бэкендов и capabilities.
- `test/cloud-golden.test.mjs` (8): 7 golden-сценариев идентичности запросов
  (журнал method/path/query/headers/body/status совпал до/после) + e2e WebDAV
  commit→sync через локальный HTTP.
- plugin-smoke OK (33 маршрута), client-smoke OK (10 слотов), `node --check` 6 файлов.
