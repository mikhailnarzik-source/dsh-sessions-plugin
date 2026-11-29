# 1.0.95: декларативные настройки профиля (аудит 23, пункт 10)

Хардкод `PLUGIN_SETTINGS` в `lib/profile.mjs` больше не единственный источник:
плагины сами объявляют свои файлы и ключи настроек в своём `package.json`.
Закрывает корень прошлых «2 файла ждут применения» и двойного `panelVisibility`.

## Как объявлять

```json
"dsh": {
  "profile": {
    "settings": [
      { "kind": "file", "file": "dsh-notify/settings.json", "keys": ["…"] },
      { "kind": "browser", "keys": ["enabled", "panelVisibility"] }
    ]
  }
}
```

Поддерживаются: массив, один объект или словарь `{file: {...}, browser: {...}}`.
Scoped-имена (`@scope/pkg`) резолвятся и получают безопасное имя файла зеркала
(`acme__dsh-demo.json`). Битый/нечитаемый манифест — `warn`, работа продолжается.

## Что изменено в host

- `readInstalledPluginSettings(profileDir)`, `resolvePluginSettings(profileDir)`,
  `normalizeSettingsDeclaration`, `clearPluginSettingsCache`,
  `settingsRelPath`/`settingsFileId`.
- Объявления установленных плагинов — источник истины; встроенный
  `PLUGIN_SETTINGS` остаётся **fallback** (старые версии плагинов работают как
  раньше), объявление перекрывает встроенную запись того же плагина.
- Через объявления работают: снимок профиля, зеркало, план/применение,
  браузерная очередь, hash-ключи, статус.
- `dsh-inbox`: объявление задаёт путь/whitelist существующей единицы
  `profile/inbox-settings.json`, но не дублируется в generic `profile/settings/`.
- Кэш манифестов по `(path, mtimeMs, size)`.

## Объявления добавлены

dsh-cards 1.7.14, dsh-polish 1.4.29, dsh-expenses 0.4.20, dsh-notify 1.2.69,
dsh-inbox 0.5.7 (версии +0.0.1; поведение плагинов не менялось).

## Проверки

```
node --import ./test/setup.mjs --test --test-concurrency=1 test/*.test.mjs → 500/500
плагины: cards 28, polish 15, expenses 69, notify 44, inbox 197 — 0 fail
client-smoke / plugin-smoke → OK
```

Новый `test/profile-declarations.test.mjs` (13): file/browser-объявление,
override встроенного, fallback, битый package.json, scoped, вложенный путь,
кэш по mtime, неизменность форматов, inbox через объявление и fallback.

`npm test` теперь запускает файлы последовательно (`--test-concurrency=1`):
параллельный прогон изредка ловил флейки temp/локов в чужих тестах, серийный —
стабильно 500/500.
