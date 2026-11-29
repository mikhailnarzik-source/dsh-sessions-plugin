# 1.0.90: client-split, фаза 2 — store/profile/sessions

Вторая фаза разбиения `client.js` (Task 6): состояние, профиль и список сессий
вынесены из `index.mjs`; поведение 1:1.

## Модули

| Модуль | Строк | Содержимое |
|---|---|---|
| `store.mjs` | 61 | `INITIAL_SNAPSHOT`, `makeStore({React})`: listeners, getSnapshot, publish, notify, useSnapshot |
| `sessions.mjs` | 588 | `makeSessions({h, React})`: useSessionStates, requestSessionStatesRefresh, useTombstones, badgeOf, sessionLabel, sessionGroupSummary/Rows, SessionGroupsCounter, indicatorStateOf/Tip/TipId, placeIndicatorTip, syncCloudShape/MonitorShape, SessionSyncIndicator, SyncDot; внутренние label/INDICATOR-таблицы |
| `profile.mjs` | 411 | `makeProfile({h, React, S, refreshSessionStates})`: ProfileLayerSection, BROWSER_SETTING_KEYS, readBrowserSettingsSnapshot, applyBrowserSettings, BrowserSettingsBridge |

`index.mjs`: 7138 → 6212 строк. `client.js` (LF): 6937 → 7021 строк,
359 106 → 359 442 байта (+336 — обёртки фабрик), sha256 `f13c28e3…`.

## Что осознанно осталось в index

`getState/patch/subscribeState/usePluginStateSync/openDialog/closeDialog/
describeFailure/refreshSessions` — это внутренности встроенного плагина удаления
(`deleteClient`, изолирован, «сбой синхронизации не мешает удалению»), в общий
store не переносились. `SessionSyncMenuItem`, `SessionModesSection`, правила,
`DeletedSection`, карточка синхронизации/резерв — следующие фазы.

## Проверки

```
node tools/build-client.mjs                  → 359442 Б, sha256 f13c28e3…
node tools/build-client.mjs --check          → client.js актуален
node --import ./test/setup.mjs --test test/*.test.mjs   → 487/487
node test/client-smoke.mjs / plugin-smoke.mjs → OK
```

Паритет 1:1: перенесённые блоки sessions (24 020 симв.) и profile (17 453 симв.)
побайтово равны HEAD-версии; diff index — только импорты/обвязка/удаление
дублей/12 замен в `__test`. Parity-прогон: совпали exports и `__test`, labels
эффектов, 10 slot-регистраций, полный CSS (77 087 симв.), состояния и деревья
рендера `SessionSyncIndicator`. Guard расширен на store/sessions/profile
(«нет статического import react»), текстовые проверки не ослаблены.
