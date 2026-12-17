/**
 * Режимы сессий: пункт меню «сделать локальной/облачной», переключатель в
 * шапке открытой сессии, тост «Отменить», подтверждение «локальная навсегда»
 * и секция панели со списком сессий и рабочими пространствами.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 3).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 *
 * React, h, createPortal, стили S и компоненты соседних секций передаются
 * фабрикой makeModes: статический import 'react' сломал бы loader-контракт.
 */
import { SESSION_MODE_PATH, SESSION_CLOUD_COPY_PATH, LOCAL_ONLY_MIGRATION_PATH, PROFILE_PATH } from './constants.mjs';
import { post, explain } from './api.mjs';
import { formatBytesShort, formatMbValue } from './format.mjs';
import { describeProvenance } from './provenance.mjs';

export const LOCAL_ONLY_CONFIRM_KEY = 'dsh-sync.localOnlyConfirmed';

export function makeModes({ h, React, createPortal, S, CloudModeIcon, LocalModeIcon, ShieldIcon, useSessionStates, refreshSessionStates, requestSessionStatesRefresh, SessionSyncIndicator, badgeOf, sessionLabel, sessionGroupSummary, sessionGroupRows, rulesIdsOf, useSessionRules, SessionRulesMenuItem, labels }) {

    /**
     * Подсказка бейджа «форк»: называет родителя, когда host отдал `forkOf`
     * (исторический форк или копия из синхронизации). У нативного форка нового
     * DSH id родителя в логе не сохраняется — честно говорим об этом.
     */
    function forkTitle(session) {
      const raw = String(session?.forkOf ?? '').trim();
      if (raw === '') return 'Форк: копия истории другой сессии; id родителя в логе не записан';
      // Технический id родителя в имени не показываем: пользователь знает
      // сессии по названиям из левой панели, а не по session-…
      return 'Форк: копия истории другой сессии';
    }

    /** Пункт меню сессии: переключить «локальная / облачная». */
    function SessionSyncMenuItem(props) {
      const sessionId = props.sessionId;
      const [, setMenuOpen] = typeof props.useMenuOpenState === 'function'
        ? props.useMenuOpenState()
        : [false, () => {}];
      const data = useSessionStates();
      const session = (data?.sessions ?? []).find((item) => item.id === sessionId);
      const isLocal = session?.mode === 'local';
      const [busy, setBusy] = React.useState(false);
      const [copyConfirm, setCopyConfirm] = React.useState(false);
      const [copyNote, setCopyNote] = React.useState('');

      const toggle = async () => {
        setBusy(true);
        try {
          await post(SESSION_MODE_PATH, { id: sessionId, mode: isLocal ? 'cloud' : 'local' });
          await refreshSessionStates(true);
          setMenuOpen(false);
        } catch (error) {
          console.error('[dsh-sync] режим сессии не переключён:', error);
        } finally {
          setBusy(false);
        }
      };

      // Удаление только облачной копии локальной сессии: подтверждение —
      // второй клик в этом же меню, локальный лог не трогается.
      const removeCloudCopy = async () => {
        setBusy(true);
        setCopyNote('');
        try {
          const result = await post(SESSION_CLOUD_COPY_PATH, { id: sessionId, confirm: true });
          setCopyNote(result?.ok === true
            ? 'облачная копия удалена, локальная сессия осталась'
            : String(result?.message ?? 'не удалось удалить копию'));
          await refreshSessionStates(true);
          setCopyConfirm(false);
        } catch (error) {
          setCopyNote(`не удалось удалить копию: ${explain(error)}`);
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { minWidth: 0 } }, [
        h('div', { key: 'separator', className: 'dshs-menu-separator', role: 'separator' }),
        h(
          'button',
          {
            key: 'item',
            type: 'button',
            role: 'menuitem',
            className: 'dshs-menu-item',
            disabled: busy,
            onClick: () => void toggle(),
          },
          [
            h('span', { key: 'icon', style: { display: 'inline-flex', color: 'inherit' } }, isLocal ? h(CloudModeIcon) : h(LocalModeIcon)),
            h('span', { key: 'label' }, isLocal ? 'Сделать облачной' : 'Сделать локальной'),
          ],
        ),
        isLocal && session?.cloudCopy === true
          ? h('div', { key: 'cloud-copy', style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } }, [
              h('div', { key: 'sep2', className: 'dshs-menu-separator', role: 'separator' }),
              copyConfirm
                ? h('button', {
                    key: 'confirm',
                    type: 'button',
                    role: 'menuitem',
                    className: 'dshs-menu-item',
                    disabled: busy,
                    onClick: () => void removeCloudCopy(),
                  }, [
                    h('span', { key: 'icon', style: { display: 'inline-flex', color: 'inherit' } }, h(CloudModeIcon)),
                    h('span', { key: 'label' }, 'Да, удалить копию из облака'),
                  ])
                : h('button', {
                    key: 'ask',
                    type: 'button',
                    role: 'menuitem',
                    className: 'dshs-menu-item',
                    disabled: busy,
                    onClick: () => setCopyConfirm(true),
                  }, [
                    h('span', { key: 'icon', style: { display: 'inline-flex', color: 'inherit' } }, h(CloudModeIcon)),
                    h('span', { key: 'label' }, 'Удалить копию из облака'),
                  ]),
              h('span', { key: 'hint', style: { ...S.meta, padding: '0 10px 4px' } }, 'в облаке есть копия, локальная сессия останется'),
              copyNote !== '' ? h('span', { key: 'note', style: { ...S.meta, padding: '0 10px 4px' } }, copyNote) : null,
            ])
          : null,
      ]);
    }

    // --- переключатель режима в шапке открытой сессии ----------------------
    // «Локальная» — обещание «данные живут только здесь»: облачная копия
    // удаляется безвозвратно, объявление пишется в зеркальный local-only.json и само не
    // снимается. Первое переключение спрашивает подтверждение один раз; после
    // него 10 секунд работает «Отменить». Меню и тост — порталом в body: слот
    // шапки обрезает выпадающие блоки.

    function localOnlyConfirmed() {
      try {
        return globalThis.localStorage?.getItem(LOCAL_ONLY_CONFIRM_KEY) === '1';
      } catch {
        return false;
      }
    }

    function rememberLocalOnlyConfirmed() {
      try {
        globalThis.localStorage?.setItem(LOCAL_ONLY_CONFIRM_KEY, '1');
      } catch {
        // localStorage недоступен — подтверждение спросим ещё раз
      }
    }

    function portalToBody(node) {
      try {
        return createPortal(node, document.body);
      } catch {
        return node;
      }
    }

    /**
     * Уведомление о смене режима: строка в потоке шапки сессии, не плашка
     * position:fixed. Живёт 10 секунд (и сам закрывается). `onUndo` возвращает
     * прежний режим, `onClose` убирает строку.
     */
    function LocalOnlyToast({ text, seconds = 10, onUndo, onClose }) {
      const [left, setLeft] = React.useState(seconds);
      React.useEffect(() => {
        const timer = setInterval(() => setLeft((value) => (value > 0 ? value - 1 : 0)), 1000);
        return () => clearInterval(timer);
      }, []);
      React.useEffect(() => {
        if (left <= 0 && typeof onClose === 'function') onClose();
      }, [left]);
      return h('div', { className: 'dshs-mode-toast', role: 'status', 'aria-live': 'polite' }, [
        h('span', { key: 'text', className: 'dshs-mode-toast-text' }, String(text ?? '')),
        h('span', { key: 'left', className: 'dshs-mode-toast-left' }, `${left} с`),
        typeof onUndo === 'function'
          ? h('button', { key: 'undo', type: 'button', title: 'Вернуть облачный режим', onClick: () => onUndo() }, 'Отменить')
          : null,
        typeof onClose === 'function'
          ? h('button', { key: 'close', type: 'button', 'aria-label': 'Закрыть', onClick: () => onClose() }, '×')
          : null,
      ]);
    }

    /**
     * Мини-меню режима: объясняет разницу и предлагает переключение.
     * `confirm` — повторный шаг «точно убрать копию из облака» (один раз).
     */
    function SessionModeMenu({ mode = 'cloud', declared = false, busy = false, confirm = false, note = '', onChoose, onConfirm, onCancel, onClose }) {
      const isLocal = mode === 'local';
      const close = () => {
        if (typeof onClose === 'function') onClose();
      };
      const action = (label, variant, handler, key) => h('button', {
        key,
        type: 'button',
        role: 'menuitem',
        'data-variant': variant,
        disabled: busy,
        onClick: handler,
      }, label);
      const actions = confirm
        ? [
            action(busy ? 'Убираем…' : 'Убрать копию из облака', 'primary', () => {
              if (typeof onConfirm === 'function') onConfirm();
            }, 'confirm'),
            action('Отмена', 'secondary', () => {
              if (typeof onCancel === 'function') onCancel();
            }, 'cancel'),
          ]
        : isLocal
          ? [
              action(busy ? 'Отправляем…' : 'Сделать облачной', 'primary', () => {
                if (typeof onChoose === 'function') onChoose('cloud');
              }, 'to-cloud'),
              action('Закрыть', 'secondary', close, 'close'),
            ]
          : [
              action(busy ? 'Переключаем…' : 'Сделать локальной', 'primary', () => {
                if (typeof onChoose === 'function') onChoose('local');
              }, 'to-local'),
              action('Закрыть', 'secondary', close, 'close'),
            ];
      const menu = h(
        'div',
        {
          className: 'dshs-mode-layer',
          role: 'presentation',
          onClick: close,
        },
        h(
          'div',
          {
            className: 'dshs-mode-menu',
            role: 'menu',
            'aria-label': 'Режим сессии',
            onClick: (event) => event.stopPropagation(),
          },
          [
            h('div', { key: 'title', className: 'dshs-mode-menu-title' }, isLocal ? 'Локальная сессия' : 'Облачная сессия'),
            h('div', { key: 'text', className: 'dshs-mode-menu-text' }, isLocal
              ? 'Сессия остаётся только на этом устройстве: не отправляется в облако и не принимается из него. Другие устройства её не увидят.'
              : 'Сессия синхронизируется между устройствами: её можно открыть на другом компьютере.'),
            isLocal && declared
              ? h('div', { key: 'declared', className: 'dshs-mode-menu-warn' }, 'Объявление «локальная навсегда» записано в зеркало: другие устройства эту сессию не отправят и не примут.')
              : null,
            confirm
              ? h('div', { key: 'confirm', className: 'dshs-mode-menu-warn' }, 'Облачная копия будет удалена безвозвратно, а объявление «локальная навсегда» останется. Снова отправить сессию в облако можно кнопкой «Сделать облачной».')
              : null,
            h('div', { key: 'actions', className: 'dshs-mode-menu-actions' }, actions),
            note !== '' ? h('div', { key: 'note', className: 'dshs-mode-menu-text' }, String(note)) : null,
          ],
        ),
      );
      return portalToBody(menu);
    }

    /**
     * Переключатель «Облачная / Локальная» в шапке открытой сессии.
     * Подтверждение — один раз на устройство; после переключения в локальную
     * под чипом показывается инлайн-строка «Отменить» (10 секунд) с возвратом
     * в облако — без position:fixed и без плашки поверх экрана.
     */
    function SessionModeToggle(props) {
      const sessionId = String(props?.sessionId ?? '');
      const data = useSessionStates();
      const session = (data?.sessions ?? []).find((item) => item.id === sessionId);
      const mode = session?.mode === 'local' ? 'local' : 'cloud';
      const isLocal = mode === 'local';
      const declared = session?.declared === true;
      const [open, setOpen] = React.useState(false);
      const [confirm, setConfirm] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState('');
      const [toast, setToast] = React.useState(null);
      React.useEffect(() => {
        // У только что открытой сессии могло не быть снимка — просим обновить.
        requestSessionStatesRefresh();
      }, [sessionId]);

      const apply = async (target) => {
        setBusy(true);
        setNote('');
        try {
          const result = await post(SESSION_MODE_PATH, {
            id: sessionId,
            mode: target,
            ...(target === 'cloud' ? { push: true } : {}),
          });
          await refreshSessionStates(true);
          setOpen(false);
          setConfirm(false);
          if (target === 'local') {
            const removed = Number(result?.localOnly?.removed ?? result?.removed ?? result?.localOnly?.quarantined ?? 0);
            setToast({
              text: removed > 0
                ? 'Сессия локальная навсегда: облачная копия удалена безвозвратно'
                : 'Сессия локальная навсегда: облачной копии не было',
              undo: true,
            });
          } else {
            setToast({ text: 'Сессия снова облачная: объявление снято', undo: false });
          }
        } catch (error) {
          setNote(`Не удалось переключить режим: ${explain(error)}`);
        } finally {
          setBusy(false);
        }
      };

      const choose = (target) => {
        if (target === mode) {
          setOpen(false);
          return;
        }
        if (target === 'local' && !localOnlyConfirmed()) {
          setConfirm(true);
          setNote('');
          return;
        }
        void apply(target);
      };

      const confirmLocal = () => {
        rememberLocalOnlyConfirmed();
        void apply('local');
      };

      // Короткая подпись режима — из host-словаря labels.modes (не локальный
      // реестр): неизвестный режим покажется кодом, а не пустым местом.
      const label = labels.labelOf('modes', isLocal ? 'local' : 'cloud');
      const title = isLocal
        ? (declared ? `Режим сессии: ${label.toLowerCase()} навсегда` : `Режим сессии: ${label.toLowerCase()}`)
        : `Режим сессии: ${label.toLowerCase()}`;
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, minWidth: 0, maxWidth: '100%' } }, [
        h('button', {
          key: 'toggle',
          type: 'button',
          className: 'dshs-mode-toggle',
          'data-mode': mode,
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          title,
          disabled: busy || sessionId === '',
          onClick: () => {
            setOpen((value) => !value);
            setConfirm(false);
            setNote('');
          },
        }, [
          h('span', { key: 'icon', style: { display: 'inline-flex', color: 'inherit' } }, isLocal ? h(LocalModeIcon, { size: 13 }) : h(CloudModeIcon, { size: 13 })),
          h('span', { key: 'label' }, label),
          h('span', { key: 'chev', className: 'dshs-mode-toggle-chev', 'aria-hidden': 'true' }, '▾'),
        ]),
        open
          ? h(SessionModeMenu, {
              key: 'menu',
              mode,
              declared,
              busy,
              confirm,
              note,
              onChoose: choose,
              onConfirm: confirmLocal,
              onCancel: () => {
                setConfirm(false);
                setNote('');
              },
              onClose: () => {
                setOpen(false);
                setConfirm(false);
              },
            })
          : null,
        toast !== null
          ? h(LocalOnlyToast, {
              key: 'toast',
              text: toast.text,
              seconds: 10,
              onUndo: toast.undo === true
                ? () => {
                    setToast(null);
                    void apply('cloud');
                  }
                : undefined,
              onClose: () => setToast(null),
            })
          : null,
      ]);
    }

    /** Секция панели: список сессий, режимы, фильтр и массовое переключение. */
    function SessionModesSection() {
      const data = useSessionStates();
      // M6: правила сессий — щит, лимит и бейджи прямо в строках списка.
      const rulesReport = useSessionRules();
      const sessions = data?.sessions ?? [];
      const workspaces = Array.isArray(data?.workspaces) ? data.workspaces : [];
      const [filter, setFilter] = React.useState('all');
      const [selected, setSelected] = React.useState(() => new Set());
      const [busy, setBusy] = React.useState('');
      const [workspaceBusy, setWorkspaceBusy] = React.useState('');
      const [cloudConfirm, setCloudConfirm] = React.useState('');
      const [note, setNote] = React.useState('');
      // Миграция «локальная навсегда»: убрать оставшиеся облачные копии
      // локальных сессий (счётчик приходит из /sessions.localOnly.migration).
      const [migrationConfirm, setMigrationConfirm] = React.useState(false);
      // Группы: субагенты свёрнуты под родителем, раскрытие — по клику на «+N».
      // В наборе — id родителей, чьи дети показаны.
      const [expanded, setExpanded] = React.useState(() => new Set());
      // Поиск по названию/id и «Показать ещё»: список длинный, показываем по 50.
      const [query, setQuery] = React.useState('');
      const [visibleLimit, setVisibleLimit] = React.useState(50);
      const toggleExpanded = (id) => {
        setExpanded((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };
      const localOnlyInfo = data?.localOnly ?? {};
      const migrationCount = Number(localOnlyInfo?.migration?.count ?? 0);
      const declaredCount = Number(localOnlyInfo?.count ?? 0);

      const normalizedQuery = query.trim().toLowerCase();
      const visible = sessions.filter((session) => {
        if (filter === 'cloud') return session.mode !== 'local';
        if (filter === 'local') return session.mode === 'local';
        if (filter === 'attention') return session.mode !== 'local' && session.badge !== 'synced';
        return true;
      }).filter((session) => {
        if (normalizedQuery === '') return true;
        const title = String(session.title ?? '').toLowerCase();
        const id = String(session.id ?? '').toLowerCase();
        return title.includes(normalizedQuery) || id.includes(normalizedQuery);
      });
      // Строки с вложенностью: субагенты идут под родителем, сирота — верхним
      // уровнем (родителя нет в списке этого устройства).
      const rows = sessionGroupRows(visible, expanded);
      // «Показать ещё»: в DOM держим не больше 50 строк, остальные — по кнопке.
      const shownRows = rows.slice(0, visibleLimit);
      const groupSummary = sessionGroupSummary(sessions, data?.groups);
      // M6: правило по каждой сессии + след последнего запуска (что удержано).
      const ruleRows = Array.isArray(rulesReport?.sessions) ? rulesReport.sessions : [];
      const ruleById = new Map(ruleRows.map((row) => [String(row?.id ?? ''), row]));
      const foreignChangedIds = rulesIdsOf(rulesReport, 'foreignChangeIds');
      const ownerBlockedIds = rulesIdsOf(rulesReport, 'ownerBlockedIds');
      // Сессии, переросшие maxMb: с autoLocal правило уже перевело их само —
      // такие не спрашиваем, остальные показываем баннером с кнопкой.
      const overLimitRows = ruleRows.filter((row) => row?.overLimit === true);
      const overLimitAsk = overLimitRows.filter((row) => row?.autoLocal !== true);
      const overLimitAuto = overLimitRows.filter((row) => row?.autoLocal === true);

      const toggleSelected = (id) => {
        setSelected((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };

      const selectVisible = () => {
        setSelected((current) => {
          const next = new Set(current);
          const allSelected = visible.length > 0 && visible.every((session) => next.has(session.id));
          for (const session of visible) {
            if (allSelected) next.delete(session.id);
            else next.add(session.id);
          }
          return next;
        });
      };

      const applyMode = async (mode, ids) => {
        if (ids.length === 0) return;
        setBusy(mode);
        setNote('');
        try {
          const result = await post(SESSION_MODE_PATH, { ids, mode });
          await refreshSessionStates(true);
          setSelected(new Set());
          setNote(`Режим изменён: ${result?.changed ?? ids.length}. ${mode === 'local' ? 'Сессии останутся только на этом устройстве.' : 'Сессии снова синхронизируются.'}`);
        } catch (error) {
          setNote(`Не удалось переключить режим: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      // Умолчание режима на уровне рабочего пространства: новые сессии этого
      // пространства получат его, уже существующие остаются как есть.
      const setWorkspaceDefault = async (workspaceId, mode) => {
        setWorkspaceBusy(`ws:${workspaceId}`);
        setNote('');
        try {
          const result = await post(SESSION_MODE_PATH, { workspaceId, mode });
          await refreshSessionStates(true);
          const pinned = Number(result?.pinned ?? 0);
          setNote(`Умолчание пространства: ${mode === 'local' ? 'локальная' : 'облачная'} — для новых сессий${pinned > 0 ? `; у существующих закреплён прежний режим: ${pinned}` : ''}.`);
        } catch (error) {
          setNote(`Не удалось сохранить умолчание: ${explain(error)}`);
        } finally {
          setWorkspaceBusy('');
        }
      };

      // «Удалить копию из облака»: только зеркальная копия локальной сессии,
      // локальный лог остаётся. Подтверждение — второй клик (сначала спросить).
      const removeCloudCopy = async (sessionId) => {
        setBusy(`copy:${sessionId}`);
        setNote('');
        try {
          const result = await post(SESSION_CLOUD_COPY_PATH, { id: sessionId, confirm: true });
          if (result?.ok === true) {
            setNote(`Облачная копия удалена безвозвратно, локальная сессия осталась.${result.warning ? ` ${result.warning}` : ''}`);
            setCloudConfirm('');
          } else {
            setNote(result?.message ?? 'Не удалось удалить облачную копию.');
          }
          await refreshSessionStates(true);
        } catch (error) {
          setNote(`Не удалось удалить копию: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      // Миграция «локальная навсегда»: убрать оставшиеся облачные копии
      // локальных сессий. Подтверждение — второй клик, как и у прочих удалений.
      const runMigration = async () => {
        setBusy('migration');
        setNote('');
        try {
          const result = await post(LOCAL_ONLY_MIGRATION_PATH, { confirm: true });
          if (result?.ok === true) {
            setNote(`Облачных копий локальных сессий убрано: ${result.removed ?? 0}. Сессии остались локальными.${result.warning ? ` ${result.warning}` : ''}`);
            setMigrationConfirm(false);
          } else {
            setNote(result?.message ?? 'Не удалось убрать облачные копии.');
          }
          await refreshSessionStates(true);
        } catch (error) {
          setNote(`Не удалось убрать облачные копии: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const counts = sessions.reduce(
        (total, session) => {
          total.all += 1;
          if (session.mode === 'local') total.local += 1;
          else total.cloud += 1;
          return total;
        },
        { all: 0, local: 0, cloud: 0 },
      );
      const attention = sessions.filter((session) => session.mode !== 'local' && session.badge !== 'synced').length;
      const selectedIds = [...selected];

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        // Поиск по списку: название или id; сброс возвращает полный список.
        h(
          'div',
          { className: 'dshs-sessions-search' },
          h('input', {
            type: 'search',
            value: query,
            placeholder: 'Поиск по названию или id',
            'aria-label': 'Поиск по названию или id',
            style: { ...S.input, height: 32 },
            onChange: (event) => {
              setQuery(event.target.value);
              setVisibleLimit(50);
            },
          }),
          normalizedQuery !== ''
            ? h(
                'button',
                {
                  type: 'button',
                  style: S.buttonSmall,
                  onClick: () => {
                    setQuery('');
                    setVisibleLimit(50);
                  },
                },
                'Сбросить',
              )
            : null,
          h('span', { style: S.meta }, normalizedQuery === '' ? `всего: ${rows.length}` : `найдено: ${rows.length}`),
        ),
        h(
          'div',
          { style: { ...S.cardActions, gap: 6 } },
          [
            ['all', `Все (${counts.all})`],
            ['cloud', `Облачные (${counts.cloud})`],
            ['local', `Локальные (${counts.local})`],
            ['attention', `Требуют внимания (${attention})`],
          ].map(([key, label]) =>
            h(
              'button',
              {
                key,
                type: 'button',
                className: 'dshs-modes-chip',
                'data-active': filter === key ? 'true' : 'false',
                style: {
                  ...S.buttonSmall,
                  ...(filter === key
                    ? {
                        background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 16%, transparent)',
                        borderColor: 'var(--dsw-alias-brand-primary, #4a7dcc)',
                      }
                    : {}),
                },
                onClick: () => {
                  setFilter(key);
                  setVisibleLimit(50);
                },
              },
              label,
            ),
          ),
        ),
        h(
          'div',
          { style: { ...S.cardActions, gap: 6 } },
          h('button', { type: 'button', style: S.buttonSmall, onClick: selectVisible, disabled: visible.length === 0 }, selected.size > 0 ? 'Снять выбор' : 'Выбрать видимые'),
          h(
            'button',
            {
              type: 'button',
              style: S.buttonSmall,
              disabled: busy !== '' || selectedIds.length === 0,
              onClick: () => void applyMode('cloud', selectedIds),
            },
            `Сделать облачными (${selectedIds.length})`,
          ),
          h(
            'button',
            {
              type: 'button',
              style: S.buttonSmall,
              disabled: busy !== '' || selectedIds.length === 0,
              onClick: () => void applyMode('local', selectedIds),
            },
            `Сделать локальными (${selectedIds.length})`,
          ),
          data?.attachAvailable === false
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  style: S.buttonSmall,
                  disabled: busy !== '' || (data?.unattached ?? 0) === 0,
                  onClick: async () => {
                    setBusy('attach');
                    try {
                      const result = await post(PROFILE_PATH, { action: 'attach' });
                      await refreshSessionStates(true);
                      setNote(`Привязано к рабочим пространствам: ${(result?.attached ?? 0) + (result?.queued ?? 0)}.`);
                    } catch (error) {
                      setNote(`Не удалось привязать: ${explain(error)}`);
                    } finally {
                      setBusy('');
                    }
                  },
                },
                `Привязать непривязанные (${data?.unattached ?? 0})`,
              ),
        ),
        // «Убрать облачные копии локальных сессий»: миграция «локальная
        // навсегда». Кнопка активна, когда в зеркале ещё лежат копии локальных
        // сессий; подтверждение — второй клик в этом же блоке.
        h(
          'div',
          { className: 'dshs-cloud-copy' },
          h('span', { style: S.label }, 'Локальные навсегда'),
          h('span', { style: S.hint }, declaredCount > 0
            ? `Объявлено локальными навсегда: ${declaredCount}. Объявление записано в зеркало и переживает перезапуск, pull и reset.`
            : 'Сессия, переключённая в локальную, остаётся только на этом устройстве — навсегда, пока её не вернут в облако.'),
          h(
            'div',
            { className: 'dshs-cloud-copy-actions' },
            migrationConfirm
              ? [
                  h('button', {
                    key: 'confirm',
                    type: 'button',
                    style: S.danger,
                    disabled: busy !== '',
                    onClick: () => void runMigration(),
                  }, `Да, убрать копии (${migrationCount})`),
                  h('button', {
                    key: 'cancel',
                    type: 'button',
                    style: S.buttonSmall,
                    disabled: busy !== '',
                    onClick: () => setMigrationConfirm(false),
                  }, 'Отмена'),
                ]
              : h('button', {
                  key: 'ask',
                  type: 'button',
                  style: S.buttonSmall,
                  disabled: busy !== '' || migrationCount === 0,
                  onClick: () => setMigrationConfirm(true),
                }, `Убрать облачные копии локальных сессий (${migrationCount})`),
            h('span', { style: S.meta }, migrationCount > 0
              ? 'эти сессии уже локальные, но копия в облаке ещё есть: удалим её безвозвратно'
              : 'копий локальных сессий в облаке нет'),
          ),
        ),
        workspaces.length > 0
          ? h(
              'div',
              { className: 'dshs-ws-defaults' },
              h('span', { style: S.label }, 'Режим по умолчанию для рабочих пространств'),
              h('span', { style: S.hint }, 'Действует для новых сессий; уже переключённые сессии не меняются.'),
              workspaces.map((workspace) =>
                h(
                  'div',
                  { key: workspace.id, className: 'dshs-ws-default-row' },
                  h(
                    'span',
                    { style: S.meta, title: workspace.path ?? '' },
                    `${workspace.title || workspace.path || workspace.id} · сессий: ${workspace.sessions ?? 0}`,
                  ),
                  h(
                    'select',
                    {
                      value: workspace.defaultMode === 'local' ? 'local' : 'cloud',
                      disabled: busy !== '' || workspaceBusy !== '',
                      'aria-label': `Режим по умолчанию для ${workspace.title || workspace.path || workspace.id}`,
                      onChange: (event) => void setWorkspaceDefault(workspace.id, event.target.value),
                      style: { ...S.input, width: 'auto', height: 32, flex: '0 0 auto' },
                    },
                    h('option', { value: 'cloud' }, labels.labelOf('modes', 'cloud')),
                    h('option', { value: 'local' }, labels.labelOf('modes', 'local')),
                  ),
                ),
              ),
            )
          : null,
        note !== '' ? h('span', { style: S.note }, note) : null,
        // M6: «Сессия выросла до X МБ — перевести в локальные?». Баннер только
        // там, где правило не включает autoLocal (иначе всё уже сделано само).
        overLimitAsk.length > 0
          ? h(
              'div',
              { className: 'dshs-rules-grow', role: 'status' },
              h(
                'span',
                { className: 'dshs-rules-grow-text' },
                `Сессия выросла до ${formatMbValue(overLimitAsk[0]?.mb)} МБ — перевести в локальные?`
                  + (overLimitAsk.length > 1 ? ` (и ещё ${overLimitAsk.length - 1})` : '')
                  + ` Лимит правила — ${formatMbValue(overLimitAsk[0]?.maxMb ?? overLimitAsk[0]?.limitMb)} МБ.`,
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: S.buttonSmall,
                  disabled: busy !== '',
                  'data-action': 'rule-make-local',
                  onClick: () => void applyMode('local', overLimitAsk.map((row) => row.id)),
                },
                'Перевести в локальные',
              ),
            )
          : null,
        overLimitAuto.length > 0
          ? h(
              'span',
              { style: S.hint },
              `Правило autoLocal: переведено в локальные автоматически — ${overLimitAuto.length}. Лимит: ${formatMbValue(overLimitAuto[0]?.maxMb ?? overLimitAuto[0]?.limitMb)} МБ.`,
            )
          : null,
        rows.length === 0
          ? h('span', { style: S.hint }, sessions.length === 0 ? 'Сессии появятся здесь после первого запуска синхронизации или настройки проекта.' : (normalizedQuery !== '' ? 'По запросу ничего не найдено.' : 'Под фильтр ничего не попало.'))
          : h(
              'div',
              { className: 'dshs-modes-list' },
              shownRows.map((row) => {
                const session = row.session;
                const badge = badgeOf(session.badge);
                const label = sessionLabel(session);
                const isLocal = session.mode === 'local';
                const childrenCount = Number(session.childrenCount ?? row.children.length ?? 0) || 0;
                const missingCount = Number(session.childrenMissingCount ?? 0) || 0;
                const groupSize = Number(session.groupSize ?? 1) || 1;
                // M6: правило этой сессии (щит, лимит, владелец, чужое изменение).
                const rule = ruleById.get(String(session.id));
                // Откуда пришла последняя синхронизированная версия (pull/push),
                // если движок уже записал происхождение для этой сессии.
                const origin = describeProvenance(session.provenance);
                return h(
                  'div',
                  {
                    key: session.id,
                    className: 'dshs-modes-row',
                    title: `${label.shortId}${groupSize > 1 ? ` · группа: ${groupSize}` : ''}${session.orphan === true ? ' · сирота: родитель не найден на этом устройстве' : ''}`,
                    'data-subagent': row.depth > 0 ? 'true' : undefined,
                    'data-depth': String(row.depth),
                    'data-orphan': session.orphan === true ? 'true' : undefined,
                  },
                  // «+N»: субагенты свёрнуты под родителем, клик раскрывает.
                  row.isParent
                    ? h(
                        'button',
                        {
                          key: 'group',
                          type: 'button',
                          className: 'dshs-group-toggle',
                          'data-open': row.expanded ? 'true' : 'false',
                          'aria-expanded': row.expanded ? 'true' : 'false',
                          'aria-label': row.expanded
                            ? `Свернуть субагентов: ${childrenCount}`
                            : `Развернуть субагентов: ${childrenCount}`,
                          title: row.expanded
                            ? `Свернуть субагентов: ${childrenCount}`
                            : `Развернуть субагентов: ${childrenCount}`,
                          onClick: (event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            toggleExpanded(session.id);
                          },
                        },
                        `+${childrenCount}`,
                      )
                    : null,
                  h('input', {
                    type: 'checkbox',
                    checked: selected.has(session.id),
                    onChange: () => toggleSelected(session.id),
                    'aria-label': `Выбрать сессию «${label.id}»`,
                    style: { margin: 0, flex: '0 0 auto', accentColor: 'var(--dsw-alias-brand-primary, #4a7dcc)' },
                  }),
                  // Индикатор по макету: облако/монитор, полоса и подсказка.
                  h(SessionSyncIndicator, { key: 'ind', sessionId: session.id, session }),
                  h(
                    'span',
                    { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flex: '1 1 180px' } },
                    h('span', { style: { fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label.id),
                    h(
                      'span',
                      { style: { ...S.meta, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      `${badge.title}${label.folder === '' ? '' : ` · ${label.folder}`}${missingCount > 0 ? ` · в облаке ещё ${missingCount}` : ''}`,
                    ),
                    origin !== ''
                      ? h(
                          'span',
                          {
                            key: 'origin',
                            className: 'dshs-session-origin',
                            style: { ...S.meta, whiteSpace: 'normal', overflowWrap: 'anywhere' },
                          },
                          origin,
                        )
                      : null,
                    // Локальная сессия, у которой в облаке осталась копия:
                    // подсказка и отдельное действие с подтверждением.
                    isLocal && session.cloudCopy === true
                      ? h(
                          'div',
                          { key: 'cloud-copy', className: 'dshs-cloud-copy' },
                          h(
                            'span',
                            { style: S.meta },
                            `В облаке есть копия${session.cloudCopyBytes ? ` (${formatBytesShort(session.cloudCopyBytes)})` : ''}, локально отключена — сессия остаётся здесь.`,
                          ),
                          cloudConfirm === session.id
                            ? h(
                                'div',
                                { className: 'dshs-cloud-copy-actions' },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    style: S.buttonSmall,
                                    disabled: busy !== '',
                                    onClick: (event) => {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      void removeCloudCopy(session.id);
                                    },
                                  },
                                  'Да, удалить копию',
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    style: S.buttonSmall,
                                    onClick: (event) => {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      setCloudConfirm('');
                                    },
                                  },
                                  'Отмена',
                                ),
                              )
                            : h(
                                'div',
                                { className: 'dshs-cloud-copy-actions' },
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    style: S.buttonSmall,
                                    disabled: busy !== '',
                                    onClick: (event) => {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      setCloudConfirm(session.id);
                                    },
                                  },
                                  'Удалить копию из облака',
                                ),
                              ),
                        )
                      : null,
                  ),
                  // «сирота»: субагент без родителя на этом устройстве.
                  session.orphan === true
                    ? h(
                        'span',
                        {
                          key: 'orphan',
                          className: 'dshs-orphan-badge',
                          title: 'Родитель этой сессии не найден на этом устройстве: субагент показывается отдельно и защищён от удаления',
                        },
                        'сирота',
                      )
                    : null,
                  // R3: «форк» — ветка-копия истории. Подпись из host-словаря
                  // labels.badges.fork; подсказка называет родителя, если DSH
                  // записал его id (у нативного форка нового DSH его нет).
                  session.isFork === true
                    ? h(
                        'span',
                        {
                          key: 'fork',
                          className: 'dshs-fork-badge',
                          title: forkTitle(session),
                          'aria-label': forkTitle(session),
                        },
                        labels.labelOf('badges', 'fork'),
                      )
                    : null,
                  // M6: щит у сессий с правилом и бейдж превышения лимита.
                  rule?.hasRule === true
                    ? h(
                        'span',
                        {
                          key: 'rule-shield',
                          className: 'dshs-rules-shield',
                          'data-protected': rule.protect === true ? 'true' : 'false',
                          title: rule.protect === true
                            ? `Защищена правилом${rule.presetLabel ? `: ${rule.presetLabel}` : ''}${rule.ruleSource === 'parent' ? ` (от ${rule.inheritedFrom})` : ''}`
                            : `Правило сессии${rule.presetLabel ? `: ${rule.presetLabel}` : ''}`,
                          'aria-label': rule.protect === true ? 'защищена правилом' : 'есть правило',
                        },
                        h(ShieldIcon, { size: 15, protectedByRule: rule.protect === true }),
                      )
                    : null,
                  rule?.overLimit === true
                    ? h(
                        'span',
                        { key: 'rule-limit', className: 'dshs-rules-badge', 'data-tone': 'limit', title: rule.message ?? '' },
                        `лимит: ${formatMbValue(rule.mb)}/${formatMbValue(rule.maxMb ?? rule.limitMb)} МБ`,
                      )
                    : null,
                  rule?.ownerBlocked === true || ownerBlockedIds.has(String(session.id))
                    ? h(
                        'span',
                        {
                          key: 'rule-owner',
                          className: 'dshs-rules-badge',
                          'data-tone': 'owner',
                          title: rule?.ownerDevice ? `Сессия принадлежит ${rule.ownerDevice}: отправляет только владелец` : 'правило: только владелец',
                        },
                        'правило: только владелец',
                      )
                    : null,
                  foreignChangedIds.has(String(session.id))
                    ? h(
                        'span',
                        {
                          key: 'rule-foreign',
                          className: 'dshs-rules-badge',
                          'data-tone': 'warn',
                          title: 'Лог в зеркале изменён другим устройством: изменение не применено молча',
                        },
                        'изменено не владельцем',
                      )
                    : null,
                  h(
                    'span',
                    {
                      style: {
                        ...S.badge,
                        flex: '0 0 auto',
                        background: isLocal ? 'rgba(128,128,128,0.16)' : 'rgba(70,130,220,0.16)',
                      },
                    },
                    labels.labelOf('modes', isLocal ? 'local' : 'cloud').toLowerCase(),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: S.buttonSmall,
                      disabled: busy !== '',
                      onClick: (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void applyMode(isLocal ? 'cloud' : 'local', [session.id]);
                      },
                    },
                    isLocal ? 'В облако' : 'Локально',
                  ),
                );
              }),
            ),
        // «Показать ещё»: остальные строки списка, чтобы DOM не разрастался.
        rows.length > shownRows.length
          ? h(
              'div',
              { className: 'dshs-sessions-more' },
              h(
                'button',
                {
                  type: 'button',
                  style: S.buttonSmall,
                  onClick: () => setVisibleLimit((value) => value + 50),
                },
                `Показать ещё ${Math.min(50, rows.length - shownRows.length)}`,
              ),
              h('span', { style: S.meta }, `показано ${shownRows.length} из ${rows.length}`),
            )
          : null,
        // Подсказка под списком: сколько всего групп и как раскрыть субагентов.
        rows.length === 0
          ? null
          : h('span', { style: S.hint }, groupSummary.subagents > 0
              ? `${groupSummary.line}. Субагенты свёрнуты под родителем — нажмите «+N», чтобы раскрыть.`
              : 'Сессий с субагентами нет: группы появятся, когда субагент запустится из диалога.'),
      );
    }

  return {
    SessionSyncMenuItem,
    SessionModeMenu,
    SessionModeToggle,
    LocalOnlyToast,
    localOnlyConfirmed,
    rememberLocalOnlyConfirmed,
    portalToBody,
    SessionModesSection,
  };
}
