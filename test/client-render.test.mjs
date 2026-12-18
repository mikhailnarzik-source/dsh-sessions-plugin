/**
 * Тест рендера страницы «Синхронизация сессий» без браузера.
 *
 * Загружаем client.js в поддельном окне, подменяем React минимальным
 * набором хуков и раскрываем дерево компонентов. Проверяем то, что видно
 * пользователю и что нельзя проверить синтаксисом: центрированный контейнер
 * 940 px, секции-карточки, шапку со статус-чипом, сохранность полей и кнопок.
 *
 * Запуск: node --test test/client-render.test.mjs
 */
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
// Словари подписей «код → подпись» от host-части: клиент рисует их из /state.
import { buildLabels } from '../lib/labels.mjs'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

let loaded
globalThis.window = { __ModuleLoader__: { load: (entry) => { loaded = entry } } }

// Стили перехватываем: по ним проверяем медиазапрос и токены темы.
const styles = []
globalThis.document = {
  documentElement: { style: {}, dataset: {} },
  body: {},
  createElement: () => ({ textContent: '', dataset: {}, remove() {} }),
  head: { appendChild: (node) => { styles.push(node.textContent) } },
}

// eslint-disable-next-line no-new-func
new Function(source)()
assert.equal(loaded?.id, 'dsh-sessions', 'идентификатор клиента совпадает с именем пакета')
assert.equal(typeof loaded.factory, 'function')

// Мини-React: ровно то, что использует страница (состояние, эффекты, классы).
const React = {
  Component: class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState(next) {
      this.state = { ...this.state, ...next }
    }
  },
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useReducer: (reducer, initial) => [initial, () => {}],
}

const rows = []
const requireStub = (id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`неожиданный require: ${id}`)
}
void rows

// Локаль: bind возвращает переводчик по русскому словарю из register.
const dictionaries = {}
const registrations = []

// Ответ host-части на /api/dsh-sync/state: настроенная синхронизация.
const readyState = {
  ok: true,
  ready: true,
  mode: 'builtin',
  labels: buildLabels(),
  config: {
    backend: 'git',
    remote: 'https://github.com/user/dsh-sessions.git',
    projectPath: 'C:\\work\\project',
    projectId: 'harness',
    pullOnly: false,
    projects: [
      { id: 'harness', path: 'C:\\work\\project', title: 'harness', pullOnly: false },
      { id: 'home-alias', path: 'C:\\work\\project', title: 'home-alias', pullOnly: true },
    ],
    attachments: true,
    autoUpdate: true,
    secondary: { backend: 'folder', folderDir: 'C:\\cloud\\dsh-sync-backup' },
  },
  // Резерв включён, но ещё не сверен: карточка должна показать «Сначала сверка».
  secondary: {
    enabled: true,
    backend: 'folder',
    folderDir: 'C:\\cloud\\dsh-sync-backup',
    recommended: 'folder',
    initialized: false,
    compare: null,
    initializedAt: null,
    pulled: null,
    lastPushAt: null,
    lastPushOk: null,
    lastPushUploaded: 0,
    status: undefined,
  },
  checks: [
    { id: 'node', title: 'Node.js', ok: true, detail: 'v24.13.0' },
    { id: 'git', title: 'git', ok: true, detail: '2.50.0' },
    { id: 'project', title: 'Папка проекта', ok: true, detail: 'C:\\work\\project' },
    { id: 'remote', title: 'Репозиторий зеркала', ok: true, detail: 'доступен' },
  ],
  status: { local: 3, mirror: 3, onlyLocal: 0, onlyMirror: 0 },
  external: { found: false },
  lastRun: { at: '2026-11-22T10:00:00.000Z', ok: true, message: 'синхронизировано' },
  // P2: компактные метрики за 24 ч и алерт (по умолчанию нет).
  metrics: {
    window: '24h',
    total: 5,
    ok: 5,
    errors: 0,
    successRate: 100,
    avgDurationMs: 1800,
    conflicts: 1,
    skipped: 0,
    busy: 0,
    ownerAssigned: 1,
    line: 'за 24 ч: ok 5, ошибок 0, среднее 1,8 с, конфликтов 1, ошибок нет',
    alert: null,
    pendingAlert: null,
    lastError: null,
  },
  history: [],
  backup: { percent: 100 },
  pending: false,
}
let hostState = readyState

globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(hostState),
})

const ctx = {
  effect: (fn) => { fn() },
  locale: {
    bind: (ns) => (key) => dictionaries[ns]?.ru?.[key] ?? key,
    subscribe: () => () => {},
    register: (ns, localeOrDict, maybeDict) => {
      dictionaries[ns] = maybeDict ?? localeOrDict
    },
  },
  slots: {
    inject: (name, register) => { register() },
    register: (options, component) => { registrations.push({ options, component }) },
  },
}

const exported = loaded.factory(requireStub)
exported.apply(ctx)

const main = registrations.find((entry) => entry.options.name === 'main' && entry.options.key === 'dsh-sessions')
assert.ok(main, 'страница синхронизации регистрируется в main по имени пакета')

// ---- раскрытие дерева ------------------------------------------------------

const resolveNode = (node) => {
  let current = node
  for (let step = 0; step < 40; step += 1) {
    if (current === null || current === undefined || typeof current !== 'object') return current
    const type = current.type
    if (typeof type !== 'function') break
    const children = current.children ?? []
    const props = {
      ...current.props,
      children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
    }
    current = type.prototype && typeof type.prototype.render === 'function'
      ? new type(props).render()
      : type(props)
  }
  if (current === null || current === undefined || typeof current !== 'object') return current
  const flat = []
  const push = (child) => {
    if (Array.isArray(child)) child.forEach(push)
    else flat.push(child)
  }
  ;(current.children ?? []).forEach(push)
  return {
    type: current.type,
    props: current.props ?? {},
    children: flat.map((child) => resolveNode(child)),
  }
}

const walk = (node, out = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children ?? []) walk(child, out)
  return out
}

const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (node === null || node === undefined || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join(' ')
}

// Сначала состояние ещё грузится: страница рисуется с чипом «проверка…».
const loadingTree = resolveNode(main.component({}))
const loadingHeader = walk(loadingTree).find((node) => node.type === 'header')
const loadingText = textOf(loadingHeader)
// Ждём асинхронный опрос состояния из apply и рисуем страницу с данными.
await new Promise((resolve) => setTimeout(resolve, 30))
const tree = resolveNode(main.component({}))
const nodes = walk(tree)
const texts = nodes.map(textOf).join('\n')
const styleNodes = nodes.filter((node) => node.props?.className === 'dshs-sync-card')
const buttonTexts = nodes
  .filter((node) => node.type === 'button')
  .map((node) => textOf(node).trim())

// ---- проверки --------------------------------------------------------------

test('контент страницы в центрированном контейнере 900–980 px', () => {
  assert.equal(tree.type, 'div', 'корень страницы — обычный блок')
  assert.match(String(tree.props.className), /dshs-sync-page/, 'у страницы есть класс с полями по краям')
  assert.deepEqual(tree.props.style.padding, undefined, 'поля задаёт класс, а не inline-стиль')

  const container = nodes.find((node) => node.props?.className === 'dshs-sync-container')
  assert.ok(container, 'центрированный контейнер найден')
  const { maxWidth, margin, width, boxSizing } = container.props.style
  assert.ok(typeof maxWidth === 'number' && maxWidth >= 900 && maxWidth <= 980, `max-width 900–980, а не ${maxWidth}`)
  assert.equal(margin, '0 auto', 'контейнер центрируется по горизонтали')
  assert.equal(width, '100%', 'контейнер занимает доступную ширину')
  assert.equal(boxSizing, 'border-box', 'поля входят в ширину контейнера')

  // Симметричные отступы и 16 px на узком экране — в слое оформления.
  const pageCss = styles.find((text) => typeof text === 'string' && text.includes('.dshs-sync-page'))
  assert.ok(pageCss, 'стили страницы внедряются')
  const base = pageCss.match(/\.dshs-sync-page\{padding:(\d+)px (\d+)px (\d+)px\}/)
  assert.ok(base, 'у страницы есть базовые поля')
  assert.equal(base[2], base[2], 'поля слева и справа одинаковые')
  assert.match(pageCss, /@media \(max-width:900px\)\{\.dshs-sync-page\{padding:\d+px 18px \d+px\}\}/, 'на 900 px поля 18 px')
  assert.match(pageCss, /@media \(max-width:640px\)\{\.dshs-sync-page\{padding:\d+px 14px \d+px\}/, 'на 640 px поля 14 px')
  assert.match(pageCss, /--dsw-alias-/, 'цвета берутся из токенов темы')
})

test('шапка: иконка-квадрат 52/14 с градиентом, заголовок, подзаголовок, чип и «Обновить»', () => {
  const header = nodes.find((node) => node.type === 'header')
  assert.ok(header, 'шапка страницы есть')
  assert.equal(header.props.className, 'dshs-sync-header')

  const headerNodes = walk(header)
  const title = headerNodes.find((node) => node.type === 'h1')
  assert.equal(textOf(title), 'Синхронизация сессий')
  assert.equal(title.props.style.fontSize, 20, 'заголовок страницы — 20 px')
  assert.ok(headerNodes.some((node) => node.type === 'p' && textOf(node).includes('между устройствами')), 'подзаголовок на месте')

  // Иконка — квадрат 52×52 radius 14: градиент + тёмная подложка, не белый круг.
  const icon = headerNodes.find((node) => node.props?.style?.width === 52 && node.props?.style?.height === 52)
  assert.ok(icon, 'иконка синхронизации 52×52')
  assert.equal(icon.props.style.borderRadius, 14, 'иконка — квадрат radius 14')
  assert.match(String(icon.props.style.background), /linear-gradient/, 'у иконки градиент')
  const backing = walk(icon).find((node) => node !== icon && String(node.props?.style?.background ?? '').startsWith('rgba(8,13,24'))
  assert.ok(backing, 'под белым символом тёмная подложка')

  // Чип состояния и время последней синхронизации.
  const chip = headerNodes.find((node) => String(node.props?.className ?? '').includes('dshs-sync-chip'))
  assert.ok(chip, 'статус-чип найден')
  assert.equal(chip.props.style.height, 32, 'чип — 32 px, а не пилюля')
  assert.equal(chip.props.style.borderRadius, 10, 'чип — radius 10')
  assert.match(textOf(chip), /настроено/, 'в настроенном состоянии чип говорит «настроено»')
  assert.match(textOf(header), /Последняя синхронизация/, 'чип показывает последнюю синхронизацию')

  // Черновик состояния (loading): до ответа host чип честно пишет «проверка…».
  assert.match(loadingText, /проверка/, 'пока состояние грузится — «проверка…»')

  assert.ok(buttonTexts.includes('Обновить'), 'в шапке есть кнопка «Обновить»')
})

test('P2: в панели «Синхронизация» строка метрик за 24 ч и предупреждение об алерте', () => {
  // Компактная строка метрик приходит из /state (metrics.line) — панель её
  // показывает в блоке результата, не дублируя расчёты на клиенте.
  const panelText = nodes.map(textOf).join('\n');
  assert.match(panelText, /за 24 ч: ok 5, ошибок 0/, 'строка метрик за 24 ч видна в панели');

  // Алерт: короткое предупреждение в панели и чип в шапке, подробности — в title.
  exported.__test.setHostState({
    ...readyState,
    metrics: {
      ...readyState.metrics,
      alert: {
        at: new Date().toISOString(),
        reason: 'errorStreak',
        errorKind: 'network',
        message: 'ошибок подряд: 2 — fetch failed',
        hint: 'Проверьте интернет и доступность хранилища.',
        streak: 2,
        successRate: 60,
      },
    },
  });
  const alertPage = walk(resolveNode(main.component({})));
  const alertText = alertPage.map(textOf).join('\n');
  assert.match(alertText, /ошибки синхронизации/, 'предупреждение об алерте в панели');
  assert.match(alertText, /ошибок подряд: 2/, 'текст алерта с причиной');
  assert.match(alertText, /Проверьте интернет/, 'что сделать из hint');
  exported.__test.setHostState(readyState);
});

test('поле «Хранить вложения в облаке (дней)»: 0–3650, подсказка и сохранение', () => {
  // Поле перенесено в «Дополнительно» → «Автоматизация и вложения»: видимая
  // часть страницы должна оставаться короткой.
  const automation = nodes.find((node) => node.type === 'section' && textOf(node).includes('Автоматизация и вложения'))
  assert.ok(automation, 'карточка «Автоматизация и вложения»')
  const labels = walk(automation).map(textOf).join('\n')
  assert.match(labels, /Хранить вложения в облаке \(дней\)/, 'подпись поля есть')
  assert.match(labels, /0 — не хранить в облаке/, 'подсказка объясняет 0')
  const field = walk(automation).find((node) => node.type === 'input' && node.props?.type === 'number'
    && Number(node.props?.max) === 3650)
  assert.ok(field, 'числовое поле с максимумом 3650')
  assert.equal(Number(field.props.min), 0, 'минимум 0')
  assert.match(String(field.props.title), /0 до 3650/, 'title описывает допустимый диапазон')
  // Текущее значение приходит из /state (в readyState оно не задано — 30).
  assert.equal(Number(field.props.value), 30, 'по умолчанию 30 дней')

  // Изменение поля делает карточку «Хранилище» «грязной»: «Сохранить» живёт
  // в видимой карточке, поэтому бейдж «есть изменения» появляется на ней.
  exported.__test.setDraft({ attachmentsRetentionDays: 14 })
  const withDraft = walk(resolveNode(main.component({})))
  const dirtyStorage = withDraft.find((node) => node.type === 'section' && textOf(node).includes('Хранилище'))
  assert.ok(walk(dirtyStorage).some((node) => node.props?.className === 'dshs-save-badge'), 'бейдж «есть изменения»')
  const changed = walk(withDraft.find((node) => node.type === 'section' && textOf(node).includes('Автоматизация и вложения')))
    .find((node) => node.type === 'input' && node.props?.type === 'number' && Number(node.props?.max) === 3650)
  assert.equal(Number(changed.props.value), 14, 'новое значение показано в поле')
  exported.__test.resetDraft()

  // Валидация 0–3650 одинаковая у клиента и host-части.
  const clamp = exported.__test.clampRetentionDays
  assert.equal(clamp(0), 0)
  assert.equal(clamp('30'), 30)
  assert.equal(clamp(3651), 3650)
  assert.equal(clamp(-5), 0)
  assert.equal(clamp(12.9), 12)
  assert.equal(clamp(''), 30, 'пустое поле не сбрасывает настройку')
  assert.equal(clamp('abc', 7), 7, 'нечисловое — сохранённое значение')
})

test('P0-3: чекбокс «Только принимать (pull-only)» и список проектов с пометкой', () => {
  const storage = nodes.find((node) => node.type === 'section' && textOf(node).includes('Хранилище'))
  assert.ok(storage, 'карточка «Хранилище»')
  const storageNodes = walk(storage)
  const storageText = storageNodes.map(textOf).join('\n')
  // Чекбокс в форме проекта: по умолчанию выключен (config.pullOnly === false).
  const pullOnlyLabel = storageNodes.find((node) => node.type === 'label'
    && textOf(node).includes('Только принимать (pull-only)'))
  assert.ok(pullOnlyLabel, 'чекбокс «Только принимать (pull-only)» на месте')
  const checkbox = walk(pullOnlyLabel).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.ok(checkbox, 'чекбокс — настоящий input[type=checkbox]')
  assert.equal(checkbox.props.checked, false, 'для writable-проекта выключен')
  // Список проектов: путь и пометка «только приём» у pullOnly-алиаса.
  assert.match(storageText, /Проекты в настройках/, 'список проектов в карточке')
  assert.match(storageText, /harness/, 'основной проект в списке')
  assert.match(storageText, /home-alias/, 'pullOnly-алиас в списке')
  assert.match(storageText, /только приём/, 'пометка «только приём» у алиаса')
})

test('секции-карточки с заголовками и единым оформлением', () => {
  // M3: страница перестроена из 12 карточек в 4 основных + 2 аккордеона;
  // служебные секции остались вложенными карточками внутри «Дополнительно».
  const titles = ['Хранилище', 'План и синхронизация', 'Сессии и режим', 'Резервный канал', 'Дополнительно', 'Опасная зона', 'Проверка окружения', 'Обслуживание', 'Удалить сессии по плану', 'Удалить дубли', 'Удалить пустые сессии', 'Убрать старые бэкапы и кэши', 'Профиль']
  for (const title of titles) {
    const heading = nodes.find((node) => node.type === 'h2' && textOf(node).trim() === title)
    assert.ok(heading, `секция «${title}» есть на странице`)
  }
  assert.ok(styleNodes.length >= 5, `карточек минимум 5, а не ${styleNodes.length}`)
  for (const card of styleNodes) {
    assert.equal(card.props.style.borderRadius, 14, 'у всех карточек одинаковый радиус')
    assert.equal(card.props.style.padding, '16px 18px', 'у всех карточек одинаковые поля')
    assert.match(String(card.props.style.border), /--dsw-alias-border/, 'границы из токенов темы')
    assert.ok(walk(card).some((child) => child.type === 'h2'), 'у каждой карточки есть заголовок')
  }
})

test('поля настроек и кнопки сохранены', () => {
  for (const label of [
    'Тип хранилища',
    'Адрес репозитория с сессиями (приватный)',
    'Путь к проекту на этом компьютере',
    'Идентификатор проекта (одинаковый на всех устройствах)',
    'Синхронизировать вложения (картинки и файлы из чата)',
    'Хранить вложения в облаке (дней)',
    'Папка облака для резерва',
  ]) {
    assert.ok(texts.includes(label), `поле «${label}» на месте`)
  }

  const selects = nodes.filter((node) => node.type === 'select')
  assert.ok(selects.length >= 1, 'есть выбор основного хранилища')
  const backends = selects[0].children.map((option) => option?.props?.value)
  assert.deepEqual(backends, ['git', 'folder', 'webdav', 'yandex'], 'все типы хранилищ сохранены')

  for (const label of ['Синхронизировать', 'Принять', 'Отправить', 'Сохранить', 'Создать репозиторий', 'Диагностика', 'Сверить']) {
    assert.ok(buttonTexts.includes(label), `кнопка «${label}» на месте`)
  }
  // 1.1.10: старые «Только отправить»/«Только принять» переименованы в
  // «Отправить»/«Принять», чтобы совпадать с блоком «Ручная синхронизация».
  assert.equal(buttonTexts.includes('Только принять'), false, 'старое имя «Только принять» убрано')
  assert.equal(buttonTexts.includes('Только отправить'), false, 'старое имя «Только отправить» убрано')
})

test('карточка «Резервный канал»: переключатель folder/webdav, статус и «Сверить»', () => {
  const card = nodes.find((node) => node.type === 'section' && textOf(node).includes('Резервный канал'))
  assert.ok(card, 'карточка «Резервный канал» есть на странице')
  assert.match(textOf(card), /Папка облака \(рекомендуется\)/, 'папка облака предложена как рекомендуемый вариант')
  assert.match(textOf(card), /WebDAV/, 'WebDAV оставлен как вариант')
  assert.match(textOf(card), /Сначала сверка/, 'без сверки видно предупреждение «Сначала сверка»')
  assert.match(textOf(card), /папка облака: C:\\cloud\\dsh-sync-backup/, 'показан выбранный путь облака')

  const toggles = walk(card).filter((node) => node.type === 'button' && node.props['aria-pressed'] !== undefined)
  assert.ok(toggles.length >= 2, 'переключатель резерва — кнопки-чипы')
  for (const toggle of toggles) {
    assert.equal(toggle.props.style.height, 32, 'переключатель — 32 px')
    assert.equal(toggle.props.style.borderRadius, 10, 'переключатель — радиус 10')
  }
  const folderToggle = toggles.find((node) => textOf(node).includes('Папка облака'))
  assert.equal(folderToggle.props['aria-pressed'], 'true', 'папка облака выбрана')
  const webdavToggle = toggles.find((node) => textOf(node).includes('WebDAV'))
  assert.equal(webdavToggle.props['aria-pressed'], 'false', 'WebDAV не выбран')
  const compare = nodes.find((node) => node.type === 'button' && textOf(node).trim() === 'Сверить')
  assert.ok(compare, 'кнопка «Сверить» на месте')
  assert.equal(compare.props.disabled, false, 'при сохранённых настройках сверка доступна')
})

test('проверка окружения: строки с зелёными точками', () => {
  for (const title of ['Node.js', 'git', 'Папка проекта', 'Репозиторий зеркала']) {
    assert.ok(texts.includes(title), `строка проверки «${title}» есть`)
  }
  const greenDots = nodes.filter(
    (node) => node.props?.style?.background && String(node.props.style.background).includes('state-success'),
  )
  assert.ok(greenDots.length >= 4, `зелёные точки нарисованы, а не ${greenDots.length}`)
})

test('панель действий и подсказки внизу страницы', () => {
  const actions = nodes.find((node) => node.props?.className === 'dshs-sync-actions')
  assert.ok(actions, 'панель действий есть')
  assert.equal(actions.props.style.borderRadius, 14, 'панель оформлена как карточка')
  const actionButtons = walk(actions).filter((node) => node.type === 'button').map((node) => textOf(node).trim())
  assert.deepEqual(actionButtons.sort(), ['Диагностика', 'Создать репозиторий'].sort(), 'в панели два служебных действия: глобальный «Сохранить» убран, сохранение — в карточках')
  assert.match(texts, /Репозиторий создаётся приватным/, 'подсказка про токен GitHub сохранена')
})

test('в секции обслуживания — проверка обновления и «Диагностика»', () => {
  const maintenance = nodes.find((node) => node.type === 'section' && textOf(node).includes('Обслуживание'))
  assert.ok(maintenance, 'секция «Обслуживание» найдена')
  assert.match(textOf(maintenance), /Проверяем версию|Актуально|Доступно обновление|Локальная установка|Состояние неизвестно/, 'статус проверки версии виден')
})

test('плашка обновления называет плагин и не теряет кнопку «Обновить»', () => {
  exported.__test.setUpdateState({
    status: 'behind',
    installed: 'aaaaaaa1111',
    latest: 'bbbbbbb2222',
    version: '1.0.70',
    // Host-часть отдаёт подпись без названия плагина: клиент должен добавить его сам.
    description: 'доступно обновление: v1.0.70 (aaaaaaa) → bbbbbbb',
  })
  try {
    const cardTree = resolveNode(main.component({}))
    const maintenance = walk(cardTree).find((node) => node.type === 'section' && textOf(node).includes('Обслуживание'))
    assert.ok(maintenance, 'секция «Обслуживание» найдена')
    const maintenanceText = textOf(maintenance)
    assert.match(maintenanceText, /Синхронизация сессий: доступно обновление/, 'заголовок называет плагин')
    assert.match(
      maintenanceText,
      /плагин «Синхронизация сессий»: v1\.0\.70 aaaaaaa → bbbbbbb/,
      'строка версий называет плагин и показывает обе версии',
    )
    const updateButton = walk(maintenance).find((node) => node.type === 'button' && textOf(node).trim() === 'Обновить')
    assert.ok(updateButton, 'кнопка «Обновить» на месте')
    assert.equal(typeof updateButton.props.onClick, 'function', 'обновление подключено')
  } finally {
    exported.__test.setUpdateState(null)
  }
})

test('кнопки страницы: 36/32, радиус 10, мягкая заливка brand, ширина по тексту', () => {
  const buttons = nodes.filter((node) => node.type === 'button')
  assert.ok(buttons.length >= 6, `кнопок на странице: ${buttons.length}`)
  for (const button of buttons) {
    const style = button.props.style ?? {}
    if (style.position === 'absolute') continue // иконка-шеврон, отдельный вариант
    assert.ok([32, 36].includes(style.height), `высота кнопки 32 или 36, а не ${style.height}`)
    assert.equal(style.borderRadius, 10, 'радиус кнопки 10')
    assert.equal(style.display, 'inline-flex', 'кнопка — inline-flex')
    assert.equal(style.fontWeight, 600, 'кнопка — 600')
    assert.equal(style.fontSize, 12.5, 'кнопка — 12.5')
    assert.equal(style.whiteSpace, 'nowrap', 'подпись не переносится')
    if (textOf(button).trim() !== '') {
      assert.equal(style.width, undefined, 'у текстовой кнопки нет фиксированной ширины')
      assert.equal(style.minWidth, undefined, 'нет фиксированной min-width')
    }
    assert.doesNotMatch(String(style.color ?? ''), /#fff|label-primary-foreground/i, 'нет белого текста на кнопке')
  }

  const primary = buttons.find((button) => String(button.props.className ?? '').includes('dshs-btn-primary'))
  assert.ok(primary, 'primary-кнопка «Синхронизировать» найдена')
  assert.match(String(primary.props.style.background), /color-mix\(in srgb, ?var\(--dsw-alias-brand-primary, #4a7dcc\) 18%, ?transparent\)/)
  assert.match(String(primary.props.style.border), /color-mix\(in srgb, ?var\(--dsw-alias-brand-primary, #4a7dcc\) 55%, ?transparent\)/)
  assert.equal(primary.props.style.color, 'var(--dsw-alias-brand-primary, #4a7dcc)')

  const headerRefresh = buttons.find((button) => textOf(button).includes('Обновить') && button.props.style.height === 32)
  assert.ok(headerRefresh, '«Обновить» в шапке — 32 px')
  assert.equal(headerRefresh.props.style.background, 'transparent')
})

test('секции режимов сессий и профиля: фильтр, список, рабочие пространства', () => {
  const modesSection = nodes.find((node) => node.type === 'section' && textOf(node).includes('Сессии и режим'))
  assert.ok(modesSection, 'секция «Сессии и режим синхронизации» есть')
  assert.match(textOf(modesSection), /Все \(\d+\)/, 'фильтр «Все» с количеством')
  assert.match(textOf(modesSection), /Облачные \(\d+\)/, 'фильтр «Облачные»')
  assert.match(textOf(modesSection), /Локальные \(\d+\)/, 'фильтр «Локальные»')
  assert.match(textOf(modesSection), /Требуют внимания \(\d+\)/, 'фильтр «Требуют внимания»')
  assert.match(textOf(modesSection), /Сделать облачными|Сделать локальными/, 'массовые кнопки режима')
  assert.match(textOf(modesSection), /Привязать непривязанные|Сессии появятся здесь|Под фильтр ничего не попало/, 'список сессий рендерится')

  const profileSection = nodes.find((node) => node.type === 'section' && textOf(node).includes('Профиль'))
  assert.ok(profileSection, 'секция «Профиль» есть')
  assert.match(textOf(profileSection), /Профиль|Загрузка состояния профиля/, 'состояние профиля видно')
  assert.match(textOf(profileSection), /Обновить состояние/, 'кнопка обновления состояния профиля')
})

test('новые элементы: кнопки 32 px, список сессий со скроллом, пункт меню сессии', () => {
  const modesSection = nodes.find((node) => node.type === 'section' && textOf(node).includes('Сессии и режим'))
  const chips = walk(modesSection).filter((node) => String(node.props?.className ?? '').includes('dshs-modes-chip'))
  assert.equal(chips.length, 4, 'четыре чипа фильтра')
  for (const chip of chips) {
    assert.equal(chip.props.style.height, 32, 'чип — 32 px')
    assert.equal(chip.props.style.borderRadius, 10, 'чип — радиус 10')
    assert.equal(chip.props.style.fontWeight, 600, 'чип — 600')
  }

  const pageCss = styles.find((text) => typeof text === 'string' && text.includes('.dshs-sync-page'))
  assert.match(pageCss, /\.dshs-modes-list\{[^}]*overflow-y:auto/, 'список сессий прокручивается внутри')
  assert.match(pageCss, /\.dshs-modes-list\{[^}]*max-height:320px/, 'у списка ограничена высота')
  assert.match(pageCss, /\.dshs-modes-row\{[^}]*min-width:0/, 'строки списка не распирают карточку')
  assert.match(pageCss, /\.dshs-modes-chip\{[^}]*height:32px/, 'чипы оформлены как кнопки')
  assert.match(pageCss, /\.dshs-menu-item\{[^}]*height:32px/, 'пункт меню сессии — 32 px')
  assert.match(pageCss, /\.dshs-menu-item:hover/, 'у пункта меню есть hover')
  assert.match(pageCss, /\.dshs-modes-chip:hover/, 'у чипов есть hover')
  assert.match(pageCss, /\.dshs-menu-item:focus-visible/, 'у пункта меню есть focus-visible')

  const menuRegistration = registrations.find((entry) => entry.options.name === 'sidebar.workspaces.session.menu.item')
  assert.ok(menuRegistration, 'пункт меню режима сессии зарегистрирован')
})

test('список сессий с данными: режимы, значки, действия и пункт меню', () => {
  assert.ok(exported.__test?.setSessionStates, 'тестовый крючок для состояния сессий доступен')
  exported.__test.setSessionStates({
    ok: true,
    states: {},
    sessions: [
      {
        id: 'session-local-1',
        title: 'Локальная работа',
        projectId: 'harness',
        path: 'C:\\work\\project',
        mode: 'local',
        state: 'green',
        badge: 'local',
        attached: true,
      },
      {
        id: 'session-cloud-1',
        title: 'Общая сессия',
        projectId: 'harness',
        path: 'C:\\work\\project',
        mode: 'cloud',
        state: 'orange',
        badge: 'pending',
        attached: true,
      },
      {
        id: 'session-free-1',
        title: '',
        projectId: 'harness',
        path: 'C:\\work\\project',
        mode: 'cloud',
        state: 'green',
        badge: 'unattached',
        attached: false,
      },
    ],
    modes: { local: 1, cloud: 2 },
    unattached: 1,
    cloud: { offline: false, ok: true, at: null, message: '' },
    attachAvailable: true,
  })

  const treeWithSessions = resolveNode(main.component({}))
  const sessionNodes = walk(treeWithSessions)
  const rows = sessionNodes.filter((node) => String(node.props?.className ?? '').includes('dshs-modes-row'))
  assert.equal(rows.length, 3, 'все три сессии отрисованы')
  const rowsText = rows.map(textOf).join('\n')
  assert.match(rowsText, /Локальная работа/, 'название локальной сессии видно')
  assert.match(rowsText, /Общая сессия/, 'название облачной сессии видно')
  assert.match(rowsText, /локальная/, 'у локальной сессии подпись режима')
  assert.match(rowsText, /облачная/, 'у облачной сессии подпись режима')
  assert.match(rowsText, /Локальная сессия: не синхронизируется/, 'значок локальной сессии подписан')
  assert.match(rowsText, /Есть неотправленные изменения/, 'значок «ждёт отправки» подписан')
  assert.match(rowsText, /не привязана к рабочему пространству/, 'значок «не привязана» подписан')
  const rowButtons = rows.flatMap((row) => walk(row).filter((node) => node.type === 'button').map(textOf))
  assert.ok(rowButtons.some((text) => text.includes('В облако')), 'локальную можно вернуть в облако')
  assert.ok(rowButtons.some((text) => text.includes('Локально')), 'облачную можно сделать локальной')
  assert.ok(sessionNodes.some((node) => node.type === 'button' && textOf(node).includes('Сделать локальными (0)')), 'массовая кнопка учитывает выбор')

  // Пункт меню для локальной сессии предлагает вернуть её в облако.
  const menuRegistration = registrations.find((entry) => entry.options.name === 'sidebar.workspaces.session.menu.item')
  const menuNode = resolveNode(menuRegistration.component({
    sessionId: 'session-local-1',
    useMenuOpenState: () => [false, () => {}],
  }))
  assert.match(textOf(menuNode), /Сделать облачной/, 'меню локальной сессии предлагает облако')
  const cloudMenuNode = resolveNode(menuRegistration.component({
    sessionId: 'session-cloud-1',
    useMenuOpenState: () => [false, () => {}],
  }))
  assert.match(textOf(cloudMenuNode), /Сделать локальной/, 'меню облачной сессии предлагает локальный режим')

  exported.__test.setSessionStates(null)
})

test('бейдж «форк»: подпись из host-словаря и подсказка о родителе', () => {
  assert.ok(exported.__test?.setSessionStates, 'крючок состояния сессий доступен')
  exported.__test.setSessionStates({
    ok: true,
    states: {},
    sessions: [
      {
        id: 'session-parent-1', title: 'Ветка', projectId: 'harness', path: 'C:\\work\\project',
        mode: 'cloud', state: 'green', badge: 'synced', attached: true,
        isFork: true, forkOf: 'session-12345678-90ab-cdef-1234-567890abcdef',
      },
      {
        id: 'session-fork-2', title: 'Форк без родителя', projectId: 'harness', path: 'C:\\work\\project',
        mode: 'cloud', state: 'green', badge: 'synced', attached: true,
        isFork: true, forkOf: '',
      },
      {
        id: 'session-plain-1', title: 'Обычная', projectId: 'harness', path: 'C:\\work\\project',
        mode: 'cloud', state: 'green', badge: 'synced', attached: true,
        isFork: false, forkOf: '',
      },
    ],
  })
  const forkNodes = walk(resolveNode(main.component({})))
  const badges = forkNodes.filter((node) => node.props?.className === 'dshs-fork-badge')
  assert.equal(badges.length, 2, 'бейдж есть у обоих форков и только у них')
  assert.equal(textOf(badges[0]).trim(), buildLabels().badges.fork.label, 'подпись — из host-словаря labels.badges.fork')
  assert.match(String(badges[0].props.title), /копия истории/i, 'подсказка объясняет форк без технического id')
  assert.doesNotMatch(String(badges[0].props.title), /session-|12345678/, 'id родителя не показывается в названии')
  assert.match(String(badges[1].props.title), /родител.*не записан/i, 'без forkOf честно говорим, что родителя нет')
  const css = styles.join('\n')
  assert.match(css, /\.dshs-fork-badge\{/, 'стиль бейджа внедрён')
  assert.match(css, /\.dshs-fork-badge\{[^}]*height:22px/, 'бейдж — 22 px, как остальные чипы строки')
  exported.__test.setSessionStates(null)
})

test('адаптив: flex-wrap кнопок, медиа 900/640, без белого на белом и fixed width', () => {
  const pageCss = styles.find((text) => typeof text === 'string' && text.includes('.dshs-sync-page'))
  assert.ok(pageCss, 'слой оформления страницы внедрён')
  assert.match(pageCss, /\.dshs-sync-page\{padding:28px 24px 48px;overflow-wrap:anywhere\}/)
  assert.match(pageCss, /\.dshs-sync-header\{gap:10px\}/)
  assert.match(pageCss, /@media \(max-width:900px\)/, 'есть медиа 900 px')
  assert.match(pageCss, /@media \(max-width:640px\)/, 'есть медиа 640 px')
  assert.match(pageCss, /button\.dshs-btn-primary:hover:not\(:disabled\)\{background:color-mix\(in srgb,var\(--dsw-alias-brand-primary/, 'hover primary — мягкая заливка brand')
  assert.doesNotMatch(pageCss, /button:hover:not\(:disabled\)\{background:rgba\(128,128,128/, 'нет старых rgba-кнопок')

  const container = nodes.find((node) => node.props?.className === 'dshs-sync-container')
  assert.equal(container.props.style.maxWidth, 960, 'контейнер 960 px')
  assert.equal(container.props.style.width, '100%')

  const dialogCss = styles.find((text) => typeof text === 'string' && text.includes('.dshsd-button{'))
  assert.ok(dialogCss, 'стили диалога удаления внедрены')
  assert.match(dialogCss, /\.dshsd-button\{[^}]*height:36px/)
  assert.match(dialogCss, /\.dshsd-button\{[^}]*padding:0 14px/)
  assert.match(dialogCss, /\.dshsd-button\{[^}]*border-radius:10px/)
  assert.match(dialogCss, /\.dshsd-button\{[^}]*font-size:12\.5px/)
  assert.match(dialogCss, /\.dshsd-button\{[^}]*font-weight:600/)
  assert.match(dialogCss, /\.dshsd-button\{[^}]*min-width:0/)
  assert.doesNotMatch(dialogCss, /min-width:72px/, 'нет фиксированной min-width у кнопок')
  assert.doesNotMatch(dialogCss, /\.dshsd-button-primary\{[^}]*button-primary-fill/, 'нет старой сплошной заливки brand')
  assert.match(dialogCss, /\.dshsd-button-primary\{[^}]*color-mix\(in srgb,var\(--dsw-alias-brand-primary/)
  assert.match(dialogCss, /\.dshsd-button-primary\{[^}]*color:var\(--dsw-alias-brand-primary/)
  assert.doesNotMatch(dialogCss, /button-primary\{[^}]*label-primary-foreground/, 'нет белого текста на primary')
  assert.match(dialogCss, /\.dshsd-button-delete:not\(:disabled\)\{[^}]*color-mix\(in srgb,var\(--dsw-alias-state-error-primary/)
  assert.match(dialogCss, /@media \(max-width:640px\)\{\.dshsd-footer/, 'на 640 px кнопки могут растягиваться')
})

test('«Удалённые»/карантин/restore удалены: в «Опасной зоне» только безвозвратное удаление', () => {
  assert.equal(exported.__test?.setTombstones, undefined, 'крючка списка удалённых больше нет')
  assert.ok(exported.__test?.setSessionStates, 'крючок сессий остался доступен')

  // В собранном клиенте нет прежней модели «Удалённых» и восстановления.
  for (const marker of ['Удалённые', 'карантин', '/api/dsh-sync/restore', '/api/dsh-sync/tombstones', 'setTombstones']) {
    assert.equal(source.includes(marker), false, `в client.js нет строки «${marker}»`)
  }

  const tree = resolveNode(main.component({}))
  const treeNodes = walk(tree)
  const text = treeNodes.map(textOf).join('\n')
  assert.equal(text.includes('Удалённые'), false, 'карточки «Удалённые» на странице нет')
  assert.equal(text.includes('карантин'), false, 'карантина в тексте страницы нет')
  const buttons = treeNodes.filter((node) => node.type === 'button').map((node) => textOf(node).trim())
  assert.equal(buttons.some((label) => /^Восстановить/.test(label)), false, 'кнопок восстановления нет')

  // Предупреждение о необратимости и Git-истории.
  const warning = treeNodes.find((node) => node.props?.className === 'dshs-danger-warning')
  assert.ok(warning, 'предупреждение «Опасной зоны» есть')
  assert.equal(warning.props.role, 'note')
  assert.match(textOf(warning), /Удаление безвозвратное/)
  assert.match(textOf(warning), /Отменить удаление или восстановить сессии нельзя/)
  assert.match(textOf(warning), /В истории Git могут остаться старые коммиты/)

  // Четыре карточки удаления в «Опасной зоне».
  const dangerPanel = treeNodes.find((node) => node.props?.id === 'dshs-panel-danger')
  assert.ok(dangerPanel, 'панель «Опасная зона» найдена')
  const dangerTitles = walk(dangerPanel).filter((node) => node.type === 'h2').map((node) => textOf(node).trim())
  for (const title of ['Удаление безвозвратное', 'Удалить сессии по плану', 'Удалить дубли', 'Удалить пустые сессии', 'Убрать старые бэкапы и кэши']) {
    assert.ok(dangerTitles.includes(title), `карточка «${title}» — в «Опасной зоне»`)
  }
  assert.ok(buttons.some((label) => label === 'Убрать старые бэкапы'), 'кнопка уборки старых бэкапов есть')
})

// ---- индикаторы по макету, умолчания пространств, облачная копия ----------

test('индикатор: маппинг состояний полосы и цвета', () => {
  const testApi = exported.__test
  assert.ok(testApi.indicatorStateOf, 'маппинг состояний доступен тестам')
  const states = testApi.INDICATOR_STATES
  assert.ok(states, 'описание состояний индикатора есть')

  // Точные проценты и цвета из макета.
  assert.equal(states.synced.percent, 100)
  assert.equal(states.synced.fill, 'gradient')
  assert.equal(states.pending.percent, 55)
  assert.equal(states.pending.fill, 'amber')
  // «Часовой» точки у pending больше нет: состояние показывает мягкая
  // пульсация заливки/свечения (CSS), а не отдельный dot.
  assert.equal(states.pending.dot, undefined, 'у pending нет точки-dot')
  assert.equal(states.exchanging.percent, 70)
  assert.equal(states.exchanging.fill, 'gradient')
  assert.equal(states.exchanging.dot, 'run')
  assert.equal(states.conflict.percent, 100)
  assert.equal(states.conflict.fill, 'red')
  assert.equal(states.conflict.breathe, true)
  assert.equal(states.conflict.bang, true, '«!» у конфликта остаётся без анимации')
  assert.equal(states.offline.percent, 25)
  assert.equal(states.offline.fill, 'gray')
  assert.equal(states.offline.crossed, true)
  assert.equal(states.local.kind, 'monitor')
  assert.equal(states.local.percent, 0)

  // Короткие подписи для двухстрочной подсказки — свои у каждого состояния.
  for (const code of ['synced', 'pending', 'exchanging', 'conflict', 'offline', 'local']) {
    assert.equal(typeof states[code].short, 'string', `у ${code} есть короткая подпись`)
    assert.ok(states[code].short.length <= 20, `${code}: короткая подпись не длиннее 20 символов`)
  }
  assert.notEqual(states.pending.short, states.synced.short)

  // Цвета бренда/янтарный/красный/серый — как в макете.
  assert.equal(testApi.INDICATOR_COLORS.brandFrom, '#6EE2FF')
  assert.equal(testApi.INDICATOR_COLORS.brandTo, '#4882FF')
  assert.equal(testApi.INDICATOR_COLORS.amber, '#F7BE4C')
  assert.equal(testApi.INDICATOR_COLORS.red, '#EC6064')
  assert.equal(testApi.INDICATOR_COLORS.gray, '#7E8694')

  // Код значка от host-части → визуальное состояние.
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'synced' }, {}), 'synced')
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'pending' }, {}), 'pending')
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'never' }, {}), 'pending')
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'unattached' }, {}), 'pending')
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'conflict' }, {}), 'conflict')
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'offline' }, {}), 'offline')
  assert.equal(testApi.indicatorStateOf({ mode: 'local', badge: 'local' }, {}), 'local')
  // Идёт обмен — синее облако с бегущей точкой, даже если прошлый значок «synced».
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'synced' }, { syncing: true }), 'exchanging')
  // Конфликт важнее идущего обмена.
  assert.equal(testApi.indicatorStateOf({ mode: 'cloud', badge: 'conflict' }, { syncing: true }), 'conflict')
})

test('индикатор: подсказка — режим, дата последней синхронизации, размер', () => {
  const testApi = exported.__test
  const tip = testApi.indicatorTip({
    id: 'session-1',
    mode: 'cloud',
    badge: 'synced',
    bytes: 2048,
    syncedAt: '2026-11-23T20:41:00.000Z',
  }, {})
  assert.match(tip, /Облачная сессия/)
  assert.match(tip, /Синхронизирована/)
  assert.match(tip, /последняя синхронизация 2026-11-23 20:41/)
  assert.match(tip, /размер 2,0 КБ/)

  const localTip = testApi.indicatorTip({
    id: 'session-2',
    mode: 'local',
    badge: 'local',
    bytes: 512,
    cloudCopy: true,
  }, {})
  assert.match(localTip, /Локальная сессия: не синхронизируется/)
  assert.match(localTip, /синхронизация отключена/)
  assert.match(localTip, /размер 512 Б/)
  assert.match(localTip, /в облаке есть копия/)

  // Неизвестное состояние — «ждёт синхронизации», без выдуманных дат.
  const unknown = testApi.indicatorTip({ id: 'session-3', mode: 'cloud', badge: 'offline' }, {})
  assert.match(unknown, /Облако недоступно/)
  assert.match(unknown, /ещё не синхронизировалась/)
  assert.equal(testApi.formatBytesShort(1024), '1,0 КБ')
  assert.equal(testApi.formatBytesShort(0), '')
})

test('индикатор: компактная подсказка — ровно две строки, без длинных фраз', () => {
  const testApi = exported.__test
  const session = {
    id: 'session-tip',
    mode: 'cloud',
    badge: 'synced',
    bytes: 8178892,
    syncedAt: '2020-01-05T15:16:00.000Z',
  }
  const lines = testApi.indicatorTipLines(session, {})
  assert.equal(lines.length, 2, 'подсказка — две строки')
  assert.equal(lines[0], 'Облачная · синхронизирована', 'первая строка: режим и состояние')
  assert.equal(lines[1], '05.01 · 7,8 МБ', 'вторая строка: день и размер')
  for (const line of lines) {
    assert.ok(line.length <= 36, `строка «${line}» компактна`)
    assert.doesNotMatch(line, /последняя синхронизация|синхронизация отключена/, 'без длинных фраз')
  }

  // Локальная сессия: «только здесь», вторая строка — размер без даты.
  const local = testApi.indicatorTipLines({ id: 's-local', mode: 'local', badge: 'local', bytes: 1536 }, {})
  assert.equal(local[0], 'Локальная · только здесь')
  assert.equal(local[1], '1,5 КБ')

  // Без размера и без даты остаётся одна строка (максимум две, не больше).
  const bare = testApi.indicatorTipLines({ id: 's-bare', mode: 'cloud', badge: 'never' }, {})
  assert.equal(bare.length, 2)
  assert.match(bare[0], /Облачная · ждёт отправки/)
  assert.match(bare[1], /ещё не синхронизировалась/)

  // Сегодняшняя дата сокращается до «15:16», старая — до «дд.мм».
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  const todayIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T15:16:00.000Z`
  assert.equal(testApi.shortIndicatorMoment(todayIso), '15:16', 'сегодня — только время')
  assert.equal(testApi.shortIndicatorMoment('2020-01-05T15:16:00.000Z'), '05.01')

  // Полная подсказка для aria остаётся содержательной.
  const linesForAria = testApi.indicatorTipLines({ id: 's-aria', mode: 'cloud', badge: 'conflict', bytes: 1024, syncedAt: null }, {})
  assert.deepEqual(linesForAria, ['Облачная · конфликт', 'ещё не синхронизировалась · 1,0 КБ'])
})

test('индикатор в списке: облако 26×18 + полоса 24×3, монитор 20×16, фокус и подсказка', () => {
  const testApi = exported.__test
  testApi.setSessionStates({
    ok: true,
    syncing: false,
    states: {},
    sessions: [
      { id: 'session-ind-synced', title: 'Синхронная', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', state: 'green', badge: 'synced', attached: true, bytes: 4096, syncedAt: '2026-11-23T20:41:00.000Z' },
      { id: 'session-ind-pending', title: 'Ждёт', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', state: 'orange', badge: 'pending', attached: true, bytes: 1000, syncedAt: '2026-11-20T10:00:00.000Z' },
      { id: 'session-ind-conflict', title: 'Конфликт', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', state: 'green', badge: 'conflict', attached: true, bytes: 1000, syncedAt: null },
      { id: 'session-ind-offline', title: 'Офлайн', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', state: 'orange', badge: 'offline', attached: true, bytes: 1000, syncedAt: null },
      { id: 'session-ind-local', title: 'Локальная', projectId: 'harness', path: 'C:\\work\\project', mode: 'local', state: 'green', badge: 'local', attached: true, bytes: 2048, syncedAt: null },
    ],
    modes: { local: 1, cloud: 4 },
    unattached: 0,
    workspaces: [],
    cloud: { offline: false, ok: true, at: null, message: '', skippedLocal: 0 },
    attachAvailable: true,
  })

  const treeWithIndicators = resolveNode(main.component({}))
  const indicatorNodes = walk(treeWithIndicators).filter((node) => String(node.props?.className ?? '') === 'dshs-ind')
  assert.equal(indicatorNodes.length, 5, 'у каждой строки свой индикатор')

  const byState = new Map(indicatorNodes.map((node) => [node.props['data-state'], node]))
  assert.deepEqual([...byState.keys()].sort(), ['conflict', 'local', 'offline', 'pending', 'synced'])

  // Все состояния — в одном боксе 20×14 под слот строки хоста: облако/монитор
  // одной высоты, рисунок не шире слота и не наезжает на название.
  const shapes = indicatorNodes
    .filter((node) => node.props['data-state'] !== 'local')
    .flatMap((node) => walk(node).filter((child) => child.type === 'svg'))
  assert.equal(shapes.length, 4, 'у четырёх облачных состояний есть облако')
  for (const cloud of shapes) {
    assert.equal(cloud.props.width, 20, 'облако 20 px')
    assert.equal(cloud.props.height, 14, 'облако 14 px')
    assert.equal(cloud.props.viewBox, '0 0 20 14', 'облако в том же боксе 20×14')
  }
  const monitor = walk(byState.get('local')).find((node) => node.type === 'svg')
  assert.equal(monitor.props.width, 20, 'монитор 20 px — как облако')
  assert.equal(monitor.props.height, 14, 'монитор 14 px — как облако')
  assert.equal(monitor.props.viewBox, '0 0 20 14', 'монитор в том же боксе 20×14')
  for (const child of walk(monitor)) {
    if (child.type === 'rect' || child.type === 'path') {
      assert.equal(child.props.strokeWidth, 1.5, `монитор: stroke ${child.props.strokeWidth}, а не 1.5`)
    }
  }
  // Полоса-статус 18×3 есть у всех состояний, у локальной — приглушённый трек.
  for (const state of ['synced', 'pending', 'conflict', 'offline', 'local']) {
    assert.equal(
      walk(byState.get(state)).some((node) => String(node.props?.className ?? '') === 'dshs-ind-bar'),
      true,
      `у ${state} есть полоса-статус (ряд одной высоты)`,
    )
  }

  // Заполнение полосы — проценты макета.
  const barWidth = (state) => {
    const bar = walk(byState.get(state)).find((node) => String(node.props?.className ?? '') === `dshs-ind-bar-fill dshs-ind-bar-fill-${state}`)
    assert.ok(bar, `заливка полосы ${state} нарисована`)
    return bar.props.style.width
  }
  assert.equal(barWidth('synced'), '100%')
  assert.equal(barWidth('pending'), '55%')
  assert.equal(barWidth('conflict'), '100%')
  assert.equal(barWidth('offline'), '25%')
  // У локальной заливки нет: полоса — только приглушённый трек (0 %).
  assert.equal(barWidth('local'), '0%')

  // У pending нет «часовой» точки: состояние показывает мягкая пульсация
  // заливки/свечения (CSS-анимация), лишнего элемента в DOM не появляется.
  assert.equal(walk(byState.get('pending')).some((node) => String(node.props?.className ?? '') === 'dshs-ind-dot'), false, 'у pending нет точки-dot')
  assert.equal(walk(byState.get('conflict')).some((node) => textOf(node) === '!'), true, '«!» у конфликта')
  const offlinePaths = walk(byState.get('offline')).filter((node) => node.type === 'path' && node.props.stroke === '#7E8694' && node.props.strokeWidth === 1.5)
  assert.equal(offlinePaths.length, 2, 'облако offline перечёркнуто')

  // Клавиатурный фокус и подсказка (tooltip-элемент + aria) у каждого индикатора.
  for (const node of indicatorNodes) {
    assert.equal(node.props.tabIndex, 0, 'индикатор доступен с клавиатуры')
    assert.equal(node.props.role, 'img')
    assert.equal(typeof node.props['aria-label'], 'string')
    assert.ok(node.props['aria-label'].length > 10, 'подсказка содержательна')
    assert.match(node.props['aria-label'], /Облачная сессия|Локальная сессия/)
    const tipNode = walk(node).find((child) => String(child.props?.className ?? '') === 'dshs-ind-tip')
    assert.ok(tipNode, 'всплывающая подсказка отрисована')
    assert.equal(tipNode.props.id, node.props['aria-describedby'])
    const tipLines = walk(tipNode).filter((child) => String(child.props?.className ?? '') === 'dshs-ind-tip-line')
    assert.equal(tipLines.length, 2, 'визуальная подсказка — две строки')
    for (const line of tipLines) {
      assert.equal(typeof textOf(line), 'string')
      assert.ok(textOf(line).length > 0 && textOf(line).length <= 40, 'строка подсказки компактна')
    }
    assert.notEqual(textOf(tipNode), node.props['aria-label'], 'визуальная подсказка компактнее aria-label')
  }
  const syncedTip = walk(byState.get('synced')).find((node) => String(node.props?.className ?? '') === 'dshs-ind-tip')
  const syncedTipLines = walk(syncedTip).filter((child) => String(child.props?.className ?? '') === 'dshs-ind-tip-line')
  assert.equal(textOf(syncedTipLines[0]), 'Облачная · синхронизирована', 'первая строка подсказки')
  assert.match(textOf(syncedTipLines[1]), /^23\.11 · 4,0 КБ$/, 'вторая строка: дата и размер')
  assert.match(textOf(byState.get('synced').props['aria-label']), /последняя синхронизация 2026-11-23 20:41/, 'полная подсказка осталась в aria-label')
  assert.match(textOf(byState.get('synced').props['aria-label']), /размер 4,0 КБ/)

  // Обмен с облаком: 70 % + бегущая точка.
  testApi.setSessionStates({
    ok: true,
    syncing: true,
    states: {},
    sessions: [
      { id: 'session-ind-exchanging', title: 'Обмен', projectId: 'harness', path: 'C:\\work\\project', mode: 'cloud', state: 'green', badge: 'synced', attached: true, bytes: 1000, syncedAt: null },
    ],
    modes: { local: 0, cloud: 1 },
    unattached: 0,
    workspaces: [],
    cloud: { offline: false, ok: true },
    attachAvailable: true,
  })
  const exchangingTree = resolveNode(main.component({}))
  const exchanging = walk(exchangingTree).find((node) => String(node.props?.className ?? '') === 'dshs-ind')
  assert.equal(exchanging.props['data-state'], 'exchanging')
  const exchangingFill = walk(exchanging).find((node) => String(node.props?.className ?? '').includes('dshs-ind-bar-fill-exchanging'))
  assert.equal(exchangingFill.props.style.width, '70%')
  assert.equal(walk(exchanging).some((node) => String(node.props?.className ?? '') === 'dshs-ind-run'), true, 'бегущая точка exchanging')

  // Слот левой панели отдаёт тот же индикатор, а не прежнюю точку.
  const indicatorSlot = registrations.find((entry) => entry.options.name === 'sidebar.session.row.leading')
  assert.ok(indicatorSlot, 'слот индикатора в списке сессий зарегистрирован')
  testApi.setSessionStates({
    ok: true,
    syncing: false,
    states: {},
    sessions: [
      { id: 'session-slot-1', mode: 'cloud', badge: 'synced', state: 'green', attached: true, bytes: 10 },
    ],
    modes: { local: 0, cloud: 1 },
    unattached: 0,
    workspaces: [],
    cloud: { offline: false, ok: true },
    attachAvailable: true,
  })
  const slotNode = resolveNode(indicatorSlot.component({ sessionId: 'session-slot-1' }))
  assert.equal(slotNode.type, 'span')
  assert.equal(slotNode.props.className, 'dshs-ind')
  assert.equal(slotNode.props['data-state'], 'synced')

  testApi.setSessionStates(null)
})

test('индикатор: единый бокс 20×14, полоса 18×3 и зазор до названия в CSS, без «часового» dot', () => {
  const pageCss = styles.find((text) => typeof text === 'string' && text.includes('.dshs-ind'))
  assert.ok(pageCss, 'стили индикатора внедрены')
  assert.match(pageCss, /\.dshs-ind\{[^}]*width:20px/, 'слот индикатора 20 px — как слот строки хоста')
  assert.match(pageCss, /\.dshs-ind\{[^}]*height:14px/, 'слот индикатора 14 px')
  assert.match(pageCss, /\.dshs-ind\{[^}]*margin-right:6px/, 'зазор до названия 6 px')
  assert.doesNotMatch(pageCss, /\.dshs-ind\{[^}]*margin:[^;}]*-\d/, 'отрицательных margin у индикатора нет')
  assert.match(pageCss, /\.dshs-ind-cloud\{[^}]*width:20px/, 'облако 20 px')
  assert.match(pageCss, /\.dshs-ind-cloud\{[^}]*height:14px/, 'облако 14 px')
  assert.match(pageCss, /\.dshs-ind-bar\{[^}]*width:18px/, 'полоса 18 px')
  assert.match(pageCss, /\.dshs-ind-bar\{[^}]*height:3px/, 'полоса 3 px')
  assert.match(pageCss, /\.dshs-ind-bar\{[^}]*border-radius:1\.5px/, 'радиус полосы 1.5')
  assert.match(pageCss, /\.dshs-ind-bar\{[^}]*position:absolute/, 'полоса внутри того же бокса')
  assert.match(pageCss, /\.dshs-ind\{[^}]*position:relative/, 'бокс — точка отсчёта полосы')
  // Локальная: полоса есть, но трек приглушён и заливки нет.
  assert.match(pageCss, /\.dshs-ind\[data-state="local"\] \.dshs-ind-bar\{[^}]*background:/, 'у локальной приглушённый трек')
  assert.match(pageCss, /\.dshs-ind\[data-state="local"\] \.dshs-ind-bar>span\{background:transparent\}/, 'у локальной нет заливки')
  // «Часового» дот-элемента больше нет: у pending только мягкая пульсация.
  assert.doesNotMatch(pageCss, /\.dshs-ind-dot/, 'класс точки-dot удалён')
  assert.doesNotMatch(pageCss, /@keyframes dshs-ind-pulse/, 'кадра пульсации точки нет')
  assert.match(pageCss, /@keyframes dshs-ind-soft-pulse/, 'мягкая пульсация заливки/свечения pending')
  assert.match(pageCss, /\.dshs-ind\[data-state="pending"\] \.dshs-ind-cloud\{animation:dshs-ind-soft-pulse/, 'pending пульсирует заливкой/свечением')
  // Подсказка: две строки, ширина ограничена и не больше сайдбара.
  assert.match(pageCss, /\.dshs-ind-tip\{[^}]*max-width:220px/, 'подсказка не шире 220 px')
  assert.match(pageCss, /\.dshs-ind-tip\{[^}]*flex-direction:column/, 'подсказка — колонка строк')
  assert.match(pageCss, /\.dshs-ind-tip-line\{display:block/, 'строка подсказки — блок')
})

test('подсказка индикатора: ширина min(220, панель−16) и clamp внутри сайдбара', () => {
  const testApi = exported.__test
  assert.equal(typeof testApi.computeIndicatorTipBox, 'function', 'чистая функция расчёта бокса доступна тесту')
  assert.equal(typeof testApi.placeIndicatorTip, 'function', 'позиционирование доступно тесту')

  const viewport = { left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 }
  const panel = { left: 0, top: 40, width: 260, height: 720, right: 260, bottom: 760 }
  const anchor = { left: 20, right: 46, top: 100, bottom: 118, width: 26, height: 18 }

  // Панель 260 px: ширина подсказки = min(220, 260−16) = 220. Справа места
  // нет (220 px не помещаются между иконкой и краем), подсказка прижимается
  // к внутреннему краю панели и остаётся целиком внутри сайдбара.
  const wide = testApi.computeIndicatorTipBox({ anchor, panel, viewport, height: 42 })
  assert.equal(wide.width, 220, 'ширина min(220, панель−16)')
  assert.equal(wide.left, 8, 'подсказка прижата внутрь панели, а не за край')
  assert.ok(wide.left >= panel.left + 8, 'не выходит за левый край панели')
  assert.ok(wide.left + wide.width <= panel.right - 8, 'не выходит за правый край панели')
  assert.ok(wide.top >= panel.top, 'не выходит за верх панели')
  assert.ok(wide.top + 42 <= panel.bottom, 'не выходит за низ панели')

  // Широкая панель 400 px: места справа хватает — подсказка справа от иконки.
  const deskPanel = { left: 0, top: 40, width: 400, height: 720, right: 400, bottom: 760 }
  const beside = testApi.computeIndicatorTipBox({ anchor, panel: deskPanel, viewport, height: 42 })
  assert.equal(beside.left, 54, 'при достаточном месте — справа от иконки')
  assert.ok(beside.left + beside.width <= deskPanel.right - 8)

  // Иконка у правого края панели: подсказка переезжает влево и всё равно
  // остаётся внутри панели (clamp, а не за краем).
  const rightAnchor = { ...anchor, left: 230, right: 256 }
  const flipped = testApi.computeIndicatorTipBox({ anchor: rightAnchor, panel, viewport, height: 42 })
  assert.equal(flipped.width, 220)
  assert.ok(flipped.left >= panel.left + 8)
  assert.ok(flipped.left + flipped.width <= panel.right - 8, 'перевёрнутая подсказка внутри панели')

  // Узкая панель 180 px: ширина 164 px, всё внутри панели (строки переносятся).
  const narrowPanel = { left: 0, top: 40, width: 180, height: 600, right: 180, bottom: 640 }
  const narrow = testApi.computeIndicatorTipBox({ anchor: { ...anchor, left: 120, right: 146 }, panel: narrowPanel, viewport, height: 60 })
  assert.equal(narrow.width, 164, 'ширина = панель − 16')
  assert.ok(narrow.left >= 8, 'левая граница панели соблюдена')
  assert.ok(narrow.left + narrow.width <= 172, 'правая граница панели соблюдена')

  // Без панели-предка — fallback на viewport, не дальше его границ.
  const windowBox = testApi.computeIndicatorTipBox({ anchor: { ...anchor, left: 1220, right: 1246 }, panel: null, viewport, height: 42 })
  assert.equal(windowBox.width, 220)
  assert.ok(windowBox.left >= 8)
  assert.ok(windowBox.left + windowBox.width <= viewport.width - 8, 'подсказка не уезжает за окно')

  // placeIndicatorTip с моками getBoundingClientRect: та же геометрия и запись
  // координат в style (headless-проверка без браузера).
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  try {
    globalThis.window = { ...savedWindow, innerWidth: 1280, innerHeight: 800 }
    globalThis.document = { ...savedDocument, body: {}, documentElement: {} }
    const tip = { offsetHeight: 42, offsetWidth: 220, style: {} }
    const panelElement = {
      ...panel,
      parentElement: null,
      getBoundingClientRect: () => panel,
    }
    panelElement.parentElement = null
    const indicator = {
      getBoundingClientRect: () => anchor,
      parentElement: panelElement,
      querySelector: (selector) => (selector === '.dshs-ind-tip' ? tip : null),
    }
    const box = testApi.placeIndicatorTip(indicator)
    assert.deepEqual(box, { left: 8, top: 88, width: 220 }, 'placeIndicatorTip возвращает рассчитанный бокс')
    assert.equal(tip.style.left, '8px')
    assert.equal(tip.style.top, '88px')
    assert.equal(tip.style.width, '220px', 'ширина из min(220, панель−16)')
    assert.equal(tip.style.maxWidth, '220px')

    // Узкая панель: ширина 164 и координаты внутри панели, а не окна.
    const narrowTip = { offsetHeight: 60, offsetWidth: 164, style: {} }
    const narrowPanelElement = {
      ...narrowPanel,
      parentElement: null,
      getBoundingClientRect: () => narrowPanel,
    }
    const narrowIndicator = {
      getBoundingClientRect: () => ({ ...anchor, left: 120, right: 146 }),
      parentElement: narrowPanelElement,
      querySelector: () => narrowTip,
    }
    const narrowBox = testApi.placeIndicatorTip(narrowIndicator)
    assert.equal(narrowBox.width, 164)
    assert.ok(narrowBox.left >= 8 && narrowBox.left + narrowBox.width <= 172, 'узкая панель: подсказка внутри')
    assert.equal(narrowTip.style.width, '164px')

    // Узкая панель + длинная вторая строка: высота меряется уже после установки
    // ширины, поэтому вертикальный clamp учитывает перенос строк.
    const wrappedTip = {
      style: {},
      get offsetHeight() { return this.style.width === '164px' ? 73 : 43 },
    }
    const bottomPanel = { left: 0, top: 40, width: 180, height: 600, right: 180, bottom: 640 }
    const bottomIndicator = {
      getBoundingClientRect: () => ({ left: 120, right: 146, top: 600, bottom: 618, width: 26, height: 18 }),
      parentElement: { ...bottomPanel, parentElement: null, getBoundingClientRect: () => bottomPanel },
      querySelector: () => wrappedTip,
    }
    const wrappedBox = testApi.placeIndicatorTip(bottomIndicator)
    assert.equal(wrappedTip.style.width, '164px', 'ширина ставится до измерения высоты')
    assert.ok(wrappedBox.top >= 40, 'подсказка не выше панели')
    assert.ok(wrappedBox.top + 73 <= 640, `перенос строк учтён: подсказка не ниже панели (top ${wrappedBox.top}, height ${wrappedTip.offsetHeight})`)

    // Нет панели-предка — fallback на viewport.
    const lone = {
      getBoundingClientRect: () => anchor,
      parentElement: null,
      querySelector: () => ({ offsetHeight: 42, style: {} }),
    }
    const loneBox = testApi.placeIndicatorTip(lone)
    assert.equal(loneBox.width, 220)
    assert.ok(loneBox.left >= 8 && loneBox.left + loneBox.width <= 1272, 'viewport-fallback внутри окна')
  } finally {
    globalThis.window = savedWindow
    globalThis.document = savedDocument
  }
})

test('reduced-motion: анимации выключены, заполнение и «!» остаются', () => {
  const pageCss = styles.find((text) => typeof text === 'string' && text.includes('.dshs-ind'))
  assert.ok(pageCss, 'стили индикатора внедрены')
  assert.match(pageCss, /@keyframes dshs-ind-soft-pulse/)
  assert.match(pageCss, /@keyframes dshs-ind-run/)
  assert.match(pageCss, /@keyframes dshs-ind-breathe/)
  assert.match(pageCss, /@media\(prefers-reduced-motion:reduce\)\{/, 'есть медиа reduced-motion')
  assert.match(pageCss, /@media\(prefers-reduced-motion:reduce\)\{[^}]*animation:none !important/, 'при reduced-motion анимации выключены')
  // Размеры и заполнение — не в анимации: полоса и проценты остаются.
  assert.match(pageCss, /\.dshs-ind-bar\{[^}]*width:18px/, 'полоса 18 px')
  assert.match(pageCss, /\.dshs-ind-bar\{[^}]*height:3px/, 'полоса 3 px')
  assert.match(pageCss, /\.dshs-ind-bar\{[^}]*border-radius:1\.5px/, 'радиус полосы 1.5')
  assert.match(pageCss, /\.dshs-ind-bar-fill-synced[^{]*\{[^}]*linear-gradient\(90deg,#6EE2FF,#4882FF\)/, 'синяя заливка бренда')
  assert.match(pageCss, /\.dshs-ind-bar-fill-pending\{background:#F7BE4C\}/)
  assert.match(pageCss, /\.dshs-ind-bar-fill-conflict\{background:#EC6064\}/)
  assert.match(pageCss, /\.dshs-ind-bar-fill-offline\{background:#7E8694\}/)
  assert.match(pageCss, /\.dshs-ind-bang\{[^}]*color:#EC6064/, '«!» конфликта виден и без анимации')
  assert.match(pageCss, /\.dshs-ind-bang\{[^}]*right:-1px/, '«!» выровнен по боксу')
  assert.match(pageCss, /\.dshs-ind:focus-visible\{outline:/, 'у индикатора есть focus-visible')
  assert.match(pageCss, /\.dshs-ind:hover \.dshs-ind-tip,\.dshs-ind:focus-visible \.dshs-ind-tip\{opacity:1/, 'подсказка видна по hover/focus')
})

test('умолчание режима рабочих пространств: селектор в карточке режимов', () => {
  exported.__test.setSessionStates({
    ok: true,
    syncing: false,
    states: {},
    sessions: [],
    modes: { local: 0, cloud: 0 },
    unattached: 0,
    workspaces: [
      { id: 'ws-alpha', title: 'Alpha', path: 'C:\\work\\alpha', sessions: 3, defaultMode: 'local' },
      { id: 'ws-beta', title: 'Beta', path: 'C:\\work\\beta', sessions: 2, defaultMode: 'cloud' },
    ],
    cloud: { offline: false, ok: true, at: null, message: '' },
    attachAvailable: true,
  })
  const tree = resolveNode(main.component({}))
  const nodes = walk(tree)
  const text = nodes.map(textOf).join('\n')
  assert.match(text, /Режим по умолчанию для рабочих пространств/)
  assert.match(text, /Действует для новых сессий; уже переключённые сессии не меняются\./)
  assert.match(text, /Alpha · сессий: 3/)
  assert.match(text, /Beta · сессий: 2/)

  const select = nodes.find((node) => node.type === 'select' && String(node.props?.['aria-label'] ?? '').startsWith('Режим по умолчанию для Alpha'))
  assert.ok(select, 'селектор умолчания для Alpha есть')
  assert.equal(select.props.value, 'local', 'умолчание Alpha — локальная')
  const options = select.children.map((option) => option?.props?.value)
  assert.deepEqual(options, ['cloud', 'local'])
  assert.match(text, /Облачная/)
  assert.match(text, /Локальная/)

  const modesCss = styles.find((textCss) => typeof textCss === 'string' && textCss.includes('.dshs-ws-default-row'))
  assert.ok(modesCss, 'стили умолчаний внедрены')
  assert.match(modesCss, /\.dshs-ws-default-row\{[^}]*flex-wrap:wrap/, 'строка умолчания переносится на узком экране')
  assert.match(modesCss, /\.dshs-ws-defaults\{[^}]*min-width:0/, 'блок не распирает карточку')

  exported.__test.setSessionStates(null)
})

test('облачная копия локальной сессии: подсказка и действие «Удалить копию из облака»', () => {
  exported.__test.setSessionStates({
    ok: true,
    syncing: false,
    states: {},
    sessions: [
      {
        id: 'session-local-copy',
        title: 'Локальная работа',
        projectId: 'harness',
        path: 'C:\\work\\project',
        mode: 'local',
        state: 'green',
        badge: 'local',
        attached: true,
        bytes: 2048,
        syncedAt: null,
        cloudCopy: true,
        cloudCopyBytes: 1536,
      },
    ],
    modes: { local: 1, cloud: 0 },
    unattached: 0,
    workspaces: [],
    cloud: { offline: false, ok: true, at: null, message: '' },
    attachAvailable: true,
  })
  const tree = resolveNode(main.component({}))
  const nodes = walk(tree)
  const text = nodes.map(textOf).join('\n')
  assert.match(text, /В облаке есть копия \(1,5 КБ\), локально отключена — сессия остаётся здесь\./)
  const deleteButton = nodes.find((node) => node.type === 'button' && textOf(node).trim() === 'Удалить копию из облака')
  assert.ok(deleteButton, 'кнопка «Удалить копию из облака» есть')
  assert.equal(deleteButton.props.disabled, false)
  assert.equal(deleteButton.props.style.height, 32, 'кнопка действия 32 px')
  assert.equal(deleteButton.props.style.borderRadius, 10)
  const copyHint = nodes.find((node) => String(node.props?.className ?? '').includes('dshs-cloud-copy'))
  assert.ok(copyHint, 'блок-подсказка оформлен классом dshs-cloud-copy')

  // Отдельное действие и в меню сессии: подсказка + подтверждение вторым кликом.
  const menuRegistration = registrations.find((entry) => entry.options.name === 'sidebar.workspaces.session.menu.item')
  const menuNode = resolveNode(menuRegistration.component({
    sessionId: 'session-local-copy',
    useMenuOpenState: () => [false, () => {}],
  }))
  const menuText = textOf(menuNode)
  assert.match(menuText, /Удалить копию из облака/, 'действие в меню сессии')
  assert.match(menuText, /в облаке есть копия, локальная сессия останется/)

  const pageCss = styles.find((textCss) => typeof textCss === 'string' && textCss.includes('.dshs-ind'))
  assert.match(pageCss, /\.dshs-cloud-copy\{[^}]*min-width:0/, 'подсказка не распирает строку')
  assert.match(pageCss, /\.dshs-cloud-copy-actions\{[^}]*flex-wrap:wrap/, 'кнопки подтверждения переносятся')

  exported.__test.setSessionStates(null)
})

test('skippedLocal в панели: строка «Локальных сессий пропущено» и журнал', () => {
  exported.__test.setHostState({
    ...readyState,
    lastRun: {
      at: '2026-11-22T10:00:00.000Z',
      ok: true,
      message: 'синхронизировано',
      skippedLocal: 4,
      localMirrorProtected: 2,
    },
    history: [
      { at: '2026-11-22T09:00:00.000Z', ok: true, message: 'отправлено: 2', skippedLocal: 4 },
    ],
  })
  const tree = resolveNode(main.component({}))
  const text = walk(tree).map(textOf).join('\n')
  assert.match(text, /Локальных сессий пропущено: 4 \(копий в зеркале защищено: 2\)\./)
  assert.match(text, /локальных пропущено: 4/)
  exported.__test.setHostState(readyState)
})

test('карточка «Проверка»: план из шести корзин, «ничего не изменено» и «Применить удаления (N)»', () => {
  assert.equal(typeof exported.__test.setPlan, 'function', 'крючок плана доступен тестам')

  // Пустое состояние: кнопка «Проверить» и подсказка, что изменения не делаются.
  exported.__test.setPlan(null)
  const emptyText = walk(resolveNode(main.component({}))).map(textOf).join('\n')
  assert.match(emptyText, /Сравнение локальных сессий с зеркалом/, 'карточка «Проверка» на странице')
  assert.match(emptyText, /Удаления выполняются только кнопкой «Применить удаления»/, 'подсказка про подтверждение')
  assert.ok(emptyText.includes('Проверить'), 'кнопка «Проверить» есть без плана')

  const plan = {
    ok: true,
    readOnly: true,
    action: 'plan',
    at: '2026-11-22T10:05:00.000Z',
    message: 'Проверка выполнена: удалений 2 ждёт подтверждения; ничего не изменено.',
    counts: { onlyLocal: 1, onlyCloud: 2, same: 3, localAhead: 4, cloudAhead: 5, conflicts: 6 },
    sizes: { onlyLocal: 1024, onlyCloud: 2048, same: 3072, localAhead: 4096, cloudAhead: 5120, conflicts: 6144 },
    buckets: {
      onlyLocal: [{ id: 'session-local-1' }],
      onlyCloud: [{ id: 'session-cloud-1' }, { id: 'session-cloud-2' }],
      same: [],
      localAhead: [],
      cloudAhead: [],
      conflicts: [],
    },
    deletions: [
      { id: 'session-drop-1', title: 'Старый диалог', humanReason: 'удалено локально', reason: 'prune', size: 512 },
      { id: 'session-drop-2', title: '', humanReason: 'удалено вместе с родителем', reason: 'children', size: 256, parent: 'session-drop-1' },
    ],
    deletionCount: 2,
    localSkipped: 1,
    warnings: [],
    requireConfirmation: { removed: 2, subagents: 1, maxCount: 5, maxRatio: 0.2, overCount: false },
  }
  exported.__test.setPlan(plan)
  const nodes = walk(resolveNode(main.component({})))
  const text = nodes.map(textOf).join('\n')

  // Корзины подписаны и показывают числа.
  for (const label of ['Только локально', 'Только в зеркале', 'Совпадают', 'Локально новее', 'В зеркале новее', 'Расхождения']) {
    assert.ok(nodes.some((node) => textOf(node).includes(label)), `корзина «${label}» на странице`)
  }
  assert.match(text, /Только локально/, 'подпись корзины')
  assert.match(text, /Только в зеркале/, 'счётчики и списки корзин')

  // План — только чтение: подпись «ничего не изменено» и блок удалений.
  assert.match(text, /ничего не изменено/i)
  assert.match(text, /Было бы удалено из зеркала: 2/)
  assert.match(text, /Удаления 2 2 · безвозвратно/, 'список удалений свёрнут, но счётчик и необратимость видны')
  assert.match(text, /Восстановить их будет нельзя/, 'предупреждение о субагентах при удалении по плану')

  // Кнопка удалений невидима до подтверждения: сначала «Применить удаления (N)».
  const applyButton = nodes.find((node) => node.type === 'button' && textOf(node).trim() === 'Применить удаления (2)')
  assert.ok(applyButton, 'кнопка «Применить удаления (2)» есть только при deletions > 0')
  assert.equal(applyButton.props.style.height, 36, 'кнопка удалений 36 px')
  assert.equal(applyButton.props.style.borderRadius, 10)
  const checkButton = nodes.find((node) => node.type === 'button' && textOf(node).trim() === 'Проверить снова')
  assert.ok(checkButton, 'после проверки кнопка предлагает проверить снова')

  // Без удалений план говорит прямо, что удалять нечего.
  exported.__test.setPlan({ ...plan, deletions: [], deletionCount: 0, requireConfirmation: undefined })
  const noDeletions = walk(resolveNode(main.component({}))).map(textOf).join('\n')
  assert.match(noDeletions, /Удалять нечего: в плане нет сессий к удалению\./)
  assert.equal(noDeletions.includes('Применить удаления'), false, 'кнопка удалений скрыта, когда удалений нет')

  exported.__test.setPlan(null)
})

// ---- ручная синхронизация: первый рабочий блок «Обзора» --------------------
test('верхний блок «Ручная синхронизация»: четыре действия, одна строка легенды и стиль 36/10', () => {
  exported.__test.setSyncBusy('')
  exported.__test.setSyncResult(null)
  const manualNodes = walk(resolveNode(main.component({})))
  const manual = manualNodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  assert.ok(manual, 'карточка «Ручная синхронизация» есть на странице')

  // После редизайна «Обзор» открывается карточкой статуса, а ручные действия
  // идут сразу под ней — до вкладки «Синхронизация» с «Хранилищем».
  const cards = manualNodes.filter((node) => typeof node.props?.className === 'string' && String(node.props.className).split(' ').includes('dshs-sync-card'))
  assert.ok(cards.length >= 5, `карточек на странице: ${cards.length}`)
  const manualIndex = cards.indexOf(manual)
  assert.ok(manualIndex > 0, 'блок ручного обмена найден среди карточек')
  assert.equal(cards[manualIndex - 1].props.id, 'dshs-sync-status', 'непосредственно перед ручным блоком — карточка статуса синхронизации')
  const storageIndex = cards.findIndex((node) => textOf(node).includes('Хранилище') && node.type === 'section')
  assert.ok(manualIndex < storageIndex, 'ручной обмен идёт раньше «Хранилища»')
  // Объяснения шагов — ОДНА строка-легенда, а не три абзаца под кнопками:
  // подробности у каждой кнопки в title/aria-label.
  const manualText = textOf(manual)
  assert.match(manualText, /Синхронизировать — принять изменения с сервера и отправить свои/)
  assert.match(manualText, /Отправить — ваши изменения уйдут на сервер/)
  assert.match(manualText, /Принять — забрать изменения с сервера/)
  assert.match(manualText, /Проверить — только сравнить, ничего не менять/)

  const manualButtons = walk(manual).filter((node) => node.type === 'button')
  assert.deepEqual(
    manualButtons.map((button) => textOf(button).trim()),
    ['Синхронизировать', 'Отправить', 'Принять', 'Проверить'],
    'четыре кнопки: полный обмен, два направления и проверка плана',
  )
  for (const button of manualButtons) {
    assert.equal(button.props.style.height, 36, 'кнопка блока — 36 px')
    assert.equal(button.props.style.borderRadius, 10, 'кнопка блока — radius 10')
    assert.equal(button.props.style.fontSize, 12.5, 'кнопка блока — 12.5')
    assert.equal(button.props.style.whiteSpace, 'nowrap', 'подпись не переносится')
    assert.equal(button.props.disabled, false, 'без операции кнопки активны')
  }
  assert.equal(manualButtons[0].props.title, 'Принять изменения с сервера и отправить свои')
  assert.equal(manualButtons[1].props.title, 'Отправить разрешённые изменения; проект «только принимать» не отправляется')
  assert.equal(manualButtons[2].props.title, 'Забрать изменения с сервера')
  assert.equal(manualButtons[3].props.title, 'Проверить, что есть в хранилище: только сравнить локальные сессии с зеркалом, ничего не менять')
  for (const button of manualButtons) {
    assert.equal(button.props['aria-label'], undefined, 'видимая подпись остаётся доступным именем, aria-label её не подменяет')
  }
  // Ровно один primary в карточке.
  assert.equal(manualButtons[0].props.className, 'dshs-btn-primary', '«Синхронизировать» — primary')
  assert.equal(manualButtons[1].props.className, undefined, '«Отправить» — secondary')
  assert.equal(manualButtons[2].props.className, undefined, '«Принять» — secondary')
  assert.equal(manualButtons[3].props.className, undefined, '«Проверить» — secondary')
  // Кнопки вызывают существующие действия: run(sync/push/pull).
  const onClickOf = (action) => manualButtons.find((button) => button.props['data-action'] === action).props.onClick
  assert.equal(typeof onClickOf('sync'), 'function')
  assert.equal(typeof onClickOf('push'), 'function')
  assert.equal(typeof onClickOf('pull'), 'function')
  assert.equal(typeof onClickOf('plan'), 'function')
  assert.equal(manualButtons.filter((button) => button.props['data-action'] === 'plan').length, 1, '«Проверить» помечена data-action=plan')
})

test('во время операции: disabled у всех, спиннер и «Синхронизация…/Отправляю…/Принимаю…»', () => {
  for (const [busy, busyLabel] of [['sync', 'Синхронизация…'], ['push', 'Отправляю…'], ['pull', 'Принимаю…']]) {
    exported.__test.setSyncBusy(busy)
    const nodes = walk(resolveNode(main.component({})))
    const manual = nodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
    const buttons = walk(manual).filter((node) => node.type === 'button')
    assert.ok(buttons.every((button) => button.props.disabled === true), `все кнопки disabled при busy=${busy}`)
    assert.equal(buttons.filter((button) => textOf(button).includes(busyLabel)).length, 1, `подпись «${busyLabel}» у нажатой кнопки`)
    const spinners = walk(manual).filter((node) => node.props?.className === 'dshs-sync-spinner')
    assert.equal(spinners.length, 1, 'спиннер только на нажатой кнопке')
  }
  exported.__test.setSyncBusy('')
})

test('итог действия: счётчики, «что дальше», ошибка с «Повторить»', () => {
  // push: «Готово: отправлено N, коммит создан» и подсказка про «Принять».
  exported.__test.setSyncResult({ action: 'push', ok: true, at: '2026-12-01T20:00:00.000Z', skipped: false, busy: false, message: '', counts: { pushed: 3, committed: true, failures: 0 } })
  let nodes = walk(resolveNode(main.component({})))
  let manual = nodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  let text = textOf(manual)
  assert.match(text, /Готово: отправлено 3, коммит создан\./)
  assert.match(text, /на других устройствах нажмите «Принять»/)
  assert.equal(walk(manual).some((node) => node.type === 'button' && textOf(node).trim() === 'Повторить'), false, 'при успехе «Повторить» нет')

  // pull: принятые сессии и «перезапустите DSH».
  exported.__test.setSyncResult({ action: 'pull', ok: true, at: '2026-12-01T20:01:00.000Z', skipped: false, busy: false, message: '', counts: { imported: 2, updated: 1, conflicts: 1, deleted: 0 } })
  nodes = walk(resolveNode(main.component({})))
  manual = nodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  text = textOf(manual)
  assert.match(text, /Готово: принято 2, обновлено 1, конфликтов: 1\./)
  assert.match(text, /перезапуска DSH/)

  // plan: только чтение — подписано «Ничего не изменено».
  exported.__test.setSyncResult(exported.__test.summarizePlan({ ok: true, counts: { onlyLocal: 4, onlyCloud: 2, conflicts: 0, deletions: 1 }, deletionCount: 1 }))
  nodes = walk(resolveNode(main.component({})))
  manual = nodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  text = textOf(manual)
  assert.match(text, /К отправке: 4\./)
  assert.match(text, /К приёму: 2\./)
  assert.match(text, /К удалению: 1\./)
  assert.match(text, /ничего не изменено/)
  assert.match(text, /Дальше: «Отправить»/)

  // Ошибка: текст ошибки и кнопка «Повторить» (32 px, radius 10).
  exported.__test.setSyncResult({ action: 'push', ok: false, at: '2026-12-01T20:03:00.000Z', skipped: false, busy: false, message: 'нет доступа к репозиторию', counts: {} })
  nodes = walk(resolveNode(main.component({})))
  manual = nodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  text = textOf(manual)
  assert.match(text, /Ошибка: нет доступа к репозиторию/)
  const retry = walk(manual).find((node) => node.type === 'button' && textOf(node).trim() === 'Повторить')
  assert.ok(retry, 'при ошибке есть «Повторить»')
  assert.equal(retry.props.style.height, 32, '«Повторить» — 32 px')
  assert.equal(retry.props.style.borderRadius, 10)
  assert.equal(typeof retry.props.onClick, 'function', 'повтор подключён')

  exported.__test.setSyncResult(null)
})

test('план с pull-only: «к отправке» по pushCounts, пояснение про pull-only', () => {
  // Баг 1.1.13: общие корзины считают все проекты, включая pull-only-алиас того
  // же пути, поэтому UI писал «к отправке 58», хотя push отправлял 1 сессию.
  const summary = exported.__test.summarizePlan({
    ok: true,
    counts: { onlyLocal: 58, onlyCloud: 2, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    pushCounts: { onlyLocal: 1, onlyCloud: 0, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    pullOnlyCounts: { onlyLocal: 57, onlyCloud: 0, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    pullOnlyProjects: ['home-alias'],
    deletionCount: 0,
  })
  assert.equal(summary.counts.toPush, 1, 'к отправке — только writable-часть')
  assert.equal(summary.counts.pullOnlyLocal, 57, 'вклад pull-only для пояснения')
  exported.__test.setSyncResult(summary)

  const nodes = walk(resolveNode(main.component({})))
  const manual = nodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  assert.ok(manual, 'карточка «Ручная синхронизация» на странице')
  assert.match(
    textOf(manual),
    /К отправке: 1 · только приём — не отправляется: 57\./,
    'реальное число к отправке и пояснение про pull-only',
  )
  assert.match(textOf(manual), /К приёму: 2\./)

  // Короткая строка подвала — те же числа, без ложного «58».
  const short = textOf(resolveNode(exported.__test.SyncFooterActions({ wide: true })))
  assert.match(short, /Проверено: к отправке 1 · только приём 57/)
  assert.doesNotMatch(short, /к отправке 58/)

  // Без примечания (pull-only нет) текст остаётся прежним.
  const plain = exported.__test.summarizePlan({
    ok: true,
    counts: { onlyLocal: 3, onlyCloud: 1, conflicts: 0 },
    pushCounts: { onlyLocal: 3, localAhead: 0 },
    pullOnlyCounts: { onlyLocal: 0, localAhead: 0 },
    pullOnlyProjects: [],
    deletionCount: 0,
  })
  assert.equal(plain.counts.toPush, 3)
  assert.equal(plain.counts.pullOnlyLocal, 0)
  exported.__test.setSyncResult(plain)
  const plainNodes = walk(resolveNode(main.component({})))
  const plainManual = plainNodes.find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  const plainText = textOf(plainManual)
  assert.match(plainText, /К отправке: 3\./)
  assert.match(plainText, /К приёму: 1\./)
  assert.doesNotMatch(plainText, /только приём — не отправляется/)

  // Старый ответ без pushCounts: счёт прежний — по общим локальным корзинам.
  const legacy = exported.__test.summarizePlan({
    ok: true,
    counts: { onlyLocal: 4, onlyCloud: 2, conflicts: 0 },
    deletionCount: 0,
  })
  assert.equal(legacy.counts.toPush, 4, 'совместимость со старой host-частью')

  exported.__test.setSyncResult(null)
})

// ---- подвал левой панели: кнопки синхронизации убраны ------------------------
test('подвал левой панели: кнопки синхронизации не регистрируются, ручной обмен — на странице', () => {
  const registration = registrations.find((entry) => entry.options.name === 'sidebar.footer.action')
  assert.equal(registration, undefined, 'в слоте sidebar.footer.action нет кнопок синхронизации')
  assert.equal(typeof exported.__test.SyncFooterActions, 'function', 'старый компонент доступен тестам')
})

test('подвал: развёрнутая панель — три кнопки 36 px с подписями и title', () => {
  exported.__test.setSyncBusy('')
  exported.__test.setSyncResult(null)
  const nodes = walk(resolveNode(exported.__test.SyncFooterActions({ wide: true })))
  const buttons = nodes.filter((node) => node.type === 'button')
  assert.equal(buttons.length, 3, 'три кнопки в ряду')
  assert.deepEqual(buttons.map((button) => textOf(button).trim()), ['Проверить', 'Отправить', 'Принять'])
  assert.equal(buttons[1].props['data-primary'], 'true', '«Отправить» — primary')
  assert.equal(buttons[0].props['data-primary'], undefined, '«Проверить» — secondary')
  for (const button of buttons) {
    assert.equal(button.props.disabled, false, 'без операции кнопки активны')
    assert.match(String(button.props.title), /Проверить — Только сравнить, ничего не менять|Отправить — Отправить ваши изменения на сервер|Принять — Забрать изменения с сервера/, 'title объясняет шаг')
    assert.ok(String(button.props['aria-label']).length > 0, 'есть aria-label')
  }
  assert.equal(buttons[0].props.title, 'Проверить — Только сравнить, ничего не менять')
  assert.equal(buttons[2].props.title, 'Принять — Забрать изменения с сервера')
  // CSS: кнопки 36 px radius 10, ряд переносится, свёрнутый вариант 32×32.
  const footerCss = styles.find((text) => typeof text === 'string' && text.includes('.dshs-footer-sync-btn'))
  assert.ok(footerCss, 'стили подвала внедряются')
  assert.match(footerCss, /\.dshs-footer-sync-btn\{[^}]*height:36px/, 'кнопка подвала — 36 px')
  assert.match(footerCss, /\.dshs-footer-sync-btn\{[^}]*border-radius:10px/, 'кнопка подвала — radius 10')
  assert.match(footerCss, /\[data-wide="false"\] \.dshs-footer-sync-btn\{[^}]*width:32px/, 'свёрнутый вариант — 32 px')
  assert.match(footerCss, /\[class\*='footArea'\] \[class\*='footerActions'\]\{[^}]*flex-wrap:wrap/, 'ряд в подвале переносится')
  assert.match(footerCss, /dshs-footer-sync-spin/, 'спиннер описан')
})

test('подвал: свёрнутая панель — три иконки без текста, title и aria-label', () => {
  exported.__test.setSyncBusy('')
  const nodes = walk(resolveNode(exported.__test.SyncFooterActions({ wide: false })))
  const buttons = nodes.filter((node) => node.type === 'button')
  assert.equal(buttons.length, 3, 'три иконки на рельсе')
  for (const button of buttons) {
    assert.equal(textOf(button).trim(), '', 'в свёрнутом виде подписи скрыты')
    assert.ok(String(button.props.title).length > 0, 'title остаётся')
    assert.ok(String(button.props['aria-label']).length > 0, 'aria-label остаётся')
  }
  const wrapper = nodes.find((node) => node.props?.className === 'dshs-footer-sync')
  assert.equal(wrapper.props['data-wide'], 'false', 'компонент знает про свёрнутый режим')
  const svgs = nodes.filter((node) => node.type === 'svg')
  assert.equal(svgs.length, 3, 'иконки — inline SVG, без эмодзи')
  for (const icon of svgs) {
    assert.equal(icon.props.width, 16, 'иконка свёрнутого режима — 16 px')
    assert.equal(icon.props.fill, 'none', 'иконки одного стиля (линии)')
  }
})

test('подвал: busy отключает кнопки и показывает спиннер; итог виден в развёрнутом', () => {
  exported.__test.setSyncBusy('pull')
  let nodes = walk(resolveNode(exported.__test.SyncFooterActions({ wide: true })))
  let buttons = nodes.filter((node) => node.type === 'button')
  assert.ok(buttons.every((button) => button.props.disabled === true), 'во время операции все disabled')
  assert.ok(nodes.some((node) => node.props?.className === 'dshs-footer-sync-spin'), 'спиннер на нажатой кнопке')
  assert.equal(buttons.filter((button) => button.props['data-busy'] === 'true').length, 1, 'data-busy только у одной')

  exported.__test.setSyncBusy('')
  exported.__test.setSyncResult({ action: 'push', ok: true, at: '2026-12-01T20:05:00.000Z', skipped: false, busy: false, message: '', counts: { pushed: 3 } })
  nodes = walk(resolveNode(exported.__test.SyncFooterActions({ wide: true })))
  assert.match(textOf(nodes[nodes.length - 1]) + ' ' + nodes.map(textOf).join(' '), /Готово: отправлено 3/, 'итог под рядом')
  exported.__test.setSyncResult(null)
})

test('P1-4: строка «Пустых: N» и кнопка «Убрать пустые сейчас» в «Опасной зоне»', () => {
  const withBlank = {
    ...readyState,
    config: { ...readyState.config, blankQuarantineHours: 24 },
    status: { ...readyState.status, blank: { count: 3, ids: ['session-a'], hours: 24 } },
  }
  exported.__test.setHostState(withBlank)
  const nodes = walk(resolveNode(main.component({})))
  const line = nodes.find((node) => node.props?.className === 'dshs-blank-line')
  assert.ok(line, 'строка пустых сессий есть')
  assert.equal(line.props['data-blank-count'], '3', 'счётчик пустых в data-атрибуте')
  assert.match(textOf(line), /Пустых сессий: 3; автоудаление через 24 ч/, 'строка «Пустых сессий: N; автоудаление через X ч»')
  const button = walk(line).find((node) => node.type === 'button' && textOf(node).trim() === 'Убрать пустые сейчас')
  assert.ok(button, 'кнопка «Убрать пустые сейчас» есть')
  assert.match(String(button.props.title), /безвозвратно/i, 'кнопка предупреждает о безвозвратности')
  assert.match(String(button.props.title), /подтвержден/i, 'кнопка предупреждает о подтверждении')
  assert.equal(button.props.disabled, false, 'при наличии пустых кнопка доступна')

  // 0 часов: авто-карантин выключен — строка объясняет, кнопка не активна без пустых.
  exported.__test.setHostState({
    ...withBlank,
    config: { ...withBlank.config, blankQuarantineHours: 0 },
    status: { ...withBlank.status, blank: { count: 0, ids: [], hours: 0 } },
  })
  const offNodes = walk(resolveNode(main.component({})))
  const offLine = offNodes.find((node) => node.props?.className === 'dshs-blank-line')
  assert.ok(offLine, 'строка есть и при выключенном автоудалении')
  assert.match(textOf(offLine), /Пустых сессий нет — автоудаление выключено/, 'строка объясняет 0')
  const offButton = walk(offLine).find((node) => node.type === 'button' && textOf(node).trim() === 'Убрать пустые сейчас')
  assert.equal(offButton.props.disabled, true, 'без пустых кнопка disabled')

  exported.__test.setHostState(readyState)
})

test('P1-4: поле «Убирать пустые сессии через (часов)» в «Автоматизации» и clamp 0–8760', () => {
  exported.__test.setHostState({
    ...readyState,
    config: { ...readyState.config, blankQuarantineHours: 24 },
  })
  const nodes = walk(resolveNode(main.component({})))
  const automation = nodes.find((node) => node.type === 'section' && textOf(node).includes('Автоматизация и вложения'))
  assert.ok(automation, 'карточка «Автоматизация и вложения»')
  const automationText = walk(automation).map(textOf).join('\n')
  assert.match(automationText, /Убирать пустые сессии через \(часов\)/, 'подпись поля есть')
  const field = walk(automation).find((node) => node.type === 'input'
    && Number(node.props?.max) === 8760)
  assert.ok(field, 'числовое поле с максимумом 8760')
  assert.equal(Number(field.props.min), 0, 'минимум 0')
  assert.equal(Number(field.props.value), 24, 'значение по умолчанию 24 ч')
  assert.match(String(field.props.title), /0 до 8760/, 'title объясняет диапазон')

  // Clamp одинаковый у клиента и host-части: 0 — выключено.
  const clamp = exported.__test.clampBlankQuarantineHours
  assert.equal(clamp(0), 0)
  assert.equal(clamp('48'), 48)
  assert.equal(clamp(''), 24, 'пустое поле не сбрасывает настройку')
  assert.equal(clamp('abc', 12), 12)
  assert.equal(clamp(-5), 0)
  assert.equal(clamp(12.9), 12)
  assert.equal(clamp(100000), 8760, 'не больше года')
  assert.equal(exported.__test.automationDirtyOf({ blankQuarantineHours: 0 }, { blankQuarantineHours: 24 }), true, 'изменение поля делает карточку «Автоматизация и вложения» «грязной»')
  assert.equal(exported.__test.automationDirtyOf({ blankQuarantineHours: 24 }, { blankQuarantineHours: 24 }), false)
  assert.equal(exported.__test.storageDirtyOf({ blankQuarantineHours: 0 }, { blankQuarantineHours: 24 }), false, 'поле автоматизации не зажигает бейдж «Хранилища»')
  exported.__test.setHostState(readyState)
})

test('A4: галка «Уведомлять об ошибках синхронизации» в «Автоматизации»', () => {
  // По умолчанию (в конфиге нет alerts) уведомления включены.
  const defaults = walk(resolveNode(main.component({})))
  const defaultAutomation = defaults.find((node) => node.type === 'section' && textOf(node).includes('Автоматизация и вложения'))
  const defaultLabel = walk(defaultAutomation).find((node) => node.type === 'label'
    && textOf(node).includes('Уведомлять об ошибках синхронизации'))
  assert.ok(defaultLabel, 'галка есть в карточке «Автоматизация и вложения»')
  const defaultInput = walk(defaultLabel).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.equal(defaultInput.props.checked, true, 'по умолчанию уведомления включены')
  assert.match(String(defaultLabel.props.title), /dsh-notify/, 'подсказка называет канал уведомлений')

  // Сохранённое notify=false показывает снятую галку.
  exported.__test.setHostState({
    ...readyState,
    config: { ...readyState.config, alerts: { enabled: true, notify: false } },
  })
  const nodes = walk(resolveNode(main.component({})))
  const automation = nodes.find((node) => node.type === 'section' && textOf(node).includes('Автоматизация и вложения'))
  const label = walk(automation).find((node) => node.type === 'label'
    && textOf(node).includes('Уведомлять об ошибках синхронизации'))
  const input = walk(label).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.equal(input.props.checked, false, 'notify=false — галка снята')
  assert.match(walk(automation).map(textOf).join('\n'), /[Оо]шибка синхронизации/, 'текст объясняет, что придёт')

  // Изменение галки делает «грязной» карточку «Автоматизация и вложения»,
  // а «Хранилище» остаётся чистым (флаги разделены).
  assert.equal(exported.__test.automationDirtyOf({ alertsNotify: true }, { alerts: { notify: false } }), true)
  assert.equal(exported.__test.automationDirtyOf({ alertsNotify: false }, { alerts: { notify: false } }), false)
  assert.equal(exported.__test.automationDirtyOf({ alertsNotify: true }, {}), false, 'по умолчанию notify=true')
  assert.equal(exported.__test.storageDirtyOf({ alertsNotify: true }, { alerts: { notify: false } }), false, 'уведомления не относятся к «Хранилищу»')
  const savedNotifyOff = { ...readyState.config, alerts: { enabled: true, notify: false } }
  exported.__test.setDraft({ ...exported.__test.draftFromConfig(savedNotifyOff, readyState), alertsNotify: true })
  const withDraft = walk(resolveNode(main.component({})))
  const dirtyStorage = withDraft.find((node) => node.type === 'section' && textOf(node).includes('Хранилище'))
  assert.equal(walk(dirtyStorage).some((node) => node.props?.className === 'dshs-save-badge'), false, 'на «Хранилище» бейджа нет')
  const dirtyAutomation = withDraft.find((node) => node.type === 'section' && textOf(node).includes('Автоматизация и вложения'))
  assert.ok(walk(dirtyAutomation).some((node) => node.props?.className === 'dshs-save-badge'), 'бейдж «есть изменения» на «Автоматизации и вложениях»')
  exported.__test.resetDraft()
  exported.__test.setHostState(readyState)
})

// ---- задача 45: понятные числа и причины (U1–U4) ---------------------------
test('U1: 10 субагентов pull-only — «отправлено 0 из 10 · пропущено 10: pull-only родитель», зелёный тон', () => {
  exported.__test.setSyncBusy('')
  const ids = Array.from({ length: 10 }, (_, index) => `session-sub-${index}`)
  const summary = exported.__test.summarizeSync('push', {
    ok: true,
    action: 'push',
    message: '',
    push: {
      pushed: 0,
      committed: false,
      failures: 0,
      considered: 10,
      unsent: 10,
      skipReasons: { counts: { pullOnly: 10 }, ids: { pullOnly: ids }, total: 10, actionableTotal: 10 },
      byProject: [{ id: 'home', pullOnly: true, pushed: 0, unsent: 10, considered: 10, skipReasons: { pullOnly: 10 } }],
    },
  })
  exported.__test.setSyncResult(summary)

  const manual = walk(resolveNode(main.component({}))).find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  const text = textOf(manual)
  assert.match(text, /Готово: отправлено 0 из 10 · пропущено 10: pull-only родитель\./)
  assert.match(text, /home: отправлено 0, пропущено 10: pull-only родитель/)
  assert.match(text, /Субагенты едут вместе с родителем/, 'подсказка про субагентов')
  const resultBox = walk(manual).find((node) => node.props?.className === 'dshs-manual-result')
  assert.ok(resultBox, 'блок итога есть')
  assert.equal(resultBox.props['data-tone'], 'ok', 'зелёный тон: ошибки нет, 0 отправлено — не потеря')
  assert.equal(walk(manual).some((node) => node.type === 'button' && textOf(node).trim() === 'Повторить'), false)
  exported.__test.setSyncResult(null)
})

test('U2: 3 локальные по режиму — «пропущено 3: локальная по режиму»', () => {
  exported.__test.setSyncBusy('')
  const summary = exported.__test.summarizeSync('push', {
    ok: true,
    action: 'push',
    message: '',
    push: {
      pushed: 3,
      committed: true,
      failures: 0,
      considered: 6,
      unsent: 3,
      skipReasons: { counts: { local: 3 }, ids: { local: ['session-a', 'session-b', 'session-c'] } },
      byProject: [{ id: 'harness', pullOnly: false, pushed: 3, unsent: 3, considered: 6, skipReasons: { local: 3 } }],
    },
  })
  exported.__test.setSyncResult(summary)
  const manual = walk(resolveNode(main.component({}))).find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  const text = textOf(manual)
  assert.match(text, /Готово: отправлено 3 из 6 · пропущено 3: локальная по режиму, коммит создан\./)
  assert.match(text, /harness: отправлено 3, пропущено 3: локальная по режиму/)
  const resultBox = walk(manual).find((node) => node.props?.className === 'dshs-manual-result')
  assert.equal(resultBox.props['data-tone'], 'ok')
  exported.__test.setSyncResult(null)
})

test('U3: реальная ошибка сети — красный тон и текст ошибки', () => {
  exported.__test.setSyncBusy('')
  const summary = exported.__test.summarizeSync('push', {
    ok: false,
    action: 'push',
    message: 'нет соединения с сервером',
    push: null,
  })
  exported.__test.setSyncResult(summary)
  const manual = walk(resolveNode(main.component({}))).find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  const text = textOf(manual)
  assert.match(text, /Ошибка: нет соединения с сервером/)
  const resultBox = walk(manual).find((node) => node.props?.className === 'dshs-manual-result')
  assert.equal(resultBox.props['data-tone'], 'error', 'красный — только при реальной ошибке')
  assert.ok(walk(manual).some((node) => node.type === 'button' && textOf(node).trim() === 'Повторить'), 'есть «Повторить»')
  exported.__test.setSyncResult(null)
})

test('U4: всё синхронизировано — «всё на месте» без цифр-пугалок, зелёный тон', () => {
  exported.__test.setSyncBusy('')

  // Отправка: отправлять нечего (все копии совпадают).
  exported.__test.setSyncResult(exported.__test.summarizeSync('push', {
    ok: true,
    action: 'push',
    message: '',
    push: { pushed: 0, committed: false, failures: 0, considered: 0, unsent: 0, skipReasons: { counts: { same: 167 } }, byProject: [] },
  }))
  let manual = walk(resolveNode(main.component({}))).find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  let text = textOf(manual)
  assert.match(text, /Всё на месте: отправлять нечего\./)
  assert.doesNotMatch(text, /167/, 'число совпавших копий не пугает')
  let resultBox = walk(manual).find((node) => node.props?.className === 'dshs-manual-result')
  assert.equal(resultBox.props['data-tone'], 'ok')

  // Проверка: ни отправлять, ни принимать нечего.
  exported.__test.setSyncResult(exported.__test.summarizePlan({
    ok: true,
    counts: { onlyLocal: 0, onlyCloud: 0, same: 167, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    pushCounts: { onlyLocal: 0, localAhead: 0 },
    pullOnlyCounts: { onlyLocal: 0, localAhead: 0 },
    skipReasons: { counts: { same: 167 } },
    deletionCount: 0,
  }))
  manual = walk(resolveNode(main.component({}))).find((node) => node.type === 'section' && textOf(node).includes('Ручная синхронизация'))
  text = textOf(manual)
  assert.match(text, /Всё на месте: отправлять и принимать нечего\. Ничего не изменено\./)
  assert.doesNotMatch(text, /167/)
  assert.match(text, /Дальше ничего делать не нужно/)
  resultBox = walk(manual).find((node) => node.props?.className === 'dshs-manual-result')
  assert.equal(resultBox.props['data-tone'], 'ok')
  exported.__test.setSyncResult(null)
})

test('U1: план «Проверить» — разбивка по проектам и причина у «только локально»', () => {
  exported.__test.setPlan({
    ok: true,
    readOnly: true,
    action: 'plan',
    at: '2026-12-03T19:00:00.000Z',
    message: 'Проверка выполнена: удалений нет; ничего не изменено. Только приём — не отправляется: 11.',
    counts: { onlyLocal: 12, onlyCloud: 1, same: 167, localAhead: 2, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    sizes: { onlyLocal: 1024, onlyCloud: 0, same: 0, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    buckets: {
      onlyLocal: [{ id: 'session-local-1' }],
      onlyCloud: [],
      same: [],
      localAhead: [],
      cloudAhead: [],
      conflicts: [],
      duplicates: [],
    },
    pushCounts: { onlyLocal: 1, onlyCloud: 0, same: 0, localAhead: 2, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    pullOnlyCounts: { onlyLocal: 11, onlyCloud: 0, same: 79, localAhead: 0, cloudAhead: 0, conflicts: 0, duplicates: 0 },
    pullOnlyProjects: ['harness'],
    byProject: [
      { id: 'deepseek-harness', pullOnly: false, toPush: 3, pullOnlyLocal: 0, counts: { onlyLocal: 1, onlyCloud: 1, same: 88, localAhead: 2 }, skipReasons: { local: 1, same: 88 } },
      { id: 'harness', pullOnly: true, toPush: 0, pullOnlyLocal: 11, counts: { onlyLocal: 11, onlyCloud: 0, same: 79, localAhead: 0 }, skipReasons: { pullOnly: 11, local: 1, same: 79 } },
    ],
    skipReasons: {
      counts: { pullOnly: 11, local: 2, parentMissing: 0, blank: 0, ownerBlocked: 0, ruleLocal: 0, guarded: 0, failure: 0, same: 167, duplicate: 0 },
      ids: { pullOnly: ['session-local-1'] },
      details: [{ id: 'session-local-1', projectId: 'harness', reason: 'pullOnly' }],
      total: 180,
      actionableTotal: 13,
    },
    skippedDetails: [{ id: 'session-local-1', projectId: 'harness', reason: 'pullOnly' }],
    deletions: [],
    deletionCount: 0,
    localSkipped: 2,
    warnings: [],
  })
  const nodes = walk(resolveNode(main.component({})))
  const text = nodes.map(textOf).join('\n')
  assert.match(text, /К отправке: 3 · только приём — не отправляется: 11 · к приёму: 1/, 'общий итог без пугающей суммы')
  assert.match(text, /deepseek-harness: к отправке 3/, 'по проекту — к отправке')
  assert.match(text, /harness: только приём — не отправляется 11/, 'по проекту — только приём')
  assert.match(text, /не отправляется 11 \(pull-only родитель\)/, 'причина рядом с «только локально»')
  assert.match(text, /Локальных сессий не участвует в обмене: 2 \(локальная по режиму: 2\)/)
  assert.match(text, /Субагенты едут вместе с родителем/, 'подсказка про субагентов в плане')
  assert.doesNotMatch(text, /к отправке 12/, 'никакой общей пугающей суммы')
  exported.__test.setPlan(null)
})

test('P2-GC: строка «К уборке: N» и кнопка «Убрать старые бэкапы» в «Опасной зоне»', () => {
  const withGc = {
    ...readyState,
    config: { ...readyState.config, gc: { enabled: true, backupDays: 30, quarantineDays: 30 } },
    gc: {
      enabled: true,
      backupDays: 30,
      quarantineDays: 30,
      candidates: 3,
      files: 12,
      bytes: 5 * 1024 * 1024,
      oldest: '2026-10-01T09:00:00.000Z',
      groups: {
        backups: { candidates: 2, files: 8, bytes: 4 * 1024 * 1024, oldest: '2026-10-01T09:00:00.000Z', off: false, days: 30 },
        deleted: { candidates: 1, files: 4, bytes: 1024 * 1024, oldest: '2026-10-20T09:00:00.000Z', off: false, days: 30 },
      },
    },
  }
  exported.__test.setHostState(withGc)
  const nodes = walk(resolveNode(main.component({})))
  const storage = nodes.find((node) => node.type === 'section' && textOf(node).includes('Убрать старые бэкапы и кэши'))
  assert.ok(storage, 'карточка «Убрать старые бэкапы и кэши»')
  const storageNodes = walk(storage)
  const line = storageNodes.find((node) => node.props?.className === 'dshs-gc-line')
  assert.ok(line, 'строка GC есть')
  assert.equal(line.props['data-gc-count'], '3', 'счётчик кандидатов в data-атрибуте')
  assert.match(textOf(line), /К уборке: 3 каталог\(ов\), 5,0 МБ; старше 30 дн\./, 'строка называет объём и срок')
  const button = storageNodes.find((node) => node.type === 'button' && textOf(node).trim() === 'Убрать старые бэкапы')
  assert.ok(button, 'кнопка «Убрать старые бэкапы» есть')
  assert.match(String(button.props.title), /подтверждения/i, 'кнопка предупреждает о подтверждении')
  assert.equal(button.props.disabled, false, 'при наличии кандидатов кнопка доступна')

  // Кандидатов нет — кнопка недоступна, строка объясняет.
  exported.__test.setHostState({
    ...withGc,
    gc: { ...withGc.gc, candidates: 0, files: 0, bytes: 0 },
  })
  const emptyNodes = walk(resolveNode(main.component({})))
  const emptyStorage = emptyNodes.find((node) => node.type === 'section' && textOf(node).includes('Убрать старые бэкапы и кэши'))
  const emptyNodesAll = walk(emptyStorage)
  const emptyLine = emptyNodesAll.find((node) => node.props?.className === 'dshs-gc-line')
  assert.match(textOf(emptyLine), /Старых бэкапов и безопасных кэшей нет/, 'пустое состояние объяснено')
  const emptyButton = emptyNodesAll.find((node) => node.type === 'button' && textOf(node).trim() === 'Убрать старые бэкапы')
  assert.equal(emptyButton.props.disabled, true, 'без кандидатов кнопка disabled')

  // Уборка выключена настройкой — строка объясняет, кнопка disabled.
  exported.__test.setHostState({
    ...withGc,
    config: { ...withGc.config, gc: { enabled: false, backupDays: 30, quarantineDays: 30 } },
    gc: { ...withGc.gc, enabled: false },
  })
  const offNodes = walk(resolveNode(main.component({})))
  const offStorage = offNodes.find((node) => node.type === 'section' && textOf(node).includes('Убрать старые бэкапы и кэши'))
  const offLine = walk(offStorage).find((node) => node.props?.className === 'dshs-gc-line')
  assert.match(textOf(offLine), /уборка старых бэкапов и кэшей выключена/i, 'выключение объяснено')
  exported.__test.setHostState(readyState)
})

test('U2: «План и синхронизация» — последняя отправка «отправлено X из N · не отправлено …»', () => {
  exported.__test.setHostState({
    ...readyState,
    lastRun: {
      at: '2026-12-03T19:30:00.000Z',
      ok: true,
      action: 'sync',
      message: 'отправлено: 3',
      push: {
        pushed: 3,
        committed: true,
        failures: 0,
        considered: 5,
        unsent: 2,
        skipReasons: { counts: { local: 2, same: 160 }, total: 162, actionableTotal: 2 },
      },
    },
  })
  const nodes = walk(resolveNode(main.component({})))
  const text = nodes.map(textOf).join('\n')
  assert.match(text, /Отправлено 3 из 5 · не отправлено 2: локальная по режиму\./, 'последний запуск объясняет пропуск')
  assert.doesNotMatch(text, /пропущено 160/, 'совпавшие копии не попадают в «пропущено»')
  exported.__test.setHostState(readyState)
})

// ---- таймауты и отмена ручного обмена (P1 аудита) ---------------------------
test('ручной обмен: «Отменить» прерывает ожидание, busy снимается, текст честный', async () => {
  const previousFetch = globalThis.fetch
  let aborted = false
  globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })
  try {
    exported.__test.setSyncBusy('')
    exported.__test.setSyncResult(null)
    const pending = exported.__test.actionRun('push')
    // Дать run опубликовать busy и runCanCancel.
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(exported.__test.readSyncBusy(), 'push', 'обмен идёт')
    assert.equal(exported.__test.readRunCanCancel(), true, 'отмена доступна')

    const nodes = walk(resolveNode(exported.__test.SyncFooterActions({ wide: true })))
    const cancel = nodes.find((node) => node.type === 'button' && node.props['data-cancel'] === 'true')
    assert.ok(cancel, 'в подвале есть кнопка «Отменить»')
    assert.equal(cancel.props.disabled, undefined, 'кнопку отмены нельзя блокировать')
    assert.match(textOf(cancel), /Отменить/)
    assert.match(String(cancel.props.title), /Синхронизация продолжится/, 'title честно объясняет, что сервер продолжит')

    cancel.props.onClick()
    const result = await pending
    assert.equal(result, null, 'run не выдаёт ошибку при отмене')
    assert.equal(aborted, true, 'fetch прерван AbortController')
    assert.equal(exported.__test.readSyncBusy(), '', 'busy снят — панель не висит')
    assert.equal(exported.__test.readRunCanCancel(), false)
    assert.match(exported.__test.readSyncNotice(), /Ожидание остановлено/, 'пользователь видит, что ожидание прекращено')
  } finally {
    globalThis.fetch = previousFetch
    exported.__test.setSyncBusy('')
  }
})

test('ручной обмен: cancelRun без активного запроса — false и без изменений состояния', () => {
  exported.__test.setSyncBusy('')
  assert.equal(exported.__test.readSyncBusy(), '')
  assert.equal(exported.__test.actionCancelRun(), false, 'нечего отменять — false')
  assert.equal(exported.__test.readSyncBusy(), '', 'busy не появился')
})

// ---- удаление файлов сессии: честные тексты во всех локалях -----------------
test('удаление файлов: только opt-in «без копии», изменённые — защищены', () => {
  // Тексты живут в 8 словарях delete-plugin.mjs; проверяем bundle, чтобы
  // поймать и потерю ключа, и откат на старый пугающий вариант.
  assert.ok(source.includes('files.risk'), 'ключ files.risk есть в сборке')
  assert.ok(source.includes('files.protected'), 'ключ files.protected есть в сборке')
  assert.match(source, /Также удалить файлы, созданные этой сессией, без копии/, 'чекбокс — явный opt-in удаления файлов без копии')
  assert.match(source, /без копии — восстановить их будет нельзя|without a copy and cannot be recovered/i,
    'текст честно предупреждает: копии не будет, восстановить нельзя')
  assert.equal(source.includes('копия сохранится в карантине') || source.includes('backup is kept in quarantine'), false,
    'старого текста про карантин больше нет')
  assert.match(source, /Созданные файлы будут удалены с диска/, 'русский текст про созданные файлы')
  assert.match(source, /Изменённые существующие файлы \(\{count\}\) не удаляются/, 'русский текст про защищённые файлы')
  assert.match(source, /Existing modified files \(\{count\}\) are left in place/, 'английский текст про защищённые файлы')
  // 8 локалей в словарях + одно место рендера (esbuild приводит кавычки к ").
  const riskUses = source.match(/["']files\.risk["']/g) ?? []
  const protectedUses = source.match(/["']files\.protected["']/g) ?? []
  assert.ok(riskUses.length >= 8, `files.risk во всех 8 локалях (${riskUses.length})`)
  assert.ok(protectedUses.length >= 8, `files.protected во всех 8 локалях (${protectedUses.length})`)
  assert.match(source, /protectedFiles/, 'хост-поле protectedFiles читается')
})
// ---- P1 (task-107): черновик «Хранилища» из /state --------------------------
test('P1: draftFromConfig не схлопывает webdav/yandex в git и не тащит секреты', () => {
  const draftFromConfig = exported.__test.draftFromConfig
  assert.equal(typeof draftFromConfig, 'function', 'чистый маппинг доступен тестам')

  const webdav = draftFromConfig({
    backend: 'webdav',
    webdavLogin: 'narzik',
    webdavPath: 'dsh-sync-backup',
    webdavPasswordStored: true,
    branch: 'main',
  }, {})
  assert.equal(webdav.backend, 'webdav', 'backend webdav сохранён')
  assert.equal(webdav.webdavLogin, 'narzik')
  assert.equal(webdav.webdavPath, 'dsh-sync-backup')
  assert.equal(webdav.webdavPassword, '', 'пароля в черновике нет — только флаг')
  assert.equal(webdav.webdavPasswordStored, true, 'флаг «пароль сохранён»')

  const yandex = draftFromConfig({ backend: 'yandex', yandexPath: 'dsh', yandexTokenStored: true }, {})
  assert.equal(yandex.backend, 'yandex', 'backend yandex сохранён')
  assert.equal(yandex.yandexToken, '', 'токена в черновике нет')
  assert.equal(yandex.yandexTokenStored, true)

  assert.equal(draftFromConfig({ backend: 'folder' }, {}).backend, 'folder')
  assert.equal(draftFromConfig({ backend: 'git' }, {}).backend, 'git')
  assert.equal(draftFromConfig({ backend: 'неизвестно' }, {}).backend, 'git', 'неизвестный бэкенд — git')

  // Черновик совпадает с сохранённым — бейджа «есть изменения» нет; смена
  // backend делает карточку «грязной».
  const saved = { backend: 'webdav', branch: 'main', webdavLogin: 'narzik', webdavPath: 'dsh-sync' }
  const clean = draftFromConfig(saved, {})
  assert.equal(exported.__test.storageDirtyOf(clean, saved), false, 'без изменений бейджа нет')
  assert.equal(exported.__test.storageDirtyOf({ ...clean, backend: 'git' }, saved), true, 'смена backend — изменение')
})

// ---- происхождение версии: устройство, направление, время в UI --------------
test('метки происхождения: подсказка, строка сессии и история запусков', () => {
  const provenance = { direction: 'pull', deviceId: 'device-laptop', at: '2026-12-17T19:05:00.000Z' }
  const session = {
    id: 'session-origin',
    title: 'Пришла с ноутбука',
    projectId: 'harness',
    path: 'C:\\work\\project',
    mode: 'cloud',
    state: 'green',
    badge: 'synced',
    attached: true,
    bytes: 2048,
    syncedAt: '2026-12-17T19:05:30.000Z',
    provenance,
  }
  const tip = exported.__test.indicatorTip(session, {})
  assert.match(tip, /получено из зеркала с device-laptop \(pull\)/, 'полная подсказка называет устройство и направление')
  assert.match(tip, /\d{2}\.\d{2}, \d{2}:\d{2}/, 'в полной подсказке есть время')
  const lines = exported.__test.indicatorTipLines(session, {})
  assert.equal(lines.length, 3, 'с происхождением добавляется отдельная строка')
  assert.equal(lines[0], 'Облачная · синхронизирована')
  assert.match(lines[1], /получено из зеркала с device-laptop \(pull\) · \d{2}\.\d{2}, \d{2}:\d{2}/)
  assert.match(lines[2], /^(?:\d{2}\.\d{2}|\d{2}:\d{2}) · 2,0 КБ$/)
  assert.equal(exported.__test.indicatorTipLines({ ...session, provenance: undefined }, {}).length, 2, 'без метки подсказка прежняя — две строки')

  exported.__test.setHostState({
    ...readyState,
    history: [{
      at: '2026-12-17T19:06:00.000Z',
      ok: true,
      message: 'принято: 1, обновлено: 0, конфликтов: 0; отправлено: 1',
      provenance: {
        pulledFrom: [{ deviceId: 'device-laptop', sessions: 1 }],
        pushedBy: { deviceId: 'device-desktop', sessions: 1 },
      },
    }],
  })
  exported.__test.setSessionStates({
    ok: true,
    syncing: false,
    states: { 'session-origin': 'green' },
    sessions: [session],
    modes: { local: 0, cloud: 1 },
    unattached: 0,
    workspaces: [],
    cloud: { offline: false, ok: true, at: null, message: '', skippedLocal: 0 },
    attachAvailable: true,
  })
  const originTree = resolveNode(main.component({}))
  const originNodes = walk(originTree)
  const originText = originNodes.map(textOf).join('\n')
  assert.ok(originNodes.some(node => node.props?.className === 'dshs-session-origin'), 'строка происхождения есть в списке сессий')
  assert.match(originText, /получено из зеркала с device-laptop \(pull\) · \d{2}\.\d{2}, \d{2}:\d{2}/, 'строка сессии показывает источник и время')
  assert.match(originText, /получено: device-laptop \(1, pull\)/, 'история запусков показывает pulledFrom')
  assert.match(originText, /отправлено: device-desktop \(1, push\)/, 'история запусков показывает pushedBy')
  assert.doesNotMatch(originText, /undefined/, 'в подписях нет undefined')
})

// ---- «Куда уходят данные»: карточка приватности в «Обзоре» -----------------
test('приватность: «Куда уходят данные» показывает хранилище, резерв, состав передачи и предупреждение о шифровании', () => {
  exported.__test.setHostState(readyState)
  let all = walk(resolveNode(main.component({})))
  let card = all.find(node => typeof node.props?.className === 'string' && node.props.className.includes('dshs-privacy-note'))
  assert.ok(card, 'карточка «Куда уходят данные» есть в «Обзоре»')
  let text = textOf(card)
  assert.match(text, /Куда уходят данные/)
  assert.match(text, /Основное хранилище — Git: https:\/\/github\.com\/user\/dsh-sessions\.git/)
  assert.match(text, /Резервная копия — папка: C:\\cloud\\dsh-sync-backup/)
  assert.match(text, /вложения — включены/)
  assert.match(text, /настройки профиля — включены/)
  assert.match(text, /привязка к рабочим пространствам — включена/)
  assert.match(text, /Пароли, OAuth-токены, пароль приложения и credential store плагин не синхронизирует/)
  assert.match(text, /без шифрования/)
  assert.match(text, /режим «только локально»/)
  assert.equal(card.props['data-privacy-configured'], 'true')

  // Введённые в адрес логин/пароль и query не должны попадать в видимый текст.
  exported.__test.setHostState({
    ...readyState,
    config: { ...readyState.config, remote: 'https://user:top-secret@github.com/user/dsh-sessions.git?token=query-secret' },
  })
  all = walk(resolveNode(main.component({})))
  card = all.find(node => typeof node.props?.className === 'string' && node.props.className.includes('dshs-privacy-note'))
  text = textOf(card)
  assert.match(text, /Git: https:\/\/github\.com\/user\/dsh-sessions\.git/)
  assert.doesNotMatch(text, /top-secret|query-secret|user:/, 'секреты из remote не показываются в карточке')

  // Ненастроенная синхронизация: честно «никуда не отправляются», без ложного хранилища и предупреждения о зеркале.
  exported.__test.setHostState({
    ...readyState,
    ready: false,
    config: { ...readyState.config, backend: 'git', remote: '', repoDir: '', secondary: { backend: 'none' } },
  })
  all = walk(resolveNode(main.component({})))
  card = all.find(node => typeof node.props?.className === 'string' && node.props.className.includes('dshs-privacy-note'))
  text = textOf(card)
  assert.equal(card.props['data-privacy-configured'], 'false')
  assert.match(text, /Синхронизация не настроена — данные никуда не отправляются/)
  assert.doesNotMatch(text, /без шифрования|github\.com/)
  exported.__test.setHostState(readyState)
})

test('архив: в «Ещё» есть «Забрать всё», проверка архива и восстановление без перезаписи', () => {
  exported.__test.setHostState(readyState)
  const all = walk(resolveNode(main.component({})))
  const archive = all.find(node => typeof node.props?.className === 'string' && node.props.className.includes('dshs-archive'))
  assert.ok(archive, 'блок «Архив и восстановление» отрисован в панели')
  const text = textOf(archive)
  assert.match(text, /Забрать всё/)
  assert.match(text, /Проверить архив/)
  assert.match(text, /существующие не перезаписываются/i)
  assert.match(text, /Восстановление/)
  assert.match(text, /Пароль архива/)
  const exportInput = all.find(node => node.props?.className === 'dshs-archive-export-path')
  const passphraseInput = all.find(node => node.props?.className === 'dshs-archive-passphrase')
  const hasClass = (node, name) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(name)
  const exportButton = all.find(node => node.type === 'button' && hasClass(node, 'dshs-archive-export'))
  const checkButton = all.find(node => node.type === 'button' && hasClass(node, 'dshs-archive-check'))
  const applyButton = all.find(node => node.type === 'button' && hasClass(node, 'dshs-archive-apply'))
  assert.ok(exportInput && exportButton && checkButton, 'поля и кнопки архива на месте')
  assert.ok(passphraseInput, 'поле пароля архива на месте')
  assert.equal(passphraseInput.props.type, 'password', 'пароль скрыт при вводе')
  assert.equal(passphraseInput.props.value, '', 'пароль не подставляется из состояния')
  assert.match(passphraseInput.props.placeholder, /пароль не сохраняется/)
  const archiveLabels = all.filter(node => node.type === 'label' && (node.children ?? []).some(child => typeof child?.props?.className === 'string' && child.props.className.includes('dshs-archive')))
  assert.ok(archiveLabels.length >= 3, 'подписи полей архива найдены')
  for (const label of archiveLabels) {
    assert.equal(label.props.style?.flex, undefined, 'подпись в колонке не получает flex-basis 280px и не растягивается по вертикали')
    assert.equal(label.props.style?.flexBasis, undefined)
  }
  assert.equal(applyButton, undefined, 'до dry-run кнопки восстановления нет')
  assert.equal(exportButton.props.type, 'button')
  assert.equal(checkButton.props.type, 'button')
  assert.equal(checkButton.props.disabled, true, 'пустой путь — проверка недоступна')
})
