#!/usr/bin/env node
/**
 * Headless-стенд строки сайдбара: индикатор dsh-sessions внутри настоящего
 * слота левой панели хоста (ведущий слот 16×20 + название с margin-left 6px).
 *
 * Собирает docs/screenshots/row-stand.html:
 * - реальный BASE_CSS из src/client/styles.mjs и реальный компонент
 *   SessionSyncIndicator (минимальный React-стаб, как в headless-тестах);
 * - геометрию строки хоста из Rows.module.css / SidebarRoot.module.css
 *   (height 32, padding-inline-start 9, border-inline 3, gap 0, слот 16×20,
 *   название 14px/20px с margin-left 6px и flex:1);
 * - две колонки: «До» (прежний бокс 26×18, полоса 24×3, margin-right 8) и
 *   «После» (бокс 20×14, полоса 18×3, margin-right 6). «До» — CSS-оверрайд
 *   старых размеров поверх текущего компонента: важно только, что бокс шире
 *   слота; сам рисунок масштабируется.
 * - замер: для каждой строки считаются boundingBox иконки/названия/слота,
 *   зазор titleLeft − iconRight и флаг «пересекается». Результат печатается
 *   в таблицу на странице и в window.__ROW_STAND_MEASURE__.
 *
 * Запуск: node tools/row-stand.mjs
 * Затем открыть файл в браузере (Playwright/CDP), снять скриншот и забрать
 * window.__ROW_STAND_MEASURE__.
 */
import { writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildLabels } from '../lib/labels.mjs'
import { BASE_CSS } from '../src/client/styles.mjs'
import { makeSessions } from '../src/client/sessions.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT = join(ROOT, 'docs', 'screenshots', 'row-stand.html')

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

// Компонент зовёт fetch только из эффекта обновления снимка.
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{}' })

const sessions = makeSessions({ h, React, labels: labelsApi })
const { SessionSyncIndicator, sessionStates } = sessions

/** Строки стенда: имя как в реальной левой панели + состояние индикатора. */
const ROWS = [
  {
    title: 'DSH HOME',
    state: 'synced',
    session: { id: 'stand-home', mode: 'cloud', badge: 'synced', bytes: 46_798_000, syncedAt: '2026-11-29T15:16:00.000Z' },
  },
  {
    title: 'DSH JOB',
    state: 'pending',
    session: { id: 'stand-job', mode: 'cloud', badge: 'pending', bytes: 12_000_000, syncedAt: '2026-11-28T09:05:00.000Z' },
  },
  {
    title: 'Синхронизация и Плагины',
    state: 'exchanging',
    session: { id: 'stand-exchange', mode: 'cloud', badge: 'synced', bytes: 1_048_576, syncedAt: '2026-11-29T12:00:00.000Z' },
    syncing: true,
  },
  {
    title: 'Воробьевы горы',
    state: 'conflict',
    session: { id: 'stand-conflict', mode: 'cloud', badge: 'conflict', bytes: 2_097_152, syncedAt: null },
  },
  {
    title: 'Проверка резерва',
    state: 'offline',
    session: { id: 'stand-offline', mode: 'cloud', badge: 'offline', bytes: 512_000, syncedAt: null },
  },
  {
    title: 'Локальный черновик',
    state: 'local',
    session: { id: 'stand-local', mode: 'local', badge: 'local', bytes: 1_572_864, syncedAt: null },
  },
]

function renderIndicator(row) {
  sessionStates.data = { ok: true, syncing: row.syncing === true, sessions: [row.session] }
  return SessionSyncIndicator({ sessionId: row.session.id })
}

// --- сериализация дерева h() в HTML ----------------------------------------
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

// --- HTML ------------------------------------------------------------------
/**
 * Строка как в хосте: [слот 16×20][название]. Слот — span class=stand-slot;
 * индикатор лежит внутри, как в sidebar.session.row.leading.
 */
function row(row, index) {
  return `        <div class="stand-row" data-row-state="${escapeHtml(row.state)}" data-row-index="${index}">
          <span class="stand-slot">${serialize(renderIndicator(row))}</span>
          <span class="stand-title" title="${escapeHtml(row.title)}">${escapeHtml(row.title)}</span>
        </div>`
}

function panel({ id, variant, title, note, width = 260 }) {
  return `      <section class="stand-panel" data-variant="${escapeHtml(variant)}" data-panel="${escapeHtml(id)}" aria-label="${escapeHtml(title)}" style="width:${width}px">
        <h2 class="stand-title-line">${escapeHtml(title)}</h2>
        <p class="stand-note">${escapeHtml(note)}</p>
${ROWS.map((item, index) => row(item, index)).join('\n')}
      </section>`
}

const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Строка сайдбара с индикатором — стенд до/после</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font-family:"Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;background:#14161a;color:#f2f2f2;padding:22px}
.stand{--dsh-sidebar-label-gap:6px;--dsh-sidebar-row-padding:12px;--dsh-sidebar-paint-inset:3px;
  --dsw-alias-bg-base:#1a1c21;--dsw-alias-bg-layer-2:#22242a;--dsw-alias-label-primary:#f2f2f2;
  --dsw-alias-label-secondary:#a7aeb9;--dsw-alias-label-tertiary:#8a919d;
  --dsw-alias-border-l2:rgba(128,128,128,0.22);--dsw-alias-border-l3:rgba(128,128,128,0.35);
  --dsw-alias-border-l4:rgba(150,150,150,0.65);--dsw-alias-interactive-bg-hover:rgba(128,128,128,0.16);
  --dsw-alias-brand-primary:#4a7dcc;--dsw-alias-state-error-primary:#EC6064;--dsw-alias-state-business-primary:#4a7dcc;
  display:flex;flex-wrap:wrap;gap:28px;align-items:flex-start}
.stand-column{display:flex;flex-direction:column;gap:10px}
.stand-legend{max-width:560px;font-size:12.5px;line-height:1.55;color:#b9c1cd}
.stand-legend b{color:#e6ebf3}
.stand-panel{display:flex;flex-direction:column;gap:2px;padding:8px;border-radius:12px;
  border:1px solid rgba(128,128,128,.35);background:#1b1d22;box-shadow:0 10px 30px rgba(0,0,0,.25)}
.stand-title-line{margin:0 0 4px;padding:0 6px;font-size:12.5px;font-weight:600;color:#dfe5ee}
.stand-note{margin:0 0 6px;padding:0 6px;font-size:11.5px;line-height:1.45;color:#9aa3b2}
/* Геометрия строки хоста (Rows.module.css: .sessionRow / .slot / .title). */
.stand-row{display:flex;align-items:center;gap:0;border-radius:8px;border-inline:var(--dsh-sidebar-paint-inset) solid transparent;
  background-clip:padding-box;box-sizing:border-box;height:32px;padding:0 8px;
  padding-inline-start:calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset));
  background:#262a31;color:var(--dsw-alias-label-primary)}
.stand-slot{flex:none;width:16px;height:20px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary)}
.stand-title{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-size:14px;line-height:20px;margin:0 6px 0 var(--dsh-sidebar-label-gap)}
/* «До» — прежние размеры индикатора: бокс шире слота хоста. */
.stand-panel[data-variant="before"] .dshs-ind{width:26px;height:18px;margin-right:8px}
.stand-panel[data-variant="before"] .dshs-ind-cloud{width:26px;height:18px}
.stand-panel[data-variant="before"] .dshs-ind svg{width:26px;height:18px}
.stand-panel[data-variant="before"] .dshs-ind-bar{width:24px}
/* Замер: подсветка пересечения (только для скриншота «до/после»). */
.stand-row[data-overlap="true"] .stand-title{outline:1px dashed rgba(236,96,100,.55);outline-offset:1px}
.stand-row[data-beyond="true"] .stand-slot{outline:1px dashed rgba(247,190,76,.9);outline-offset:0}
.stand-row[data-beyond="false"] .stand-slot{outline:1px dashed rgba(110,226,255,.55);outline-offset:0}
.stand-measure{margin:8px 0 0;border-collapse:collapse;font-size:11px;line-height:1.35;color:#c6cedb;width:100%}
.stand-measure th,.stand-measure td{padding:3px 5px;text-align:left;border-bottom:1px solid rgba(128,128,128,.18);white-space:nowrap}
.stand-measure th{font-weight:600;color:#dfe5ee}
.stand-measure td[data-ok="false"]{color:#ff9ea1;font-weight:700}
.stand-measure td[data-ok="true"]{color:#8fe3c0}
.stand-caption{padding:0 6px;font-size:11.5px;color:#9aa3b2}
${BASE_CSS}
</style>
</head>
<body>
<div class="stand">
  <div class="stand-column">
    <p class="stand-legend"><b>Строка левой панели DSH</b> (как в хосте): слот 16×20, название 14 px с отступом
    6 px. Сверху — <b>до</b>: индикатор 26×18 с margin-right 8 px; снизу — <b>после</b>: бокс 20×14,
    полоса 18×3, margin-right 6 px. Жёлтый пунктир — иконка выходит за правый край слота, красный — пересечение с названием.</p>
    ${panel({ id: 'before', variant: 'before', title: 'До · индикатор 26×18', note: 'Бокс 26×18 шире слота 16 px: правый край иконки за слотом, свечение достаёт до текста.' })}
    <table class="stand-measure" data-measure="before">
      <thead><tr><th>строка</th><th>иконка</th><th>правый край: иконка / слот</th><th>за слотом?</th><th>название, px</th><th>зазор</th></tr></thead>
      <tbody></tbody>
    </table>
    ${panel({ id: 'after', variant: 'after', title: 'После · индикатор 20×14', note: 'Бокс 20×14 внутри слота: правый край левее слота, зазор до названия 7 px.' })}
    <table class="stand-measure" data-measure="after">
      <thead><tr><th>строка</th><th>иконка</th><th>правый край: иконка / слот</th><th>за слотом?</th><th>название, px</th><th>зазор</th></tr></thead>
      <tbody></tbody>
    </table>
    <p class="stand-caption" id="summary"></p>
  </div>
</div>
<script>
(function () {
  var result = { before: [], after: [] };
  var panels = document.querySelectorAll('.stand-panel');
  for (var p = 0; p < panels.length; p += 1) {
    var panel = panels[p];
    var variant = panel.getAttribute('data-variant');
    var table = document.querySelector('table[data-measure="' + variant + '"] tbody');
    var rows = panel.querySelectorAll('.stand-row');
    for (var r = 0; r < rows.length; r += 1) {
      var row = rows[r];
      var icon = row.querySelector('.dshs-ind');
      var title = row.querySelector('.stand-title');
      var slot = row.querySelector('.stand-slot');
      var iconBox = icon.getBoundingClientRect();
      var titleBox = title.getBoundingClientRect();
      var slotBox = slot.getBoundingClientRect();
      var gap = Math.round((titleBox.left - iconBox.right) * 100) / 100;
      var overlap = titleBox.left < iconBox.right;
      // «За слотом» — иконка шире ведущего слота хоста: выходит за его правый
      // край. На раскладке с центрированием это ещё не текст, но на
      // нецентрированной (или узком слоте) ровно так иконка наезжает на название.
      var beyondSlot = iconBox.right > slotBox.right + 0.01;
      row.setAttribute('data-overlap', overlap ? 'true' : 'false');
      row.setAttribute('data-beyond', beyondSlot ? 'true' : 'false');
      var entry = {
        name: title.textContent,
        state: row.getAttribute('data-row-state'),
        icon: { left: Math.round(iconBox.left * 100) / 100, right: Math.round(iconBox.right * 100) / 100, width: Math.round(iconBox.width * 100) / 100, height: Math.round(iconBox.height * 100) / 100 },
        slot: { left: Math.round(slotBox.left * 100) / 100, right: Math.round(slotBox.right * 100) / 100, width: Math.round(slotBox.width * 100) / 100 },
        title: { left: Math.round(titleBox.left * 100) / 100, right: Math.round(titleBox.right * 100) / 100 },
        gap: gap,
        overlap: overlap,
        beyondSlot: beyondSlot,
      };
      result[variant].push(entry);
      var tr = document.createElement('tr');
      tr.innerHTML = '<td>' + entry.name + '</td>'
        + '<td>' + entry.icon.width + '×' + entry.icon.height + '</td>'
        + '<td>' + entry.icon.right + ' / ' + entry.slot.right + '</td>'
        + '<td class="stand-cell" data-ok="' + (!beyondSlot) + '">' + (beyondSlot ? 'да, на ' + Math.round((entry.icon.right - entry.slot.right) * 100) / 100 + ' px' : 'нет') + '</td>'
        + '<td>' + entry.title.left + '</td>'
        + '<td class="stand-cell" data-ok="' + (!overlap) + '">' + gap + ' px</td>';
      table.appendChild(tr);
    }
  }
  var beforeBad = result.before.filter(function (item) { return item.overlap; }).length;
  var afterBad = result.after.filter(function (item) { return item.overlap; }).length;
  var beforeBeyond = result.before.filter(function (item) { return item.beyondSlot; }).length;
  var afterBeyond = result.after.filter(function (item) { return item.beyondSlot; }).length;
  result.summary = {
    beforeOverlaps: beforeBad,
    afterOverlaps: afterBad,
    beforeBeyondSlot: beforeBeyond,
    afterBeyondSlot: afterBeyond,
    afterMinGap: Math.min.apply(null, result.after.map(function (item) { return item.gap; })),
    afterMaxIconWidth: Math.max.apply(null, result.after.map(function (item) { return item.icon.width; })),
    afterMaxIconHeight: Math.max.apply(null, result.after.map(function (item) { return item.icon.height; })),
  };
  document.getElementById('summary').textContent =
    'Замер: до — за слотом ' + beforeBeyond + ' из ' + result.before.length + ', пересечений с названием '
    + beforeBad + '; после — за слотом ' + afterBeyond + ', пересечений ' + afterBad
    + ', минимальный зазор ' + result.summary.afterMinGap + ' px, бокс '
    + result.summary.afterMaxIconWidth + '×' + result.summary.afterMaxIconHeight + ' px.';
  window.__ROW_STAND_MEASURE__ = result;
})();
</script>
</body>
</html>
`

await writeFile(OUTPUT, html, 'utf8')
console.log(`стенд строки: ${OUTPUT}`)
