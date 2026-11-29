# 1.0.87: производные имена субагентов (Task 4 из передачи 29.11)

Убирает строки «Ты работаешь в…» из списков: у субагентов без собственного
названия появляется понятное производное имя.

## Правило

`deriveSubagentTitle({ title, firstMessage, parentTitle, siblingIndex, createdAt })`:

- если название осмысленное — не трогаем (`undefined`);
- пустое/`fallback`/служебный промпт («Ты работаешь в…», «Ты — …»,
  «Ты выполняешь…») →
  - с известным родителем: `<Родитель> · задача N`;
  - без родителя: `субагент N · YYYY-MM-DD` (без даты — `субагент N`).
- N = порядковый номер среди детей по `createdAt` (затем по id).

`deriveSubagentTitles(entries)` нумерует детей и промптовых сирот, ищет название
родителя вверх по цепочке, не мутирует вход и не подставляет производное имя в
родителя (нет «X · задача 1 · задача 2»).

## Где применено

- `index.js` → `sessionStates`: до группировки, только `title` и
  `titleSource='derived'`; `rawTitle`, `parentSession`, `groupId/children` не
  меняются, формат строки `/sessions` прежний.
- `lib/catalog.mjs` → `writeCatalog`: производные имена только в витрине
  `index.md`; `session.json`, `lineageKey`/`contentHash` хранят исходное название.

## Проверки

```
node --check lib/titles.mjs lib/catalog.mjs index.js
node --import ./test/setup.mjs --test test/*.test.mjs   → 470/470
node test/plugin-smoke.mjs                              → OK
```

Новый `test/titles-derived.test.mjs` (7): 4 кейса правила, нумерация/корневые,
интеграция `/sessions` (нет строк `^Ты работаешь в…`, структура групп не
изменилась), витрина каталога против `session.json`.
