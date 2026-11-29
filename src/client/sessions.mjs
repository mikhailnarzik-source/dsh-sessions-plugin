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

export function makeSessions({ h, React }) {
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

    // Причины и авторы удаления: коды приходят от host-части, подписи — здесь.
    const DELETED_REASON_LABELS = {
      manual: 'вручную',
      prune: 'автоочистка',
      expired: 'срок истёк',
      replaced: 'заменено',
      restored: 'восстановлено',
      children: 'вместе с родителем',
      duplicate: 'копия уже в зеркале',
      'made-local': 'переведена в локальные',
      superseded: 'заменена новой копией',
    };
    const DELETED_BY_LABELS = {
      owner: 'пользователь',
      sync: 'синхронизация',
    };

    /** «Осталось N дн.» и дата конца карантина. */
    function quarantineLabel(entry) {
      if (entry?.expired === true) return 'карантин истёк';
      const days = Number(entry?.remainingDays);
      if (!Number.isFinite(days)) return 'карантин 30 дней';
      if (days <= 0) return 'карантин истекает сегодня';
      return `в карантине ещё ${days} дн.`;
    }

    // Значки состояния сессии: подпись и цвет точки для старых мест списка.
    // Коды приходят от host-части (session-modes.mjs → sessionBadge).
    const SESSION_BADGES = {
      synced: { color: 'var(--dsw-alias-state-success-primary, #2f9e44)', title: 'Синхронизирована' },
      pending: { color: '#e8590c', title: 'Есть неотправленные изменения' },
      never: { color: 'var(--dsw-alias-state-error-primary, #d1242f)', title: 'Ещё не уходила в зеркало' },
      local: { color: 'rgba(128,128,128,0.85)', title: 'Локальная сессия: не синхронизируется' },
      conflict: { color: 'var(--dsw-alias-state-error-primary, #d1242f)', title: 'Конфликт: правки на двух устройствах' },
      offline: { color: '#b58900', title: 'Облако недоступно: последняя синхронизация не удалась' },
      unattached: { color: '#7048e8', title: 'Сессия не привязана к рабочему пространству' },
      exchanging: { color: '#4882FF', title: 'Идёт обмен с облаком' },
    };

    function badgeOf(code) {
      return SESSION_BADGES[code] ?? (code === 'green' ? SESSION_BADGES.synced : code === 'red' ? SESSION_BADGES.never : SESSION_BADGES.pending);
    }


    /**
     * Подпись сессии: в тексте — название, для безымянной — «Без названия».
     * Короткий id живёт только в tooltip (title-атрибут строки).
     * `titleSource` от host-части не меняет подпись: показываем, что пришло.
     */
    function sessionLabel(session) {
      const id = String(session?.id ?? '').replace(/^session-/, '');
      const folder = String(session?.path ?? '').split(/[\\/]+/).filter(Boolean).pop() ?? '';
      const title = String(session?.title ?? '').replace(/\s+/g, ' ').trim();
      const given = String(session?.shortId ?? '').replace(/\s+/g, ' ').trim();
      const shortId = given !== '' ? given : (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);
      const display = title === '' ? 'Без названия' : title.slice(0, 80);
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
    // Облако 26×18 со свечением и полоса 24×3 под ним; локальная сессия —
    // монитор 20×16 без полосы. Проценты — заполнение полосы (и заливки облака):
    // synced 100 % синяя, pending 55 % янтарная + пульс, exchanging 70 % синяя +
    // бегущая точка, conflict 100 % красная с «дыханием», offline 25 % серая с
    // перечёркнутым облаком. Цвета — бренд #6EE2FF→#4882FF, amber #F7BE4C,
    // red #EC6064, gray #7E8694.
    const INDICATOR_COLORS = {
      brandFrom: '#6EE2FF',
      brandTo: '#4882FF',
      amber: '#F7BE4C',
      red: '#EC6064',
      gray: '#7E8694',
    };

    /**
     * Состояния индикатора: вид, заполнение полосы, цвет и анимация.
     * `dot`: 'pulse' — пульсирующая точка у облака, 'run' — бегущая по полосе.
     * `breathe` — «дыхание» свечения у конфликта, `crossed` — облако перечёркнуто.
     */
    const INDICATOR_STATES = {
      synced: { kind: 'cloud', percent: 100, fill: 'gradient', color: INDICATOR_COLORS.brandTo, glow: true, title: 'Синхронизирована' },
      pending: { kind: 'cloud', percent: 55, fill: 'amber', color: INDICATOR_COLORS.amber, dot: 'pulse', title: 'Ждёт синхронизации' },
      exchanging: { kind: 'cloud', percent: 70, fill: 'gradient', color: INDICATOR_COLORS.brandTo, dot: 'run', title: 'Обмен с облаком' },
      conflict: { kind: 'cloud', percent: 100, fill: 'red', color: INDICATOR_COLORS.red, breathe: true, bang: true, title: 'Конфликт: правки на двух устройствах' },
      offline: { kind: 'cloud', percent: 25, fill: 'gray', color: INDICATOR_COLORS.gray, crossed: true, title: 'Облако недоступно' },
      local: { kind: 'monitor', percent: 0, color: INDICATOR_COLORS.gray, title: 'Локальная сессия: не синхронизируется' },
    };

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
     * размер. Дополнительно — состояние и наличие облачной копии.
     */
    function indicatorTip(session, data) {
      const code = indicatorStateOf(session, data);
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      const badge = badgeOf(session?.badge);
      const modeLabel = session?.mode === 'local' ? 'Локальная' : 'Облачная';
      let stateLabel;
      if (code === 'local') stateLabel = badge.title;
      else if (badge.title.startsWith(spec.title)) stateLabel = badge.title;
      else stateLabel = `${spec.title} (${badge.title})`;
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

    /** SVG облака 26×18 с заполнением по проценту и свечением состояния. */
    /**
     * Поставить подсказку индикатора так, чтобы она не уходила за край окна:
     * справа от иконки, а если не влезает — слева; по вертикали прижимается.
     */
    function placeIndicatorTip(el) {
      const tip = el?.querySelector?.('.dshs-ind-tip');
      if (!tip) return;
      const rect = el.getBoundingClientRect();
      const width = tip.offsetWidth || 240;
      const height = tip.offsetHeight || 56;
      const pad = 8;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      let left = rect.right + 8;
      if (left + width > viewportWidth - pad) left = rect.left - width - 8;
      if (left < pad) left = pad;
      if (left + width > viewportWidth - pad) left = Math.max(pad, viewportWidth - width - pad);
      let top = rect.top + rect.height / 2 - height / 2;
      if (top < pad) top = pad;
      if (top + height > viewportHeight - pad) top = Math.max(pad, viewportHeight - height - pad);
      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(top)}px`;
    }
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
          width: 26,
          height: 18,
          viewBox: '0 0 24 24',
          preserveAspectRatio: 'none',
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
          h('clipPath', { id: clipId }, h('rect', { x: 0, y: 0, width: (percent / 100) * 24, height: 24 })),
        ),
        h(
          'g',
          {
            key: 'shape',
            fill,
            'clip-path': `url(#${clipId})`,
            opacity: code === 'offline' ? 0.9 : 1,
          },
          h('circle', { key: 'l', cx: 6.4, cy: 14.6, r: 4.2 }),
          h('circle', { key: 'c', cx: 11.2, cy: 10.4, r: 5.6 }),
          h('circle', { key: 'r', cx: 17, cy: 14.2, r: 3.8 }),
          h('rect', { key: 'base', x: 2.6, y: 15.2, width: 16.6, height: 4.2, rx: 2.1 }),
        ),
        spec.crossed === true
          ? h('path', {
              key: 'cross',
              d: 'M4.5 3.5 19.5 20.5',
              stroke: INDICATOR_COLORS.gray,
              strokeWidth: 1.8,
              strokeLinecap: 'round',
            })
          : null,
        spec.crossed === true
          ? h('path', {
              key: 'cross2',
              d: 'M19.5 3.5 4.5 20.5',
              stroke: INDICATOR_COLORS.gray,
              strokeWidth: 1.8,
              strokeLinecap: 'round',
            })
          : null,
      );
    }

    /** Монитор 20×16 для локальной сессии: полосы у неё нет. */
    function syncMonitorShape() {
      return h(
        'svg',
        {
          width: 20,
          height: 16,
          viewBox: '0 0 20 16',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('rect', {
          key: 'screen',
          x: 1.5,
          y: 1,
          width: 17,
          height: 11,
          rx: 2,
          fill: 'none',
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5,
        }),
        h('path', {
          key: 'stand',
          d: 'M7 15h6',
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
      );
    }

    /**
     * Индикатор сессии: облако + полоса (или монитор для локальной).
     * Возвращает элемент всегда: строка без данных снимка получает состояние
     * «ждёт синхронизации» (янтарное облако 55 %). Доступен с клавиатуры
     * (tabIndex 0), подсказка в title/aria и во всплывающем блоке при наведении
     * и фокусе. При prefers-reduced-motion анимации отключаются, но заполнение
     * и «!»/перечёркивание остаются.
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
          { key: 'cloud', className: 'dshs-ind-cloud', 'aria-hidden': 'true' },
          spec.kind === 'monitor' ? syncMonitorShape() : syncCloudShape(session, spec, code),
          spec.dot === 'pulse' ? h('span', { key: 'dot', className: 'dshs-ind-dot' }) : null,
          spec.bang === true ? h('span', { key: 'bang', className: 'dshs-ind-bang', 'aria-hidden': 'true' }, '!') : null,
        ),
        spec.kind === 'monitor'
          ? null
          : h(
              'span',
              { key: 'bar', className: 'dshs-ind-bar', 'aria-hidden': 'true' },
              h('span', {
                className: `dshs-ind-bar-fill dshs-ind-bar-fill-${code}`,
                style: { width: `${spec.percent}%` },
              }),
              spec.dot === 'run' ? h('span', { key: 'run', className: 'dshs-ind-run' }) : null,
            ),
        h('span', { key: 'tip', id: tipId, className: 'dshs-ind-tip', role: 'tooltip' }, tip),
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
      DELETED_REASON_LABELS,
      DELETED_BY_LABELS,
      quarantineLabel,
      SESSION_BADGES,
      badgeOf,
      sessionLabel,
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      INDICATOR_COLORS,
      INDICATOR_STATES,
      indicatorStateOf,
      outboxCount,
      lastErrorLine,
      indicatorTip,
      SessionSyncIndicator,
      SyncDot,
    };
}
