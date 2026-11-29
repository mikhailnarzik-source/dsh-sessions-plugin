# 1.0.94: честные размеры артефакта в baseline

Мелкий патч после разбиения клиента: в `tools/client-artifact.json` поле `bytes`
раньше содержало длину строки в символах, а не размер файла в байтах.

## Что сделано

- `tools/build-client.mjs`: `artifactSizes(text)` → `{ chars, bytes }`
  (chars — длина LF-нормализованной строки, bytes — UTF-8 размер) и
  `writeBaseline(text)` — сборка сама записывает sha256/chars/bytes/phase,
  поэтому baseline больше не правится руками.
- `--check` проверяет не только sha256, но и chars/bytes: устаревший baseline
  теперь даёт понятную ошибку «пересоберите».
- `test/client-build.test.mjs`: вместо `textBytes(...) === baseline.bytes`
  проверяются `baseline.chars` и `baseline.bytes` против `artifactSizes`.
- Baseline для 1.0.93: `chars: 352724`, `bytes: 382666`, sha256 `9981f4e2…`
  (сам клиент не менялся).

## Проверки

```
node tools/build-client.mjs            → 352724 символов, 382666 байт
node tools/build-client.mjs --check    → client.js актуален (352724 символов, 382666 байт)
node --test test/client-build.test.mjs → 9/9
```
