# 1.1.0: подписи кодов — из host, а не из клиента (аудит 23, пункт 9)

Клиент больше не хранит собственные реестры подписей: host отдаёт словари
`labels` в `/state`, клиент только показывает. Смена подписи на host видна без
релиза клиента.

## Контракт

`GET/POST /state` → аддитивное поле `labels` (13 групп): `deletionReasons`,
`deletionAuthors`, `modes`, `badges` (label+tone), `titleSources`,
`reserveStatuses`, `reservePhases`, `quarantine`, `ruleSources`, `rulePresets`,
`onboardingStatuses`, `backends`, `sessionTitles`. Коды-ключи берутся из
модулей-владельцев (`TOMBSTONE_REASONS`, `SESSION_BADGE_CODES`, `TITLE_SOURCES`,
`RULE_SOURCES`, `ONBOARDING_STATUSES`), поэтому новый код без подписи ловится
тестом полноты.

Неизвестный код клиент показывает самим кодом; при старом host без поля
`labels` остаётся единственный короткий fallback («Без названия»).

## Удалено

Host: switch в `reasonLabel`, `RULE_PRESET_LABELS`, `SECONDARY_INIT_PHASES`,
литеральные статусы в `readSecondaryInitStatus` — подписи только в
`lib/labels.mjs`.

Клиент: `DELETED_REASON_LABELS`, `DELETED_BY_LABELS`, `SESSION_BADGES`,
`RULE_PRESETS` (label/hint), `RULE_SOURCE_LABELS`, `RESERVE_PHASES`,
`ONBOARDING_STATUS_LABELS/TONES`, `BACKEND_LABELS`, inline-подписи режимов и
карантина.

## Проверки

```
node --import ./test/setup.mjs --test --test-concurrency=1 test/*.test.mjs → 564/564
node tools/build-client.mjs --check → актуален (e9495c28…, 354074 симв. / 383014 байт)
client-smoke / plugin-smoke → OK
```

Новый `test/labels.test.mjs` (9): полнота словарей по кодам, форма записей и
тоны, `/state.labels` = `buildLabels()` + golden групп, рендер из state-фикстуры,
неизвестный код = код, fallback без `labels`, grep-сторож (нет реестров и
русских подписей в клиентских модулях).

Обновлены фикстуры 9 наборов (client-render, m0-a, m1-local, m1-wiring, m2-ui,
m3-ux, m4-onboarding, m5-reserve, m6-ui) и golden-ключи `/state` (+`labels`).
