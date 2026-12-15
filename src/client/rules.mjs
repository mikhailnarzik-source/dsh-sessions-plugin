/**
 * Правила сессий: карточка «Правила», модалка «Правила сессии…», пункты меню
 * и крючки проверки. Часть браузерной половины dsh-sessions (Task 6, фаза 4).
 *
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
import { OWNER_RULES_PATH, SESSION_RULES_PATH, SESSION_RULES_VERIFY_PATH } from './constants.mjs';
import { get, post, explain } from './api.mjs';
import { formatMbValue, shortSessionId } from './format.mjs';

/**
 * React/h/стили/щит передаются фабрикой: статический import react запрещён —
 * loader-require доступен только внутри factory в index.mjs. Пункт меню
 * «Режим» создаёт makeModes позже, поэтому он приходит ленивым геттером.
 */
export function makeRules({ h, React, S, ShieldIcon, createPortal, getSessionSyncMenuItem, labels, useSessionStates }) {
    // Модалка правил рисуется порталом в body — тот же приём, что в modes.mjs.
    function portalToBody(node) {
      try {
        return createPortal(node, document.body);
      } catch {
        return node;
      }
    }

    // --- M6: правила сессий ---------------------------------------------------
    // Хранилище правил живёт в host-части (~/.dsh/dsh-sync/session-rules.json),
    // копия — в зеркале профиля. Клиент читает сводку GET /session-rules и
    // показывает: карточку «Правила», щиты и лимиты в списке сессий, пункт
    // «Правила сессии…» в меню сессии и модалку с пресетами и полями.
    // Подписи и подсказки пресетов приходят из host-словаря (labels.rulePresets),
    // здесь остаются только поля формы — они не подписи, а модель правила.
    const RULE_PRESET_FIELDS = {
      control: { protect: true, maxMb: 15, forbidFork: true, notifyForeignAppend: true },
      keep: { protect: true },
      archive: { syncMode: 'local', protect: true },
      none: {},
    };
    const RULE_PRESET_ORDER = ['control', 'keep', 'archive', 'none'];
    /** Подпись пресета: код → host-словарь; неизвестный код показываем как есть. */
    const rulePresetLabel = (name) => labels.labelOf('rulePresets', name);
    /** Подсказка пресета (для title чипа) — тоже от host-части. */
    const rulePresetHint = (name) => labels.hintOf('rulePresets', name);
    /** Подпись источника правила (session/parent/match/default) — от host-части. */
    const ruleSourceLabel = (source) => labels.labelOf('ruleSources', source);
    const RULE_FILTERS = [
      ['all', 'Все'],
      ['protected', 'Защищённые'],
      ['control', 'Контрольные'],
      ['archive', 'Архив'],
    ];
    const RULES_VERIFY_BUCKETS = [
      ['protected', 'Защищены от чистки'],
      ['ownerBlocked', 'Только владелец (push пропустит)'],
      ['overLimit', 'Переросли лимит'],
      ['localOnly', 'Объявлены локальными'],
      ['forbidFork', 'Запрещена развилка'],
      ['notify', 'Уведомлять о дополнении'],
    ];

    // Один общий запрос правил на всю страницу и меню: сводка меняется редко,
    // кэш 20 секунд, как у снимка сессий.
    const RULES_REPORT_TTL_MS = 20_000;
    const rulesState = { data: null, at: 0, loading: false, listeners: new Set() };
    const rulesVerify = { data: null, at: 0, busy: false, error: '' };

    async function refreshSessionRules(force) {
      if (!force && Date.now() - rulesState.at < RULES_REPORT_TTL_MS) return rulesState.data;
      if (rulesState.loading) return rulesState.data;
      rulesState.loading = true;
      try {
        const report = await get(SESSION_RULES_PATH);
        rulesState.data = report ?? null;
        rulesState.at = Date.now();
        return report;
      } catch {
        // без правил панель и меню работают как раньше
        return rulesState.data;
      } finally {
        rulesState.loading = false;
        for (const listener of rulesState.listeners) listener();
      }
    }

    function useSessionRules() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        rulesState.listeners.add(listener);
        void refreshSessionRules(false);
        return () => rulesState.listeners.delete(listener);
      }, []);
      return rulesState.data;
    }

    function useRulesVerify() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        rulesState.listeners.add(listener);
        return () => rulesState.listeners.delete(listener);
      }, []);
      return { data: rulesVerify.data, busy: rulesVerify.busy, error: rulesVerify.error };
    }

    /** «Проверить правила»: только чтение — корзины, источники, конфликты. */
    async function verifyRules() {
      if (rulesVerify.busy) return rulesVerify.data;
      rulesVerify.busy = true;
      rulesVerify.error = '';
      for (const listener of rulesState.listeners) listener();
      try {
        const report = await get(SESSION_RULES_VERIFY_PATH);
        rulesVerify.data = report ?? null;
        rulesVerify.at = Date.now();
        return report;
      } catch (error) {
        rulesVerify.error = `Проверка правил не удалась: ${explain(error)}`;
        return null;
      } finally {
        rulesVerify.busy = false;
        for (const listener of rulesState.listeners) listener();
      }
    }


    /** Правило сессии из сводки: по id, с нормализацией префикса `session-`. */
    function rulesRowOf(report, sessionId) {
      const rows = Array.isArray(report?.sessions) ? report.sessions : [];
      const wanted = String(sessionId ?? '');
      if (wanted === '') return undefined;
      return rows.find((row) => String(row?.id ?? '') === wanted)
        ?? rows.find((row) => String(row?.id ?? '').replace(/^session-/, '') === wanted.replace(/^session-/, ''));
    }

    /** Список id из последнего запуска: что правило удержало. */
    function rulesIdsOf(report, key) {
      const list = report?.lastRun !== null && typeof report?.lastRun === 'object' ? report.lastRun[key] : undefined;
      return new Set((Array.isArray(list) ? list : []).map((id) => String(id)));
    }

    /** Фильтр карточки «Правила»: все / защищённые / контрольные / архив. */
    function rulesFilterRows(rows, filter) {
      const list = Array.isArray(rows) ? rows : [];
      if (filter === 'protected') return list.filter((row) => row?.protect === true);
      if (filter === 'control') return list.filter((row) => row?.preset === 'control');
      if (filter === 'archive') return list.filter((row) => row?.preset === 'archive' || row?.syncMode === 'local');
      return list;
    }

    /** Сессии, у которых есть что показать в карточке «Правила». */
    function rulesVisibleRows(report) {
      const rows = Array.isArray(report?.sessions) ? report.sessions : [];
      return rows.filter((row) => row?.hasRule === true || row?.overLimit === true || row?.ownerBlocked === true);
    }

    /**
     * Названия из актуального снимка /sessions: `id → title`.
     *
     * Сводка правил запоминает название на момент своего запроса (кэш 20 с), а
     * снимок сессий обновляется отдельно: переименование в левой панели должно
     * сразу менять подпись в правилах. Поэтому подпись строки резолвится по id
     * из снимка, а `row.title` из сводки остаётся запасным вариантом (сессии
     * нет в снимке — например, она удалена или лежит в карантине).
     */
    function sessionTitlesOf(states) {
      const titles = new Map();
      const sessions = Array.isArray(states?.sessions) ? states.sessions : [];
      for (const session of sessions) {
        const id = String(session?.id ?? '').trim().replace(/^session-/, '');
        const title = String(session?.title ?? '').replace(/\s+/g, ' ').trim();
        if (id === '' || title === '') continue;
        titles.set(id, title);
      }
      return titles;
    }

    /**
     * Название сессии для строки правил: без пустых подписей. Актуальный title
     * из снимка /sessions сильнее сохранённого в сводке правил.
     */
    function rulesRowTitle(row, titles) {
      const id = String(row?.id ?? '').trim().replace(/^session-/, '');
      const live = titles instanceof Map && id !== '' ? titles.get(id) : undefined;
      const title = (live !== undefined && live !== '' ? live : String(row?.title ?? ''))
        .replace(/\s+/g, ' ')
        .trim();
      if (title !== '') return title.slice(0, 80);
      const shortId = String(row?.shortId ?? '').replace(/\s+/g, ' ').trim();
      return shortId !== '' ? shortId : 'Без названия';
    }

    /**
     * Владелец правила: текущее устройство или чужое. `ownerSelf` считаем и
     * локально (report.deviceId + row.ownerDevice), чтобы старые сводки без
     * поля тоже показывали правило владельца, а не «правила нет».
     */
    function ruleOwnerOf(row, deviceId) {
      const owner = String(row?.ownerDevice ?? '').trim();
      const device = String(deviceId ?? '').trim();
      if (owner === '') return { owner: false, self: false };
      return { owner: true, self: device !== '' && owner === device };
    }


    /** Бейдж правила: пресет, владелец, лимит, чужое изменение. */
    function RuleBadge({ tone = 'preset', title = '', children }) {
      return h('span', { className: 'dshs-rules-badge', 'data-tone': tone, title }, children);
    }

    // --- карточка «Правила» в панели ---------------------------------------
    /**
     * Карточка «Правила»: список сессий с правилом, фильтр, щиты и бейджи,
     * «Проверить правила» и отчёт корзинами. Живёт внутри карточки «Сессии и
     * режим», чтобы не ломать четыре основные карточки страницы (M3).
     */
    function SessionRulesPanel() {
      const report = useSessionRules();
      const verify = useRulesVerify();
      // Актуальные названия из снимка /sessions: переименование в левой панели
      // меняет подпись строки правил без перезаписи самого правила.
      const states = typeof useSessionStates === 'function' ? useSessionStates() : null;
      const titles = sessionTitlesOf(states);
      const deviceId = typeof report?.deviceId === 'string' ? report.deviceId : '';
      const [filter, setFilter] = React.useState('all');
      // P1-2C: «Назначить владельцев» — сначала план (без confirm), затем
      // подтверждение; после миграции показываем итог и обновляем сводку.
      const [owner, setOwner] = React.useState({ busy: false, plan: null, error: '', notice: '' });
      async function assignOwners(confirm) {
        setOwner((state) => ({ ...state, busy: true, error: '', notice: '' }));
        try {
          const result = await post(OWNER_RULES_PATH, confirm === true ? { confirm: true } : {});
          if (result?.ok === false) throw new Error(result.message || 'не удалось назначить владельцев');
          if (confirm === true) {
            setOwner({
              busy: false,
              plan: null,
              error: '',
              notice: `назначено владельцев: ${result.assigned ?? 0}; пропущено чужих: ${result.skippedForeign ?? 0}; неоднозначных: ${result.skippedAmbiguous ?? 0}; уже с владельцем: ${result.alreadyOwned ?? 0}`,
            });
            await refreshSessionRules(true);
          } else {
            setOwner({ busy: false, plan: result, error: '', notice: '' });
          }
        } catch (error) {
          setOwner({ busy: false, plan: null, error: `Назначить владельцев не удалось: ${explain(error)}`, notice: '' });
        }
      }
      const rows = rulesVisibleRows(report);
      const filtered = rulesFilterRows(rows, filter);
      const counts = report?.counts !== null && typeof report?.counts === 'object' ? report.counts : {};
      const ownerTotal = Number.isFinite(Number(counts.owner))
        ? Number(counts.owner)
        : rows.filter((row) => ruleOwnerOf(row, deviceId).owner).length;
      const ownerForeign = Number.isFinite(Number(counts.ownerBlocked))
        ? Number(counts.ownerBlocked)
        : rows.filter((row) => ruleOwnerOf(row, deviceId).owner && ruleOwnerOf(row, deviceId).self === false).length;
      const foreignIds = rulesIdsOf(report, 'foreignChangeIds');
      const messages = Array.isArray(report?.lastRun?.messages) ? report.lastRun.messages.filter((line) => typeof line === 'string' && line !== '') : [];
      const verifyData = verify.data;
      const conflicts = Array.isArray(verifyData?.conflicts) ? verifyData.conflicts : [];

      const chips = RULE_FILTERS.map(([key, label]) => {
        const count = rulesFilterRows(rows, key).length;
        return h(
          'button',
          {
            key,
            type: 'button',
            className: 'dshs-rules-chip',
            'data-filter': key,
            'data-active': filter === key ? 'true' : 'false',
            'aria-pressed': filter === key ? 'true' : 'false',
            style: {
              ...S.buttonSmall,
              ...(filter === key
                ? {
                    background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 16%, transparent)',
                    borderColor: 'var(--dsw-alias-brand-primary, #4a7dcc)',
                  }
                : {}),
            },
            onClick: () => setFilter(key),
          },
          `${label} (${count})`,
        );
      });

      return h(
        'section',
        { className: 'dshs-rules-card', 'aria-labelledby': 'dshs-rules-title', 'data-rules': String(rows.length) },
        h(
          'div',
          { className: 'dshs-rules-head' },
          h('span', { className: 'dshs-rules-accent', 'aria-hidden': 'true' }),
          h(
            'h3',
            { id: 'dshs-rules-title', className: 'dshs-rules-title' },
            h(ShieldIcon, { size: 15 }),
            'Правила',
          ),
          h(
            'span',
            {
              className: 'dshs-rules-summary',
              // «Только владелец» — все правила с владельцем: своя сессия тоже
              // под правилом. Чужих считаем отдельно: их push пропустит приём.
              title: ownerForeign > 0
                ? `только владелец: ${ownerTotal}; из них чужих (push пропустят): ${ownerForeign}`
                : 'только владелец: отправлять сессию может лишь устройство-владелец',
            },
            `правил: ${counts.sessions ?? 0} · защищено: ${counts.protected ?? 0}${(counts.overLimit ?? 0) > 0 ? ` · лимит: ${counts.overLimit}` : ''}${ownerTotal > 0 ? ` · владелец: ${ownerTotal}` : ''}${ownerForeign > 0 ? ` (чужих: ${ownerForeign})` : ''}`,
          ),
          h(
            'button',
            {
              type: 'button',
              style: { ...S.buttonSmall, marginLeft: 'auto' },
              disabled: owner.busy === true,
              title: 'Назначить владельцем это устройство всем локальным сессиям; импортированные с другой машины не трогаются',
              onClick: () => void assignOwners(false),
            },
            owner.busy === true ? 'Проверяем…' : 'Назначить владельцев',
          ),
          h(
            'button',
            {
              type: 'button',
              style: { ...S.buttonSmall },
              disabled: verify.busy === true,
              onClick: () => void verifyRules(),
            },
            verify.busy === true ? 'Проверяем…' : 'Проверить правила',
          ),
        ),
        owner.plan !== null && owner.plan !== undefined
          ? h(
              'div',
              { className: 'dshs-rules-owners' },
              h(
                'span',
                { style: S.label },
                `Назначить владельцев: ${owner.plan.planned ?? 0} сессиям; пропущено чужих: ${owner.plan.skippedForeign ?? 0}; неоднозначных: ${owner.plan.skippedAmbiguous ?? 0}; уже с владельцем: ${owner.plan.alreadyOwned ?? 0}.`,
              ),
              h(
                'span',
                { style: S.hint },
                owner.plan.firstSeenUnavailable === true
                  ? 'История git зеркала недоступна: создатель не определяется, спорные сессии (своя и чужая копия) не назначаются. Применить можно только к сессиям, где все копии свои.'
                  : 'Владельцем станет это устройство только для сессий, которые впервые появились в зеркале с локальным путём. Импортированные с другой машины не трогаются: их владельца назначит та машина, правило приедет профилем.',
              ),
              h(
                'div',
                { className: 'dshs-rules-owners-actions' },
                h('button', { type: 'button', style: S.buttonSmall, onClick: () => void assignOwners(true) }, 'Подтвердить'),
                h(
                  'button',
                  {
                    type: 'button',
                    style: S.buttonSmall,
                    onClick: () => setOwner({ busy: false, plan: null, error: '', notice: '' }),
                  },
                  'Отмена',
                ),
              ),
            )
          : null,
        owner.notice !== '' ? h('span', { style: S.ok }, owner.notice) : null,
        owner.error !== '' ? h('span', { style: S.error }, owner.error) : null,
        h(
          'span',
          { style: S.hint },
          'Правило защищает сессию от чистки, отправляет её только с устройства-владельца и следит за размером лога. Задаётся в меню сессии «Правила сессии…».',
        ),
        messages.length > 0
          ? h(
              'div',
              { className: 'dshs-rules-notice' },
              messages.slice(0, 5).map((line, index) => h('span', { key: `notice-${index}` }, line)),
            )
          : null,
        h('div', { className: 'dshs-rules-filters' }, chips),
        filtered.length === 0
          ? h(
              'span',
              { style: S.hint },
              rows.length === 0
                ? 'Правил пока нет: откройте меню сессии и выберите «Правила сессии…».'
                : 'Под фильтр ничего не попало.',
            )
          : h(
              'div',
              { className: 'dshs-rules-list' },
              filtered.map((row) => h(
                'div',
                {
                  key: row.id,
                  className: 'dshs-rules-row',
                  'data-source': row.ruleSource ?? 'default',
                  'data-over-limit': row.overLimit === true ? 'true' : undefined,
                  title: `${row.shortId || row.id}${row.inheritedFrom ? ` · унаследовано от ${row.inheritedFrom}` : ''}`,
                },
                h(
                  'span',
                  {
                    className: 'dshs-rules-shield',
                    'data-protected': row.protect === true ? 'true' : 'false',
                    title: row.protect === true ? 'Сессия защищена правилом' : 'Правило без защиты',
                  },
                  h(ShieldIcon, { size: 15, protectedByRule: row.protect === true }),
                ),
                h(
                  'span',
                  { className: 'dshs-rules-row-text' },
                  h('span', { className: 'dshs-rules-row-title' }, rulesRowTitle(row, titles)),
                  h(
                    'span',
                    { style: S.meta },
                    `${row.presetLabel !== '' && row.presetLabel !== undefined ? `пресет: ${row.presetLabel}` : 'своё правило'} · ${ruleSourceLabel(row.ruleSource)}`,
                  ),
                ),
                row.presetLabel !== '' && row.presetLabel !== undefined
                  ? h(RuleBadge, { key: 'preset', tone: 'preset' }, row.presetLabel)
                  : null,
                (() => {
                  // Правило владельца показываем ВСЕГДА, когда ownerDevice задан:
                  // и для чужого устройства (push пропустит), и для своего —
                  // иначе кажется, что правило не применено.
                  const owner = ruleOwnerOf(row, deviceId);
                  if (!owner.owner) return null;
                  return h(
                    RuleBadge,
                    {
                      key: 'owner',
                      tone: owner.self ? 'info' : 'owner',
                      title: owner.self
                        ? 'владелец: этот компьютер — отправлять сессию может только это устройство'
                        : (row.message ?? 'правило: только владелец — push с другого устройства пропустит'),
                    },
                    owner.self ? 'владелец: этот компьютер' : 'правило: только владелец',
                  );
                })(),
                foreignIds.has(String(row.id))
                  ? h(RuleBadge, { key: 'foreign', tone: 'warn', title: 'Лог изменён другим устройством: изменение не применено' }, 'изменено не владельцем')
                  : null,
                row.overLimit === true
                  ? h(
                      RuleBadge,
                      { key: 'limit', tone: 'limit', title: row.message ?? '' },
                      `лимит: ${formatMbValue(row.mb)}/${formatMbValue(row.maxMb ?? row.limitMb)} МБ`,
                    )
                  : null,
              )),
            ),
        verify.error !== ''
          ? h('span', { style: S.error }, verify.error)
          : null,
        verifyData !== null && verifyData !== undefined
          ? h(
              'div',
              { className: 'dshs-rules-report' },
              h('span', { style: S.label }, verifyData.note ?? 'Проверка ничего не изменила.'),
              h(
                'div',
                { className: 'dshs-rules-buckets' },
                RULES_VERIFY_BUCKETS.map(([key, label]) => {
                  const items = Array.isArray(verifyData.buckets?.[key]) ? verifyData.buckets[key] : [];
                  return h(
                    'div',
                    { key, className: 'dshs-rules-bucket', 'data-bucket': key },
                    h('span', { className: 'dshs-rules-bucket-label' }, label),
                    h('span', { className: 'dshs-rules-bucket-value' }, String(items.length)),
                    h('span', { className: 'dshs-rules-bucket-items' }, items.slice(0, 3).map((item) => rulesRowTitle(item, titles)).join(', ')),
                  );
                }),
              ),
              conflicts.length > 0
                ? h(
                    'span',
                    { className: 'dshs-rules-bucket-items' },
                    `конфликтов слияния: ${conflicts.length}. Побеждает правило с более свежим updatedAt; конфликт записан в rules-history.`,
                  )
                : null,
            )
          : null,
      );
    }

    // --- модалка «Правила сессии…» ------------------------------------------
    /** Пустой черновик правила: «Обычная» сессия без правила. */
    function emptyRuleDraft() {
      return { preset: '', owner: false, protect: false, maxMb: '', forbidFork: false, notify: false, syncMode: 'cloud' };
    }

    /** Черновик из текущего правила сессии: пресет, владелец, поля. */
    function draftFromRule(rule, deviceId) {
      if (rule === undefined || rule === null || rule.hasRule !== true) return emptyRuleDraft();
      const ownerDevice = typeof rule.ownerDevice === 'string' ? rule.ownerDevice.trim() : '';
      return {
        preset: typeof rule.preset === 'string' ? rule.preset : '',
        // Владелец rules сохраняется как есть (в том числе чужой device):
        // иначе сохранение правила молча снимало бы ownerDevice.
        owner: ownerDevice !== '',
        ownerDevice,
        protect: rule.protect === true,
        maxMb: Number.isFinite(rule.maxMb) ? String(rule.maxMb) : '',
        forbidFork: rule.forbidFork === true,
        notify: rule.notifyForeignAppend === true,
        syncMode: rule.syncMode === 'local' ? 'local' : 'cloud',
      };
    }

    /**
     * Тело POST /session-rules из черновика. «Обычная» без включённых полей —
     * это снятие правила (`clear`), иначе — пресет и явные поля.
     */
    function buildRulePayload({ sessionId, draft, deviceId }) {
      const preset = typeof draft?.preset === 'string' && draft.preset !== '' ? draft.preset : '';
      const patch = {
        protect: draft?.protect === true,
        forbidFork: draft?.forbidFork === true,
        notifyForeignAppend: draft?.notify === true,
        syncMode: draft?.syncMode === 'local' ? 'local' : 'cloud',
      };
      if (draft?.owner === true) {
        // Явно переданный владелец (например, чужое устройство из правила)
        // сохраняется; новый владелец по умолчанию — этот компьютер.
        const explicit = typeof draft?.ownerDevice === 'string' ? draft.ownerDevice.trim() : '';
        const target = explicit !== '' ? explicit : (typeof deviceId === 'string' ? deviceId : '');
        if (target !== '') patch.ownerDevice = target;
      }
      const maxText = String(draft?.maxMb ?? '').replace(',', '.').trim();
      if (maxText !== '') {
        const value = Number.parseFloat(maxText);
        if (Number.isFinite(value) && value > 0) patch.maxMb = value;
      }
      const neutral = preset === ''
        && patch.protect !== true
        && patch.forbidFork !== true
        && patch.notifyForeignAppend !== true
        && patch.syncMode !== 'local'
        && patch.maxMb === undefined
        && patch.ownerDevice === undefined;
      if (neutral) return { id: sessionId, clear: true };
      const payload = { id: sessionId, patch };
      if (preset !== '') payload.preset = preset;
      return payload;
    }

    /** Модалка правила: чипы пресетов, поля, «Сохранить» и «Проверить правила». */
    function SessionRulesDialog({ sessionId, onClose }) {
      const report = useSessionRules();
      const verify = useRulesVerify();
      const states = typeof useSessionStates === 'function' ? useSessionStates() : null;
      const titles = sessionTitlesOf(states);
      const deviceId = typeof report?.deviceId === 'string' ? report.deviceId : '';
      const rule = rulesRowOf(report, sessionId);
      const ownerRule = ruleOwnerOf(rule, deviceId);
      // Заголовок модалки — актуальное название сессии: из снимка /sessions, если
      // сессия в нём есть, иначе из сводки правил; технический id не показываем.
      const liveTitle = titles.get(String(sessionId ?? '').replace(/^session-/, ''));
      const dialogTitle = liveTitle !== undefined && liveTitle !== ''
        ? liveTitle
        : rule !== undefined && (rule.title !== undefined && rule.title !== '')
          ? rulesRowTitle(rule, titles)
          : 'Без названия';
      const [draft, setDraft] = React.useState(() => draftFromRule(rule, deviceId));
      // Пока пользователь не менял поля, черновик догоняет загрузку сводки:
      // модалка может открыться раньше, чем пришёл GET /session-rules.
      const [touched, setTouched] = React.useState(false);
      const [busy, setBusy] = React.useState('');
      const [error, setError] = React.useState('');
      const [notice, setNotice] = React.useState('');
      React.useEffect(() => {
        void refreshSessionRules(false);
      }, []);
      React.useEffect(() => {
        if (touched) return;
        setDraft(draftFromRule(rule, deviceId));
      }, [rule?.id, rule?.updatedAt, deviceId, touched]);
      const set = (patch) => {
        setTouched(true);
        setDraft((current) => ({ ...current, ...patch }));
      };

      // Пресет раскладывается в поля сразу: до сохранения видно, что попадёт в
      // правило, а «Обычная» снимает все галочки.
      const applyPreset = (name) => {
        const fields = RULE_PRESET_FIELDS[name] ?? {};
        set({
          preset: name === 'none' ? '' : name,
          owner: typeof fields.ownerDevice === 'string' && fields.ownerDevice !== '',
          ownerDevice: typeof fields.ownerDevice === 'string' ? fields.ownerDevice : '',
          protect: fields.protect === true,
          maxMb: Number.isFinite(fields.maxMb) ? String(fields.maxMb) : '',
          forbidFork: fields.forbidFork === true,
          notify: fields.notifyForeignAppend === true,
          syncMode: fields.syncMode === 'local' ? 'local' : 'cloud',
        });
      };

      const save = async () => {
        if (busy !== '') return;
        setBusy('save');
        setError('');
        setNotice('');
        try {
          const result = await post(SESSION_RULES_PATH, buildRulePayload({ sessionId, draft, deviceId }));
          if (result?.ok !== true) {
            setError(result?.message ?? 'Правило не сохранено.');
            return;
          }
          setNotice(result.action === 'clear' ? 'Правило снято: сессия обычная.' : 'Правило сохранено.');
          const warnings = Array.isArray(result.warnings) ? result.warnings : [];
          if (warnings.length > 0) setError(String(warnings[0]?.message ?? ''));
          await refreshSessionRules(true);
        } catch (saveError) {
          setError(`Правило не сохранено: ${explain(saveError)}`);
        } finally {
          setBusy('');
        }
      };

      const chips = RULE_PRESET_ORDER.map((name) => h(
        'button',
        {
          key: name,
          type: 'button',
          className: 'dshs-rules-chip',
          'data-preset': name,
          'data-active': (name === 'none' ? draft.preset === '' && draft.protect !== true && draft.maxMb === '' : draft.preset === name) ? 'true' : 'false',
          'aria-pressed': (name === 'none' ? draft.preset === '' : draft.preset === name) ? 'true' : 'false',
          title: rulePresetHint(name),
          style: {
            ...S.buttonSmall,
            ...(draft.preset === name || (name === 'none' && draft.preset === '' && draft.protect !== true && draft.maxMb === '')
              ? {
                  background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 16%, transparent)',
                  borderColor: 'var(--dsw-alias-brand-primary, #4a7dcc)',
                }
              : {}),
          },
          onClick: () => applyPreset(name),
        },
        rulePresetLabel(name),
      ));

      const verifyData = verify.data;
      // Чужой владелец (другое устройство) показывается в правиле как есть:
      // сохранение других полей не снимает ownerDevice.
      const draftOwnerForeign = draft.owner === true
        && typeof draft.ownerDevice === 'string' && draft.ownerDevice !== ''
        && draft.ownerDevice !== deviceId;
      return portalToBody(h(
        'div',
        { className: 'dshs-rules-layer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Правила сессии' },
        h(
          'div',
          { className: 'dshs-rules-dialog' },
          h(
            'div',
            { className: 'dshs-rules-dialog-head' },
            h(ShieldIcon, { size: 18, protectedByRule: rule?.protect === true }),
            h('span', { className: 'dshs-rules-dialog-title' }, 'Правила сессии'),
            h('span', { style: S.meta }, dialogTitle),
            h(
              'button',
              { type: 'button', style: { ...S.buttonSmall, marginLeft: 'auto' }, onClick: () => (typeof onClose === 'function' ? onClose() : undefined) },
              'Закрыть',
            ),
          ),
          h(
            'span',
            { className: 'dshs-rules-dialog-text' },
            'Правило действует на этом и на других устройствах: защищает сессию от чистки, ограничивает отправку владельцем и следит за размером лога. Субагент наследует правило родителя; своё правило сильнее.',
          ),
          h('div', { className: 'dshs-rules-chips' }, chips),
          h(
            'div',
            { className: 'dshs-rules-fields' },
            h(
              'label',
              { className: 'dshs-rules-field' },
              h('input', {
                type: 'checkbox',
                checked: draft.owner === true,
                onChange: (event) => set(event.target.checked
                  ? { owner: true, ownerDevice: deviceId }
                  : { owner: false, ownerDevice: '' }),
              }),
              h('span', null, draftOwnerForeign
                ? `Владелец — другое устройство (${draft.ownerDevice})`
                : `Владелец — этот компьютер${deviceId !== '' ? ` (${deviceId})` : ''}: отправлять сессию может только он`),
              draft.owner === true
                ? draftOwnerForeign
                  ? h('span', { style: S.meta }, `владелец: другое устройство (${draft.ownerDevice}) — push пропустит; сохранение других полей его не изменит`)
                  : h('span', { style: S.meta }, 'владелец: этот компьютер — push отсюда разрешён')
                : ownerRule.owner && ownerRule.self === false
                  ? h('span', { style: S.meta }, `владелец: другое устройство (${String(rule?.ownerDevice ?? '')}) — push пропустит`)
                  : null,
              draftOwnerForeign
                ? h(
                    'button',
                    {
                      type: 'button',
                      style: S.buttonSmall,
                      title: 'Сделать владельцем это устройство: только оно сможет отправлять сессию',
                      onClick: () => set({ owner: true, ownerDevice: deviceId }),
                    },
                    'Назначить владельцем этот компьютер',
                  )
                : null,
            ),
            h(
              'label',
              { className: 'dshs-rules-field' },
              h('input', {
                type: 'checkbox',
                checked: draft.protect === true,
                onChange: (event) => set({ protect: event.target.checked }),
              }),
              h('span', null, 'Защита: не удалять из зеркала при чистке'),
            ),
            h(
              'label',
              { className: 'dshs-rules-field' },
              h('span', null, 'Лимит лога, МБ'),
              h('input', {
                type: 'number',
                min: '0',
                step: '0.1',
                value: draft.maxMb,
                placeholder: 'например, 15',
                style: { ...S.input, height: 36 },
                onChange: (event) => set({ maxMb: event.target.value }),
              }),
              h('span', { style: S.meta }, 'при превышении — предложение перевести в локальные'),
            ),
            h(
              'label',
              { className: 'dshs-rules-field' },
              h('input', {
                type: 'checkbox',
                checked: draft.forbidFork === true,
                onChange: (event) => set({ forbidFork: event.target.checked }),
              }),
              h('span', null, 'Запрет развилки: не создавать копию при расхождении'),
            ),
            h(
              'label',
              { className: 'dshs-rules-field' },
              h('input', {
                type: 'checkbox',
                checked: draft.notify === true,
                onChange: (event) => set({ notify: event.target.checked }),
              }),
              h('span', null, 'Уведомлять, если лог дополнило другое устройство'),
            ),
            h(
              'label',
              { className: 'dshs-rules-field' },
              h('input', {
                type: 'checkbox',
                checked: draft.syncMode === 'local',
                onChange: (event) => set({ syncMode: event.target.checked ? 'local' : 'cloud' }),
              }),
              h('span', null, 'Только локальная: не отправлять в зеркало (архив)'),
            ),
          ),
          h(
            'div',
            { className: 'dshs-rules-actions' },
            h(
              'button',
              {
                type: 'button',
                'data-variant': 'primary',
                style: { ...S.primary },
                disabled: busy !== '',
                onClick: () => void save(),
              },
              busy === 'save' ? 'Сохраняем…' : 'Сохранить',
            ),
            h(
              'button',
              {
                type: 'button',
                style: { ...S.button },
                disabled: verify.busy === true,
                onClick: () => void verifyRules(),
              },
              verify.busy === true ? 'Проверяем…' : 'Проверить правила',
            ),
            busy !== ''
              ? h('span', { style: S.meta }, 'Сохраняем правило…')
              : null,
          ),
          error !== '' ? h('span', { style: S.error }, error) : null,
          notice !== '' ? h('span', { style: S.ok }, notice) : null,
          verify.error !== '' ? h('span', { style: S.error }, verify.error) : null,
          verifyData !== null && verifyData !== undefined
            ? h(
                'div',
                { className: 'dshs-rules-report' },
                h('span', { style: S.label }, verifyData.note ?? 'Проверка ничего не изменила.'),
                h(
                  'span',
                  { className: 'dshs-rules-bucket-items' },
                  (Array.isArray(verifyData.lines) ? verifyData.lines : []).join(' · '),
                ),
                verifyData.sources !== null && typeof verifyData.sources === 'object'
                  ? h(
                      'span',
                      { className: 'dshs-rules-bucket-items' },
                      `источник правила — сессия: ${verifyData.sources.session ?? 0}, родитель: ${verifyData.sources.parent ?? 0}, шаблон: ${verifyData.sources.match ?? 0}`,
                    )
                  : null,
              )
            : null,
        ),
      ));
    }

    /**
     * Общее состояние модалки правил. Меню сессии закрывается после клика и его
     * компонент размонтируется — поэтому модалка живёт в постоянном Host'е
     * (иконка плагина в левой панели), а не внутри пункта меню.
     */
    const rulesDialog = { sessionId: '', open: false, listeners: new Set() };

    function setRulesDialog(next) {
      rulesDialog.sessionId = typeof next?.sessionId === 'string' ? next.sessionId : rulesDialog.sessionId;
      rulesDialog.open = next?.open === true;
      for (const listener of rulesDialog.listeners) listener();
    }

    function openRulesDialog(sessionId) {
      setRulesDialog({ sessionId: String(sessionId ?? ''), open: true });
    }

    function closeRulesDialog() {
      setRulesDialog({ open: false });
    }

    function useRulesDialogState() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        rulesDialog.listeners.add(listener);
        return () => rulesDialog.listeners.delete(listener);
      }, []);
      return { sessionId: rulesDialog.sessionId, open: rulesDialog.open };
    }

    /** Постоянное место модалки правил: рисуется из иконки в левой панели. */
    function SessionRulesDialogHost() {
      const state = useRulesDialogState();
      if (state.open !== true || state.sessionId === '') return null;
      return h(SessionRulesDialog, { sessionId: state.sessionId, onClose: closeRulesDialog });
    }

    /** Пункт меню сессии «Правила сессии…»: открывает модалку правила. */
    function SessionRulesMenuItem(props) {
      const sessionId = props?.sessionId;
      const [, setMenuOpen] = typeof props?.useMenuOpenState === 'function'
        ? props.useMenuOpenState()
        : [false, () => {}];
      const report = useSessionRules();
      const rule = rulesRowOf(report, sessionId);
      React.useEffect(() => {
        void refreshSessionRules(false);
      }, []);
      const title = rule?.hasRule === true
        ? `Правило: ${rule.presetLabel || 'своё'}`
        : 'Правил пока нет';
      return h('div', { style: { minWidth: 0 } }, [
        h('div', { key: 'separator', className: 'dshs-menu-separator', role: 'separator' }),
        h(
          'button',
          {
            key: 'item',
            type: 'button',
            role: 'menuitem',
            className: 'dshs-menu-item',
            title,
            'data-rule': rule?.hasRule === true ? 'true' : 'false',
            onClick: () => {
              // Меню закрывается, модалку рисует SessionRulesDialogHost.
              setMenuOpen(false);
              openRulesDialog(sessionId);
            },
          },
          [
            h('span', { key: 'icon', className: 'dshs-rules-menu-icon' }, h(ShieldIcon, { size: 14, protectedByRule: rule?.protect === true })),
            h('span', { key: 'label' }, 'Правила сессии…'),
            rule?.hasRule === true
              ? h('span', { key: 'badge', style: { ...S.meta, marginLeft: 'auto' } }, rule.presetLabel || 'правило')
              : null,
          ],
        ),
      ]);
    }

    /**
     * Оба пункта меню сессии одним компонентом: слот — список, отдельная
     * регистрация увеличила бы их число и сломала дымовой тест.
     */
    function SessionMenuItems(props) {
      return h('div', { className: 'dshs-session-menu', style: { display: 'contents' } }, [
        h(getSessionSyncMenuItem(), { key: 'mode', ...props }),
        h(SessionRulesMenuItem, { key: 'rules', ...props }),
      ]);
    }

    return {
      RULE_PRESET_FIELDS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      RULES_VERIFY_BUCKETS,
      rulePresetLabel,
      rulePresetHint,
      ruleSourceLabel,
      rulesState,
      rulesVerify,
      useSessionRules,
      useRulesVerify,
      refreshSessionRules,
      verifyRules,
      rulesRowOf,
      rulesIdsOf,
      rulesFilterRows,
      rulesVisibleRows,
      rulesRowTitle,
      RuleBadge,
      SessionRulesPanel,
      emptyRuleDraft,
      draftFromRule,
      buildRulePayload,
      SessionRulesDialog,
      setRulesDialog,
      openRulesDialog,
      closeRulesDialog,
      useRulesDialogState,
      SessionRulesDialogHost,
      SessionRulesMenuItem,
      SessionMenuItems,
    };
}
