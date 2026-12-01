#!/usr/bin/env node
/**
 * Headless-стенд кнопок ручной синхронизации dsh-sessions.
 *
 * Собирает docs/screenshots/sync-buttons-stand.html с РЕАЛЬНЫМИ компонентами:
 * - карточка «Ручная синхронизация» из src/client/sync-card.mjs (makeManualSyncCard)
 *   в трёх состояниях: без операции, после отправки, ошибка;
 * - кнопки подвала из src/client/footer-sync.mjs (makeFooterSync): развёрнутая
 *   панель 280 px — ряд из трёх кнопок 36 px над «Обновить» dsh-polish;
 *   свёрнутый рельс 56 px — три иконки 32×32 в колонку плюс «Обновить».
 *
 * Геометрия сайдбара повторяет SidebarRoot.module.css хоста: root 6px 8px,
 * footArea/footerActions, collapsed-рельс 56 px с padding 18px 10px 6px.
 * Стили и токены — реальные BASE_CSS/styles.mjs плюс подмножество CSS
 * dsh-polish для кнопки «Обновить» (она в том же слоте footer.action).
 *
 * Запуск: node tools/sync-buttons-stand.mjs
 * Затем открыть файл в headless-браузере, снять 1280/480 и забрать
 * window.__SYNC_BUTTONS_STAND__ (замеры вылета за ширину).
 */
import { writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BASE_CSS, makeStyles } from '../src/client/styles.mjs'
import { makeShell } from '../src/client/shell.mjs'
import { makeManualSyncCard } from '../src/client/sync-card.mjs'
import { makeFooterSync } from '../src/client/footer-sync.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT = join(ROOT, 'docs', 'screenshots', 'sync-buttons-stand.html')

// --- минимальный React/h для компонентов без настоящего React ----------------
const React = {
  Component: class Component {
    constructor(props) { this.props = props; this.state = {} }
    setState(next) { this.state = { ...this.state, ...next } }
  },
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useReducer: (reducer, initial) => [initial, () => {}],
}
const h = React.createElement
const S = makeStyles(() => 'dark')

const noop = () => {}
const runStub = async (action) => ({ ok: true, message: `демо ${action}`, action })
const runPlanStub = async () => ({ ok: true, message: 'Проверка выполнена', counts: {}, deletionCount: 0 })

const { Card } = makeShell({ h, React, S, t: (key) => key, refresh: noop, CollapsedItem: null, labels: null })
const ManualSyncCard = makeManualSyncCard({ h, S, Card, useSnapshot: () => ({ busy: '', syncResult: null }), run: runStub, runPlan: runPlanStub })

/** Карточка «Ручная синхронизация» в заданном состоянии store. */
function manualCard(state) {
  const useSnapshot = () => ({
    busy: '',
    syncResult: null,
    data: { automation: { enabled: true } },
    ...state,
  })
  const Component = makeManualSyncCard({ h, S, Card, useSnapshot, run: runStub, runPlan: runPlanStub })
  return Component()
}

/** Подвал панели: кнопки dsh-sessions + «Обновить» dsh-polish из того же слота. */
function footerActions(wide, state = {}) {
  const useSnapshot = () => ({ busy: '', syncResult: null, ...state })
  const Component = makeFooterSync({ h, useSnapshot, run: runStub, runPlan: runPlanStub }).SyncFooterActions
  return h(
    'div',
    { className: 'wtg9ga_footerActions' },
    // Компонент слота вызываем напрямую: serialize рисует только строковые
    // теги, а функцию-компонент нужно раскрыть заранее.
    Component({ wide }),
    h('button', {
      type: 'button',
      className: 'dsh-polish-reload',
      'data-dsh-polish-reload': 'button',
      title: 'Обновить приложение (dsh-polish, order 90)',
    }, '↻', wide ? h('span', null, 'Обновить') : null),
  )
}

// --- сериализация дерева h() в HTML ----------------------------------------
const CUSTOM_ATTRS = {
  className: 'class',
  tabIndex: 'tabindex',
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  fill: 'fill',
  viewBox: 'viewBox',
  focusable: 'focusable',
  'strokeLinejoin': 'stroke-linejoin',
}
const SKIP_ATTRS = new Set(['key', 'children', 'style', 'onClick', 'onMouseEnter', 'onFocus'])

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

function styleAttribute(style) {
  if (style === null || style === undefined || typeof style !== 'object') return ''
  const kebab = (name) => (name.startsWith('--') ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`))
  const parts = Object.entries(style)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([name, value]) => `${kebab(name)}:${value}`)
  return parts.length === 0 ? '' : ` style="${escapeHtml(parts.join(';'))}"`
}

function serialize(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(serialize).join('')
  const { type, props = {}, children = [] } = node
  if (typeof type !== 'string') {
    // Компонент-функцию раскрываем: в живом React это делает React, а стенду
    // нужен готовый HTML (иначе иконки и вложенные компоненты пропадут).
    if (typeof type === 'function') {
      try {
        return serialize(type({ ...props, children: children.length <= 1 ? children[0] : children }))
      } catch {
        return children.map(serialize).join('')
      }
    }
    return children.map(serialize).join('')
  }
  const attributes = []
  for (const [name, value] of Object.entries(props)) {
    if (SKIP_ATTRS.has(name) || value === null || value === undefined || typeof value === 'function') continue
    if (value === false) continue
    if (value === true) {
      attributes.push(name)
      continue
    }
    attributes.push(`${CUSTOM_ATTRS[name] ?? name}="${escapeHtml(value)}"`)
  }
  const style = styleAttribute(props.style)
  const inner = children.map(serialize).join('')
  const head = `<${type}${attributes.length > 0 ? ` ${attributes.join(' ')}` : ''}${style}`
  return inner === '' ? `${head}></${type}>` : `${head}>${inner}</${type}>`
}

// --- HTML ------------------------------------------------------------------
const expandedSidebar = `      <div class="stand-sidebar-label">Развёрнутая панель · 280 px</div>
      <div class="wtg9ga_root stand-sidebar" data-stand="expanded">
        <div class="stand-brand">DeepSeek Harness</div>
        <div class="stand-new">＋ Новая сессия</div>
        <nav class="stand-panels">
          <span class="stand-panel-row">Синхронизация сессий</span>
          <span class="stand-panel-row">Расходы</span>
          <span class="stand-panel-row">Плагины</span>
        </nav>
        <div class="stand-spacer"></div>
        <div class="wtg9ga_footArea">
          ${serialize(footerActions(true)).replace(/\n/g, '\n          ')}
          <div class="wtg9ga_settingsArea stand-settings">
            <span>Настройки</span>
          </div>
        </div>
      </div>`

const collapsedSidebar = `      <div class="stand-sidebar-label">Свёрнутая панель · 56 px</div>
      <div class="wtg9ga_root wtg9ga_collapsed stand-sidebar stand-rail" data-stand="collapsed">
        <div class="stand-rail-icon">◧</div>
        <div class="stand-rail-icon">＋</div>
        <div class="stand-spacer"></div>
        <div class="wtg9ga_footArea">
          ${serialize(footerActions(false))}
          <div class="wtg9ga_settingsArea stand-settings stand-settings-rail"><span>⚙</span></div>
        </div>
      </div>`

const panelColumn = `      <div class="stand-panel-col">
        <div class="stand-sidebar-label">Страница «Синхронизация сессий» · блок сверху панели</div>
        <div class="dshs-card dshs-sync-sections stand-manual">
          ${serialize(manualCard({}))}
        </div>
        <div class="dshs-card dshs-sync-sections stand-manual">
          ${serialize(manualCard({
            syncResult: { action: 'pull', ok: true, at: '2026-12-01T20:01:00.000Z', skipped: false, busy: false, message: '', counts: { imported: 2, updated: 1, conflicts: 0, deleted: 0 } },
          }))}
        </div>
        <div class="dshs-card dshs-sync-sections stand-manual">
          ${serialize(manualCard({
            syncResult: { action: 'push', ok: false, at: '2026-12-01T20:02:00.000Z', skipped: false, busy: false, message: 'нет доступа к репозиторию', counts: {} },
          }))}
        </div>
        <div class="dshs-card dshs-sync-sections stand-manual">
          ${serialize(manualCard({ busy: 'push' }))}
        </div>
      </div>`

const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ручная синхронизация: блок панели и кнопки подвала</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font-family:"Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;background:#14161a;color:#f2f2f2;padding:20px}
.stand{--dsw-alias-bg-base:#1a1c21;--dsw-alias-bg-layer-1:#1e2126;--dsw-alias-bg-layer-2:#22242a;
  --dsw-alias-label-primary:#f2f2f2;--dsw-alias-label-secondary:#a7aeb9;--dsw-alias-label-tertiary:#8a919d;
  --dsw-alias-border-l2:rgba(128,128,128,0.22);--dsw-alias-border-l3:rgba(128,128,128,0.35);
  --dsw-alias-border-l4:rgba(150,150,150,0.65);--dsw-alias-interactive-bg-hover:rgba(128,128,128,0.16);
  --dsw-alias-brand-primary:#4a7dcc;--dsw-alias-state-success-primary:#2f9e44;--dsw-alias-state-warn-primary:#e8590c;
  --dsw-alias-state-error-primary:#EC6064;--dsw-alias-card-fill:#1e2126;--dsw-specific-sidebar-fill:#1a1c21;
  --dsw-alias-button-elevated-fill:#262a31;--dsw-alias-button-floating-hover:#2d323b;
  --dsw-radius-md:10px;--dsw-radius-sm:8px;
  display:flex;flex-wrap:wrap;gap:26px;align-items:flex-start}
.stand-sidebar-label{padding:0 4px 6px;font-size:12px;font-weight:600;color:#9aa3b2}
.stand-sidebar-label{max-width:360px}
.stand-col{display:flex;flex-direction:column;gap:8px;min-width:0}
/* Геометрия SidebarRoot.module.css хоста (subset). */
.wtg9ga_root{height:100%;min-height:440px;padding:6px 8px;box-sizing:border-box;background:var(--dsw-specific-sidebar-fill);
  color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:6px;border-radius:12px;border:1px solid rgba(128,128,128,.28)}
.wtg9ga_root.wtg9ga_collapsed{padding:18px 10px 6px}
.stand-sidebar{width:280px}
.stand-rail{width:56px}
.stand-brand{padding:6px 4px 10px;font-size:12.5px;font-weight:600;color:#cfd6e2}
.stand-new{display:flex;align-items:center;justify-content:center;height:34px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3);
  background:var(--dsw-alias-button-elevated-fill);font-size:12.5px;color:#dfe5ee}
.stand-panels{display:flex;flex-direction:column;gap:2px;margin-top:6px}
.stand-panel-row{display:flex;align-items:center;height:30px;padding:0 10px;border-radius:8px;font-size:13px;color:#c6cedb;background:rgba(128,128,128,.06)}
.stand-spacer{flex:1;min-height:20px}
.stand-rail-icon{display:flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:10px;font-size:15px;color:#c6cedb;background:rgba(128,128,128,.06)}
.wtg9ga_footArea{display:flex;flex-direction:column;flex:none;gap:4px}
.wtg9ga_footerActions,.wtg9ga_settingsArea{width:100%;min-width:0;box-sizing:border-box}
.wtg9ga_footerActions{display:flex;flex-direction:column;gap:6px;padding:0 4px}
.wtg9ga_collapsed .wtg9ga_footArea{align-items:center}
.wtg9ga_collapsed .wtg9ga_settingsArea,.wtg9ga_collapsed .wtg9ga_footerActions{justify-content:center;width:auto;display:flex}
.wtg9ga_collapsed .wtg9ga_footerActions{flex-direction:column;align-items:center;gap:4px;width:auto}
.stand-settings{display:flex;align-items:center;gap:8px;height:34px;padding:0 10px;border-radius:10px;
  font-size:12.5px;color:var(--dsw-alias-label-secondary);background:rgba(128,128,128,.07)}
.stand-settings-rail{justify-content:center;width:36px;height:36px;padding:0;background:transparent}
/* Кнопка «Обновить» dsh-polish: width 100%, 38 px, в свой ряд. */
[data-dsh-polish-reload]{box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:6px;width:100%;height:38px;
  margin:0;padding:8px 12px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:500;cursor:pointer}
[class*='collapsed'] [class*='footArea'] [class*='footerActions'] [data-dsh-polish-reload]{width:36px;height:36px;padding:0;gap:0;
  border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}
.stand-panel-col{display:flex;flex-direction:column;gap:10px;flex:1 1 520px;min-width:0;max-width:560px}
.stand-manual{padding:0;border:0;background:transparent}
.stand-measure-wrap{margin-top:8px;max-width:100%;overflow-x:auto}
.stand-measure{margin:4px 0 0;border-collapse:collapse;font-size:11px;line-height:1.35;color:#c6cedb}
.stand-measure th,.stand-measure td{padding:3px 6px;text-align:left;border-bottom:1px solid rgba(128,128,128,.18);white-space:nowrap}
.stand-measure th{font-weight:600;color:#dfe5ee}
.stand-measure td[data-ok="false"]{color:#ff9ea1;font-weight:700}
.stand-measure td[data-ok="true"]{color:#8fe3c0}
.stand-legend{margin:0 0 10px;max-width:980px;font-size:12px;line-height:1.55;color:#a7aeb9;text-align:justify;hyphens:auto}
.stand-legend b{color:#e6ebf3}
@media (max-width:900px){.stand{gap:16px}.stand-panel-col{max-width:none;flex-basis:100%}}
${BASE_CSS}
</style>
</head>
<body>
<div class="stand">
  <p class="stand-legend"><b>Ручная синхронизация dsh-sessions.</b> Слева — кнопки в подвале левой панели
  (слот <code>sidebar.footer.action</code>, id <code>dsh-sessions-footer-sync</code>, order 85) над «Обновить»
  dsh-polish (order 90): развёрнутая панель — ряд трёх кнопок 36 px, свёрнутый рельс 56 px — три иконки 32×32.
  Справа — верхний блок «Ручная синхронизация» на странице панели в четырёх состояниях: без операции,
  после отправки, ошибка с «Повторить», операция выполняется (спиннер). Тёмная тема; ниже таблица замеров:
  ничего не должно выходить за ширину панели/экрана.</p>
  <div class="stand-col">
${expandedSidebar}
  </div>
  <div class="stand-col">
${collapsedSidebar}
  </div>
  <div class="stand-col">
${panelColumn}
  </div>
</div>
<div class="stand-measure-wrap"><table class="stand-measure" id="measure"></table></div>
<script>
(function () {
  // Светлая тема для проверки токенов: открыть стенд с #light.
  if (window.location.hash === '#light') {
    var vars = {
      'dsw-alias-bg-base': '#ffffff',
      'dsw-alias-bg-layer-1': '#f7f8fa',
      'dsw-alias-bg-layer-2': '#eef1f5',
      'dsw-alias-label-primary': '#1f2328',
      'dsw-alias-label-secondary': '#57606a',
      'dsw-alias-label-tertiary': '#6e7781',
      'dsw-alias-border-l2': 'rgba(31,35,40,0.12)',
      'dsw-alias-border-l3': 'rgba(31,35,40,0.2)',
      'dsw-alias-border-l4': 'rgba(31,35,40,0.32)',
      'dsw-alias-interactive-bg-hover': 'rgba(31,35,40,0.08)',
      'dsw-alias-brand-primary': '#2f6bd8',
      'dsw-alias-state-success-primary': '#1a7f37',
      'dsw-alias-state-warn-primary': '#bf6a02',
      'dsw-alias-state-error-primary': '#cf222e',
      'dsw-alias-card-fill': '#f7f8fa',
      'dsw-specific-sidebar-fill': '#f3f4f6',
      'dsw-alias-button-elevated-fill': '#ffffff',
      'dsw-alias-button-floating-hover': '#f0f2f5'
    };
    var css = '.stand{' + Object.keys(vars).map(function (key) { return '--' + key + ':' + vars[key]; }).join(';') + '}';
    css += 'body{background:#ffffff;color:#1f2328}.dshs-footer-sync-btn,.dshs-footer-sync-label,.dshs-footer-sync-result{color:inherit}';
    css += '.stand-sidebar{background:var(--dsw-specific-sidebar-fill);color:var(--dsw-alias-label-primary)}';
    css += '.stand-legend{color:#404952}.stand-legend b{color:#1f2328}.stand-sidebar-label{color:#57606a}';
    css += '.stand-measure{color:#404952}.stand-measure th{color:#1f2328}.stand-measure td{border-bottom-color:rgba(31,35,40,.12)}';
    css += '.stand-brand,.stand-panel-row,.stand-new{color:#1f2328}.stand-settings{color:#57606a}';
    var style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }
  var result = { items: [], bodyOverflow: false, viewport: { width: window.innerWidth, height: window.innerHeight } };
  var checks = [
    ['expanded footer', '[data-stand="expanded"] .wtg9ga_footerActions'],
    ['expanded sync row', '[data-stand="expanded"] .dshs-footer-sync-row'],
    ['expanded sync buttons', '[data-stand="expanded"] .dshs-footer-sync-btn'],
    ['collapsed footer', '[data-stand="collapsed"] .wtg9ga_footerActions'],
    ['collapsed sync row', '[data-stand="collapsed"] .dshs-footer-sync-row'],
    ['collapsed sync buttons', '[data-stand="collapsed"] .dshs-footer-sync-btn'],
    ['manual card', '.stand-manual .dshs-sync-card'],
    ['manual buttons', '.dshs-manual-row'],
    ['manual hints', '.dshs-manual-hints'],
    ['manual result', '.dshs-manual-result']
  ];
  var table = document.getElementById('measure');
  var head = document.createElement('tr');
  head.innerHTML = '<th>элемент</th><th>ширина</th><th>контейнер</th><th>вылет, px</th><th>итог</th>';
  table.appendChild(head);
  for (var c = 0; c < checks.length; c += 1) {
    var selector = checks[c][1];
    var elements = document.querySelectorAll(selector);
    for (var e = 0; e < elements.length; e += 1) {
      var node = elements[e];
      var box = node.getBoundingClientRect();
      var parent = node.parentElement;
      var parentBox = parent ? parent.getBoundingClientRect() : box;
      // Кнопки в ряду делят ширину: сравниваем только сам ряд с контейнером.
      var target = /btn$/.test(selector) ? parent : node;
      var targetBox = target.getBoundingClientRect();
      // Внутри сайдбара ограничение — ширина самой панели (280 px / рельс 56 px):
      // подвал живёт в её полях, и «вылет» за content-box footArea не вылет с экрана.
      var sidebar = node.closest('.stand-sidebar');
      var boundBox = sidebar !== null ? sidebar.getBoundingClientRect() : parentBox;
      var overflow = Math.max(
        0,
        Math.round((targetBox.right - boundBox.right) * 100) / 100,
        Math.round((boundBox.left - targetBox.left) * 100) / 100
      );
      var ok = overflow <= 0.5;
      var entry = {
        name: checks[c][0] + (elements.length > 1 ? ' #' + (e + 1) : ''),
        width: Math.round(targetBox.width * 100) / 100,
        container: Math.round(boundBox.width * 100) / 100,
        overflow: overflow,
        ok: ok
      };
      result.items.push(entry);
      var tr = document.createElement('tr');
      tr.innerHTML = '<td>' + entry.name + '</td><td>' + entry.width + '</td><td>' + entry.container
        + '</td><td>' + entry.overflow + '</td><td data-ok="' + ok + '">' + (ok ? 'вписывается' : 'ВЫЛЕЗАЕТ') + '</td>';
      table.appendChild(tr);
    }
  }
  // Горизонтальный скролл страницы: ни один элемент не должен его вызывать.
  result.bodyOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
  var tr = document.createElement('tr');
  tr.innerHTML = '<td>document</td><td>' + document.documentElement.scrollWidth + '</td><td>' + window.innerWidth
    + '</td><td>' + Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
    + '</td><td data-ok="' + (!result.bodyOverflow) + '">' + (result.bodyOverflow ? 'ЕСТЬ СКРОЛЛ' : 'без скролла') + '</td>';
  table.appendChild(tr);
  result.summary = {
    checked: result.items.length,
    failed: result.items.filter(function (item) { return !item.ok; }).length,
    bodyOverflow: result.bodyOverflow
  };
  window.__SYNC_BUTTONS_STAND__ = result;
})();
</script>
</body>
</html>
`

await writeFile(OUTPUT, html, 'utf8')
console.log(`стенд: ${OUTPUT}`)
