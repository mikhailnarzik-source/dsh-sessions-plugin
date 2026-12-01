# Проекты «только приём» и проверка целостности после приёма

Документ описывает P0-3 (`pullOnly`-проекты) и P0-4 (сверка `logHash` после
приёма) плагина `dsh-sessions`. Версия плагина в этом изменении не менялась —
релиз 1.1.8 делает владелец задачи.

## 1. Зачем

Две машины держат разные зеркала одного локального проекта: дома основное
зеркало — домашнее, рабочее нужно только читать; на работе наоборот. Раньше
второе зеркало либо не подключалось (сессии не видны), либо подключалось как
обычный проект — и push отправлял в него локальные сессии, дублируя данные.

`pullOnly` отделяет направление обмена от самого проекта:

- проект **принимается**: pull, план и статус видят его как обычно;
- проект **не отправляется**: push его пропускает, пометку нельзя обойти
  случайной синхронизацией;
- несколько проектов могут смотреть на один локальный путь: один writable,
  остальные `pullOnly`.

## 2. Конфигурация

`~/.dsh/dsh-sync.json`:

```json
{
  "projects": {
    "deepseek-harness": { "path": "E:\\DeepSeek Harness", "title": "deepseek-harness" },
    "harness": { "path": "E:\\DeepSeek Harness", "title": "harness", "pullOnly": true }
  }
}
```

Обратная совместимость: нет поля `pullOnly` — проект writable (`false`).

**Валидация.** В `lib/config.mjs` — `validateProjects(config)`: на один
локальный путь (`samePath`, без учёта регистра на Windows) допускается максимум
один writable-проект. Нарушение — понятная ошибка вида:

```
проекты «harness» и «second» указывают на один локальный путь E:\DeepSeek Harness,
но отправлять в него может только один: пометьте второй проект как pull-only
(dsh-sync project add second --path "E:\DeepSeek Harness" --pull-only) или удалите его
```

Проверка вызывается:

- из `dsh-sync project add` (CLI) — до сохранения конфига;
- из маршрута сохранения настроек `POST /api/dsh-sync/config` (index.js) — до
  `saveConfig`; при этом существующие проекты не теряются (форма редактирует
  основной проект, pullOnly-алиасы сохраняются);
- из `pushProjects` — то есть из push. План/приём (`pull`, `plan`,
  `status`) валидацию не требуют: читать можно из любого числа зеркал.

## 3. Где в коде

| Что | Файл |
|---|---|
| Хелперы `isPullOnlyProject`, `projectEntries`, `primaryProjectEntry`, `projectSummaries`, `validateProjects` | `lib/config.mjs` |
| `selectedProjects(config, filter, direction)`, `pushProjects`, `pullProjects`, `PROJECT_DIRECTIONS` | `lib/plan-utils.mjs` |
| push: `pushProjects` + `summary.pullOnlySkipped` | `lib/sync.mjs` |
| pull: `pullProjects` + дедупликация «одна сессия из двух зеркал одного пути» (`writtenThisRun`) | `lib/sync.mjs` |
| план: явное направление `all` | `lib/plan.mjs` |
| CLI `project add --pull-only`, `project list`, `status` | `cli.mjs` |
| `/state`: `config.projects` (id, path, title, pullOnly) и `config.pullOnly`; сохранение настроек; подхват проектов из зеркала (лишний проект того же пути — pullOnly); `last-run.verify` | `index.js` |
| карточка «Хранилище»: чекбокс и список проектов | `src/client/sync-card.mjs` (артефакт — `client.js`, сборка `node tools/build-client.mjs`) |
| сверка и карантин | `lib/verify.mjs`, `lib/sync.mjs` |

## 4. Приём из pullOnly-проекта и рабочие пространства

Принятые сессии пишутся в тот же локальный bucket по `path`, что и writable-
проекта (`sessions/<projectKey(path)>/<id>/…`). План привязки
(`planWorkspace`, `lib/workspace.mjs`) сопоставляет `projectId` из зеркального
`workspace.json` с `config.projects[projectId].path` и находит локальный
workspace по пути; обе пачки (своя и pullOnly) попадают в `pendingAttach`
одного локального workspace. Тест на фикстуре: локальный workspace `E:\X`,
два зеркала (`home`, `work`) — после pull все `sessionIds` в `pendingAttach`.

Если один и тот же лог встречается в двух зеркалах одного пути (типичный случай
после миграции на `pullOnly`), он импортируется один раз; вторая копия
считается `unchanged`.

## 5. Проверка целостности после приёма (P0-4)

Источник правды — `logHash` (sha256 байтов лога) в
`sessions/<проект>/<сессия>/session.json`, который пишет `writeCatalog` при
отправке.

Порядок в pull:

1. лог импортируется/обновляется только в ветках «новый импорт», «fast-forward
   обновление» и «создать форк»;
2. перед записью `checkIncomingIntegrity` читает `logHash` из зеркального
   `session.json`;
3. если хеша нет (старое зеркало) — `verify.skipped += 1`, запись продолжается;
4. если хеш есть — sha256 байтов лога из зеркала сравнивается с ожидаемым;
5. при расхождении: сессия не считается принятой (`imported`/`updated` не
   растут), в рабочий стор ничего не пишется, повреждённая копия уходит в
   `~/.dsh/dsh-sync/verify-quarantine/<проект>/<сессия>/`
   (`session.v4.jsonl.zstd` + `verify.json`), в summary добавляется
   предупреждение и запись `verify.mismatched`.

`summary.verify` (новое поле, аддитивное):

```json
{
  "checked": 1,
  "ok": 0,
  "skipped": 0,
  "mismatchedCount": 1,
  "mismatched": [
    { "id": "session-…", "projectId": "harness", "expected": "…", "actual": "…", "size": 123 }
  ],
  "warnings": ["лог из зеркала повреждён (нет совпадения с logHash) — сессия не принята: …"],
  "quarantined": [{ "id": "session-…", "projectId": "harness", "dir": "…\\verify-quarantine\\harness\\session-…" }]
}
```

Блок попадает в `last-run.json` (panels/sync_status) и в журнал запусков.
Карантин проверки — локальный, не зеркальный `_deleted`: восстанавливать
повреждённую копию некуда, это улика для разбора.

## 6. CLI

```powershell
dsh-sync project add harness --path "E:\DeepSeek Harness"
dsh-sync project add deepseek-harness --path "E:\DeepSeek Harness" --pull-only
dsh-sync project list        # «· только приём (pull-only)»
dsh-sync status              # счётчики по проектам + пометка + расхождения logHash
dsh-sync pull                # принимает из обоих
dsh-sync push                # отправляет только в writable-проект
dsh-sync verify              # отдельная сверка всех логов зеркала с logHash
```

`push` с фильтром `--project <pullOnly-id>` завершается понятной ошибкой:
«проект … помечен «только приём» (pull-only): отправка в него запрещена».

## 7. Тесты

| Файл | Что проверяет |
|---|---|
| `test/plan-utils.test.mjs` | направления `push`/`pull`/`all`, `pushProjects`/`pullProjects`, `validateProjects` (один writable на путь, pullOnly-алиасы, ошибка второго writable) |
| `test/pull-only.test.mjs` | push не обходит pullOnly и пишет `pullOnlySkipped`; pull обеих пачек в один bucket + `pendingAttach` существующего workspace; дедупликация одинаковой сессии из двух зеркал; CLI `--pull-only`, `project list`, ошибка второго writable без сохранения конфига; битый лог (тот же размер) не импортируется → карантин + `summary.verify`; битое обновление не затирает здоровую копию; без `logHash` — пропуск без ошибки |
| `test/verify.test.mjs` | `readMirrorLogHash`, карантин повреждённой копии (`verify.json`) |
| `test/state-cache.test.mjs` | формат `/state`: новые аддитивные поля `config.projects`, `config.pullOnly` |
| `test/client-render.test.mjs` | чекбокс «Только принимать (pull-only)» и список проектов с пометкой «только приём» |

Полный прогон: `node --import ./test/setup.mjs --test --test-concurrency=1
test/*.test.mjs`; сборка клиента: `node tools/build-client.mjs`.

## 8. Ограничения

- `pullOnly` — это направление обмена, а не «проект только для чтения»: pull в
  такой проект работает как обычно (сессии принимаются и могут обновляться).
- Пометка не мешает удалению по меткам и профильному слою: они общие для
  устройства. Ограничение — только на отправку сессий.
- Для проверки целостности нужно, чтобы `logHash` был записан в зеркале (это
  делает эта же версия плагина при отправке). Старые зеркала без хеша
  проверяются пропуском, а не ошибкой.
- Карантин проверки не чистится автоматически: это улика. Разбирать вручную.
- UI: в карточке «Хранилище» можно править пометку только основного проекта;
  дополнительные pullOnly-алиасы добавляются CLI-командой `project add
  --pull-only` и видны в списке «Проекты в настройках».
