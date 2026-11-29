# 1.0.86: история пополнений в профильном слое (P0 из передачи 29.11)

Пополнения (`~/.dsh/dsh-expenses/topups.json`) больше не теряются между
устройствами: они ездят через профильный слой зеркала.

## Что добавлено

- `profile/expenses-topups.json` в зеркале + запись в `manifest.json`.
- `topUpId` — тот же детерминированный id, что в `dsh-expenses`
  (`topup:<at>:<currency>:<amount>`), поэтому слияние идемпотентно.
- `normalizeTopUp` — валидация записи, id всегда пересчитывается; неполные
  курсы отбрасываются.
- `mergeTopUps(sources, { limit: 60 })` — объединение по id без дублей, разные
  валюты/суммы сохраняются, более свежие `rates` (по `updatedAt`) побеждают,
  запись без курсов свежие не затирает, лимит — последние по `at`.
- `readLocalTopups`, `readTopupsMirror`, `writeTopupsMirror`,
  `applyTopupsMirror` — приём пишет массив в `~/.dsh/dsh-expenses/topups.json`
  с `backupBeforeSync`, счётчики added/updated/removed.
- `readProfileSnapshot` → `extras.topups`, `readProfileMirror` → `mirror.topups`,
  хэши и статус панели, `planProfilePull` (union-тип, без сравнения хэшей),
  `applyPlanEntry` (kind `topups`), `pushProfile` (merge local+mirror).
- **Пустая локальная история не затирает непустую зеркальную.**

## Проверки

```
node --check lib/profile.mjs
node --import ./test/setup.mjs --test test/*.test.mjs   → 463/463
```

Новый `test/profile-topups.test.mjs` (7 тестов): id и константы, слияние без
дублей, свежесть курсов и идемпотентность, лимит 60, зеркало/манифест/хеши/
статус, пустая локальная не затирает зеркальную, план+приём с бэкапом,
повторное применение без новых бэкапов.

Живой E2E: 3 записи прошли дом → зеркало → «второе устройство», повторный
pull — 0 применений, дублей нет.
