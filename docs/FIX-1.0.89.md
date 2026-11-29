# 1.0.89: client-split, фаза 1 — листья в модулях

Первая фаза разбиения `client.js` (аудит Task 6): исходники переехали в
`src/client/*.mjs`, артефакт собирается esbuild, поведение не изменилось.

## Что вынесено

| Модуль | Содержимое |
|---|---|
| `constants.mjs` | `NS` и 26 путей `/api/dsh-sync/*` |
| `api.mjs` | `post`/`get`/`explain` |
| `format.mjs` | `shortSha`, `shortSessionId`, `formatBytesShort`, `formatMbValue`, `formatMoment` |
| `locale.mjs` | словари `en`/`ru` для `dshSync` |
| `styles.mjs` | `makeStyles(themeScheme)` (объект `S`) + весь базовый CSS |
| `icons.mjs` | `makeIcons(h)`: облако/монитор/щит/корзина/крест/предупреждение |
| `primitives.mjs` | `makePrimitives({h, createPortal, React, prefix, CloseIcon})`: ToggleIcon, CollapsedItem, Button, Modal, RelatedList, FilesList |
| `index.mjs` | шапка, статические импорты, loader/factory и остальной код в исходном порядке |

Ключевое ограничение: `require` доступен только внутри `factory(require)`,
поэтому листья не делают статический `import 'react'` — React приходит через
фабрики; это сторожит guard-тест.

## Артефакт и guard

- `client.js`: 8205 → 6937 строк, 391 685 → 359 106 символов (−8,3 %), без BOM, LF.
- `tools/build-client.mjs`: добавлен `banner` (loader-комментарий в начале),
  LF-нормализация хэша (core.autocrlf), временный файл рядом с артефактом
  (rename с C: на E: падал `EXDEV` и удалял `client.js` — исправлено).
- `tools/client-artifact.json`: `phase: 1`, новый sha256 и bytes.
- `test/client-build.test.mjs` (9): loader-контракт (ровно один вызов, id,
  factory), шапка артефакта, хэш+bytes, конфиг esbuild, наличие всех модулей,
  отсутствие статического `import react`, пересборка `buildOnce()` байт-в-байт,
  `--check`, toolchain-smoke.

## Проверки

```
node tools/build-client.mjs --check   → client.js актуален: 39327b8c… (359106 байт)
node --import ./test/setup.mjs --test test/*.test.mjs   → 487/487
node test/client-smoke.mjs / plugin-smoke.mjs          → OK
```

Паритет 1:1: HEAD-версия и новый артефакт с одинаковыми стабами React/ctx дают
идентичные exports, 78 крючков `__test`, 10 регистраций слотов, 2 стилевых блока
(побайтово) и деревья рендера всех 10 компонентов. Текст CSS/подписей не
менялся, ослаблять текстовые проверки не потребовалось.

## Дальше

Фаза 2: `store` + `profile` + `sessions` (список, группы, индикатор); затем
`sync-card/modes`, `rules/deleted/delete-plugin`, чистка и документы.
