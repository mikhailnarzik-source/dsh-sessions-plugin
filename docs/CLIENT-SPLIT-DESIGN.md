# Проектирование разбиения `client.js` (аудит Task 6, пункт 2)

Документ — только проект. Код не менялся; цель — согласовать архитектуру до
правок, потому что клиент плагина загружается одним артефактом.

## Статус: фаза 0 и фаза 1 выполнены (29.11.2026)

Фаза 0 (инструменты и guard) — `tools/build-client.mjs`, `tools/client-artifact.json`,
`test/client-build.test.mjs`, devDependency `esbuild 0.25.12`, скрипты
`build:client`/`check:client`/`test:client`; 484/484.

Фаза 1 (листья в модулях) — релиз **1.0.89**:

- `src/client/`: `constants.mjs`, `api.mjs`, `format.mjs`, `locale.mjs`,
  `styles.mjs` (makeStyles + весь базовый CSS), `icons.mjs` (makeIcons(h)),
  `primitives.mjs` (makePrimitives({h, createPortal, React, prefix, CloseIcon})),
  `index.mjs` (loader + остальной код).
- Листья не делают статический `import 'react'` (require доступен только внутри
  factory) — React передаётся фабриками; guard это проверяет.
- `client.js`: 8205 → 6937 строк, 391 685 → 359 106 символов (−8,3 %);
  `tools/client-artifact.json` → `phase: 1`.
- `tools/build-client.mjs` получил `banner`, LF-нормализацию хэша и временный
  файл рядом с артефактом (иначе rename C:→E: давал `EXDEV`).
- `test/client-build.test.mjs` (9): loader-контракт, шапка, хэш+bytes, конфиг,
  наличие модулей, отсутствие статического import react, пересборка байт-в-байт,
  `--check`, toolchain-smoke.
- Проверки: `check:client` зелёный, 487/487 тестов, client-smoke/plugin-smoke OK,
  паритет 1:1 (78 крючков `__test`, 10 слотов, CSS и деревья рендера).

Дальше — фаза 2: `store` + `profile` + `sessions` (список, группы, индикатор);
затем `sync-card/modes`, `rules/deleted/delete-plugin`, чистка.

## Статус: фаза 2 выполнена (29.11.2026) — релиз 1.0.90

- `src/client/store.mjs` (61) — `makeStore({React})`: listeners, getSnapshot,
  publish, notify, useSnapshot.
- `src/client/sessions.mjs` (588) — `makeSessions({h, React})`: useSessionStates,
  tombstones, badgeOf/sessionLabel, группы, индикатор (svg/подсказка), SyncDot.
- `src/client/profile.mjs` (411) — `makeProfile({h, React, S, refreshSessionStates})`:
  ProfileLayerSection, browser-settings мост.
- `index.mjs`: 7138 → 6212 строк; `client.js`: 359 106 → 359 442 байта
  (+336 — обёртки), sha256 `f13c28e3…`.
- Осознанно остались: внутренности встроенного delete-плагина (getState/patch/
  subscribeState/dialog/refreshSessions — изолированы), `SessionSyncMenuItem`,
  `SessionModesSection`, правила, `DeletedSection`, карточка/резерв — фазы 3–4.
- 487/487 тестов (TAP-прогон), guard 9/9, client-smoke/plugin-smoke OK;
  паритет 1:1 по exports/`__test`/CSS/слотам/деревьям рендера.

## Статус: фаза 3 выполнена (29.11.2026) — релиз 1.0.91

- `src/client/sync-card.mjs` (2037) — `makeSyncCard({…})`: SyncCard, onboarding
  (карточка/шаги/команды/песочница/секреты), ReserveProgress, SyncFooterRow;
  диагностика/резерв/обновление/дубли/план/создание репозитория внутри SyncCard.
- `src/client/modes.mjs` (1020) — `makeModes({…})`: SessionSyncMenuItem,
  SessionModeMenu/Toggle, LocalOnlyToast, localOnlyConfirmed, portalToBody,
  SessionModesSection.
- `index.mjs`: 6212 → 3289 строк; `client.js`: 359 442 → 354 008 байт,
  sha256 `16828dca…`; guard 9/9 (модули sync-card/modes включены).
- Паритет: 8 блоков байт-в-байт (кроме 3 замен `cardHooks` и обёртки
  `LOCAL_ONLY_CONFIRM_KEY`); строковых литералов в артефакте 5248 = 5248,
  отличий 0; client-smoke — те же 10 регистраций.

Дальше — фаза 4: `rules` (SessionRulesPanel/Dialog/Host/MenuItem, RULE_*),
`deleted` (DeletedSection, tombstones/restore) и встроенный delete-плагин.

## Статус: фаза 4 выполнена (29.11.2026) — релиз 1.0.92

- `src/client/rules.mjs` (757) — `makeRules()`: панель/диалог/меню правил, хуки
  verify/dialog, RULE_*, rule-хелперы, SessionMenuItems.
- `src/client/deleted.mjs` (180) — `makeDeleted()` → DeletedSection (UI
  tombstones/карантина/восстановления; состояние — в sessions.mjs).
- `src/client/delete-plugin.mjs` (831) — `createDeletePlugin(require)`: бывшая
  IIFE целиком (собственные React/portal, примитивы/иконки, CSS, словари,
  state/actions, inject/apply/__test), изоляция сохранена.
- `index.mjs`: 3290 → 1670 строк (62 481 симв.); `client.js`: 354 008 →
  352 411 байт, sha256 `ab1b5a9f…`; guard 9/9 (модули добавлены).
- Паритет: пропало 0 строковых литералов, `dshsd-` 2=2, `dshs-` 447=447,
  `session-delete` 14=14; exports/`__test`/`deleteDialog.__test` идентичны;
  слоты/порядок эффектов/деревья рендера — побайтово.

Дальше — фаза 5 (выполнена, см. ниже).

## Статус: фаза 5 выполнена (29.11.2026) — итог 1.0.93

- `src/client/runtime.mjs` (361) — `makeRuntime({ h, React, createPortal, require })`:
  тема и стили (`themeScheme`, `makeStyles`), store, сессии, профиль, правила,
  «Удалённые», режимы, встроенный delete-плагин и действия страницы
  (`refresh`/`save`/`run`, шаги онбординга) — всё, что не зависит от `ctx`.
- `src/client/shell.mjs` (427) — `makeShell({ h, React, S, t, refresh, CollapsedItem })`:
  Card, SaveRow/SaveBadge, ReserveStatusBadge, SectionAccordion, Collapsible,
  PlanBucket, ProgressRow/SyncProgress, SyncArrows/SyncPageHeader, ErrorBoundary.
- `src/client/sections.mjs` (581) — `makeSections({ … })`: DetailSection,
  SyncPanel, UpdateDialog, SyncToasts, SyncHeaderBadge/SyncPopover,
  SyncSidebarIcon и константы уведомлений.
- `src/client/test-api.mjs` (218) — `makeTestApi({ store, hooks, sessions, rules,
  modes, icons, deleteClient })`: сборка `exports.__test` (78 крючков, включая
  `deleteDialog`).
- `src/client/index.mjs`: 1671 → **262** строки (10 432 символа) — loader-шапка,
  импорты, `makeRuntime`/`makeSyncCard`/`makeShell`/`makeSections`, регистрации
  `ctx.effect`/`ctx.slots`, `exports.apply/inject/NS/__test`.
- `client.js`: 352 411 → **352 724** байта (+313, +0,09 %), 7 210 → 7 361 строка;
  sha256 `9981f4e2…`; `tools/client-artifact.json` обновлён (`phase: 1` — это
  схема guard-а, номер фазы в нём не меняется).
- Тестовые подмены (`draftOverride`/`touchedOverride`/`updateOverride`/
  `reserveProgressComponent`/`onboardingActions`) сведены в один объект `hooks`
  в index.mjs; поведение прежнее.
- Паритет 1:1 (оба артефакта исполнены в одинаковом фейковом окружении):
  exports/`__test`/`deleteDialog.__test` — те же ключи и типы, 10 регистраций с
  теми же name/key/id/order/label/locale/inject, 13 эффектов в том же порядке,
  словари `dshSync` en/ru, BASE_CSS побайтово, деревья рендера 10 слотовых
  компонентов и 11 компонентов `__test` (21 дерево) совпадают, мультимножества
  строковых литералов (4404) и CSS-классов (`dshs-*` 447, `dshsd-*` 2) равны,
  неявный `detailState` сохранён.
- Проверки: `build-client`, `--check` (`9981f4e2…`), guard 9/9 на 20 модулях,
  TAP 487/487, client-smoke (10 регистраций), plugin-smoke OK; в артефакте
  ровно один loader-вызов, статических `import 'react'` нет.
- README.md и docs/DETAIL.md получили раздел «Структура клиента и сборка».

## Итог проекта

Пять фаз, пять релизов 1.0.89–1.0.93. `index.mjs` 7138 → 262 строк, крупные
модули ≤ 2037 строк (`sync-card`), сборочный guard и `--check` в CI-режиме,
документация структуры клиента — в README и DETAIL. `client.js` остаётся одним
артефактом, контракт loader-а не менялся.

## 1. Факты

Состояние **до** разбиения (релиз 1.0.88), оставлено как история решения.

| Что | Значение |
|---|---|
| `client.js` | 7 878 строк, один файл, 84 функции верхнего уровня |
| Контракт загрузки | `window.__ModuleLoader__.load({ id: 'dsh-sessions', factory: (require) => { … return module.exports } })` |
| Внешние модули | только `require('react')` и `require('react-dom')` (по два места — в основном коде и во встроенном плагине удаления) |
| `dsh.client.inject` | список **host-модулей**, доступных через `require` (`@deepseek-ai/dsh-client-connection`, `…-locale`, `…-ui-plugin-manager`, `…-ui-slots`, `…-ui-workspace`); это не файлы нашего клиента |
| Экспорт | `exports.apply`, `exports.inject`, `exports.NS`, `exports.__test` |
| Тесты | `test/client-smoke.mjs` исполняет артефакт в vm; `test/client-render.test.mjs`, `test/m0-*.test.mjs`, `test/m6-ui.test.mjs` читают как исходник (grep по строкам), так и `__test` |
| Встроенный плагин удаления | строки ~7011–7878: отдельная IIFE `deleteClient` со своим React/portal, своим CSS и `__test` |
| BOM | package.json — без BOM; `client.js` тоже без BOM (важно для loader) |

Один файл — не ошибка контракта: DSH ожидает именно один browser-артефакт
плагина. Разбиение = **внутренняя структура исходников + сборка**, артефакт
остаётся один.

## 2. Варианты

| Вариант | Суть | Плюсы | Минусы |
|---|---|---|---|
| **A. esbuild-сборка (рекомендую)** | `src/client/*.mjs` → `client.js`; esbuild pinned devDependency; собранный артефакт коммитится | настоящие ES-модули с областями видимости, tree-shaking не нужен, быстрый (~50 мс), один артефакт, ноль изменений контракта DSH | нужен `pnpm install` для сборки; артефакт — генерируемый файл, нужен guard от расхождения |
| B. Много файлов через `dsh.client.inject` | попытка отдать несколько файлов | — | `inject` — это host-модули, не наши файлы; контракт не поддерживает. **Отклонено** |
| C. Конкатенация фрагментов без бандлера | `src/client/01-*.js`… в фиксированном порядке склеиваются в `client.js` | без зависимостей, офлайн | общая область видимости, порядок критичен, «модули» только визуально; хуже A по изоляции. Резерв, если сборка недоступна |
| D. Динамический `import()` | разбить на чанки и грузить по требованию | ленивая загрузка | нет доступа к файлам из loader, офлайн-ограничения, лишняя сложность. **Отклонено** |

Решение: **A**, с fallback на C только если esbuild нельзя поставить в окружении.

## 3. Целевая структура

```
src/client/
  index.mjs            # entry: loader, сборка фабрик, регистрации слотов, exports
  constants.mjs        # NS, пути /api/dsh-sync/*, лимиты, ключи localStorage
  api.mjs              # post/json, explain(), таймауты, заголовки
  format.mjs           # formatBytesShort, formatMbValue, даты, shortSessionId
  store.mjs            # getState/patch/subscribe, usePluginStateSync, polling
  locale.mjs           # словарь dshSync + хелпер t()
  styles.mjs           # базовые CSS-строки (каркас, кнопки, чипы)
  icons.mjs            # clear/drag/cloud/monitor/trash/close/warning, ShieldIcon
  primitives.mjs       # Button, Modal, RelatedList, ToggleIcon, CollapsedItem
  sync-card.mjs        # SyncCard, SyncFooterRow, ReserveProgress, setup/обновление
  profile.mjs          # ProfileLayerSection, BrowserSettingsBridge, read/apply snapshot
  sessions.mjs         # useSessionStates, SessionSyncIndicator, группы, badgeOf
  modes.mjs            # SessionModeMenu/Toggle, LocalOnlyToast, миграция
  rules.mjs            # SessionRulesPanel/Dialog/Host/MenuItem, RULE_*
  deleted.mjs          # DeletedSection, quarantine/restore, tombstones
  delete-plugin.mjs    # встроенный плагин удаления (IIFE → ES-модуль)
  runtime.mjs          # makeRuntime: тема/стили, store, sessions, profile, rules,
                       #   deleted, modes, delete-plugin и действия вне ctx (фаза 5)
  shell.mjs            # makeShell: каркас (Card, SaveRow, аккордеоны, шапка) (фаза 5)
  sections.mjs         # makeSections: страница, плашка, уведомления (фаза 5)
  test-api.mjs         # makeTestApi: exports.__test из ссылок модулей (фаза 5)
```

Правила:

- Никаких циклических импортов: `constants`/`format`/`api` — листья; `store`
  зависит от `api`; `runtime` собирает базовые фабрики и действия; `shell`
  отдаёт каркас, `sync-card` и `sections` — крупные блоки; `sections` может
  брать из `shell` подписи хранилищ и ProgressRow, обратной зависимости нет;
  `index` — только сборка (`runtime` → `shell` → `sync-card` → `sections`).
- CSS остаётся строками в JS (loader не даёт отдельный CSS-контракт):
  базовые стили в `styles.mjs`, локальные — рядом с компонентом, вставляются тем
  же способом, что сейчас (React-элемент `<style>`/`ctx.effect`).
- `__test` не раздувается: `test-api.mjs` собирает крючки из готовых объектов
  `runtime` (store/sessions/rules/modes/icons/deleteClient); подмены для тестов
  живут в одном объекте `hooks` в `index.mjs`, экспорт `deleteDialog` остаётся
  совместимым.
- Общие хелперы (`h`, `createPortal`, `explain`, `formatBytes`) живут в одном
  месте; дубли, найденные при переносе, удаляются.
- `index.mjs` (262 строки): loader-шапка, импорты, вызовы фабрик, регистрации
  `ctx.effect`/`ctx.slots`, `exports.apply/inject/NS/__test` — без компонентов и
  без сетевых действий.

## 4. Сборка и защита от расхождения

`package.json` (плагина, не профиля):

```json
"scripts": {
  "build:client": "node tools/build-client.mjs",
  "test:client": "node test/client-build.test.mjs"
},
"devDependencies": { "esbuild": "0.25.12" }
```

`tools/build-client.mjs`:

```js
await build({
  entryPoints: ['src/client/index.mjs'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  external: ['react', 'react-dom'],
  outfile: 'client.js',
  charset: 'utf8',
  legalComments: 'none',
  logLevel: 'warning',
})
```

- `external` обязателен: React берётся из таблицы модулей страницы, второй React
  недопустим.
- Собранный `client.js` **коммитится**: установка плагина из GitHub не ставит
  devDependencies, поэтому сборка не может быть шагом установки.
- Guard `test/client-build.test.mjs`: собирает во временный файл и сравнивает
  SHA-256 с закоммиченным `client.js` (LF-нормализация), проверяет отсутствие BOM
  и начало `window.__ModuleLoader__.load(`. Если исходники изменили, а артефакт
  не пересобрали — тест красный. Это заменяет «ручное» доверие.
- Тесты, которые сейчас грепают `client.js` как текст (`m0-a`, `m6-ui`,
  `client-render`), переводятся на импорт `src/client/*` через `__test` или на
  проверку собранного артефакта после сборки — постепенно, по фазам.

## 5. Фазы миграции (каждая — отдельный релиз с тестами)

| Фаза | Что | Риск | Критерий |
|---|---|---|---|
| 0 | `tools/build-client.mjs`, guard, `npm run build:client` даёт байт-в-байт текущий `client.js` (с точностью до обёртки) | низкий | guard зелёный, 478 тестов, релиз 1.0.89 |
| 1 | Листья: `constants`, `api`, `format`, `locale`, `icons`, `styles`, `primitives` | низкий | те же рендеры, client-smoke, скриншоты |
| 2 | `store` + `profile` + `sessions` (список, группы, индикатор) | средний | индикатор/снимок/группы: golden-тесты |
| 3 | `sync-card` + `modes` (самая большая карточка) | средний | все действия карточки, прогресс, отмена |
| 4 | `rules` + `deleted` + `delete-plugin` (вынести встроенный плагин) | высокий | меню/диалоги/удаление, restore, `deleteDialog.__test` |
| 5 | Удалить мёртвый код, обновить README/DETAIL, стабилизировать guard | низкий | **выполнено:** `index.mjs` 262 строки; модули: `sync-card` 2037, `modes` 1020, `delete-plugin` 832, `rules` 758, `sections` 581 — остальные меньше |

После каждой фазы: `npm run build:client`, полный прогон тестов (478+),
`plugin-smoke`, `client-smoke`, живой DSH (перезапуск — вручную), скриншот
«Сессии» и «Расходы» на 1280/1024/768/480.

## 6. Риски и как их снимаем

1. **Скрытые замыкания и порядок инициализации.** В одном файле функции видят
   друг друга и общий mutable-state. При выносе — явные импорты и один
   `store`; циклические зависимости ловит `esbuild` (ошибка сборки) и
   `madge`/`dependency-cruiser` при желании. Начинаем с листьев.
2. **Двойной React.** `external: ['react','react-dom']`; тест: в артефакте нет
   `createElement` из второго React/UMD.
3. **Генерируемый артефакт в git.** Guard по хэшу + правило в AGENTS: не
   править `client.js` руками после фазы 1; только `npm run build:client`.
4. **Тесты, читающие исходник как текст.** Их ~5 файлов; переводим на
   `__test`/собранный артефакт в фазах 1–5, список фиксируем в PR каждой фазы.
5. **BOM/EOL.** Сборка `charset:'utf8'`, артефакт без BOM, LF; guard проверяет
   оба условия (уже есть manifest-bom тест для package.json).
6. **Размер и производительность.** Один артефакт остаётся; esbuild IIFE не
   добавляет рантайма; рост — только комментарии/имена.
7. **Установка из GitHub.** Артефакт в репозитории; `devDependencies` в
   package.json не устанавливаются при `plugin_manager install` — проверено
   поведением pnpm-профиля; сборка только локально/CI.

## 7. Оценка

| Работа | Оценка |
|---|---|
| Фаза 0 (сборка+guard) | 0,5 дня |
| Фазы 1–2 | 1–1,5 дня |
| Фаза 3 | 1 день |
| Фаза 4 | 1,5–2 дня (встроенный плагин удаления) |
| Фаза 5 + документация | 0,5 дня |
| Итого | ~5–6 рабочих дней, 5 релизов (1.0.89–1.0.93) |

## 8. Что НЕ делаем в этом проекте

- Не меняем контракт `dsh.client.inject` и не просим DSH о multi-file loader.
- Не переносим CSS в отдельные файлы (нет контракта; риск мигания стилей).
- Не трогаем host-часть (`index.js`, `lib/*`) — там своё разбиение по аудиту.
- Не включаем минификацию: читаемость артефакта важнее пары КБ, плагин локальный.
