# 1.0.92: client-split, фаза 4 — правила, удалённые, delete-плагин

Четвёртая фаза разбиения `client.js` (Task 6): правила сессий, раздел удалённых
и встроенный плагин удаления вынесены из `index.mjs`; поведение 1:1.

## Модули

| Модуль | Строк | Содержимое |
|---|---|---|
| `rules.mjs` | 757 | `makeRules()`: RULE_*, состояние/verify, refresh, useSessionRules/useRulesVerify/useRulesDialogState, set/open/closeRulesDialog, rulesRowOf/IdsOf/FilterRows/VisibleRows/RowTitle, RuleBadge, emptyRuleDraft/draftFromRule/buildRulePayload, SessionRulesPanel/Dialog/DialogHost/MenuItem, SessionMenuItems |
| `deleted.mjs` | 180 | `makeDeleted()` → DeletedSection (tombstones/карантин/restore — UI; состояние в sessions.mjs) |
| `delete-plugin.mjs` | 831 | `createDeletePlugin(require)` — бывшая IIFE целиком: собственные React/createPortal, makeIcons/makePrimitives (prefix `dshsd`), CSS, 8 словарей, state/actions, inject/apply/__test |

`index.mjs`: 3290 → 1670 строк (140 105 → 62 481 симв.) — остались импорты,
вызовы фабрик, ленивая связка `getSessionSyncMenuItem`, слоты/секции и
`__test`-крючки. Дублей нет.

## Артефакт

`client.js`: 354 008 → 352 411 байт (LF), sha256 `ab1b5a9f…`;
`tools/client-artifact.json` обновлён (phase 1); guard 9/9 — в CLIENT_MODULES
добавлены rules/deleted/delete-plugin.

## Паритет 1:1

- Строковые литералы: пропало 0 уникальных; маркеры `dshsd-` 2=2, `dshs-` 447=447,
  `session-delete` 14=14, `dsh-sessions` 10=10.
- exports/`__test`/`deleteDialog.__test`: одинаковые наборы ключей и типы;
  getState/resetState/setState, relatedChildren/relatedSummary, RULE_*,
  buildRulePayload, draftFromRule, emptyRuleDraft — идентичны.
- Регистрации слотов (имена/id/key/order/label) и порядок эффектов — совпадают;
  деревья рендера SessionRulesPanel/MenuItem/Dialog/DialogHost/SessionMenuItems —
  побайтово равны.
- CSS/тексты delete-диалога не тронуты.

## Проверки

```
node tools/build-client.mjs            → 352411 Б, sha256 ab1b5a9f…
node tools/build-client.mjs --check    → client.js актуален
TAP-прогон test/*.test.mjs             → 487/487, 0 skipped
node test/client-smoke.mjs / plugin-smoke.mjs → OK
```
