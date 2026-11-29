#!/usr/bin/env node
/**
 * Headless-стенд индикатора синхронизации для скриншот-проверки.
 *
 * Собирает docs/screenshots/indicator-stand.html: реальный BASE_CSS из
 * src/client/styles.mjs, реальную разметку SessionSyncIndicator (компонент
 * рендерится с минимальным React-стабом, как в headless-тестах) и реальную
 * функцию placeIndicatorTip из src/client/sessions.mjs (esbuild-бандл).
 * Никакой копии вёрстки и алгоритма позиционирования в стенде нет.
 *
 * Шесть состояний в тёмной и светлой теме, панели 260 px; отдельная узкая
 * панель 180 px — проверка переноса строк и clamp при нехватке ширины.
 *
 * Запуск: node tools/indicator-stand.mjs
 * Затем открыть docs/screenshots/indicator-stand.html в браузере и снять
 * скриншоты (Playwright MCP, CDP Chrome).
 */
import { writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

import { buildLabels } from '../lib/labels.mjs'
import { BASE_CSS } from '../src/client/styles.mjs'
import { makeSessions } from '../src/client/sessions.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT = join(ROOT, 'docs', 'screenshots', 'indicator-stand.html')

// --- минимальный React/h: ровно то, что нужно компоненту индикатора ---------
const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useReducer: (reducer, initial) => [initial, () => {}],
}
const h = React.createElement
const labels = buildLabels()
const labelsApi = {
  labelOf: (group, code, fallback = '') => {
    const entry = labels[group]?.[code]
    return entry?.label ?? (code !== '' ? String(code) : fallback)
  },
  toneOf: (group, code) => labels[group]?.[code]?.tone ?? '',
}

// Компонент индикатора зовёт fetch только из эффекта обновления снимка.
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{}' })

const sessions = makeSessions({ h, React, labels: labelsApi })
const { SessionSyncIndicator, sessionStates } = sessions

/** Шесть состояний: снимок и сессия для каждого. */
const STATES = [
  {
    code: 'synced',
    title: 'Синхронизирована',
    session: { id: 'stand-synced', mode: 'cloud', badge: 'synced', bytes: 8_178_892, syncedAt: '2026-11-29T15:16:00.000Z' },
    syncing: false,
  },
  {
    code: 'pending',
    title: 'Ждёт отправки',
    session: { id: 'stand-pending', mode: 'cloud', badge: 'pending', bytes: 3_145_728, syncedAt: '2026-11-28T09:05:00.000Z' },
    syncing: false,
  },
  {
    code: 'exchanging',
    title: 'Идёт обмен',
    session: { id: 'stand-exchanging', mode: 'cloud', badge: 'synced', bytes: 1_048_576, syncedAt: '2026-11-29T12:00:00.000Z' },
    syncing: true,
  },
  {
    code: 'conflict',
    title: 'Конфликт',
    session: { id: 'stand-conflict', mode: 'cloud', badge: 'conflict', bytes: 2_097_152, syncedAt: null },
    syncing: false,
  },
  {
    code: 'offline',
    title: 'Нет связи',
    session: { id: 'stand-offline', mode: 'cloud', badge: 'offline', bytes: 512_000, syncedAt: null },
    syncing: false,
  },
  {
    code: 'local',
    title: 'Локальная',
    session: { id: 'stand-local', mode: 'local', badge: 'local', bytes: 1_572_864, syncedAt: null },
    syncing: false,
  },
]

/** Отрисовать индикатор состояния в дерево h()/DOM-узлов. */
function renderIndicator(state) {
  sessionStates.data = { ok: true, syncing: state.syncing, sessions: [state.session] }
  return SessionSyncIndicator({ sessionId: state.session.id })
}

// --- сериализация дерева в HTML --------------------------------------------
const CUSTOM_ATTRS = {
  className: 'class',
  tabIndex: 'tabindex',
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  stopColor: 'stop-color',
  preserveAspectRatio: 'preserveAspectRatio',
}
const SKIP_ATTRS = new Set(['key', 'onMouseEnter', 'onFocus', 'children', 'style'])

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

function styleAttribute(style) {
  if (style === null || style === undefined || typeof style !== 'object') return ''
  const parts = Object.entries(style)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([name, value]) => `${name}:${value}`)
  return parts.length === 0 ? '' : ` style="${escapeHtml(parts.join(';'))}"`
}

function serialize(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(serialize).join('')
  const { type, props = {}, children = [] } = node
  if (typeof type !== 'string') return children.map(serialize).join('')
  const attributes = []
  for (const [name, value] of Object.entries(props)) {
    if (SKIP_ATTRS.has(name) || value === null || value === undefined || typeof value === 'function') continue
    const attribute = CUSTOM_ATTRS[name] ?? name
    if (name === 'style') continue
    attributes.push(`${attribute}="${escapeHtml(value)}"`)
  }
  const style = styleAttribute(props.style)
  const inner = children.map(serialize).join('')
  const head = `<${type}${attributes.length > 0 ? ` ${attributes.join(' ')}` : ''}${style}`
  return inner === '' ? `${head}></${type}>` : `${head}>${inner}</${type}>`
}

// --- реальный placeIndicatorTip в браузере ---------------------------------
const bundled = await build({
  stdin: {
    contents: "export { placeIndicatorTip } from './sessions.mjs';",
    resolveDir: join(ROOT, 'src', 'client'),
    sourcefile: 'indicator-stand-entry.mjs',
    loader: 'js',
  },
  bundle: true,
  format: 'iife',
  globalName: 'DshsIndicator',
  platform: 'browser',
  target: 'es2022',
  write: false,
  charset: 'utf8',
  legalComments: 'none',
  logLevel: 'warning',
})
const placementBundle = bundled.outputFiles?.[0]?.text ?? ''
if (placementBundle === '') throw new Error('esbuild не собрал бандл позиционирования индикатора')

// --- HTML ------------------------------------------------------------------
function rows(state, index) {
  const indicator = serialize(renderIndicator(state))
  return `        <div class="stand-row" data-row-state="${escapeHtml(state.code)}">
          ${indicator}
          <span class="stand-row-text"><span class="stand-row-title">Сессия ${index + 1}</span><span class="stand-row-meta">${escapeHtml(state.title)}</span></span>
        </div>`
}

function panel({ theme, title, width, pinned, states }) {
  const pin = pinned === undefined ? '' : ` data-pin-state="${escapeHtml(pinned)}"`
  return `      <section class="stand-theme" data-theme="${escapeHtml(theme)}" aria-label="${escapeHtml(title)}">
        <h2 class="stand-title">${escapeHtml(title)}</h2>
        <aside class="stand-panel" style="width:${width}px"${pin}>
${states.map(rows).join('\n')}
        </aside>
      </section>`
}

const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Индикатор синхронизации — headless-стенд</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font-family:"Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;background:#14161a;color:#f2f2f2;padding:24px}
.stand{display:flex;flex-wrap:wrap;gap:28px;align-items:flex-start}
.stand-theme{--stand-title:#c6cedb;--dsw-alias-bg-base:#22242a;--dsw-alias-bg-layer-2:#2b2e36;--dsw-alias-label-primary:#f2f2f2;--dsw-alias-border-l2:rgba(128,128,128,0.22);--dsw-alias-border-l3:rgba(128,128,128,0.35);--dsw-alias-border-l4:rgba(150,150,150,0.65);--dsw-alias-interactive-bg-hover:rgba(128,128,128,0.16);--dsw-alias-brand-primary:#4a7dcc;--stand-bg:#1b1d22;--stand-row:#262a31;--stand-row-hover:#2f343d;--stand-muted:#9aa3b2}
.stand-theme[data-theme="light"]{--stand-title:#c6cedb;--dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-2:#f5f6f8;--dsw-alias-label-primary:#1f2328;--dsw-alias-border-l3:rgba(90,98,110,0.35);--dsw-alias-border-l4:rgba(90,98,110,0.6);--dsw-alias-interactive-bg-hover:rgba(90,98,110,0.12);--dsw-alias-brand-primary:#3b6fc4;--stand-bg:#eef1f5;--stand-row:#ffffff;--stand-row-hover:#f0f3f8;--stand-muted:#5b6472}
.stand-title{margin:0 0 10px;font-size:13px;font-weight:600;color:var(--stand-title,#c6cedb)}
.stand-panel{display:flex;flex-direction:column;gap:2px;padding:8px;border-radius:12px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:var(--stand-bg,#1b1d22);box-shadow:0 10px 30px rgba(0,0,0,.25);max-height:420px;overflow-y:auto;overscroll-behavior:contain}
.stand-row{display:flex;align-items:center;gap:8px;min-width:0;height:32px;padding:0 8px;border-radius:8px;background:var(--stand-row,#262a31);color:var(--dsw-alias-label-primary,#f2f2f2)}
.stand-row:hover{background:var(--stand-row-hover,#2f343d)}
.stand-row-text{display:flex;flex-direction:column;min-width:0;line-height:1.15}
.stand-row-title{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stand-row-meta{font-size:10.5px;color:var(--stand-muted,#9aa3b2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* закреплённая подсказка для скриншота: ставится настоящим placeIndicatorTip */
.stand-panel[data-pin-state] .stand-row[data-row-state="pending"] .dshs-ind-tip,
.stand-panel[data-pin-state="pending"] .dshs-ind[data-state="pending"] .dshs-ind-tip{opacity:1 !important;visibility:visible !important}
.stand-note{max-width:640px;margin:0 0 18px;font-size:12.5px;line-height:1.5;color:#b9c1cd}
${BASE_CSS}
</style>
</head>
<body>
<p class="stand-note">Headless-стенд индикатора dsh-sessions: реальные BASE_CSS и компонент SessionSyncIndicator из src/client/*.mjs, позиционирование подсказки — реальная функция placeIndicatorTip. Шесть состояний в тёмной и светлой теме; у «ждёт отправки» подсказка закреплена, чтобы проверить clamp внутри панели 260 px. Правый стенд — узкая панель 180 px (перенос строк подсказки).</p>
<main class="stand">
${panel({ theme: 'dark', title: 'Тёмная тема · панель 260 px', width: 260, pinned: 'pending', states: STATES })}
${panel({ theme: 'light', title: 'Светлая тема · панель 260 px', width: 260, pinned: 'pending', states: STATES })}
${panel({ theme: 'dark', title: 'Узкая панель 180 px', width: 180, pinned: 'pending', states: STATES })}
</main>
<script>
${placementBundle}
</script>
<script>
(function () {
  var pin = function (root) {
    var indicators = root.querySelectorAll('.dshs-ind');
    for (var index = 0; index < indicators.length; index += 1) {
      var el = indicators[index];
      var place = function () { window.DshsIndicator.placeIndicatorTip(el); };
      el.addEventListener('mouseenter', place);
      el.addEventListener('focus', place);
      // Кнопка/фокус: подсказка показывает себя по CSS :hover/:focus-visible,
      // позицию ставим заранее, чтобы не мигала в углу.
      place();
    }
  };
  var pinPending = function () {
    // ?pinned=0 — стенд без закреплённой подсказки (скриншот всех иконок).
    var pinnedMode = new URLSearchParams(window.location.search).get('pinned') !== '0';
    var panels = document.querySelectorAll('.stand-panel[data-pin-state]');
    for (var index = 0; index < panels.length; index += 1) {
      var panel = panels[index];
      var wanted = panel.getAttribute('data-pin-state');
      var el = panel.querySelector('.dshs-ind[data-state="' + wanted + '"]');
      if (!pinnedMode) {
        panel.removeAttribute('data-pin-state');
        continue;
      }
      if (el) window.DshsIndicator.placeIndicatorTip(el);
    }
  };
  pin(document);
  if (document.readyState === 'complete') pinPending();
  else window.addEventListener('load', function () { pin(document); pinPending(); });
})();
</script>
</body>
</html>
`

await writeFile(OUTPUT, html, 'utf8')
console.log(`стенд: ${OUTPUT} (${html.length} символов)`)
