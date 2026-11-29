# 1.0.97: дедупликация plan.mjs ↔ sync.mjs (аудит 23, пункт 6)

Убран второй движок: общие хелперы плана и синхронизации живут в одном модуле.

## Что сделано

Новый `lib/plan-utils.mjs` (156 строк), из `lib/plan.mjs` и `lib/sync.mjs`
удалены все копии. Циклов импортов нет (plan-utils зависит от `store.mjs` и
`session-groups.mjs`).

| Дубль | Решение |
|---|---|
| `headerOf`, `groupsOf` | слито один-в-один |
| `relationOf` | слито как `logRelation(local, mirror)`; порядок аргументов нормализован |
| `selectedProjects` | слито; битый конфиг теперь даёт `[]` в обоих движках, а не TypeError в sync |
| сравнение версий (inline vs `compareVersions`) | слито: `numericVersionDiff` + `compareVersions` (sync реэкспортирует публичный API) |
| `childrenIndex` vs `mergeChildren` (сверх аудита) | слито в `mergeChildren(...views)` |

Намеренно оставлено: проверка формата зеркала у плана (`meta.dsh.format`) и
push/pull (`readMirrorFormat()` с fallback) — разное поведение на старых
зеркалах, зафиксировано комментарием; сводка плана внутри push (отчёт прогона,
не план «Проверить»); plan-only хелперы.

Вне области: третья копия `compareVersions` в `onboarding.mjs`, четыре
`buildSessionGroups` в `index.js` — кандидаты следующих фаз.

## Строки

`lib/plan.mjs`: 439 → 382 (−57); `lib/sync.mjs`: 3196 → 3125 (−71);
`lib/plan-utils.mjs`: 156 (новый).

## Тесты

- Golden `test/fixtures/plan-golden.json` — 21 сценарий (локально/зеркало/новее/
  конфликт/удаления/группы/формат/версии/пре-релиз…). Эталон снят с `git HEAD`
  до выноса и **байт-в-байт** совпал после (sha256 `903f7d28…`).
- `test/plan-golden.test.mjs` (7): golden, формат плана и корзин, точные размеры,
  CLI `plan`, JSON дочернего `sync-child plan` = `buildPlan` (то, что host отдаёт
  по `/plan`).
- `test/plan-utils.test.mjs` (9): каждый хелпер, битые логи, сторожевой тест —
  копии не вернулись в движки.
- `plugin-smoke` расширен: `/api/dsh-sync/plan` отдаёт все 7 корзин и поля
  `action/readOnly/mode/deletions/deletionCount/deletionIds/duplicates/
  duplicateCount/projects/warnings`.

```
node --import ./test/setup.mjs --test --test-concurrency=1 test/*.test.mjs → 532/532
client-smoke / plugin-smoke / check:client → OK
```
