# 1.0.91: client-split, фаза 3 — sync-card и modes

Третья фаза разбиения `client.js` (Task 6): главная карточка синхронизации и
режимы сессий вынесены из `index.mjs`; поведение 1:1.

## Модули

| Модуль | Строк | Содержимое |
|---|---|---|
| `sync-card.mjs` | 2037 | `makeSyncCard({h, React, S, primitives, icons, store, …})`: SyncCard, onboarding (карточка/шаги/команды/песочница/секреты, статусы/тона), ReserveProgress + phases/format, SyncFooterRow; диагностика/резерв/обновление/дубли/план/создание репозитория — внутри SyncCard 1:1 |
| `modes.mjs` | 1020 | `makeModes({…})`: SessionSyncMenuItem, SessionModeMenu, SessionModeToggle, LocalOnlyToast, localOnlyConfirmed/rememberLocalOnlyConfirmed, portalToBody, SessionModesSection |
| `index.mjs` | 6212 → 3289 строк | остались общие слоты/секции (DetailSection, SyncPanel/PageHeader, UpdateDialog, ErrorBoundary, Card/SaveRow/…), mutable-замыкания `draftOverride`/`touchedOverride`/`updateOverride`/`onboardingActions` и `SessionMenuItems` |

`client.js`: 359 442 → 354 008 байт (sha256 `16828dca…`), `tools/client-artifact.json`
обновлён (phase 1), guard 9/9 (в список модулей добавлены sync-card и modes).

## Паритет

- Перенос дословный: все 8 блоков байт-в-байт, кроме 3 замен на
  `cardHooks.draft()/touched()/update()` и обёртки `LOCAL_ONLY_CONFIRM_KEY`.
- Строковых литералов в собранном client.js: 5248 = 5248, отличий 0 → тексты,
  статусы, labels и CSS-ключи не менялись.
- client-smoke: те же 10 регистраций, `dshs-card dshs-sync-page`.

## Проверки

```
node tools/build-client.mjs            → 354008 Б, sha256 16828dca…
node tools/build-client.mjs --check    → client.js актуален
TAP-прогон test/*.test.mjs             → 487/487
node test/client-smoke.mjs / plugin-smoke.mjs → OK
```
