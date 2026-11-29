/**
 * Сессии: снимок /api/dsh-sync/sessions, «Удалённые» (надгробия и карантин),
 * бейджи, группы «родитель + субагенты» и индикатор синхронизации в списке.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 2).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 *
 * React и h передаются фабрикой: статический import 'react' сломал бы
 * loader-контракт (top-level require вне factory).
 */
import { post } from './api.mjs';
import { TOMBSTONES_PATH } from './constants.mjs';
import { formatBytesShort, formatMoment } from './format.mjs';

// --- геометрия подсказки индикатора -----------------------------------------
// Подсказка живёт внутри левой панели: ширина не больше 220 px и не больше
// «ширина панели − 16 px», позиция прижимается к границам панели, а не окна.
// Функции вынесены на уровень модуля: их используют компонент и headless-стенд
// (docs/screenshots/indicator-stand.html), поэтому алгоритм один.

/** Предельная ширина подсказки индикатора, px. */
export const INDICATOR_TIP_MAX_WIDTH = 220;
/** Зазор подсказки до границ панели, px. */
export const INDICATOR_TIP_PAD = 8;

/**
 * Прямоугольник панели-предка индикатора.
 *
 * Сайдбар — ближайший предок шириной до 420 px (или уже половины окна) с
 * вертикальным скроллом/overflow. Если такого нет, возвращается null:
 * вызывающий падает обратно на viewport. Так подсказка не уезжает вправо за
 * левую панель и не перекрывает соседний контент.
 */
export function indicatorPanelBounds(el) {
  if (el === null || el === undefined || typeof el !== 'object') return null;
  const doc = typeof document !== 'undefined' && document !== null ? document : undefined;
  const viewportWidth = typeof window !== 'undefined' ? Number(window.innerWidth) || 0 : 0;
  let node = el.parentElement ?? null;
  let narrowFallback = null;
  let steps = 0;
  while (node && node !== doc?.body && node !== doc?.documentElement && steps < 40) {
    steps += 1;
    const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    if (rect !== null && rect !== undefined && Number(rect.width) > 0) {
      const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(node)
        : null;
      const overflow = `${style?.overflowY ?? ''} ${style?.overflow ?? ''}`;
      const scrolls = /auto|scroll|hidden|clip/.test(overflow);
      const narrow = Number(rect.width) <= 420 || (viewportWidth > 0 && Number(rect.width) < viewportWidth / 2);
      if (scrolls && narrow) return rect;
      if (narrow && narrowFallback === null) narrowFallback = rect;
    }
    node = node.parentElement ?? null;
  }
  return narrowFallback;
}

/** Прямоугольник окна в той же форме, что и getBoundingClientRect. */
export function viewportBounds() {
  const width = typeof window !== 'undefined' ? Number(window.innerWidth) || 0 : 0;
  const height = typeof window !== 'undefined' ? Number(window.innerHeight) || 0 : 0;
  return { left: 0, top: 0, width, height, right: width, bottom: height };
}

/**
 * Куда поставить подсказку: чистая функция без DOM.
 *
 * `anchor` — прямоугольник индикатора, `panel` — границы сайдбара (если null,
 * работаем по viewport), `height` — фактическая высота подсказки. Ширина:
 * `min(220, ширина панели − 16)`. Справа от иконки, если не влезает — слева;
 * в обоих случаях прижимается внутрь панели.
 */
export function computeIndicatorTipBox({ anchor, panel, viewport, height, maxWidth = INDICATOR_TIP_MAX_WIDTH, pad = INDICATOR_TIP_PAD } = {}) {
  const frame = panel ?? viewport ?? { left: 0, top: 0, width: 0, height: 0 };
  const left0 = Number(frame.left) || 0;
  const top0 = Number(frame.top) || 0;
  const width0 = Number(frame.width) || Math.max(0, (Number(frame.right) || 0) - left0);
  const height0 = Number(frame.height) || Math.max(0, (Number(frame.bottom) || 0) - top0);
  const frameRight = Number.isFinite(Number(frame.right)) ? Number(frame.right) : left0 + width0;
  const frameBottom = Number.isFinite(Number(frame.bottom)) ? Number(frame.bottom) : top0 + height0;
  const width = Math.round(Math.max(60, Math.min(maxWidth, width0 - pad * 2)));
  const tipHeight = Math.max(0, Number(height) || 0);
  const minLeft = left0 + pad;
  const maxLeft = Math.max(minLeft, frameRight - width - pad);
  let left = (Number(anchor?.right) || 0) + pad;
  if (left > maxLeft) left = (Number(anchor?.left) || 0) - width - pad;
  left = Math.min(Math.max(left, minLeft), maxLeft);
  const minTop = top0 + pad / 2;
  const maxTop = Math.max(minTop, frameBottom - tipHeight - pad / 2);
  let top = (Number(anchor?.top) || 0) + (Number(anchor?.height) || 0) / 2 - tipHeight / 2;
  top = Math.min(Math.max(top, minTop), maxTop);
  return { left: Math.round(left), top: Math.round(top), width };
}

/**
 * Поставить подсказку индикатора: измерить иконку, найти панель, записать
 * координаты и ширину. Возвращает рассчитанный бокс (для тестов и стенда).
 *
 * Ширина ставится до измерения высоты: на узкой панели длинная вторая строка
 * переносится, и высота для вертикального clamp должна считаться уже с
 * итоговой шириной, иначе у нижней границы подсказка вылезет за панель.
 */
export function placeIndicatorTip(el) {
  const tip = el?.querySelector?.('.dshs-ind-tip');
  if (!tip) return null;
  const anchor = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (anchor === null || anchor === undefined) return null;
  const view = viewportBounds();
  const panel = indicatorPanelBounds(el);
  const widthProbe = computeIndicatorTipBox({ anchor, panel, viewport: view, height: 0 });
  if (tip.style) {
    tip.style.width = `${widthProbe.width}px`;
    tip.style.maxWidth = `${widthProbe.width}px`;
  }
  const height = Number(tip.offsetHeight) || 42;
  const box = computeIndicatorTipBox({ anchor, panel, viewport: view, height });
  if (tip.style) {
    tip.style.left = `${box.left}px`;
    tip.style.top = `${box.top}px`;
    tip.style.width = `${box.width}px`;
    tip.style.maxWidth = `${box.width}px`;
  }
  return box;
}

export function makeSessions({ h, React, labels }) {
    // --- индикатор синхронизации в списке сессий --------------------------
    // Один общий запрос на все строки: список перерисовывается часто, а
    // состояние меняется редко, поэтому кэш на 20 секунд.
    const SESSIONS_PATH = '/api/dsh-sync/sessions';
    const sessionStates = { data: {}, at: 0, listeners: new Set() };

    async function refreshSessionStates(force) {
      if (!force && Date.now() - sessionStates.at < 20_000) return;
      try {
        const result = await post(SESSIONS_PATH, {});
        sessionStates.data = result ?? null;
        sessionStates.at = Date.now();
        for (const listener of sessionStates.listeners) listener();
      } catch {
        // без индикаторов список работает как обычно
      }
    }

    function useSessionStates() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        sessionStates.listeners.add(listener);
        void refreshSessionStates(false);
        return () => sessionStates.listeners.delete(listener);
      }, []);
      return sessionStates.data;
    }

    // Строка списка может появиться раньше, чем снимок сессий её увидит: новая
    // сессия создаётся сразу, а /sessions кэшируется на 20 секунд. Такая строка
    // сама просит обновить снимок — но не чаще раза в 3 секунды, чтобы первая
    // отрисовка длинного списка не завалила host-часть запросами.
    let sessionStatesAskedAt = 0;
    let sessionStatesAsking = false;
    function requestSessionStatesRefresh() {
      if (sessionStatesAsking) return;
      const now = Date.now();
      if (now - sessionStatesAskedAt < 3_000) return;
      sessionStatesAskedAt = now;
      sessionStatesAsking = true;
      void refreshSessionStates(true).finally(() => {
        sessionStatesAsking = false;
      });
    }

    // --- «Удалённые»: надгробия зеркала и восстановление из карантина -------
    // Один общий запрос на секцию и на кнопку «Обновить»; кэш на 20 секунд,
    // чтобы перерисовка страницы не дёргала host-часть на каждый чих.
    const tombstonesState = { data: null, at: 0, listeners: new Set() };

    async function refreshTombstones(force) {
      if (!force && Date.now() - tombstonesState.at < 20_000) return;
      try {
        const result = await post(TOMBSTONES_PATH, {});
        tombstonesState.data = result ?? null;
        tombstonesState.at = Date.now();
        for (const listener of tombstonesState.listeners) listener();
      } catch {
        // без списка удалённых страница работает как обычно
      }
    }

    function useTombstones() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        tombstonesState.listeners.add(listener);
        void refreshTombstones(false);
        return () => tombstonesState.listeners.delete(listener);
      }, []);
      return tombstonesState.data;
    }

    /**
     * «Осталось N дн.» и дата конца карантина.
     * Тексты — из host-словаря `labels.quarantine` (lib/labels.mjs); клиент
     * только подставляет число дней. Неизвестный код показывается как есть.
     */
    function quarantineLabel(entry) {
      if (entry?.expired === true) return labels.labelOf('quarantine', 'expired');
      const days = Number(entry?.remainingDays);
      if (!Number.isFinite(days)) return labels.labelOf('quarantine', 'unknown');
      if (days <= 0) return labels.labelOf('quarantine', 'today');
      return labels.templateOf('quarantine', 'remaining', { days });
    }

    // Цвета значков по тону: код и подпись приходят от host-части, а цвета —
    // оформление клиента (как и проценты/анимации индикатора).
    const BADGE_TONE_COLORS = {
      ok: 'var(--dsw-alias-state-success-primary, #2f9e44)',
      warn: '#e8590c',
      error: 'var(--dsw-alias-state-error-primary, #d1242f)',
      muted: 'rgba(128,128,128,0.85)',
      owner: '#7048e8',
      info: '#4882FF',
    };

    /**
     * Значок состояния сессии: подпись и цвет по коду от host-части.
     * Локального реестра кодов нет: `labels.badges` — единственный источник;
     * неизвестный код показывается как есть (не пустая строка).
     */
    function badgeOf(code) {
      const tone = labels.toneOf('badges', code);
      return {
        color: BADGE_TONE_COLORS[tone] ?? BADGE_TONE_COLORS.muted,
        title: labels.labelOf('badges', code),
      };
    }


    /**
     * Подпись сессии: в тексте — название, для безымянной — «Без названия» из
     * host-словаря (fallback — та же строка, чтобы до ответа /state не было
     * пустого места). Короткий id живёт только в tooltip.
     * `titleSource` от host-части не меняет подпись: показываем, что пришло.
     */
    function sessionLabel(session) {
      const id = String(session?.id ?? '').replace(/^session-/, '');
      const folder = String(session?.path ?? '').split(/[\\/]+/).filter(Boolean).pop() ?? '';
      const title = String(session?.title ?? '').replace(/\s+/g, ' ').trim();
      const given = String(session?.shortId ?? '').replace(/\s+/g, ' ').trim();
      const shortId = given !== '' ? given : (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);
      const display = title === '' ? labels.labelOr('sessionTitles', 'untitled', 'Без названия') : title.slice(0, 80);
      return { id: display, title: display, shortId, folder };
    }

    // --- группы «родитель + субагенты» --------------------------------------
    // Связи приходят от host-части для каждой сессии: groupId (корень),
    // parentSession, children/childrenCount, childrenMissingCount, orphan,
    // groupSize. Если host ещё не обновился (полей нет) — строим вложенность по
    // parentSession, а счётчики выводим из childrenCount/groupSize.

    /** Сводка групп для шапки карточки: «групп: N, субагентов: M». */
    function sessionGroupSummary(sessions = [], groups = undefined) {
      const list = Array.isArray(sessions) ? sessions : [];
      const subagentsCount = list.filter((session) => String(session?.parentSession ?? '') !== '').length;
      const orphanCount = list.filter((session) => session?.orphan === true).length;
      const derived = new Set();
      for (const session of list) {
        if (session === null || typeof session !== 'object') continue;
        const groupId = String(session.groupId ?? '').trim();
        const childrenCount = Number(session.childrenCount ?? 0) || 0;
        const groupSize = Number(session.groupSize ?? 1) || 1;
        if (groupId !== '' && (childrenCount > 0 || groupSize > 1)) derived.add(groupId);
      }
      const pick = (value, fallback) => {
        const number = Number(value);
        return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
      };
      const count = pick(groups?.count, derived.size);
      const subagents = pick(groups?.subagents, subagentsCount);
      const orphans = pick(groups?.orphans, orphanCount);
      const line = `групп: ${count}, субагентов: ${subagents}${orphans > 0 ? `, сирот: ${orphans}` : ''}`;
      return { groups: count, subagents, orphans, line };
    }

    /**
     * Строки списка сессий с вложенностью: субагенты идут под родителем.
     * Свёрнуто по умолчанию — дети попадают в список, только когда родитель в
     * `expanded`. Сирота (родителя нет в списке) показывается верхним уровнем.
     * @returns {Array<{session: object, depth: number, children: string[], expanded: boolean, isParent: boolean}>}
     */
    function sessionGroupRows(sessions = [], expanded = undefined) {
      const list = (Array.isArray(sessions) ? sessions : []).filter((session) => session !== null && typeof session === 'object');
      const byId = new Map();
      for (const session of list) {
        const id = String(session.id ?? '');
        if (id !== '' && !byId.has(id)) byId.set(id, session);
      }
      const childrenOf = new Map();
      for (const session of list) {
        const parent = String(session.parentSession ?? '').trim();
        if (parent === '' || !byId.has(parent) || parent === String(session.id ?? '')) continue;
        if (!childrenOf.has(parent)) childrenOf.set(parent, []);
        const kids = childrenOf.get(parent);
        if (!kids.includes(session.id)) kids.push(session.id);
      }
      const isOpen = (id) => (expanded instanceof Set ? expanded.has(id) : Boolean(expanded?.[id]));
      const rows = [];
      const emitted = new Set();
      // Скрытые дети свёрнутой группы: они остаются в списке данных, но в
      // строки не попадают, пока родитель не раскрыт.
      const hidden = new Set();
      const markHidden = (id) => {
        for (const childId of childrenOf.get(id) ?? []) {
          if (hidden.has(childId)) continue;
          hidden.add(childId);
          markHidden(childId);
        }
      };
      const emit = (session, depth) => {
        if (emitted.has(session.id)) return;
        emitted.add(session.id);
        const children = childrenOf.get(session.id) ?? [];
        const open = children.length > 0 && isOpen(session.id);
        rows.push({ session, depth, children, expanded: open, isParent: children.length > 0 });
        if (!open) {
          for (const childId of children) {
            hidden.add(childId);
            markHidden(childId);
          }
          return;
        }
        for (const childId of children) {
          const child = byId.get(childId);
          if (child !== undefined) emit(child, depth + 1);
        }
      };
      // Порядок исходного списка: группа выводится там, где стоит родитель.
      for (const session of list) {
        const parent = String(session.parentSession ?? '').trim();
        if (parent !== '' && byId.has(parent) && parent !== String(session.id ?? '')) continue;
        emit(session, 0);
      }
      // Остались только циклы/странные ссылки: показываем верхним уровнем,
      // чтобы сессия не пропала из списка (скрытые дети свёрнутых групп — нет).
      for (const session of list) {
        if (emitted.has(session.id) || hidden.has(session.id)) continue;
        emit(session, 0);
      }
      return rows;
    }

    /** Счётчик групп в шапке карточки «Сессии и режим синхронизации». */
    function SessionGroupsCounter() {
      const data = useSessionStates();
      const summary = sessionGroupSummary(data?.sessions ?? [], data?.groups);
      return h('span', {
        className: 'dshs-groups-counter',
        title: 'Группы «родитель + субагенты»: семьи и субагенты в них',
        'data-groups': String(summary.groups),
        'data-subagents': String(summary.subagents),
        'data-orphans': String(summary.orphans),
      }, summary.line);
    }

    // --- индикатор синхронизации по макету ----------------------------------
    // Единый бокс 26×18 для всех состояний: облако или монитор одной ширины и
    // высоты, полоса-статус 24×3 внутри того же бокса (у локальной — только
    // приглушённый трек). Проценты — заполнение полосы (и заливки облака):
    // synced 100 % синяя, pending 55 % янтарная + мягкий пульс заливки/свечения,
    // exchanging 70 % синяя + бегущая точка, conflict 100 % красная с
    // «дыханием», offline 25 % серая с перечёркнутым облаком. Цвета — бренд
    // #6EE2FF→#4882FF, amber #F7BE4C, red #EC6064, gray #7E8694.
    // `short` — короткая подпись состояния для подсказки в 2 строки; полная
    // формулировка для aria-label по-прежнему приходит из host-словарей badges.
    const INDICATOR_COLORS = {
      brandFrom: '#6EE2FF',
      brandTo: '#4882FF',
      amber: '#F7BE4C',
      red: '#EC6064',
      gray: '#7E8694',
    };

    /**
     * Состояния индикатора: вид, заполнение полосы, цвет и анимация.
     * `short` — компактная подпись для двухстрочной подсказки (полная —
     * по-прежнему из host-словаря badges для aria-label).
     * `dot`: 'run' — бегущая по полосе точка обмена; у pending точки нет:
     * состояние показывает мягкая пульсация заливки и свечения облака.
     * `breathe` — «дыхание» свечения у конфликта, `crossed` — облако перечёркнуто.
     * `badge` — код host-словаря `labels.badges`, из которого берётся подпись
     * состояния; своих полных подписей здесь нет.
     */
    const INDICATOR_STATES = {
      synced: { kind: 'cloud', percent: 100, fill: 'gradient', color: INDICATOR_COLORS.brandTo, glow: true, short: 'синхронизирована', badge: 'synced' },
      pending: { kind: 'cloud', percent: 55, fill: 'amber', color: INDICATOR_COLORS.amber, short: 'ждёт отправки', badge: 'pending' },
      exchanging: { kind: 'cloud', percent: 70, fill: 'gradient', color: INDICATOR_COLORS.brandTo, dot: 'run', short: 'идёт обмен', badge: 'exchanging' },
      conflict: { kind: 'cloud', percent: 100, fill: 'red', color: INDICATOR_COLORS.red, breathe: true, bang: true, short: 'конфликт', badge: 'conflict' },
      offline: { kind: 'cloud', percent: 25, fill: 'gray', color: INDICATOR_COLORS.gray, crossed: true, short: 'нет связи', badge: 'offline' },
      local: { kind: 'monitor', percent: 0, color: INDICATOR_COLORS.gray, short: 'только здесь', badge: 'local' },
    };

    /** Подпись состояния индикатора — из того же словаря badges, что и значки. */
    function indicatorTitleOf(code) {
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      return labels.labelOf('badges', spec.badge ?? code);
    }

    /**
     * Состояние индикатора строки сессии.
     * Код значка от host-части → визуальное состояние макета. Значки `never` и
     * `unattached` показываются янтарным «ждёт»: у макета нет отдельных цветов,
     * а подсказка объясняет причину точнее.
     */
    function indicatorStateOf(session, data) {
      if (session === null || session === undefined) return 'pending';
      if (session.mode === 'local') return 'local';
      if (session.badge === 'conflict') return 'conflict';
      if (data?.syncing === true) return 'exchanging';
      if (session.badge === 'offline') return 'offline';
      if (session.badge === 'synced') return 'synced';
      return 'pending';
    }


    /**
     * Сколько операций ждёт в очереди повторов (outbox).
     *
     * Host отдаёт `outboxCount`, вложенный `outbox.count` или `lastRun.outbox`.
     * Строка «в очереди: N» показывается только когда очередь непуста.
     */
    function outboxCount(data) {
      const candidates = [
        data?.outboxCount,
        data?.outbox?.count,
        data?.lastRun?.outbox?.count,
        data?.lastRun?.outbox,
      ];
      for (const raw of candidates) {
        const value = typeof raw === 'object' && raw !== null ? Number(raw.count) : Number(raw);
        if (Number.isFinite(value) && value > 0) return Math.trunc(value);
      }
      return 0;
    }

    /**
     * Строка последней ошибки синхронизации из summary/last-run.
     *
     * Контракт с host-частью: `summary.errorKind` — вид сбоя (network, auth,
     * format, guard, reserve), `summary.failures` — сколько элементов не удалось
     * обработать (число или массив). Если данных нет, строки тоже нет.
     * Читаем и last-run: старые записи журнала поля summary не содержат.
     */
    function lastErrorLine(data) {
      const summary = data?.summary;
      const last = data?.lastRun;
      const errorKind = String(summary?.errorKind ?? last?.errorKind ?? '').trim();
      const raw = summary?.failures ?? last?.failures;
      const failures = Array.isArray(raw) ? raw.length : Math.max(0, Math.trunc(Number(raw)) || 0);
      if (errorKind === '' && failures === 0) return '';
      const parts = [];
      if (errorKind !== '') parts.push(`последняя ошибка: ${errorKind}`);
      if (failures > 0) parts.push(`неудач: ${failures}`);
      return parts.join(', ');
    }

    /**
     * Подсказка индикатора (title/aria): режим, дата последней синхронизации,
     * размер. Подписи режима и состояния — из host-словарей (labels.modes,
     * labels.badges); при совпадении кода состояния и значка дублирования нет.
     */
    function indicatorTip(session, data) {
      const code = indicatorStateOf(session, data);
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      const badge = badgeOf(session?.badge);
      const modeLabel = labels.labelOf('modes', session?.mode === 'local' ? 'local' : 'cloud');
      const stateTitle = indicatorTitleOf(code);
      const sameState = session?.badge === spec.badge;
      const stateLabel = sameState || session?.badge === undefined
        ? (stateTitle !== '' ? stateTitle : badge.title)
        : `${stateTitle} (${badge.title})`;
      const size = formatBytesShort(session?.bytes);
      let sync = 'ещё не синхронизировалась';
      if (session?.mode === 'local') sync = 'синхронизация отключена, данные только здесь';
      else if (session?.syncedAt) sync = `последняя синхронизация ${formatMoment(session.syncedAt)}`;
      const parts = [`${modeLabel} сессия`, stateLabel, sync];
      if (size !== '') parts.push(`размер ${size}`);
      if (session?.mode === 'local' && session?.cloudCopy === true) parts.push('в облаке есть копия');
      return parts.join(' · ');
    }

    /** Короткий id для DOM-id подсказки. */
    function indicatorTipId(session) {
      const raw = String(session?.id ?? 'session').replace(/[^A-Za-z0-9_-]+/g, '-');
      return `dshs-ind-tip-${raw}`;
    }

    /**
     * Короткий момент для второй строки подсказки: сегодня — «15:16», раньше —
     * «23.11». Полная дата остаётся в aria-label (indicatorTip), здесь важна
     * компактность: подсказка целиком — две строки.
     */
    function shortIndicatorMoment(value) {
      const moment = formatMoment(value);
      if (moment === '—' || moment === '') return '';
      const [date, time] = moment.split(' ');
      if (!time) return date;
      const now = new Date();
      const pad = (number) => String(number).padStart(2, '0');
      const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      return date === today ? time : `${date.slice(8, 10)}.${date.slice(5, 7)}`;
    }

    /**
     * Компактная подсказка индикатора, максимум две строки:
     * «Облачная · синхронизирована» / «15:16 · 7,8 МБ». Первая строка — режим
     * из host-словаря modes и короткий код состояния; вторая — момент и размер.
     * Полные формулировки (для aria-label) собирает indicatorTip.
     */
    function indicatorTipLines(session, data) {
      const code = indicatorStateOf(session, data);
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      const modeLabel = labels.labelOf('modes', session?.mode === 'local' ? 'local' : 'cloud');
      const shortTitle = String(spec.short ?? '').trim();
      const first = [modeLabel, shortTitle].filter((part) => part !== '').join(' · ');
      const parts = [];
      const moment = shortIndicatorMoment(session?.syncedAt);
      if (moment !== '') parts.push(moment);
      else if (code !== 'local') parts.push('ещё не синхронизировалась');
      const size = formatBytesShort(session?.bytes);
      if (size !== '') parts.push(size);
      const second = parts.join(' · ');
      return second === '' ? [first] : [first, second];
    }

    /**
     * SVG облака 20×14 с заполнением по проценту и свечение состояния.
     *
     * Бокс 20×14 — ровно слот иконки в строке левой панели хоста (16×20, без
     * перекрытия названия). Рисунок облака занимает верхние 11 px, полоса-статус
     * 18×3 рисуется CSS поверх нижних 3 px того же бокса. Заполнение по
     * проценту — clipPath по всей ширине 20.
     */
    function syncCloudShape(session, spec, code) {
      const percent = Math.max(0, Math.min(100, Number(spec.percent) || 0));
      const rawId = String(session?.id ?? 'session').replace(/[^A-Za-z0-9_-]+/g, '');
      const fillId = `dshs-ind-fill-${rawId}`;
      const clipId = `dshs-ind-clip-${rawId}`;
      const fill = spec.fill === 'gradient'
        ? `url(#${fillId})`
        : spec.fill === 'amber' ? INDICATOR_COLORS.amber
          : spec.fill === 'red' ? INDICATOR_COLORS.red
            : INDICATOR_COLORS.gray;
      return h(
        'svg',
        {
          width: 20,
          height: 14,
          viewBox: '0 0 20 14',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h(
          'defs',
          { key: 'defs' },
          h(
            'linearGradient',
            { id: fillId, x1: '0', y1: '0', x2: '1', y2: '1' },
            h('stop', { offset: '0', stopColor: INDICATOR_COLORS.brandFrom }),
            h('stop', { offset: '1', stopColor: INDICATOR_COLORS.brandTo }),
          ),
          h('clipPath', { id: clipId }, h('rect', { x: 0, y: 0, width: (percent / 100) * 20, height: 14 })),
        ),
        h(
          'g',
          {
            key: 'shape',
            fill,
            'clip-path': `url(#${clipId})`,
            opacity: code === 'offline' ? 0.9 : 1,
          },
          h('circle', { key: 'l', cx: 5.5, cy: 7, r: 3.1 }),
          h('circle', { key: 'c', cx: 9.9, cy: 4.6, r: 3.9 }),
          h('circle', { key: 'r', cx: 14.2, cy: 6.7, r: 2.8 }),
          h('rect', { key: 'base', x: 2.6, y: 7.9, width: 13.7, height: 2.9, rx: 1.5 }),
        ),
        spec.crossed === true
          ? h('path', {
              key: 'cross',
              d: 'M3.5 1.1 16.5 10.3',
              stroke: INDICATOR_COLORS.gray,
              strokeWidth: 1.5,
              strokeLinecap: 'round',
            })
          : null,
        spec.crossed === true
          ? h('path', {
              key: 'cross2',
              d: 'M16.5 1.1 3.5 10.3',
              stroke: INDICATOR_COLORS.gray,
              strokeWidth: 1.5,
              strokeLinecap: 'round',
            })
          : null,
      );
    }

    /**
     * Монитор локальной сессии в том же боксе 20×14 (viewBox 0 0 20 14,
     * stroke 1.5): рисунок в верхних 11 px, полоса-статус с приглушённым
     * треком — в нижних 3 px. Иконка не выбивается из ряда по размеру.
     */
    function syncMonitorShape() {
      return h(
        'svg',
        {
          width: 20,
          height: 14,
          viewBox: '0 0 20 14',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('rect', {
          key: 'screen',
          x: 2,
          y: 1.2,
          width: 16,
          height: 7.6,
          rx: 1.5,
          fill: 'none',
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5,
        }),
        h('path', {
          key: 'stand',
          d: 'M7.4 10.6h5.2',
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
      );
    }

    /**
     * Индикатор сессии: облако или монитор в общем боксе 20×14 и полоса-статус
     * 18×3 у всех состояний (у локальной — приглушённый трек без заливки).
     * Возвращает элемент всегда: строка без данных снимка получает состояние
     * «ждёт отправки» (янтарное облако 55 %). Доступен с клавиатуры
     * (tabIndex 0), полная подсказка в aria-label, компактная (две строки) — во
     * всплывающем блоке при наведении и фокусе. При prefers-reduced-motion
     * анимации отключаются, но заполнение и «!»/перечёркивание остаются.
     */
    function SessionSyncIndicator({ sessionId, session: providedSession }) {
      const data = useSessionStates();
      const found = providedSession ?? (data?.sessions ?? []).find((item) => item.id === sessionId);
      // Инвариант: у каждой строки списка есть иконка. Если сессии ещё нет в
      // снимке (только что создана, либо снимок устарел), показываем «ещё не
      // уходила в облако» — янтарное облако 55 % — и просим обновить снимок,
      // а не оставляем строку без значка.
      const known = found !== undefined && found !== null;
      const session = known ? found : { id: String(sessionId ?? ''), mode: 'cloud', badge: 'never' };
      React.useEffect(() => {
        // Строка появилась или активировалась: обновляем снимок через общий
        // механизм (кэш 20 с + троттлинг запросов в requestSessionStatesRefresh),
        // чтобы у только что созданной сессии появился настоящий значок.
        requestSessionStatesRefresh();
      }, [sessionId, known]);
      const code = indicatorStateOf(session, data);
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      const tip = indicatorTip(session, data);
      const lines = indicatorTipLines(session, data);
      const tipId = indicatorTipId(session);
      return h(
        'span',
        {
          className: 'dshs-ind',
          'data-state': code,
          role: 'img',
          tabIndex: 0,
          onMouseEnter: (event) => placeIndicatorTip(event.currentTarget),
          onFocus: (event) => placeIndicatorTip(event.currentTarget),
          'aria-label': tip,
          'aria-describedby': tipId,
        },
        h(
          'span',
          { key: 'shape', className: 'dshs-ind-cloud', 'aria-hidden': 'true' },
          spec.kind === 'monitor' ? syncMonitorShape() : syncCloudShape(session, spec, code),
          spec.bang === true ? h('span', { key: 'bang', className: 'dshs-ind-bang', 'aria-hidden': 'true' }, '!') : null,
        ),
        h(
          'span',
          { key: 'bar', className: 'dshs-ind-bar', 'aria-hidden': 'true' },
          h('span', {
            className: `dshs-ind-bar-fill dshs-ind-bar-fill-${code}`,
            style: { width: `${spec.percent}%` },
          }),
          spec.dot === 'run' ? h('span', { key: 'run', className: 'dshs-ind-run' }) : null,
        ),
        h(
          'span',
          { key: 'tip', id: tipId, className: 'dshs-ind-tip', role: 'tooltip' },
          lines.map((line, index) => h('span', {
            key: `line-${index}`,
            className: 'dshs-ind-tip-line',
          }, line)),
        ),
      );
    }

    /** Прежний слот индикатора зовёт SyncDot — оставляем имя совместимым. */
    function SyncDot(props) {
      return h(SessionSyncIndicator, { sessionId: props?.sessionId });
    }
    return {
      sessionStates,
      tombstonesState,
      refreshSessionStates,
      refreshTombstones,
      useSessionStates,
      useTombstones,
      requestSessionStatesRefresh,
      quarantineLabel,
      badgeOf,
      sessionLabel,
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      INDICATOR_COLORS,
      INDICATOR_STATES,
      indicatorTitleOf,
      indicatorStateOf,
      outboxCount,
      lastErrorLine,
      indicatorTip,
      indicatorTipLines,
      indicatorTipId,
      shortIndicatorMoment,
      placeIndicatorTip,
      indicatorPanelBounds,
      computeIndicatorTipBox,
      SessionSyncIndicator,
      SyncDot,
    };
}
