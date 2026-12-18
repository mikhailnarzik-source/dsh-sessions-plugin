/**
 * Страница «Синхронизация сессий» и всплывающие слои: пункт левой панели,
 * плашка в окне беседы, уведомления и окно после обновления.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 5). Компоненты создаёт
 * фабрика makeSections: React/h/createPortal, стили S, переводчик t, снимок
 * store и компоненты из shell/sync-card/rules/profile приходят аргументами.
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
import { post, explain } from './api.mjs';
import { shortSessionId } from './format.mjs';
import { makeFooterSync } from './footer-sync.mjs';

// Всплывающие карточки: боковая панель отрисована всегда, поэтому
// уведомления видны с любой страницы и не требуют отдельного слота.
const NOTIFICATIONS_PATH = '/api/dsh-sync/notifications';
const TOAST_LIFETIME_MS = 12_000;
const TOAST_POLL_MS = 20_000;

// Подписи видов конфликтов — те же коды, что в host-центре конфликтов.
const CONFLICT_KIND_LABELS = {
  'rule-owner': 'правило владельца',
  'forbid-fork': 'запрет развилки',
  divergence: 'расхождение версий',
  integrity: 'повреждённая копия',
};

/** Ключ конфликта в UI: id сессии + проект (как в host-inbox). */
export function conflictKeyOf(item) {
  return `${String(item?.projectId ?? '')}\u0000${String(item?.id ?? '')}`;
}

/**
 * Нужно ли подтверждение перед разрешением конфликта.
 *
 * Опасное действие — только «взять из зеркала»: оно перезаписывает локальную
 * версию (с бэкапом). Первый клик показывает предупреждение, второй выполняет.
 * «Оставить моё» и «Создать копию» локальные данные не теряют и идут сразу.
 *
 * @returns {{perform:boolean, confirmKey:string}}
 */
export function conflictActionNeedsConfirm(confirmKey, item, resolution) {
  const key = conflictKeyOf(item);
  if (resolution !== 'remote') return { perform: true, confirmKey: '' };
  if (confirmKey !== key) return { perform: false, confirmKey: key };
  return { perform: true, confirmKey: '' };
}

/**
 * Подпись вида конфликта; неизвестный код показываем как есть.
 */
export function conflictKindLabel(kind) {
  const code = String(kind ?? '');
  return CONFLICT_KIND_LABELS[code] ?? (code === '' ? 'расхождение' : code);
}

// Понятные названия событий для карточки конфликта. Неизвестный тип
// показываем как есть, чтобы не терять сведения о ветке.
const CONFLICT_EVENT_LABELS = {
  'user/message': 'сообщение пользователя',
  'assistant/message': 'ответ ассистента',
  'tool/call': 'вызов инструмента',
  'tool/result': 'результат инструмента',
  'session/title': 'название сессии',
  'turn/start': 'начало хода',
  'turn/end': 'конец хода',
};

export function conflictEventLabel(type) {
  const code = String(type ?? '');
  return CONFLICT_EVENT_LABELS[code] ?? (code === '' ? 'событие' : code);
}

/** Дата события ветки в коротком формате; '' для пустой/некорректной даты. */
function conflictEventMoment(value) {
  if (typeof value !== 'string' || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Строка «ответ ассистента · 18.12, 11:05 — «…»» для последнего события ветки. */
export function conflictBranchLine(prefix, event) {
  if (event === null || typeof event !== 'object') return '';
  const type = String(event.type ?? '');
  const moment = conflictEventMoment(event.at);
  const preview = typeof event.preview === 'string' ? event.preview.trim() : '';
  if (type === '' && preview === '') return '';
  const label = conflictEventLabel(type);
  return `${prefix}: ${label}${moment === '' ? '' : ` · ${moment}`}${preview === '' ? '' : ` — «${preview}»`}`;
}

/** Подпись разрешения для заметки после действия. */
export function conflictResolutionLabel(resolution) {
  if (resolution === 'local') return 'оставлена локальная версия';
  if (resolution === 'remote') return 'принята версия из зеркала';
  if (resolution === 'fork') return 'создана отдельная копия';
  return String(resolution ?? '');
}

/**
 * Фабрика страницы и слоёв: экран пункта панели, секция на странице плагина,
 * всплывающие карточки и окно обновления.
 */
export function makeSections({ h, React, S, createPortal, t, useSnapshot, run, runPlan, cancelRun, resolveConflict, refresh, publish, SyncCard, SyncPageHeader, ProgressRow, BrowserSettingsBridge, SessionRulesDialogHost, labels }) {
      // Кнопки ручного обмена в подвале левой панели: тот же store и те же
      // действия, что у карточки «Ручная синхронизация», поэтому busy и итог
      // совпадают в обоих местах.
      const { SyncFooterActions } = makeFooterSync({ h, useSnapshot, run, runPlan, cancelRun });

      /**
       * Центр конфликтов в панели синхронизации.
       *
       * Конфликт — это не «ошибка синхронизации»: приём не стал склеивать две
       * разошедшиеся версии и ждёт решения пользователя. Блок скрыт, пока
       * открытых конфликтов нет (число 0 — не показываем). У каждого конфликта
       * три действия: оставить локальное, принять версию из зеркала (после
       * подтверждения — она перезапишет локальную, но с бэкапом) и создать
       * отдельную копию. Конфликт в pullOnly-проекте помечен, но строку сессии
       * не красит — это решает host-бейдж.
       */
      function ConflictsSection({ conflicts }) {
        const [confirmKey, setConfirmKey] = React.useState('');
        const [busyKey, setBusyKey] = React.useState('');
        const [note, setNote] = React.useState('');
        const [error, setError] = React.useState('');
        const open = Number(conflicts?.open ?? 0) || 0;
        const items = Array.isArray(conflicts?.items) ? conflicts.items : [];
        if (open === 0 && items.length === 0) return null;

        const act = async (item, resolution) => {
          const key = conflictKeyOf(item);
          const decision = conflictActionNeedsConfirm(confirmKey, item, resolution);
          if (!decision.perform) {
            // Опасное действие: сначала объясняем последствия, второй клик — выполняем.
            setConfirmKey(decision.confirmKey);
            setNote('');
            setError('');
            return;
          }
          setConfirmKey('');
          setBusyKey(key);
          setNote('');
          setError('');
          try {
            const result = await resolveConflict?.(item, resolution);
            if (result?.ok === true) {
              setNote(result.message || `Конфликт разрешён: ${conflictResolutionLabel(resolution)}.`);
            } else {
              setError(result?.message ?? 'Не удалось разрешить конфликт.');
            }
          } catch (failure) {
            setError(`Не удалось разрешить конфликт: ${explain(failure)}`);
          } finally {
            setBusyKey('');
          }
        };

        return h(
          'section',
          {
            className: 'dshs-conflicts',
            style: { ...S.card, gap: 10, borderColor: 'rgba(236,96,100,0.35)' },
            'aria-label': 'Конфликты синхронизации',
          },
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
            h('h2', { style: { ...S.cardTitle, margin: 0 } }, 'Конфликты'),
            h(
              'span',
              { className: 'dshs-conflicts-chip', style: { ...S.badge, background: 'rgba(236,96,100,0.16)', color: 'var(--dsw-alias-state-error-primary, #d1242f)' } },
              String(open),
            ),
            h('span', { style: S.hint }, 'Приём не стал склеивать версии — выберите, что делать с каждой. Ничего не изменено без вашего решения.'),
          ),
          ...items.map((item) => {
            const key = `${item?.projectId ?? ''}\u0000${item?.id ?? ''}`;
            const busy = busyKey === key;
            const project = typeof item?.projectId === 'string' && item.projectId !== '' ? item.projectId : 'проект не указан';
            const date = item?.at ? new Date(item.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
            const title = typeof item?.title === 'string' ? item.title.trim() : '';
            const heading = title !== '' ? `Сессия «${title}»` : 'Сессия без названия';
            const rawMessage = typeof item?.message === 'string' ? item.message : '';
            const message = item?.kind === 'rule-owner'
              ? 'Локальная версия и версия в зеркале разошлись. Выберите, что оставить; технический id скрыт в подсказке.'
              : (title !== '' && rawMessage !== '' ? rawMessage.split(item.id).join(`«${title}»`) : rawMessage);
            // Детали расхождения (есть в конфликтах нового приёма): сколько
            // общих событий, что добавила каждая ветка и чем она закончилась.
            // Для старых записей без этих полей блок просто не рисуется.
            const baseEvents = Number(item?.baseEvents ?? NaN);
            const localEvents = Number(item?.localEvents ?? NaN);
            const remoteEvents = Number(item?.remoteEvents ?? NaN);
            const hasCounts = Number.isFinite(baseEvents) && Number.isFinite(localEvents) && Number.isFinite(remoteEvents);
            const localAdded = Number.isFinite(Number(item?.localAdded))
              ? Number(item.localAdded)
              : Math.max(0, localEvents - baseEvents);
            const remoteAdded = Number.isFinite(Number(item?.remoteAdded))
              ? Number(item.remoteAdded)
              : Math.max(0, remoteEvents - baseEvents);
            const detailLines = [];
            if (hasCounts) {
              detailLines.push(
                `Общих событий: ${baseEvents}. Локально добавлено: ${localAdded} (всего ${localEvents}). В зеркале добавлено: ${remoteAdded} (всего ${remoteEvents}).`,
              );
            }
            const localLine = conflictBranchLine('Локально последнее', item?.lastLocal);
            if (localLine !== '') detailLines.push(localLine);
            const remoteLine = conflictBranchLine('В зеркале последнее', item?.lastRemote);
            if (remoteLine !== '') detailLines.push(remoteLine);
            const originDevice = typeof item?.originDevice === 'string' ? item.originDevice.trim() : '';
            if (originDevice !== '') {
              const originMoment = conflictEventMoment(item?.originAt);
              detailLines.push(`Зеркало отправлено с устройства ${originDevice}${originMoment === '' ? '' : ` · ${originMoment}`}.`);
            }
            return h(
              'div',
              {
                key,
                className: 'dshs-conflict-row',
                title: `id: ${item.id}`,
                style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px', borderRadius: 10, border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,0.28))', minWidth: 0 },
              },
              h(
                'div',
                { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', minWidth: 0 } },
                h('span', { style: { ...S.label, margin: 0 } }, heading),
                h('span', { style: S.meta }, `${project} · ${conflictKindLabel(item.kind)}${date === '' ? '' : ` · ${date}`}`),
                item.pullOnly === true
                  ? h('span', { className: 'dshs-conflict-pullonly', style: { ...S.badge, background: 'rgba(128,128,128,0.16)' }, title: 'Проект только на приём: локальные данные не отправляются, строка не подсвечивается' }, 'только приём')
                  : null,
              ),
              h(
                'span',
                { style: { ...S.hint, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } },
                message !== ''
                  ? message
                  : `локальный хвост ${Number(item.localTail ?? 0)} Б, в зеркале ${Number(item.remoteTail ?? 0)} Б`,
              ),
              detailLines.length > 0
                ? h(
                    'div',
                    { className: 'dshs-conflict-details', style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                    ...detailLines.map((line, index) => h('span', { key: index, style: { ...S.meta, overflowWrap: 'anywhere' } }, line)),
                  )
                : null,
              h(
                'div',
                { style: { ...S.buttons, flexWrap: 'wrap' } },
                h(
                  'button',
                  { type: 'button', style: S.button, disabled: busy, title: 'Оставить локальную версию, зеркало не перезаписывать', onClick: () => void act(item, 'local') },
                  busy ? 'Выполняется…' : 'Оставить моё',
                ),
                h(
                  'button',
                  { type: 'button', style: S.button, disabled: busy, title: 'Принять версию из зеркала поверх локальной (с бэкапом)', onClick: () => void act(item, 'remote') },
                  'Взять из зеркала',
                ),
                h(
                  'button',
                  { type: 'button', style: S.button, disabled: busy, title: 'Создать копию удалённой версии отдельной сессией', onClick: () => void act(item, 'fork') },
                  'Создать копию',
                ),
              ),
              h(
                'span',
                { className: 'dshs-conflict-actions-hint', style: { ...S.meta, fontSize: '11.5px', lineHeight: 1.35 } },
                '«Оставить моё» — локальная версия останется, зеркало не изменится. «Взять из зеркала» — сначала бэкап, затем замена локальной. «Создать копию» — версия из зеркала станет отдельной сессией.',
              ),
              confirmKey === key
                ? h('span', { style: { ...S.note, color: 'var(--dsw-alias-state-warn-primary, #e8590c)' } }, 'Взять версию из зеркала поверх локальной? Локальная копия сначала уйдёт в бэкап. Нажмите «Взять из зеркала» ещё раз для подтверждения.')
                : null,
            );
          }),
          note !== '' ? h('span', { style: S.ok }, note) : null,
          error !== '' ? h('span', { style: S.error }, error) : null,
        );
      }
      /**
       * Секция на странице плагина в панели «Плагины».
       *
       * Страница отдаёт `subject` — что именно открыто: пакет, строка списка
       * или официальный плагин. Настройки показываем только для своего пакета,
       * иначе они появятся на странице каждого плагина.
       */
      function DetailSection(props) {
        // Слот общий: настройки показываем только у своего пакета.
        const state = useSnapshot();
        const subject = props?.subject
        const packageName =
          subject?.kind === 'bundle' && typeof subject?.pkg?.name === 'string'
            ? subject.pkg.name
            : typeof subject?.id === 'string'
              ? subject.id
              : ''
        if (packageName !== 'dsh-sessions' && packageName !== 'dsh-sync') return null
        // Секция живёт в общей колонке страницы плагина: держим ту же ширину,
        // что и страница синхронизации, и центрируем её по окну.
        return h(
          'div',
          { className: 'dshs-detail', style: { ...S.container, gap: 12 } },
          h(SyncCard, { view: null }),
        )
      }

      /**
       * Экран пункта «Синхронизация» в левой панели: это действие, а не
       * настройки. При открытии запускает синхронизацию (если давно не было
       * запуска) и показывает результат крупной лампочкой.
       */
      /**
       * Экран пункта «Синхронизация» в левой панели.
       *
       * При открытии только перечитывает состояние (read-only): никаких
       * неожиданных сетевых запусков синхронизации. Статус, ручные действия,
       * конфликты и внимание живут во вкладках карточки («Обзор» по умолчанию).
       */
      function SyncPanel() {
        const pageState = useSnapshot();

        React.useEffect(() => {
          // Только чтение: обновляем снимок состояния, ничего не запускаем.
          if (typeof refresh === 'function') void refresh();
        }, []);

        /**
         * Клик по чипу конфликтов/алерту в шапке: переключаемся на «Обзор»
         * и просим карточку сфокусировать нужный блок.
         */
        const focusOverview = (target) => {
          if (typeof publish === 'function') publish({ syncTab: 'overview', syncFocus: target });
        };

        // Страница целиком: центрированный контейнер до 960 px, симметричные
        // поля по краям (на узком экране 16 px — в классе .dshs-sync-page).
        return h(
          'div',
          { className: 'dshs-card dshs-sync-page', style: S.page },
          h(
            'div',
            { className: 'dshs-sync-container', style: S.container },
            h(SyncPageHeader, {
              data: pageState?.data ?? null,
              loading: pageState?.loading !== false,
              onConflictClick: () => focusOverview('conflicts'),
              onAlertClick: () => focusOverview('alert'),
            }),
            h(SyncCard, { view: null }),
            // Браузерная настройка dsh-polish.enabled не видна host-части:
            // панель отдаёт её наверх и забирает очередь после приёма профиля.
            // Состав левой панели (panelVisibility) не синхронизируется.
            h(BrowserSettingsBridge, null),
          ),
        );
      }

      /**
       * Окно после обновления: role=dialog, aria-modal, Escape закрывает,
       * фокус входит в окно, зациклен по Tab и возвращается после закрытия.
       */
      function UpdateDialog({ from, version }) {
        const [closed, setClosed] = React.useState(false);
        const dialogRef = React.useRef(null);
        const storageKey = `dsh-sessions-updated-${version}`;

        React.useEffect(() => {
          try {
            if (localStorage.getItem(storageKey) === '1') setClosed(true);
          } catch {
            // без хранилища окно просто покажется ещё раз
          }
        }, [storageKey]);

        const open = !closed && Boolean(version);

        const done = () => {
          setClosed(true);
          try {
            localStorage.setItem(storageKey, '1');
          } catch {
            // не критично
          }
          // Говорим host-части, что окно закрыто: отметка об обновлении снимется.
          void post('/api/dsh-sync/ack-update', { version }).catch(() => {});
        };

        React.useEffect(() => {
          if (!open) return undefined;
          const previous = typeof document !== 'undefined' ? document.activeElement : null;
          const focusTimer = setTimeout(() => {
            try { dialogRef.current?.focus?.({ preventScroll: true }); } catch { /* не критично */ }
          }, 0);
          const onKeyDown = (event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              done();
              return;
            }
            if (event.key !== 'Tab') return;
            const node = dialogRef.current;
            if (!node || typeof node.querySelectorAll !== 'function') return;
            const items = [...node.querySelectorAll('button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]')];
            if (items.length === 0) {
              event.preventDefault();
              node.focus?.();
              return;
            }
            const first = items[0];
            const last = items[items.length - 1];
            const active = document.activeElement;
            if (event.shiftKey && (active === first || active === node)) {
              event.preventDefault();
              last.focus?.();
            } else if (!event.shiftKey && active === last) {
              event.preventDefault();
              first.focus?.();
            }
          };
          document.addEventListener('keydown', onKeyDown, true);
          return () => {
            clearTimeout(focusTimer);
            document.removeEventListener('keydown', onKeyDown, true);
            try {
              if (previous && previous.isConnected !== false && typeof previous.focus === 'function') previous.focus({ preventScroll: true });
            } catch { /* не критично */ }
          };
        }, [open]);

        if (!open) return null;

        const row = (label) =>
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
            h(
              'span',
              {
                'aria-hidden': 'true',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 18,
                  height: 18,
                  borderRadius: 9,
                  background: 'rgba(47,158,68,0.18)',
                  color: '#2f9e44',
                  fontSize: 11,
                  flex: '0 0 auto',
                },
              },
              '✓',
            ),
            h('span', null, label),
          );

        const overlay = h(
          'div',
          {
            role: 'presentation',
            style: {
              position: 'fixed',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 12,
              boxSizing: 'border-box',
              background: 'rgba(0,0,0,0.45)',
              zIndex: 80,
            },
            onClick: done,
          },
          h(
            'div',
            {
              ref: dialogRef,
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'dshs-update-dialog-title',
              'aria-describedby': 'dshs-update-dialog-desc',
              tabIndex: -1,
              onClick: (event) => event.stopPropagation(),
              style: {
                width: '100%',
                maxWidth: 420,
                maxHeight: 'calc(100vh - 24px)',
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
                padding: '20px 22px',
                borderRadius: 14,
                border: '1px solid rgba(128,128,128,0.28)',
                background: 'var(--dsw-alias-bg-base, #22242a)',
                color: 'var(--dsw-alias-label-primary, inherit)',
                boxShadow: '0 18px 50px rgba(0,0,0,0.45)',
                boxSizing: 'border-box',
                outline: 'none',
              },
            },
            h('div', { id: 'dshs-update-dialog-title', style: { fontSize: 15, fontWeight: 600 } }, 'Обновление dsh-sessions'),
            h('div', { id: 'dshs-update-dialog-desc', style: { fontSize: 13, opacity: 0.8 } }, `Версия ${from} → ${version}`),
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'rgba(128,128,128,0.08)',
                },
              },
              row('Плагин установлен и запущен.'),
              row('Настройки, зеркало и резервное хранилище сохранены.'),
              row('Синхронизация продолжит работу автоматически.'),
            ),
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end' } },
              h(
                'button',
                {
                  type: 'button',
                  'data-modal-autofocus': 'true',
                  onClick: done,
                  style: { ...S.primary },
                },
                'Готово',
              ),
            ),
          ),
        );

        // Окно рисуем в body: внутри строки боковой панели position:fixed
        // обрезается контейнером, и окно становится невидимым.
        try {
          return createPortal(overlay, document.body);
        } catch {
          return overlay;
        }
      }

      function SyncToasts() {
        const [items, setItems] = React.useState([]);
        const snapshot = useSnapshot();

        React.useEffect(() => {
          let cursor = 0;
          let stopped = false;
          let timer;

          const schedule = () => {
            if (stopped) return;
            timer = setTimeout(() => void poll(), TOAST_POLL_MS);
          };

          const poll = async () => {
            try {
              const result = await post(NOTIFICATIONS_PATH, { since: cursor });
              if (result?.ok === true) {
                cursor = Number(result.cursor) || cursor;
                if (Array.isArray(result.items) && result.items.length > 0) {
                  setItems((current) => [...current, ...result.items].slice(-3));
                }
              }
            } catch {
              // без уведомлений остальное работает
            }
            schedule();
          };

          void poll();
          return () => {
            stopped = true;
            clearTimeout(timer);
          };
        }, []);

        React.useEffect(() => {
          if (items.length === 0) return undefined;
          const timer = setTimeout(() => {
            setItems((current) => current.slice(1));
          }, TOAST_LIFETIME_MS);
          return () => clearTimeout(timer);
        }, [items]);

        const color = (kind) =>
          kind === 'error' ? '#d1242f' : kind === 'update' ? '#1f6feb' : '#2f9e44';

        const toasts = h(
          'div',
          {
            className: 'dshs-sync-toasts',
            role: 'status',
            'aria-live': 'polite',
            'aria-atomic': 'false',
            style: {
              position: 'fixed',
              right: 16,
              bottom: 16,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              zIndex: 60,
              maxWidth: 340,
            },
          },
          ...items.map((item) =>
            h(
              'div',
              {
                key: item.id,
                role: 'status',
                'aria-live': 'polite',
                style: {
                  background: 'var(--dsh-surface-strong, #1f2430)',
                  color: '#fff',
                  borderLeft: `3px solid ${color(item.kind)}`,
                  borderRadius: 6,
                  padding: '8px 10px',
                  fontSize: 12,
                  lineHeight: 1.35,
                  boxShadow: '0 6px 20px rgba(0,0,0,0.35)',
                },
              },
              item.text,
            ),
          ),
        );

        const from = snapshot.data?.updatedFrom;
        const current = snapshot.data?.version;
        // Тосты и окно живут в body, а не внутри строки панели: иначе их
        // обрезает контейнер бокового меню.
        const layer = h(
          React.Fragment,
          null,
          toasts,
          from && current ? h(UpdateDialog, { from, version: current }) : null,
        );
        try {
          return createPortal(layer, document.body);
        } catch {
          return layer;
        }
      }

      /**
       * Плашка состояния в основном окне: короткая подпись и всплывающая
       * карточка с двумя хранилищами. Висит отдельным слоем, поэтому ничего
       * не перекрывает в обычном состоянии.
       */
      /**
       * Плашка состояния в основном окне: кнопка с role=button, aria-expanded,
       * открывается кликом/Enter/Space, закрывается Escape и кликом снаружи.
       * Всплывающая карточка интерактивна (pointer-events:auto) и не шире окна.
       */
      function SyncHeaderBadge() {
        const state = useSnapshot();
        const data = state.data;
        const loaded = data !== null && data !== undefined;
        const configured = loaded && data.ready === true;
        const ref = React.useRef(null);
        const [anchor, setAnchor] = React.useState(null);
        const isOpen = anchor !== null;

        const lastFailed = loaded && data.lastRun?.ok === false;
        const pending = configured && data.pending === true;
        const percent = configured ? data.backup?.percent : undefined;
        const color = !loaded
          ? 'rgba(128,128,128,0.7)'
          : lastFailed
            ? 'var(--dsw-alias-state-error-primary, #d1242f)'
            : !configured
              ? 'rgba(128,128,128,0.7)'
              : pending
                ? '#e8590c'
                : '#2f9e44';
        const caption = !loaded
          ? 'синхронизация'
          : lastFailed
            ? 'ошибка синхронизации'
            : !configured
              ? 'не настроено'
              : typeof percent === 'number'
                ? `резерв ${percent}%`
                : pending
                  ? 'есть изменения'
                  : 'синхронизировано';

        const close = () => setAnchor(null);
        const toggle = () => {
          if (isOpen) {
            close();
            return;
          }
          const rect = ref.current?.getBoundingClientRect?.();
          if (rect !== undefined && rect !== null) {
            setAnchor({ left: rect.left, top: rect.top, width: rect.width });
          } else {
            setAnchor({ left: 8, top: 40, width: 0 });
          }
        };

        React.useEffect(() => {
          if (!isOpen || typeof document === 'undefined') return undefined;
          const onPointerDown = (event) => {
            const target = event?.target;
            if (ref.current && typeof ref.current.contains === 'function' && ref.current.contains(target)) return;
            if (target && typeof target.closest === 'function' && target.closest('[data-dshs-popover]')) return;
            close();
          };
          const onKeyDown = (event) => {
            if (event?.key !== 'Escape') return;
            event.preventDefault?.();
            close();
            try { ref.current?.focus?.({ preventScroll: true }); } catch { /* не критично */ }
          };
          document.addEventListener('mousedown', onPointerDown, true);
          document.addEventListener('keydown', onKeyDown, true);
          return () => {
            document.removeEventListener('mousedown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
          };
        }, [isOpen]);

        return h(
          'button',
          {
            ref,
            type: 'button',
            role: 'button',
            className: 'dshs-sync-badge',
            'aria-haspopup': 'dialog',
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-label': `Синхронизация: ${caption}`,
            'data-state': !loaded ? 'idle' : lastFailed ? 'error' : !configured ? 'off' : pending ? 'pending' : 'ok',
            title: !loaded
              ? 'Состояние синхронизации загружается'
              : !configured && !lastFailed
                ? 'Синхронизация не настроена'
                : lastFailed
                  ? 'Ошибка синхронизации'
                  : undefined,
            onClick: toggle,
            onKeyDown: (event) => {
              if (event?.key === 'Escape') {
                close();
                return;
              }
              if (event?.key === 'Enter' || event?.key === ' ' || event?.key === 'Spacebar') {
                event.preventDefault?.();
                toggle();
              }
            },
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 24,
              padding: '0 9px',
              borderRadius: 8,
              border: '1px solid rgba(128,128,128,0.28)',
              background: 'rgba(128,128,128,0.08)',
              font: 'inherit',
              fontSize: 11.5,
              color: 'inherit',
              whiteSpace: 'nowrap',
              userSelect: 'none',
              cursor: 'pointer',
              minWidth: 0,
              maxWidth: '100%',
            },
          },
          h('span', {
            'aria-hidden': 'true',
            style: { width: 7, height: 7, borderRadius: 4, background: color, flex: '0 0 auto' },
          }),
          h('span', { style: { opacity: 0.85, overflow: 'hidden', textOverflow: 'ellipsis' } }, caption),
          anchor !== null ? h(SyncPopover, { anchor, data }) : null,
        );
      }

      /** Всплывающая карточка с двумя хранилищами; рисуется поверх приложения. */
      function SyncPopover({ anchor, data }) {
        if (data === null || data === undefined) return null;

        const megabytes = (bytes) => `${(Number(bytes ?? 0) / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
        const status = data.status;
        const backup = data.backup;
        const backend = data.config?.backend ?? 'git';
        const secondaryBackend = data.secondaryBackend;
        const hasSecondary = typeof secondaryBackend === 'string' && secondaryBackend !== 'none';

        const primaryPercent = status && status.local > 0 ? (status.mirror / status.local) * 100 : 100;
        const viewportWidth = typeof window !== 'undefined' && Number.isFinite(Number(window.innerWidth)) ? Number(window.innerWidth) : 320;
        const viewportHeight = typeof window !== 'undefined' && Number.isFinite(Number(window.innerHeight)) ? Number(window.innerHeight) : 640;
        const popoverWidth = Math.min(280, Math.max(160, viewportWidth - 16));

        const rows = [
          h(ProgressRow, {
            key: 'primary',
            label: labels.labelOf('backends', backend, 'Основное'),
            percent: primaryPercent,
            done: primaryPercent >= 100,
            note: status ? `${status.mirror} из ${status.local} сессий` : '',
          }),
        ];
        if (hasSecondary) {
          rows.push(
            h(ProgressRow, {
              key: 'secondary',
              label: labels.labelOf('backends', secondaryBackend, 'Резерв'),
              percent: backup?.percent ?? 0,
              done: (backup?.percent ?? 0) >= 100,
              note: backup
                ? `${megabytes(backup.doneBytes)} из ${megabytes(backup.totalBytes)} · ${backup.doneFiles} из ${backup.totalFiles} файлов`
                : 'готовится к выгрузке',
            }),
          );
        }

        const card = h(
          'div',
          {
            'data-dshs-popover': 'true',
            role: 'dialog',
            'aria-label': 'Состояние синхронизации',
            className: 'dshs-sync-popover',
            style: {
              position: 'fixed',
              left: Math.max(8, Math.min(Number(anchor?.left ?? 8), viewportWidth - popoverWidth - 8)),
              bottom: Math.max(8, viewportHeight - Number(anchor?.top ?? 40) + 8),
              width: 'min(280px, calc(100vw - 16px))',
              maxWidth: 'calc(100vw - 16px)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              padding: '12px 14px',
              boxSizing: 'border-box',
              borderRadius: 12,
              border: '1px solid rgba(128,128,128,0.3)',
              background: 'var(--dsw-alias-bg-base, #22242a)',
              color: 'var(--dsw-alias-label-primary, inherit)',
              boxShadow: '0 12px 32px rgba(0,0,0,0.35)',
              zIndex: 2147483000,
              pointerEvents: 'auto',
            },
          },
          h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, 'Синхронизация'),
          ...rows,
        );

        try {
          return createPortal(card, document.body);
        } catch {
          return card;
        }
      }

      function SyncSidebarIcon(props) {
        const size = Number(props && props.size) || 16;
        const state = useSnapshot();
        const data = state.data;
        const loaded = data !== null && data !== undefined;
        const configured = loaded && data.ready === true;
        const lastFailed = loaded && data.lastRun?.ok === false;
        const pending = configured && data.pending === true;
        const percent = configured ? data.backup?.percent : undefined;
        const dotColor = !loaded || (!configured && !lastFailed)
          ? 'rgba(128,128,128,0.7)'
          : lastFailed
            ? 'var(--dsw-alias-state-error-primary, #d1242f)'
            : pending
              ? '#e8590c'
              : '#2f9e44';
        const hint = !loaded
          ? 'Синхронизация сессий'
          : lastFailed
            ? 'Ошибка синхронизации'
            : !configured
              ? 'Синхронизация не настроена'
              : typeof percent === 'number'
                ? `${pending ? 'Есть изменения' : 'Синхронизировано'} · резерв ${percent}%`
                : pending
                  ? 'Есть изменения'
                  : 'Синхронизировано';

        return h(
          'span',
          { title: hint, style: { display: 'inline-flex', alignItems: 'center', position: 'relative' } },
          h(
            'svg',
            { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, focusable: false },
            h('path', {
              d: 'M12.6 8A4.6 4.6 0 1 1 11.2 4.7',
              stroke: 'currentColor',
              strokeWidth: 1.2,
              strokeLinecap: 'round',
            }),
            h('path', {
              d: 'M12.7 2.5v2.7h-2.7',
              stroke: 'currentColor',
              strokeWidth: 1.2,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
          h('span', {
            style: {
              position: 'absolute',
              top: -1,
              right: -2,
              width: 6,
              height: 6,
              borderRadius: 3,
              background: dotColor,
              boxShadow: '0 0 0 2px var(--dsw-alias-bg-base, #1c1d22)',
            },
          }),
          h(SyncToasts, null),
          // Модалка правил живёт здесь: меню сессии закрывается после клика, а
          // иконка в левой панели смонтирована всегда.
          h(SessionRulesDialogHost, null),
        );
      }

  return {
    DetailSection,
    SyncPanel,
    UpdateDialog,
    SyncToasts,
    SyncHeaderBadge,
    SyncPopover,
    SyncSidebarIcon,
    SyncFooterActions,
    ConflictsSection,
  };
}
