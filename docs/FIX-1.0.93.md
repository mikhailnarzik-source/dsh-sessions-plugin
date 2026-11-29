# 1.0.93: client-split, фаза 5 — каркас и документы (итог проекта)

Финальная фаза разбиения `client.js` (Task 6). `index.mjs` стал каркасом,
документация обновлена, поведение не изменилось.

## Итог структуры

| Модуль | Строк | Роль |
|---|---|---|
| `index.mjs` | **262** (было 1671) | loader-шапка, импорты, `makeRuntime`/`makeSyncCard`/`makeShell`/`makeSections`, `ctx.effect`/`ctx.slots`, `exports.apply/inject/NS/__test` |
| `runtime.mjs` | 361 | тема/стили, store, sessions, profile, rules, deleted, modes, delete-plugin + действия страницы |
| `shell.mjs` | 427 | Card, SaveRow/SaveBadge, ReserveStatusBadge, SectionAccordion, Collapsible, PlanBucket, ProgressRow/SyncProgress, SyncArrows/SyncPageHeader, ErrorBoundary |
| `sections.mjs` | 581 | DetailSection, SyncPanel, UpdateDialog, SyncToasts, SyncHeaderBadge/SyncPopover, SyncSidebarIcon |
| `test-api.mjs` | 218 | сборка `exports.__test` (78 крючков, `deleteDialog`) |

Ранее вынесены: constants, api, format, locale, styles, icons, primitives, store,
sessions, profile, sync-card, modes, rules, deleted, delete-plugin. Все новые
модули ≤ 700 строк, крупнейшие — sync-card (2037) и modes (1020).

## Артефакт

`client.js`: 352 411 → 352 724 байта (+313, +0,09 %), 7 361 строка,
sha256 `9981f4e2…`; ровно один `window.__ModuleLoader__.load(`; статических
`import … from 'react'` нет; `require("react")` — 2 (основной код и
изолированный delete-плагин).

## Паритет 1:1

Совпали: exports/`__test`/`deleteDialog.__test` (ключи, типы, порядок),
10 регистраций слотов (name/key/id/order/label/locale/inject), 13 эффектов в том
же порядке, словари `dshSync` en/ru, `BASE_CSS` побайтово, деревья рендера
10 слотовых + 11 компонентов `__test` (21 дерево), мультимножества строковых
литералов (4404) и классов (`dshs-*` 447, `dshsd-*` 2).

## Документы

- `README.md` — раздел «Структура клиента и сборка» (модули, esbuild, guard,
  команды `build:client`/`check:client`/`test:client`).
- `docs/DETAIL.md` — таблица 20 модулей, зависимости, сборка, «как менять».
- `docs/CLIENT-SPLIT-DESIGN.md` — статус фазы 5 и «Итог проекта».
- `test/client-build.test.mjs` — в `CLIENT_MODULES` добавлены shell/sections/
  runtime/test-api (guard 9/9).

## Проверки

```
node tools/build-client.mjs --check    → client.js актуален: 9981f4e2… (352724 байт)
TAP-прогон test/*.test.mjs             → 487/487, 0 skipped
node test/client-smoke.mjs / plugin-smoke.mjs → OK (10 слотов; 33 маршрута)
```

Итог проекта: 6 релизов (1.0.89–1.0.93), один артефакт по контракту DSH,
`index.mjs` 7878 → 262 строки, сборка и guard защищают от расхождения.
