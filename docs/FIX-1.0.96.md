# 1.0.96: атомарный outbox и явная политика вытеснения (аудит 23, пункт 8)

Очередь операций больше не теряет записи молча и не бьётся при обрыве записи.

## Атомарность и восстановление

- `writeFileAtomic(file, text, {hooks})`: temp рядом → `fsync` → `rename`;
  при ошибке исходный файл цел, temp убирается. На Windows `rename` поверх
  занятого файла повторяется с паузой (~1,2 с суммарно).
- Битый/обрезанный JSON при чтении: карантин `bad-outbox-<ts>.json`, пустая
  очередь, `warning {code:'outbox-corrupt'}` + маркер `outbox-quarantine.json`;
  ничего не падает.
- Межпроцессный лок `outbox.lock` (stale 15 с) для записи/чтения/очистки.

## Политика вытеснения

- Лимит `OUTBOX_LIMIT = 100` (config `outbox.limit`/`outboxLimit`, env
  `DSH_SYNC_OUTBOX_LIMIT`); `OUTBOX_HARD_LIMIT = 5000` — только защита чтения.
- `mergeOutbox`: дедуп по `operationKey` (kind + sessionId/ids/ключ), свежая
  запись и max попыток.
- `planEviction`: сначала вытесняются самые старые **не-push** (`delete`/`mode`/
  `restore`), `push` — последними; если push всё же вытеснен, это видно в
  `kinds.push` и тексте предупреждения («эти изменения могут не попасть в
  зеркало»).
- Факт вытеснения пишется в `outbox-dropped.json` (`count`, `kinds`, `at`,
  накопительный `total`, ≤20 записей) — **молча ничего не теряется**.
- `last-run.json.outboxDropped {count,kinds,at}`, `status.outbox.dropped` и
  `status.lastRun.outboxDropped`; toast через `/notifications`. Набор ключей
  `/state` прежний (state-cache-тест зелёный).

## Проверки

```
node --import ./test/setup.mjs --test --test-concurrency=1 test/*.test.mjs → 516/516
client-smoke / plugin-smoke → OK
```

Новый `test/outbox-atomic.test.mjs` (16): атомарность и сбой rename (исходный
цел), kill-эмуляция недописанного temp, битый/обрезанный JSON → карантин,
дедуп, лимит, dropped-история/total, повторная запись, ограниченный размер файла
и истории, два процесса (50 enqueue при лимите 10: без перемешивания,
`dropped.total=40`), интеграция last-run/status/уведомления.

Живой прогон: 5 enqueue при лимите 3 → 3 операции в файле,
`dropped {count:1, kinds:{delete:1}, total:2}`; обрыв записи → 0 операций,
`outbox-corrupt`, карантинный файл и маркер на месте.
