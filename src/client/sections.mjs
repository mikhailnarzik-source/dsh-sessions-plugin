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
import { STATE_PATH, RUN_PATH } from './constants.mjs';
import { makeFooterSync } from './footer-sync.mjs';

// Всплывающие карточки: боковая панель отрисована всегда, поэтому
// уведомления видны с любой страницы и не требуют отдельного слота.
const NOTIFICATIONS_PATH = '/api/dsh-sync/notifications';
const TOAST_LIFETIME_MS = 12_000;
const TOAST_POLL_MS = 20_000;

/**
 * Фабрика страницы и слоёв: экран пункта панели, секция на странице плагина,
 * всплывающие карточки и окно обновления.
 */
export function makeSections({ h, React, S, createPortal, t, useSnapshot, run, runPlan, SyncCard, SyncPageHeader, ProgressRow, BrowserSettingsBridge, SessionRulesDialogHost, labels }) {
      // Кнопки ручного обмена в подвале левой панели: тот же store и те же
      // действия, что у карточки «Ручная синхронизация», поэтому busy и итог
      // совпадают в обоих местах.
      const { SyncFooterActions } = makeFooterSync({ h, useSnapshot, run, runPlan });
      /**
       * Секция на странице плагина в панели «Плагины».
       *
       * Страница отдаёт `subject` — что именно открыто: пакет, строка списка
       * или официальный плагин. Настройки показываем только для своего пакета,
       * иначе они появятся на странице каждого плагина.
       */
      function DetailSection(props) {
        // Слот общий: настройки показываем только у своего пакета.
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
      function SyncPanel() {
        const [phase, setPhase] = React.useState('idle');
        const [text, setText] = React.useState('');
        const [detail, setDetail] = React.useState('');

        const run = async () => {
          setPhase('busy');
          setText('Синхронизация сессий…');
          try {
            const result = await post(RUN_PATH, { action: 'sync' });
            if (result?.ok === true) {
              setPhase('ok');
              setText('Сессии синхронизированы');
              setDetail(result.message ?? '');
            } else {
              setPhase('error');
              setText('Не удалось синхронизировать');
              setDetail(result?.message ?? '');
            }
          } catch (error) {
            setPhase('error');
            setText('Не удалось синхронизировать');
            setDetail(explain(error));
          }
        };

        React.useEffect(() => {
          (async () => {
            try {
              const state = await post(STATE_PATH, {});
              const lastAt = state?.lastRun?.at ? Date.parse(state.lastRun.at) : 0;
              const fresh = Number.isFinite(lastAt) && Date.now() - lastAt < 60_000;
              if (!fresh) {
                await run();
                return;
              }
              setPhase(state.lastRun.ok === true ? 'ok' : 'error');
              setText(state.lastRun.ok === true ? 'Сессии синхронизированы' : 'Последняя синхронизация не удалась');
              setDetail(state.lastRun.message ?? '');
            } catch {
              await run();
            }
          })();
        }, []);

        const color = phase === 'ok'
          ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
          : phase === 'error'
            ? 'var(--dsw-alias-state-error-primary, #d1242f)'
            : 'rgba(128,128,128,0.45)';
        const pageState = useSnapshot();
        // P2: метрики за 24 ч и предупреждение об алерте (серия ошибок /
        // низкий success rate). Только отображение: пишет алерт host-часть.
        const metrics = pageState?.data?.metrics;
        const metricsAlert = metrics?.alert ?? metrics?.pendingAlert ?? null;

        // Страница целиком: центрированный контейнер до 960 px, симметричные
        // поля по краям (на узком экране 16 px — в классе .dshs-sync-page).
        return h(
          'div',
          { className: 'dshs-card dshs-sync-page', style: S.page },
          h(
            'div',
            { className: 'dshs-sync-container', style: S.container },
            h(SyncPageHeader, { data: pageState?.data ?? null, loading: pageState?.loading !== false }),
            // Результат автозапуска при открытии страницы: светофор и «Синхронизировать снова».
            h(
              'div',
              { className: 'dshs-sync-status', style: S.statusPanel },
              h(
                'div',
                { style: S.statusRow },
                h('span', { style: { width: 12, height: 12, borderRadius: 6, background: color, flex: '0 0 auto' } }),
                h('span', null, text || t('statusIdle')),
              ),
              detail ? h('span', { style: S.hint }, detail) : null,
              metricsAlert
                ? h(
                  'span',
                  {
                    className: 'dshs-sync-alert',
                    style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary, #e8590c)' },
                    title: `${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ''}`,
                  },
                  `${t('metricsAlert')}: ${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ''}`,
                )
                : null,
              metrics?.line
                ? h('span', { className: 'dshs-sync-metrics', style: S.hint }, metrics.line)
                : null,
              h(
                'div',
                { style: S.cardActions },
                h(
                  'button',
                  {
                    type: 'button',
                    style: S.button,
                    onClick: () => void run(),
                    disabled: phase === 'busy',
                  },
                  phase === 'busy' ? t('actionSyncing') : t('actionSyncAgain'),
                ),
              ),
              h(
                'span',
                { style: S.hint },
                'Автосинхронизация работает в фоне: приём при старте и раз в 15 минут, отправка при изменениях.',
              ),
            ),
            h(SyncCard, { view: null }),
            // Браузерные настройки (dsh-polish, dsh-cards) не видны host-части:
            // панель отдаёт их наверх и забирает очередь после приёма профиля.
            h(BrowserSettingsBridge, null),
          ),
        );
      }

      /** Окно после обновления: показывает, что версия сменилась и всё работает. */
      function UpdateDialog({ from, version }) {
        const [closed, setClosed] = React.useState(false);
        const storageKey = `dsh-sessions-updated-${version}`;

        React.useEffect(() => {
          try {
            if (localStorage.getItem(storageKey) === '1') setClosed(true);
          } catch {
            // без хранилища окно просто покажется ещё раз
          }
        }, [storageKey]);

        if (closed || !version) return null;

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

        const row = (label) =>
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 } },
            h(
              'span',
              {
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
            style: {
              position: 'fixed',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(0,0,0,0.45)',
              zIndex: 80,
            },
            onClick: done,
          },
          h(
            'div',
            {
              onClick: (event) => event.stopPropagation(),
              style: {
                width: '100%',
                maxWidth: 420,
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
              },
            },
            h('div', { style: { fontSize: 15, fontWeight: 600 } }, 'Обновление dsh-sessions'),
            h('div', { style: { fontSize: 13, opacity: 0.8 } }, `Версия ${from} → ${version}`),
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
      function SyncHeaderBadge() {
        const state = useSnapshot();
        const data = state.data;
        const ready = data !== null && data !== undefined;

        const ref = React.useRef(null);
        const [anchor, setAnchor] = React.useState(null);

        const pending = ready && data.pending === true;
        const percent = ready ? data.backup?.percent : undefined;
        const color = !ready ? 'rgba(128,128,128,0.7)' : pending ? '#e8590c' : '#2f9e44';
        const caption = !ready
          ? 'синхронизация'
          : typeof percent === 'number'
            ? `резерв ${percent}%`
            : pending
              ? 'есть изменения'
              : 'синхронизировано';

        const open = () => {
          const rect = ref.current?.getBoundingClientRect?.();
          if (rect !== undefined && rect !== null) {
            setAnchor({ left: rect.left, top: rect.top, width: rect.width });
          }
        };
        const close = () => setAnchor(null);

        return h(
          'span',
          {
            ref,
            onMouseEnter: open,
            onMouseLeave: close,
            onFocus: open,
            onBlur: close,
            tabIndex: 0,
            title: ready ? undefined : 'Состояние синхронизации загружается',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 22,
              padding: '0 8px',
              borderRadius: 11,
              border: '1px solid rgba(128,128,128,0.28)',
              background: 'rgba(128,128,128,0.08)',
              fontSize: 11.5,
              color: 'inherit',
              whiteSpace: 'nowrap',
              userSelect: 'none',
              cursor: 'default',
              outline: 'none',
            },
          },
          h('span', {
            style: { width: 7, height: 7, borderRadius: 4, background: color, flex: '0 0 auto' },
          }),
          h('span', { style: { opacity: 0.85 } }, caption),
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
            style: {
              position: 'fixed',
              left: Math.max(8, Math.min(anchor.left, window.innerWidth - 300)),
              bottom: window.innerHeight - anchor.top + 8,
              width: 280,
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              padding: '12px 14px',
              borderRadius: 12,
              border: '1px solid rgba(128,128,128,0.3)',
              background: 'var(--dsw-alias-bg-base, #22242a)',
              color: 'var(--dsw-alias-label-primary, inherit)',
              boxShadow: '0 12px 32px rgba(0,0,0,0.35)',
              zIndex: 2147483000,
              pointerEvents: 'none',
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
        const ready = data !== null && data !== undefined;
        const pending = ready && data.pending === true;
        const percent = ready ? data.backup?.percent : undefined;
        const dotColor = !ready ? 'rgba(128,128,128,0.7)' : pending ? '#e8590c' : '#2f9e44';
        const hint = !ready
          ? 'Синхронизация сессий'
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
  };
}
