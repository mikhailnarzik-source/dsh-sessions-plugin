/**
 * Каркас страницы синхронизации: общие секции, карточки, аккордеоны и
 * перехватчик ошибок рендера.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 5). Компоненты создаёт
 * фабрика makeShell: React/h, стили S, переводчик t и refresh приходят из
 * loader-фабрики index.mjs — статический import 'react' сломал бы loader.
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
import { shortSessionId } from './format.mjs';

/**
 * Фабрика каркаса: секции-карточки, аккордеоны, полосы прогресса и шапка
 * страницы. Зависимости — из замыкания apply(ctx), поведение прежнее.
 * Подписи хранилищ — из host-словаря labels.backends (своих реестров нет).
 */
export function makeShell({ h, React, S, t, refresh, CollapsedItem, labels }) {
      /** Полоса готовности одного хранилища: подпись, процент, объём, шкала. */
      function ProgressRow({ label, percent, caption, note, done }) {
        const value = Math.min(100, Math.max(0, Math.round(Number(percent) || 0)));
        const color = done ? '#2f9e44' : '#e8590c';
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 12.5 } },
            h('span', { style: { fontWeight: 600 } }, label),
            h('span', { style: { marginLeft: 'auto', fontWeight: 600 } }, done ? 'готово' : `${value}%`),
          ),
          h(
            'div',
            {
              role: 'progressbar',
              'aria-label': label,
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuenow': String(done ? 100 : value),
              'aria-valuetext': done ? 'готово' : `${value}%`,
              style: {
                height: 6,
                borderRadius: 3,
                background: 'rgba(128,128,128,0.22)',
                overflow: 'hidden',
              },
            },
            h('div', {
              style: {
                width: `${done ? 100 : Math.max(1, value)}%`,
                height: '100%',
                borderRadius: 3,
                background: color,
                transition: 'width .3s ease',
              },
            }),
          ),
          h('span', { style: { fontSize: 11.5, opacity: 0.7 } }, note ?? caption),

        );
      }

      /** Два хранилища рядом: основное и резервное, с процентами и объёмами. */
      function SyncProgress({ data }) {
        const megabytes = (bytes) => `${(Number(bytes ?? 0) / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
        const status = data?.status;
        const backup = data?.backup;
        const backend = data?.config?.backend ?? 'git';
        const secondaryBackend = data?.secondaryBackend;
        const hasSecondary = typeof secondaryBackend === 'string' && secondaryBackend !== 'none';

        const primaryPercent = status && status.local > 0 ? (status.mirror / status.local) * 100 : 100;
        const primaryNote = status
          ? `${status.mirror} из ${status.local} сессий${status.onlyLocal > 0 ? `, ждут отправки: ${status.onlyLocal}` : ''}`
          : '';

        const rows = [
          h(ProgressRow, {
            key: 'primary',
            label: labels.labelOf('backends', backend),
            percent: primaryPercent,
            done: primaryPercent >= 100,
            note: primaryNote,
          }),
        ];

        if (hasSecondary) {
          rows.push(
            h(ProgressRow, {
              key: 'secondary',
              label: labels.labelOf('backends', secondaryBackend),
              percent: backup?.percent ?? 0,
              done: (backup?.percent ?? 0) >= 100,
              note: backup
                ? `${megabytes(backup.doneBytes)} из ${megabytes(backup.totalBytes)} · ${backup.doneFiles} из ${backup.totalFiles} файлов`
                : 'готовится к выгрузке',
            }),
          );
        }

        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 14, marginTop: 4 } },
          ...rows,
          // Резерв включён, но ещё не сверен: отправка в него заблокирована.
          hasSecondary && data?.secondary?.enabled === true && data?.secondary?.initialized === false
            ? h(
                'span',
                { style: { fontSize: 11.5, color: 'var(--dsw-alias-state-warn-primary, #e8590c)' } },
                'Резерв не сверен с облаком — сначала сверка в карточке «Резервный канал».',
              )
            : null,
          // backupStatus в SyncProgress: причина сбоя резерва, если она есть.
          data?.backupStatus !== undefined && data.backupStatus.ok !== true && data.backupStatus.message !== ''
            ? h('span', { style: { fontSize: 11.5, color: '#d1242f' } }, data.backupStatus.message)
            : null,
        );
      }

      /** Иконка синхронизации: две стрелки по кругу (шапка страницы). */
      function SyncArrows({ size = 24 }) {
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
          h('path', {
            d: 'M12.6 8A4.6 4.6 0 1 1 11.2 4.7',
            stroke: 'currentColor',
            strokeWidth: 1.4,
            strokeLinecap: 'round',
          }),
          h('path', {
            d: 'M12.7 2.5v2.7h-2.7',
            stroke: 'currentColor',
            strokeWidth: 1.4,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        );
      }

      /**
       * Шапка страницы: иконка в круге, название, подзаголовок, статус-чип
       * (настроено / проверка / не настроено, время последней синхронизации)
       * и кнопка «Обновить» — она перечитывает состояние с host-части.
       */
      function SyncPageHeader({ data, loading, onConflictClick, onAlertClick }) {
        const ready = data?.ready === true;
        const last = data?.lastRun;
        // Честный чип: зелёный «настроено» только если ready и последняя
        // синхронизация не с ошибкой; при ошибке — красный «ошибка синхронизации».
        const lastFailed = last?.ok === false;
        const chipText = lastFailed
          ? 'ошибка синхронизации'
          : ready ? t('statusReady') : loading ? t('statusChecking') : t('statusOff');
        // P2: предупреждение об алерте синхронизации (серия ошибок / низкий
        // success rate) — компактный чип в шапке, подробности — в панели.
        const metricsAlert = data?.metrics?.alert ?? data?.metrics?.pendingAlert ?? null;
        // Центр конфликтов: компактный чип в шапке, подробности и кнопки — в
        // блоке «Конфликты» панели. При 0 блок и чип скрыты.
        const conflictsOpen = Number(data?.conflicts?.open ?? 0) || 0;
        const chipColor = lastFailed
          ? 'var(--dsw-alias-state-error-primary, #d1242f)'
          : ready
            ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
            : loading
              ? 'var(--dsw-alias-state-warn-primary, #e8590c)'
              : 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))';
        const lastText = last
          ? `${t('statusLast')}: ${new Date(last.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })} — ${lastFailed ? 'ошибка' : 'успешно'}`
          : t('statusNever');
        return h(
          'header',
          { className: 'dshs-sync-header', style: S.header },
          h(
            'span',
            { style: S.headerIcon, 'aria-hidden': 'true' },
            h('span', { style: S.headerIconInner }, h(SyncArrows, { size: 22 })),
          ),
          h(
            'div',
            { style: S.headerText },
            h('h1', { style: S.pageTitle }, t('title')),
            h('p', { style: S.subtitle }, t('subtitle')),
          ),
          h(
            'div',
            { style: S.headerSide },
            h(
              'span',
              {
                className: 'dshs-sync-chip',
                'data-state': lastFailed ? 'error' : ready ? 'ready' : 'off',
                style: S.chip,
                title: last?.message ? `${lastText}: ${last.message}` : lastText,
              },
              h('span', { style: { ...S.chipDot, background: chipColor } }),
              chipText,
            ),
            h('span', { style: S.meta }, lastText),
            metricsAlert
              ? h(
                'button',
                {
                  type: 'button',
                  className: 'dshs-sync-alert-chip dshs-chip-button',
                  style: { ...S.badge, background: 'rgba(200,140,0,0.18)' },
                  title: `${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ''}`,
                  onClick: () => { if (typeof onAlertClick === 'function') onAlertClick(); },
                },
                t('metricsAlert'),
              )
              : null,
            conflictsOpen > 0
              ? h(
                'button',
                {
                  type: 'button',
                  className: 'dshs-conflicts-chip dshs-chip-button',
                  style: { ...S.badge, background: 'rgba(236,96,100,0.16)', color: 'var(--dsw-alias-state-error-primary, #d1242f)' },
                  title: 'Приём не стал склеивать версии: конфликты ждут решения в блоке «Конфликты»',
                  onClick: () => { if (typeof onConflictClick === 'function') onConflictClick(); },
                },
                `конфликты: ${conflictsOpen}`,
              )
              : null,
            h(
              'button',
              {
                type: 'button',
                style: S.buttonSmall,
                disabled: loading,
                title: t('actionRefresh'),
                onClick: () => void refresh(),
              },
              t('actionRefresh'),
            ),
          ),
        );
      }

      /** Секция-карточка страницы: заголовок с акцентом, пояснение, содержимое. */
      function Card(props) {
        const { title, hint, actions, meta } = props;
        const children = props.children;
        return h(
          'section',
          { className: 'dshs-sync-card', style: S.card },
          h(
            'div',
            { style: S.cardHead },
            h('span', { style: S.accent }),
            h('h2', { style: S.cardTitle }, title),
            // Счётчик в шапке карточки: у «Сессий и режима» — группы и субагенты.
            meta === undefined || meta === null ? null : h('span', { style: { marginLeft: 'auto', minWidth: 0, display: 'flex' } }, meta),
          ),
          hint ? h('p', { style: S.hint }, hint) : null,
          h('div', { style: S.cardBody }, children),
          actions ? h('div', { style: S.cardActions }, actions) : null,
        );
      }

      /**
       * Перехватчик ошибок рендера: вместо пустого экрана показывает причину.
       * Без него сбой любого компонента оставляет страницу пустой.
       */
      class ErrorBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { error: '' };
        }
        static getDerivedStateFromError(error) {
          return { error: String(error?.message ?? error) };
        }
        componentDidCatch(error) {
          console.error('[dsh-sync] сбой рендера:', error);
        }
        render() {
          if (this.state.error !== '') {
            return h(
              'div',
              { style: { padding: 16, fontSize: 12.5, color: '#d1242f', whiteSpace: 'pre-wrap' } },
              'Ошибка рендера: ' + this.state.error,
            );
          }
          return this.props.children;
        }
      }

      /** Бейдж «есть изменения» на карточке: поля ещё не сохранены. */
      function SaveBadge({ dirty }) {
        if (dirty !== true) return null;
        return h(
          'span',
          {
            className: 'dshs-save-badge',
            'data-dirty': 'true',
            style: { ...S.badge, background: 'rgba(232,89,12,0.16)', color: 'var(--dsw-alias-state-warn-primary, #e8590c)' },
          },
          'есть изменения',
        );
      }

      /** Строка «Сохранить» рядом с полями карточки. */
      function SaveRow({ dirty, busy, busyText, onSave, note }) {
        // Primary — только когда есть что сохранять: в обычном состоянии
        // карточка не должна перетягивать внимание второй яркой кнопкой.
        const active = dirty === true;
        return h(
          'div',
          { className: 'dshs-save-row', style: { ...S.cardActions, marginTop: 2 } },
          h(
            'button',
            {
              type: 'button',
              className: active ? 'dshs-btn-primary' : undefined,
              style: active ? S.primary : S.button,
              disabled: dirty !== true || busy,
              onClick: () => {
                if (typeof onSave === 'function') void onSave();
              },
            },
            busy ? (busyText ?? 'Сохранение…') : 'Сохранить',
          ),
          h(SaveBadge, { dirty }),
          note ? h('span', { style: S.meta }, note) : null,
        );
      }

      /** Бейдж статуса резервного канала. */
      function ReserveStatusBadge({ state }) {
        if (state === null || state === undefined) return null;
        const background = state.tone === 'ok'
          ? 'rgba(40,150,80,0.16)'
          : state.tone === 'error'
            ? 'rgba(209,36,47,0.16)'
            : state.tone === 'warn'
              ? 'rgba(232,89,12,0.16)'
              : 'rgba(128,128,128,0.14)';
        return h(
          'span',
          {
            className: 'dshs-reserve-status',
            'data-state': state.key,
            title: state.hint ?? '',
            style: { ...S.badge, background },
          },
          state.label,
        );
      }

      /**
       * Аккордеон второстепенных секций: свёрнут по умолчанию, содержимое
       * остаётся в дереве (скрытым), чтобы состояние полей не терялось.
       */
      function SectionAccordion({ title, summary, badge, danger, children }) {
        const [open, setOpen] = React.useState(false);
        return h(
          'section',
          {
            className: `dshs-accordion${danger === true ? ' dshs-accordion-danger' : ''}`,
            'data-open': open ? 'true' : 'false',
            'data-danger': danger === true ? 'true' : undefined,
          },
          h(
            'button',
            {
              type: 'button',
              className: 'dshs-accordion-head',
              'aria-expanded': open ? 'true' : 'false',
              style: { ...S.button, gap: 10, padding: '0 12px', justifyContent: 'flex-start' },
              onClick: () => setOpen((value) => !value),
            },
            h('span', { className: 'dshs-accordion-chevron', 'aria-hidden': 'true', style: { fontSize: 10, opacity: 0.75, flex: '0 0 auto' } }, open ? '▾' : '▸'),
            danger === true
              ? h('span', { className: 'dshs-accordion-danger-dot', 'aria-hidden': 'true', style: { width: 8, height: 8, borderRadius: 4, background: 'var(--dsw-alias-state-error-primary, #d1242f)', flex: '0 0 auto' } })
              : null,
            h('h2', { className: 'dshs-accordion-title', style: { ...S.cardTitle, margin: 0, fontSize: 14 } }, title),
            badge !== undefined && badge !== null && badge !== ''
              ? h('span', { style: { ...S.badge, background: 'rgba(128,128,128,0.16)' } }, String(badge))
              : null,
            summary
              ? h('span', { className: 'dshs-accordion-summary', style: { ...S.meta, marginLeft: 'auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } }, summary)
              : null,
          ),
          h(
            'div',
            { className: 'dshs-accordion-body', style: { display: open ? 'flex' : 'none', flexDirection: 'column', gap: 16, minWidth: 0 } },
            children,
          ),
        );
      }

      /**
       * Свёрнутый блок результата: заголовок с кнопкой и содержимое. Как и
       * аккордеон, содержимое остаётся в дереве (скрытым), чтобы перерисовка
       * не сбрасывала прокрутку и выделение.
       */
      function Collapsible({ title, summary, badge, defaultOpen, children, className }) {
        const [open, setOpen] = React.useState(defaultOpen === true);
        return h(
          'div',
          { className: `dshs-collapsible${className === undefined ? '' : ` ${className}`}`, 'data-open': open ? 'true' : 'false' },
          h(
            'button',
            {
              type: 'button',
              className: 'dshs-collapsible-head',
              'aria-expanded': open ? 'true' : 'false',
              style: { ...S.button, gap: 8, padding: '0 12px', justifyContent: 'flex-start' },
              onClick: () => setOpen((value) => !value),
            },
            h('span', { className: 'dshs-collapsible-chevron', 'aria-hidden': 'true', style: { fontSize: 10, opacity: 0.7, flex: '0 0 auto' } }, open ? '▾' : '▸'),
            h('span', { className: 'dshs-collapsible-title', style: { fontWeight: 600 } }, title),
            badge !== undefined && badge !== null && badge !== ''
              ? h('span', { style: { ...S.badge, background: 'rgba(106,139,208,0.22)' } }, String(badge))
              : null,
            summary ? h('span', { style: { ...S.meta, marginLeft: 'auto' } }, summary) : null,
          ),
          h(
            'div',
            { className: 'dshs-collapsible-body', style: { display: open ? 'flex' : 'none', flexDirection: 'column', gap: 10, minWidth: 0 } },
            children,
          ),
        );
      }

      /**
       * Корзина плана: свёрнутая строка со счётчиком, объёмом и списком id.
       * `note` — причина рядом с числом (задача 45): «только локально: 12 —
       * не отправляется 11 (pull-only родитель)». Списки длинные, поэтому
       * прокручиваются внутри строки.
       */
      function PlanBucket({ label, count, bytes, items, note }) {
        const size = Number(bytes ?? 0) || 0;
        const reason = typeof note === 'string' && note.trim() !== '' ? ` — ${note.trim()}` : '';
        const summary = count === 0
          ? 'нет'
          : `${count}${size > 0 ? ` · ${(size / 1024).toFixed(1).replace('.', ',')} КБ` : ''}${reason}`;
        return h(
          CollapsedItem,
          { title: label, summary, badge: count > 0 ? String(count) : undefined },
          count === 0
            ? h('span', { style: { fontSize: 11.5, opacity: 0.6 } }, 'пусто')
            : h(
                'div',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                    minWidth: 0,
                    maxHeight: 180,
                    overflowY: 'auto',
                    overscrollBehavior: 'contain',
                  },
                },
                reason !== ''
                  ? h('span', { style: { fontSize: 11.5, opacity: 0.85 } }, `причина: ${note.trim()}`)
                  : null,
                ...items.slice(0, 50).map((item) => h(
                  'span',
                  {
                    key: item.id,
                    title: String(item.shortId ?? shortSessionId(item.id)),
                    style: { fontSize: 11.5, overflowWrap: 'anywhere' },
                  },
                  item.title !== undefined && item.title !== '' ? item.title : 'Без названия',
                )),
                count > items.length
                  ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, `… ещё ${count - items.length}`)
                  : null,
              ),
        );
      }

  return {
    SyncArrows,
    SyncPageHeader,
    Card,
    ErrorBoundary,
    SaveBadge,
    SaveRow,
    ReserveStatusBadge,
    SectionAccordion,
    Collapsible,
    PlanBucket,
    ProgressRow,
    SyncProgress,
  };
}
