/**
 * Browser half of `dsh-sync`.
 *
 * Карточка на странице «Плагины» в настройках: проверка окружения, поля для
 * адреса зеркала и пути к проекту, кнопка синхронизации и отчёт о последнем
 * запуске. Все действия идут через host-маршруты `/api/dsh-sync/*`; токены в
 * браузер не попадают.
 *
 * Исходники: src/client/{constants,api,format,locale,styles,icons,primitives,store,sessions,profile,sync-card,modes}.mjs.
 * Сборка: node tools/build-client.mjs; client.js не править вручную.
 */
import { NS, STATE_PATH, CONFIG_PATH, RUN_PATH, LOCAL_ONLY_MIGRATION_PATH, PROFILE_APPLY_PATH, RESTORE_PATH, ONBOARDING_PATH, SESSION_RULES_PATH, SESSION_RULES_VERIFY_PATH } from './constants.mjs';
import { post, get, explain } from './api.mjs';
import { shortSessionId, formatBytesShort, formatMbValue } from './format.mjs';
import { en, ru } from './locale.mjs';
import { makeStyles, BASE_CSS } from './styles.mjs';
import { makeIcons } from './icons.mjs';
import { makePrimitives } from './primitives.mjs';
import { makeStore } from './store.mjs';
import { makeSessions } from './sessions.mjs';
import { makeProfile } from './profile.mjs';
import { makeSyncCard, reserveStatusOf, reserveErrorText, storageDirtyOf } from './sync-card.mjs';
import { makeModes } from './modes.mjs';
window.__ModuleLoader__.load({
  id: 'dsh-sessions',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const h = React.createElement;
    const { createPortal } = require('react-dom');
    // React передаётся в фабрики листьев (см. primitives.mjs/icons.mjs):
    // только внутри factory доступен loader-require('react').
    const icons = makeIcons(h);
    const primitives = makePrimitives({ h, createPortal, React, prefix: 'dshsd', CloseIcon: icons.CloseIcon });
    const { ToggleIcon, CollapsedItem, Button, Modal, RelatedList, FilesList } = primitives;
    const { CloudModeIcon, LocalModeIcon, ShieldIcon, TrashIcon, CloseIcon, WarningIcon } = icons;


    // Нативные выпадающие списки и поля рисуются системными цветами: без
    // color-scheme они остаются светлыми в тёмной теме.
    const themeScheme = () => {
      try {
        const background = getComputedStyle(document.body).backgroundColor;
        const parts = background.match(/[0-9.]+/g);
        if (parts === null || parts.length < 3) return 'dark';
        const [r, g, b] = parts.map(Number);
        return r * 0.299 + g * 0.587 + b * 0.114 > 140 ? 'light' : 'dark';
      } catch {
        return 'dark';
      }
    };

    // Применяем тему к нативным контролам один раз на всё приложение: так
    // выпадающие списки и поля во всех плагинах совпадают с темой.
    const applyThemeScheme = () => {
      try {
        document.documentElement.style.colorScheme = themeScheme();
      } catch {
        // вне браузера — нечего настраивать
      }
    };
    try {
      applyThemeScheme();
      const observer = new MutationObserver(applyThemeScheme);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'style'] });
    } catch {
      // без DOM работаем как раньше
    }

    const S = makeStyles(themeScheme);

    // store.mjs: снимок /state и подписки (React — через фабрику).
    const store = makeStore({ React });
    const useSnapshot = store.useSnapshot;
    // sessions.mjs: индикатор, «Удалённые», бейджи и группы сессий.
    const {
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
    } = makeSessions({ h, React });
    // profile.mjs: профильный слой и мост браузерных настроек.
    const { ProfileLayerSection, BrowserSettingsBridge } = makeProfile({ h, React, S, refreshSessionStates });

    // modes.mjs: пункт меню сессии, переключатель режима, тост и секция панели.
    const {
      SessionSyncMenuItem,
      SessionModeMenu,
      SessionModeToggle,
      LocalOnlyToast,
      portalToBody,
      SessionModesSection,
    } = makeModes({
      h,
      React,
      createPortal,
      S,
      CloudModeIcon,
      LocalModeIcon,
      ShieldIcon,
      useSessionStates,
      refreshSessionStates,
      requestSessionStatesRefresh,
      SessionSyncIndicator,
      badgeOf,
      sessionLabel,
      sessionGroupSummary,
      sessionGroupRows,
      rulesIdsOf,
      useSessionRules,
      SessionRulesMenuItem,
    });
    /* --- статус и ошибки резервного канала ----------------------------- */

    // Тестовые крючки: подмена черновика без настоящего React. В живом
    // интерфейсе не используются — `__test.setDraft`/`resetDraft`.
    let draftOverride = null;
    let touchedOverride = false;
    // Компонент полосы прогресса резерва живёт внутри apply(); сюда кладём
    // ссылку, чтобы headless-тест мог отрисовать его через `__test`.
    let reserveProgressComponent = null;

    // Статус и текст ошибок резерва, проверка несохранённых полей — в
    // sync-card.mjs: чистые функции, импортируются напрямую.


    function apply(ctx) {
      const t = ctx.locale.bind(NS);
      ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'dsh-sync: card dictionaries');
      try {
        ctx.effect(() => {
          const style = document.createElement('style');
          // Общий слой оформления: им пользуются карточка плагина и страница
          // синхронизации, поэтому кнопки и поля ведут себя одинаково.
          style.textContent = BASE_CSS;
          document.head.appendChild(style);
          return () => style.remove();
        }, 'dsh-sync: styles');
      } catch (error) {
        console.error('[dsh-sync] анимация недоступна:', error);
      }


      const publish = store.publish;

      const refresh = async () => {
        try {
          const data = await post(STATE_PATH, {});
          publish({ data, loading: false, error: data?.ok === false ? String(data.message ?? '') : '' });
        } catch (error) {
          publish({ loading: false, error: `Не удалось получить состояние: ${explain(error)}` });
        }
      };

      // M4: шаги онбординга забираются отдельным GET-маршрутом по кнопке
      // «Проверить» (в /state приходит только сводка ready/warn/fail).
      const refreshOnboarding = async () => {
        publish({ onboardingBusy: true, onboardingError: '' });
        try {
          const report = await get(ONBOARDING_PATH);
          publish({ onboarding: report ?? null, onboardingBusy: false });
          return report;
        } catch (error) {
          publish({ onboardingBusy: false, onboardingError: `Онбординг не получен: ${explain(error)}` });
          return null;
        }
      };

      // Действия шагов: только существующие маршруты плагина. Секреты при этом
      // не читаются и не передаются — меняется лишь то, что и раньше было в UI.
      const runOnboardingAction = async (routeName) => {
        const action = String(routeName ?? '');
        if (action === '' || action === 'refresh') return refreshOnboarding();
        // Опасное действие — двойное подтверждение: первый клик показывает
        // предупреждение, второй выполняет. Как в «Опасной зоне».
        if (action === 'local-only-migration' && store.getSnapshot().onboardingConfirm !== action) {
          publish({
            onboardingConfirm: action,
            onboardingBusy: false,
            onboardingError: '',
            onboardingNotice: 'Убрать облачные копии локальных сессий? Копии уйдут в карантин на 30 дней, сами сессии останутся локальными. Нажмите кнопку ещё раз для подтверждения.',
          });
          return null;
        }
        publish({ onboardingBusy: true, onboardingError: '', onboardingNotice: '', onboardingConfirm: '' });
        try {
          if (action === 'profile-apply') {
            const result = await post(PROFILE_APPLY_PATH, { action: 'apply' });
            publish({
              onboardingBusy: false,
              onboardingNotice: result?.ok === true
                ? `Профиль применён: файлов ${result.applied ?? 0}${(result.conflicts ?? 0) > 0 ? `, конфликтов: ${result.conflicts}` : ''}.`
                : (result?.message || 'Применение профиля не удалось.'),
            });
          } else if (action === 'local-only-migration') {
            const result = await post(LOCAL_ONLY_MIGRATION_PATH, { confirm: true });
            publish({
              onboardingBusy: false,
              onboardingNotice: result?.ok === true
                ? `Облачных копий локальных сессий убрано: ${result.removed ?? 0}.`
                : (result?.message ? `Не удалось убрать копии: ${result.message}` : 'Не удалось убрать облачные копии.'),
            });
            await refreshSessionStates(true);
          } else if (action === 'sync') {
            const result = await post(RUN_PATH, { action: 'sync' });
            publish({
              onboardingBusy: false,
              onboardingNotice: result?.message || (result?.ok === true ? 'Синхронизация выполнена.' : 'Синхронизация не удалась.'),
            });
            await refresh();
          } else if (action === 'settings') {
            // Значения секретов вводятся в настройках DSH, карточка показывает
            // только факт «есть/нет» — в браузер секреты не попадают.
            publish({
              onboardingBusy: false,
              onboardingNotice: 'Секреты вводятся в настройках DSH (Settings → Plugins) или в credential store. Здесь показывается только «есть/нет», без значений.',
            });
            return null;
          } else {
            publish({ onboardingBusy: false, onboardingNotice: `Неизвестное действие: ${action}` });
            return null;
          }
          await refreshOnboarding();
          return null;
        } catch (error) {
          publish({ onboardingBusy: false, onboardingError: `Действие не выполнено: ${explain(error)}` });
          return null;
        }
      };

      /** Скопировать git-команду нового устройства (без секретов в адресе). */
      const copyOnboardingCommand = async (command) => {
        const text = String(command ?? '');
        if (text === '') return;
        try {
          if (typeof navigator === 'undefined' || navigator?.clipboard === undefined) throw new Error('clipboard недоступен');
          await navigator.clipboard.writeText(text);
          publish({ onboardingNotice: 'Команда скопирована — вставьте её в терминал.' });
        } catch {
          publish({ onboardingNotice: `Не удалось скопировать автоматически. Команда: ${text}` });
        }
      };

      // Действия онбординга для headless-тестов и кнопок карточки.
      onboardingActions = {
        refresh: refreshOnboarding,
        run: runOnboardingAction,
        copy: copyOnboardingCommand,
      };


      // Состояние нужно и в панели, а не только на открытой странице плагина:
      // опрашиваем его сами, иначе строка в подвале всегда видит пустоту.
      try {
        ctx.effect(() => {
          let stopped = false;
          let timer;

          const tick = async () => {
            if (stopped) return;
            await refresh();
            void refreshTombstones(true);
            if (stopped) return;
            timer = setTimeout(() => void tick(), 30_000);
            timer?.unref?.();
          };

          void tick();
          return () => {
            stopped = true;
            clearTimeout(timer);
          };
        }, 'dsh-sync: состояние для панели');
      } catch (error) {
        console.error('[dsh-sync] опрос состояния недоступен:', error);
      }

      const save = async (draft) => {
        publish({ busy: 'save', notice: '', error: '' });
        try {
          const data = await post(CONFIG_PATH, draft);
          publish({ data, busy: '', notice: 'Настройки сохранены' });
          return true;
        } catch (error) {
          publish({ busy: '', error: `Не удалось сохранить: ${explain(error)}` });
          return false;
        }
      };

      const run = async (action, extra = {}) => {
        publish({ busy: action, notice: '', error: '' });
        try {
          const result = await post(RUN_PATH, { action, ...extra });
          if (result?.ok === true) {
            publish({ busy: '', notice: result.message || 'Готово' });
          } else {
            publish({ busy: '', error: result?.message ?? 'Синхронизация не удалась' });
          }
          await refresh();
          await refreshTombstones(true);
        } catch (error) {
          publish({ busy: '', error: `Синхронизация не удалась: ${explain(error)}` });
        }
      };


      /** Подпись хранилища по его типу. */
      const BACKEND_LABELS = {
        git: 'GitHub',
        webdav: 'Яндекс.Диск',
        yandex: 'Яндекс.Диск',
        folder: 'Папка',
      };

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
            label: BACKEND_LABELS[backend] ?? 'Основное хранилище',
            percent: primaryPercent,
            done: primaryPercent >= 100,
            note: primaryNote,
          }),
        ];

        if (hasSecondary) {
          rows.push(
            h(ProgressRow, {
              key: 'secondary',
              label: BACKEND_LABELS[secondaryBackend] ?? 'Резервное хранилище',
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

      // Карточка синхронизации, онбординг и строка подвала живут в
      // sync-card.mjs: фабрика получает React/h, стили и компоненты apply(ctx).
      const { SyncCard, ReserveProgress } = makeSyncCard({
        h,
        React,
        S,
        CollapsedItem,
        useSnapshot,
        themeScheme,
        refreshTombstones,
        lastErrorLine,
        outboxCount,
        SessionGroupsCounter,
        ProfileLayerSection,
        DeletedSection,
        SessionModesSection,
        SessionRulesPanel,
        Card,
        Collapsible,
        PlanBucket,
        ReserveStatusBadge,
        SaveBadge,
        SaveRow,
        SectionAccordion,
        SyncProgress,
        t,
        publish,
        refresh,
        run,
        save,
        refreshOnboarding,
        runOnboardingAction,
        copyOnboardingCommand,
        cardHooks: {
          draft: () => draftOverride,
          touched: () => touchedOverride,
          update: () => updateOverride,
        },
      });
      reserveProgressComponent = ReserveProgress;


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
      function SyncPageHeader({ data, loading }) {
        const ready = data?.ready === true;
        const last = data?.lastRun;
        const chipText = ready ? t('statusReady') : loading ? t('statusChecking') : t('statusOff');
        const chipColor = ready
          ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
          : loading
            ? 'var(--dsw-alias-state-warn-primary, #e8590c)'
            : 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))';
        const lastText = last
          ? `${t('statusLast')}: ${new Date(last.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`
          : t('statusNever');
        return h(
          'header',
          { className: 'dshs-sync-header', style: S.header },
          h('span', { style: S.headerIcon, 'aria-hidden': 'true' }, h(SyncArrows, { size: 24 })),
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
              { className: 'dshs-sync-chip', style: S.chip },
              h('span', { style: { ...S.chipDot, background: chipColor } }),
              chipText,
            ),
            h('span', { style: S.meta }, lastText),
            h(
              'button',
              { type: 'button', style: S.buttonSmall, disabled: loading, onClick: () => void refresh() },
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


      /* --- компоненты перестроенной страницы ---------------------------- */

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
        return h(
          'div',
          { className: 'dshs-save-row', style: { ...S.cardActions, marginTop: 2 } },
          h(
            'button',
            {
              type: 'button',
              className: 'dshs-btn-primary',
              style: S.primary,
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
       * Списки длинные, поэтому прокручиваются внутри строки.
       */
      function PlanBucket({ label, count, bytes, items }) {
        const size = Number(bytes ?? 0) || 0;
        const summary = count === 0
          ? 'нет'
          : `${count}${size > 0 ? ` · ${(size / 1024).toFixed(1).replace('.', ',')} КБ` : ''}`;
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


      /** Иконка пункта в левой панели: две стрелки по кругу. */
      // Всплывающие карточки: боковая панель отрисована всегда, поэтому
      // уведомления видны с любой страницы и не требуют отдельного слота.
      const NOTIFICATIONS_PATH = '/api/dsh-sync/notifications';
      const TOAST_LIFETIME_MS = 12_000;
      const TOAST_POLL_MS = 20_000;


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
            label: BACKEND_LABELS[backend] ?? 'Основное',
            percent: primaryPercent,
            done: primaryPercent >= 100,
            note: status ? `${status.mirror} из ${status.local} сессий` : '',
          }),
        ];
        if (hasSecondary) {
          rows.push(
            h(ProgressRow, {
              key: 'secondary',
              label: BACKEND_LABELS[secondaryBackend] ?? 'Резерв',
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

      // На странице плагина карточка не нужна: менеджер показывает описание, а
      // настройки живут в карточке своего плагина в списке. Иначе одна и та же
      // секция появляется на странице каждого установленного плагина.

      // Пункт в левой панели (рядом с «Расходами» и «Плагинами») и его страница:
      // пара slots.main + sidebar.panellist — тот же приём, что у других плагинов.
      try {
        ctx.slots.inject('main', () => {
          // Ключ совпадает с именем пакета: по нему хост открывает страницу
          // пункта панели. Старый ключ оставляем для совместимости.
          const SafePanel = () => h(ErrorBoundary, null, h(SyncPanel))
          ctx.slots.register({ name: 'main', key: 'dsh-sessions' }, SafePanel)
          ctx.slots.register({ name: 'main', key: 'dsh-sync' }, SafePanel)
        });
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'dsh-sessions',
          order: 6,
          label: () => 'Синхронизация сессий',
          locale: NS,
        }, SyncSidebarIcon));
      } catch (error) {
        console.error('[dsh-sync] пункт в левой панели недоступен:', error);
      }

      // Индикатор перед названием сессии: облако/монитор по макету.
      try {
        ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
          name: 'sidebar.session.row.leading',
          id: 'dsh-sync',
          order: 60,
        }, SessionSyncIndicator));
      } catch (error) {
        console.error('[dsh-sync] индикатор в списке сессий недоступен:', error);
      }

      // Пункт в меню сессии: «локальная / облачная» и «Правила сессии…».
      // Два действия — один компонент: слот списка, но регистраций не больше.
      try {
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'dsh-sync.session-mode',
          order: 55,
        }, SessionMenuItems));
      } catch (error) {
        console.error('[dsh-sync] пункт меню сессии недоступен:', error);
      }

      // Переключатель «Облачная / Локальная» в шапке открытой сессии. Слот —
      // список действий сессии (session-scoped): в него передаётся sessionId.
      try {
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'dsh-sync.mode',
          order: 35,
          locale: NS,
          inject: (sessionId) => ({ sessionId: String(sessionId ?? '') }),
        }, SessionModeToggle));
      } catch (error) {
        console.error('[dsh-sync] переключатель режима в шапке сессии недоступен:', error);
      }



      // Плашка над полем ввода: состояние видно в основном окне.
      // В шапку беседы её ставить нельзя — это одиночный слот, занятый системой,
      // и повторная регистрация роняет загрузку интерфейса.
      try {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'dsh-sync-header',
          order: 80,
        }, SyncHeaderBadge));
      } catch (error) {
        console.error('[dsh-sync] плашка у поля ввода недоступна:', error);
      }


      // Настройки на странице плагина в панели «Плагины»: только для своего пакета.
      try {
        ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
          name: 'plugins.detail.section',
          id: 'dsh-sync-detail',
          order: 50,
          locale: NS,
        }, DetailSection));
        detailState = 'зарегистрирована'
      } catch (error) {
        detailState = 'ошибка: ' + String(error?.message ?? error).slice(0, 120)
        console.error('[dsh-sync] секция на странице плагина недоступна:', error);
      }

      // Строка в подвале панели убрана: она показывала служебные сообщения
    // вроде «есть изменения» и занимала место в интерфейсе.
    }

    // Снимок /state и подписки живут в store.mjs: store.publish и
    // store.getSnapshot. Здесь остаётся состояние, которое нужно тестам и
    // замыканию apply(ctx).
    // Мостик к действиям онбординга для headless-тестов: сами функции живут
    // в замыкании apply(ctx), наружу их отдаёт этот объект.
    let onboardingActions = null;
    // Состояние обновления для headless-тестов рендера: в живом интерфейсе
    // всегда null и заполняется ответом маршрута /api/dsh-sync/update.
    let updateOverride = null;


    // --- M6: правила сессий ---------------------------------------------------
    // Хранилище правил живёт в host-части (~/.dsh/dsh-sync/session-rules.json),
    // копия — в зеркале профиля. Клиент читает сводку GET /session-rules и
    // показывает: карточку «Правила», щиты и лимиты в списке сессий, пункт
    // «Правила сессии…» в меню сессии и модалку с пресетами и полями.
    const RULE_PRESETS = {
      control: {
        label: 'Контрольная',
        hint: 'не удалять, лимит 15 МБ, запрет развилки, уведомлять',
        fields: { protect: true, maxMb: 15, forbidFork: true, notifyForeignAppend: true },
      },
      keep: { label: 'Неприкосновенная', hint: 'не удалять из зеркала', fields: { protect: true } },
      archive: { label: 'Архив', hint: 'локальная навсегда и не удалять', fields: { syncMode: 'local', protect: true } },
      none: { label: 'Обычная', hint: 'снять правило: сессия как все', fields: {} },
    };
    const RULE_PRESET_ORDER = ['control', 'keep', 'archive', 'none'];
    const RULE_SOURCE_LABELS = {
      session: 'правило сессии',
      parent: 'унаследовано от родителя',
      match: 'правило по шаблону',
      default: 'без правила',
    };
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

    /** Название сессии для строки правил: без пустых подписей. */
    function rulesRowTitle(row) {
      const title = String(row?.title ?? '').replace(/\s+/g, ' ').trim();
      if (title !== '') return title.slice(0, 80);
      const shortId = String(row?.shortId ?? '').replace(/\s+/g, ' ').trim();
      return shortId !== '' ? shortId : 'Без названия';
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
      const [filter, setFilter] = React.useState('all');
      const rows = rulesVisibleRows(report);
      const filtered = rulesFilterRows(rows, filter);
      const counts = report?.counts !== null && typeof report?.counts === 'object' ? report.counts : {};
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
            { className: 'dshs-rules-summary' },
            `правил: ${counts.sessions ?? 0} · защищено: ${counts.protected ?? 0}${(counts.overLimit ?? 0) > 0 ? ` · лимит: ${counts.overLimit}` : ''}`,
          ),
          h(
            'button',
            {
              type: 'button',
              style: { ...S.buttonSmall, marginLeft: 'auto' },
              disabled: verify.busy === true,
              onClick: () => void verifyRules(),
            },
            verify.busy === true ? 'Проверяем…' : 'Проверить правила',
          ),
        ),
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
                  h('span', { className: 'dshs-rules-row-title' }, rulesRowTitle(row)),
                  h(
                    'span',
                    { style: S.meta },
                    `${row.presetLabel !== '' && row.presetLabel !== undefined ? `пресет: ${row.presetLabel}` : 'своё правило'} · ${RULE_SOURCE_LABELS[row.ruleSource] ?? 'правило'}`,
                  ),
                ),
                row.presetLabel !== '' && row.presetLabel !== undefined
                  ? h(RuleBadge, { key: 'preset', tone: 'preset' }, row.presetLabel)
                  : null,
                row.ownerBlocked === true
                  ? h(RuleBadge, { key: 'owner', tone: 'owner', title: row.message ?? '' }, 'правило: только владелец')
                  : null,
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
                    h('span', { className: 'dshs-rules-bucket-items' }, items.slice(0, 3).map((item) => rulesRowTitle(item)).join(', ')),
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
      return {
        preset: typeof rule.preset === 'string' ? rule.preset : '',
        owner: typeof rule.ownerDevice === 'string' && rule.ownerDevice !== ''
          && typeof deviceId === 'string' && rule.ownerDevice === deviceId,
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
      if (draft?.owner === true && typeof deviceId === 'string' && deviceId !== '') patch.ownerDevice = deviceId;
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
      const deviceId = typeof report?.deviceId === 'string' ? report.deviceId : '';
      const rule = rulesRowOf(report, sessionId);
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
        const fields = name !== 'none' ? (RULE_PRESETS[name]?.fields ?? {}) : {};
        set({
          preset: name === 'none' ? '' : name,
          owner: typeof fields.ownerDevice === 'string' && fields.ownerDevice !== '',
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
          title: RULE_PRESETS[name]?.hint ?? '',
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
        RULE_PRESETS[name]?.label ?? name,
      ));

      const verifyData = verify.data;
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
            h('span', { style: S.meta }, rule?.title !== undefined && rule?.title !== '' ? rulesRowTitle(rule) : shortSessionId(sessionId)),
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
                onChange: (event) => set({ owner: event.target.checked }),
              }),
              h('span', null, `Владелец — этот компьютер${deviceId !== '' ? ` (${deviceId})` : ''}: отправлять сессию может только он`),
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
        h(SessionSyncMenuItem, { key: 'mode', ...props }),
        h(SessionRulesMenuItem, { key: 'rules', ...props }),
      ]);
    }


    /**
     * Секция «Удалённые»: список надгробий зеркала с причиной, автором и сроком
     * карантина, кнопки «Восстановить» и «Восстановить всё».
     */
    function DeletedSection(props) {
      const t = typeof props?.t === 'function' ? props.t : (key) => key;
      const data = useTombstones();
      const [busy, setBusy] = React.useState('');
      const [note, setNote] = React.useState('');
      const sessions = Array.isArray(data?.sessions) ? data.sessions : [];

      const restore = async (ids, all) => {
        if (!all && (ids === undefined || ids.length === 0)) return;
        setBusy(all === true ? 'all' : String(ids[0] ?? ''));
        setNote('');
        try {
          const result = await post(RESTORE_PATH, all === true ? { all: true } : { ids });
          if (result?.ok === true) {
            const restored = Array.isArray(result.restoredIds) ? result.restoredIds.length : 0;
            const failed = Array.isArray(result.failed) ? result.failed.length : 0;
            // Восстановление группы: host вернул всю семью вместе с детьми.
            const groupChildren = Number(result.restoredGroup?.children ?? 0) || 0;
            const groupNote = groupChildren > 0 ? ` Вся группа: вместе с субагентами (${groupChildren}).` : '';
            setNote(`${t('deletedRestored')} ${restored}${failed > 0 ? `, не удалось: ${failed}` : ''}.${groupNote} ${result.warning ?? ''}`.trim());
          } else {
            setNote(result?.message ?? 'Не удалось восстановить сессии');
          }
          await refreshTombstones(true);
          await refreshSessionStates(true);
        } catch (error) {
          setNote(`Не удалось восстановить: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const restoreOne = (entry) => {
        if (entry?.canRestore === false) {
          setNote(entry.expired === true
            ? 'Срок карантина истёк — сессию восстановить нельзя.'
            : 'Карантинная копия не найдена — восстанавливать нечего.');
          return;
        }
        void restore([entry.id], false);
      };

      const reasonLabel = (reason) => DELETED_REASON_LABELS[reason] ?? 'удалено';
      const byLabel = (by) => DELETED_BY_LABELS[by] ?? 'неизвестно';
      const canRestoreAny = sessions.some((entry) => entry.canRestore !== false);

      if (data === null) {
        return h('span', { style: S.hint }, t('deletedLoading'));
      }
      if (sessions.length === 0) {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
          h('span', { style: S.hint }, t('deletedEmpty')),
          h(
            'div',
            { style: S.cardActions },
            h('button', { type: 'button', style: S.buttonSmall, disabled: busy !== '', onClick: () => void refreshTombstones(true) }, t('deletedRefresh')),
          ),
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        h(
          'div',
          { className: 'dshs-deleted-list' },
          sessions.map((entry) => {
            const label = sessionLabel({ id: entry.id, title: entry.title, shortId: entry.shortId });
            const at = entry.at ? new Date(entry.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'дата неизвестна';
            // Группа удалённых: у родителя — сколько субагентов ушло с ним, у
            // ребёнка — к какому родителю он относится. Восстановление группы
            // одной кнопкой возвращает всю семью (host расширяет id до группы).
            const childrenCount = Number(entry.childrenCount ?? 0) || 0;
            const groupSize = Number(entry.groupSize ?? 1) || 1;
            const isGroupMember = childrenCount > 0 || String(entry.parentSession ?? '') !== '' || groupSize > 1;
            const meta = [
              `удалено ${at}`,
              byLabel(entry.by),
              reasonLabel(entry.reason),
              entry.expired === true
                ? quarantineLabel(entry)
                : entry.quarantined === false
                  ? 'копии в карантине нет'
                  : quarantineLabel(entry),
              childrenCount > 0
                ? `вместе с ${childrenCount} ${childrenCount === 1 ? 'субагентом' : 'субагентами'}`
                : '',
            ].filter(Boolean).join(' · ');
            return h(
              'div',
              {
                key: entry.id,
                className: 'dshs-deleted-row',
                title: `${label.shortId}${groupSize > 1 ? ` · группа: ${groupSize}` : ''}`,
                'data-group': isGroupMember ? 'true' : undefined,
              },
              h('span', {
                style: {
                  ...S.dot,
                  background: entry.expired === true
                    ? 'rgba(128,128,128,0.7)'
                    : 'var(--dsw-alias-state-warn-primary, #e8590c)',
                },
              }),
              h(
                'span',
                { className: 'dshs-deleted-text' },
                h('span', { style: { fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label.id),
                h('span', { style: { ...S.meta, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, meta),
              ),
              h(
                'span',
                { style: { ...S.badge, flex: '0 0 auto', background: 'rgba(128,128,128,0.14)' } },
                reasonLabel(entry.reason),
              ),
              entry.orphan === true
                ? h('span', { key: 'orphan', className: 'dshs-orphan-badge', title: 'Родитель этой удалённой сессии не найден в карантине' }, 'сирота')
                : childrenCount > 0
                  ? h('span', { key: 'group', className: 'dshs-group-badge', title: 'Вместе с родителем удалены субагенты' }, `+${childrenCount}`)
                  : null,
              h(
                'button',
                {
                  type: 'button',
                  style: S.buttonSmall,
                  disabled: busy !== '' || entry.canRestore === false,
                  title: entry.expired === true
                    ? 'Срок карантина истёк'
                    : isGroupMember
                      ? 'Вернуть в зеркало всю группу: родителя и субагентов'
                      : 'Вернуть сессию в зеркало',
                  onClick: () => restoreOne(entry),
                },
                isGroupMember ? `Восстановить группу${groupSize > 1 ? ` (${groupSize})` : ''}` : t('deletedRestore'),
              ),
            );
          }),
        ),
        h(
          'div',
          { style: S.cardActions },
          h(
            'button',
            {
              type: 'button',
              className: 'dshs-btn-primary',
              style: S.primary,
              disabled: busy !== '' || !canRestoreAny,
              onClick: () => void restore(undefined, true),
            },
            busy === 'all' ? 'Восстанавливаем…' : `${t('deletedRestoreAll')} (${sessions.filter((entry) => entry.canRestore !== false).length})`,
          ),
          h('button', { type: 'button', style: S.buttonSmall, disabled: busy !== '', onClick: () => void refreshTombstones(true) }, t('deletedRefresh')),
        ),
        note !== '' ? h('span', { style: S.note }, note) : null,
        h('span', { style: S.hint }, 'Если сессия вернулась в зеркало, другие устройства получат её при следующем приёме. После восстановления перезапустите DSH, чтобы сессия появилась в списке.'),
      );
    }


    // ---- встроенный плагин удаления сессий -----------------------------------
    // Код взят из отдельного плагина и работает в своей области видимости:
    // сбой в синхронизации не мешает удалению и наоборот.
    const deleteClient = (function (require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'sessionDelete'
    /** Host routes registered by index.js. */
    const INSPECT_PATH = '/api/session-delete/inspect'
    const DELETE_PATH = '/api/session-delete/delete'
    /** Word the user must type before the last button enables. */
    const CONFIRM_WORD = 'delete'
    /** Private class prefix; never collides with host class names. */
    const P = 'dshsd'

    const en = {
      'menu.delete': 'Delete session',
      'dialog.title': 'Delete session?',
      'dialog.question': 'Are you sure you want to delete this session?',
      'dialog.detail': 'The conversation history, its projection cache and its workspace entry are removed. Project files on disk are kept unless you choose to delete them in the next step.',
      'dialog.checking': 'Checking linked sessions and files…',
      'dialog.confirmTitle': 'Confirm deletion',
      'dialog.confirmDetail': 'Session "{title}" will be deleted permanently. This action cannot be undone.',
      'dialog.confirmDetailUntitled': 'This session will be deleted permanently. This action cannot be undone.',
      'dialog.typeWord': 'Type {word} in the field below, then press Yes.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Deleting…',
      'dialog.yes': 'Yes',
      'dialog.no': 'No',
      'dialog.close': 'Close',
      'related.title': 'Session is linked to other sessions',
      'related.desc': 'Linked sessions: {count}. Descendant sessions are deleted with this one.',
      'related.note': 'Review the linked sessions before continuing.',
      'related.children': 'Subagent sessions deleted together with this one: {count}. They can be restored from Deleted.',
      'related.show': 'Show the list ({count})',
      'related.parent': 'parent session',
      'related.child': 'child session',
      'related.running': 'running',
      'related.untitled': 'Untitled session',
      'files.checkbox': 'Also delete the files this session created ({count})',
      'files.show': 'Show the paths ({count})',
      'files.risk': 'Those project files will be removed from disk. This cannot be undone.',
      'session.liveNote': 'This session is open right now. It will be closed as part of the deletion.',
      'session.runningNote': 'This session is generating a reply. It will be stopped and closed as part of the deletion.',
      'error.active': 'The session could not be closed. Try again.',
      'error.notFound': 'This session no longer exists.',
      'error.invalid': 'The request was rejected.',
      'error.network': 'The request failed. Nothing was deleted.',
      'error.generic': 'Operation failed: {message}',
      'dialog.scopeTitle': 'Where to delete',
      'dialog.scopeEverywhere': 'Delete on every device — the session disappears from the shared repository too.',
      'dialog.scopeLocal': 'Only on this device — the session comes back on the next sync.',
      'dialog.warning': 'Deletion is permanent and, by default, propagates to the other devices through synchronization.',
}

    const ru = {
      'menu.delete': 'Удалить сессию',
      'dialog.title': 'Удалить сессию?',
      'dialog.question': 'Вы точно хотите удалить данную сессию?',
      'dialog.detail': 'История переписки, кэш проекций и запись в списке workspace будут удалены. Файлы проекта на диске останутся, если не отметить их удаление на следующем шаге.',
      'dialog.checking': 'Проверка связанных сессий и файлов…',
      'dialog.confirmTitle': 'Подтверждение удаления',
      'dialog.confirmDetail': 'Сессия «{title}» будет удалена безвозвратно. Это действие нельзя отменить.',
      'dialog.confirmDetailUntitled': 'Сессия будет удалена безвозвратно. Это действие нельзя отменить.',
      'dialog.typeWord': 'Введите слово {word} в поле ниже и нажмите «Да».',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Удаление…',
      'dialog.yes': 'Да',
      'dialog.no': 'Нет',
      'dialog.close': 'Закрыть',
      'related.title': 'Сессия связана с другими',
      'related.desc': 'Связанных сессий: {count}. Дочерние сессии будут удалены вместе с этой.',
      'related.note': 'Проверьте список связанных сессий, прежде чем продолжать.',
      'related.children': 'Вместе с этой сессией будут удалены субагенты: {count}. Вернуть их можно в карточке «Удалённые».',
      'related.show': 'Показать список ({count})',
      'related.parent': 'родительская сессия',
      'related.child': 'дочерняя сессия',
      'related.running': 'активна',
      'related.untitled': 'Сессия без названия',
      'files.checkbox': 'Также удалить файлы, созданные этой сессией ({count})',
      'files.show': 'Показать пути ({count})',
      'files.risk': 'Эти файлы проекта будут удалены с диска. Восстановить их нельзя.',
      'session.liveNote': 'Сессия открыта прямо сейчас. При удалении она будет закрыта.',
      'session.runningNote': 'Сессия сейчас генерирует ответ. При удалении она будет остановлена и закрыта.',
      'error.active': 'Не удалось закрыть сессию. Попробуйте ещё раз.',
      'error.notFound': 'Сессии уже не существует.',
      'error.invalid': 'Запрос отклонён.',
      'error.network': 'Не удалось выполнить запрос. Ничего не удалено.',
      'error.generic': 'Не удалось выполнить: {message}',
      'dialog.scopeTitle': 'Где удалять',
      'dialog.scopeEverywhere': 'На всех устройствах — сессия исчезнет и из общего репозитория.',
      'dialog.scopeLocal': 'Только на этом устройстве — при следующей синхронизации сессия вернётся.',
      'dialog.warning': 'Удаление необратимо и по умолчанию распространяется на другие устройства через синхронизацию.',
}

    const de = {
      'menu.delete': 'Sitzung löschen',
      'dialog.title': 'Sitzung löschen?',
      'dialog.question': 'Möchten Sie diese Sitzung wirklich löschen?',
      'dialog.detail': 'Verlauf, Projektions-Cache und Workspace-Eintrag werden entfernt. Projektdateien auf der Festplatte bleiben erhalten, sofern Sie im nächsten Schritt nicht deren Löschung wählen.',
      'dialog.checking': 'Verknüpfte Sitzungen und Dateien werden geprüft…',
      'dialog.confirmTitle': 'Löschen bestätigen',
      'dialog.confirmDetail': 'Sitzung „{title}“ wird endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.',
      'dialog.confirmDetailUntitled': 'Diese Sitzung wird endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.',
      'dialog.typeWord': 'Geben Sie {word} im Feld unten ein und drücken Sie dann Ja.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Wird gelöscht…',
      'dialog.yes': 'Ja',
      'dialog.no': 'Nein',
      'dialog.close': 'Schließen',
      'related.title': 'Sitzung ist mit anderen Sitzungen verknüpft',
      'related.desc': 'Verknüpfte Sitzungen: {count}. Untergeordnete Sitzungen werden mit dieser gelöscht.',
      'related.note': 'Prüfen Sie die verknüpften Sitzungen, bevor Sie fortfahren.',
      'related.children': 'Untergeordnete Sitzungen werden mit dieser gelöscht: {count}. Sie lassen sich unter „Gelöscht“ wiederherstellen.',
      'related.show': 'Liste anzeigen ({count})',
      'related.parent': 'übergeordnete Sitzung',
      'related.child': 'untergeordnete Sitzung',
      'related.running': 'aktiv',
      'related.untitled': 'Unbenannte Sitzung',
      'files.checkbox': 'Auch die von dieser Sitzung erstellten Dateien löschen ({count})',
      'files.show': 'Pfade anzeigen ({count})',
      'files.risk': 'Diese Projektdateien werden von der Festplatte entfernt. Das ist nicht rückgängig zu machen.',
      'session.liveNote': 'Diese Sitzung ist gerade geöffnet. Sie wird beim Löschen geschlossen.',
      'session.runningNote': 'Diese Sitzung erzeugt gerade eine Antwort. Sie wird beim Löschen beendet und geschlossen.',
      'error.active': 'Die Sitzung konnte nicht geschlossen werden. Versuchen Sie es erneut.',
      'error.notFound': 'Diese Sitzung existiert nicht mehr.',
      'error.invalid': 'Die Anfrage wurde abgelehnt.',
      'error.network': 'Die Anfrage ist fehlgeschlagen. Es wurde nichts gelöscht.',
      'error.generic': 'Vorgang fehlgeschlagen: {message}',
    }

    const es = {
      'menu.delete': 'Eliminar sesión',
      'dialog.title': '¿Eliminar sesión?',
      'dialog.question': '¿Seguro que quiere eliminar esta sesión?',
      'dialog.detail': 'Se eliminarán el historial, la caché de proyecciones y la entrada del espacio de trabajo. Los archivos del proyecto en disco se conservan salvo que elija eliminarlos en el siguiente paso.',
      'dialog.checking': 'Comprobando sesiones vinculadas y archivos…',
      'dialog.confirmTitle': 'Confirmar eliminación',
      'dialog.confirmDetail': 'La sesión «{title}» se eliminará de forma permanente. Esta acción no se puede deshacer.',
      'dialog.confirmDetailUntitled': 'Esta sesión se eliminará de forma permanente. Esta acción no se puede deshacer.',
      'dialog.typeWord': 'Escriba {word} en el campo y pulse Sí.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Eliminando…',
      'dialog.yes': 'Sí',
      'dialog.no': 'No',
      'dialog.close': 'Cerrar',
      'related.title': 'La sesión está vinculada a otras sesiones',
      'related.desc': 'Sesiones vinculadas: {count}. Las sesiones descendientes se eliminarán con esta.',
      'related.note': 'Revise las sesiones vinculadas antes de continuar.',
      'related.children': 'Las sesiones secundarias se eliminarán junto con esta: {count}. Puede restaurarlas en «Eliminadas».',
      'related.show': 'Mostrar la lista ({count})',
      'related.parent': 'sesión principal',
      'related.child': 'sesión secundaria',
      'related.running': 'activa',
      'related.untitled': 'Sesión sin título',
      'files.checkbox': 'Eliminar también los archivos creados por esta sesión ({count})',
      'files.show': 'Mostrar las rutas ({count})',
      'files.risk': 'Estos archivos del proyecto se eliminarán del disco. No se pueden recuperar.',
      'session.liveNote': 'Esta sesión está abierta ahora mismo. Se cerrará al eliminarla.',
      'session.runningNote': 'Esta sesión está generando una respuesta. Se detendrá y se cerrará al eliminarla.',
      'error.active': 'No se pudo cerrar la sesión. Inténtelo de nuevo.',
      'error.notFound': 'Esta sesión ya no existe.',
      'error.invalid': 'La solicitud fue rechazada.',
      'error.network': 'La solicitud falló. No se eliminó nada.',
      'error.generic': 'La operación falló: {message}',
    }

    const fr = {
      'menu.delete': 'Supprimer la session',
      'dialog.title': 'Supprimer la session ?',
      'dialog.question': 'Voulez-vous vraiment supprimer cette session ?',
      'dialog.detail': 'L’historique, le cache de projections et l’entrée d’espace de travail seront supprimés. Les fichiers du projet sur le disque sont conservés, sauf si vous choisissez de les supprimer à l’étape suivante.',
      'dialog.checking': 'Vérification des sessions liées et des fichiers…',
      'dialog.confirmTitle': 'Confirmer la suppression',
      'dialog.confirmDetail': 'La session « {title} » sera définitivement supprimée. Cette action est irréversible.',
      'dialog.confirmDetailUntitled': 'Cette session sera définitivement supprimée. Cette action est irréversible.',
      'dialog.typeWord': 'Saisissez {word} dans le champ ci-dessous, puis appuyez sur Oui.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Suppression…',
      'dialog.yes': 'Oui',
      'dialog.no': 'Non',
      'dialog.close': 'Fermer',
      'related.title': 'La session est liée à d’autres sessions',
      'related.desc': 'Sessions liées : {count}. Les sessions descendantes seront supprimées avec celle-ci.',
      'related.note': 'Vérifiez les sessions liées avant de continuer.',
      'related.children': 'Les sessions enfants seront supprimées avec celle-ci : {count}. Elles sont récupérables dans « Supprimées ».',
      'related.show': 'Afficher la liste ({count})',
      'related.parent': 'session parente',
      'related.child': 'session enfant',
      'related.running': 'en cours',
      'related.untitled': 'Session sans titre',
      'files.checkbox': 'Supprimer aussi les fichiers créés par cette session ({count})',
      'files.show': 'Afficher les chemins ({count})',
      'files.risk': 'Ces fichiers du projet seront supprimés du disque. C’est irréversible.',
      'session.liveNote': 'Cette session est actuellement ouverte. Elle sera fermée lors de la suppression.',
      'session.runningNote': 'Cette session génère une réponse. Elle sera arrêtée et fermée lors de la suppression.',
      'error.active': 'Impossible de fermer la session. Réessayez.',
      'error.notFound': 'Cette session n’existe plus.',
      'error.invalid': 'La requête a été refusée.',
      'error.network': 'La requête a échoué. Rien n’a été supprimé.',
      'error.generic': 'Échec de l’opération : {message}',
    }

    const ja = {
      'menu.delete': 'セッションを削除',
      'dialog.title': 'セッションを削除しますか？',
      'dialog.question': 'このセッションを本当に削除しますか？',
      'dialog.detail': '会話履歴、プロジェクションキャッシュ、ワークスペースの登録を削除します。次の手順で選択しない限り、ディスク上のプロジェクトファイルは残ります。',
      'dialog.checking': '関連するセッションとファイルを確認しています…',
      'dialog.confirmTitle': '削除の確認',
      'dialog.confirmDetail': 'セッション「{title}」は完全に削除されます。この操作は元に戻せません。',
      'dialog.confirmDetailUntitled': 'このセッションは完全に削除されます。この操作は元に戻せません。',
      'dialog.typeWord': '下の欄に {word} と入力してから「はい」を押してください。',
      'dialog.placeholder': 'delete',
      'dialog.deleting': '削除しています…',
      'dialog.yes': 'はい',
      'dialog.no': 'いいえ',
      'dialog.close': '閉じる',
      'related.title': 'セッションは他のセッションと関連しています',
      'related.desc': '関連するセッション: {count}。子セッションも一緒に削除されます。',
      'related.note': '続行する前に関連するセッションを確認してください。',
      'related.children': 'このセッションと一緒に子セッションが削除されます: {count}。「削除済み」から復元できます。',
      'related.show': '一覧を表示 ({count})',
      'related.parent': '親セッション',
      'related.child': '子セッション',
      'related.running': '実行中',
      'related.untitled': '無題のセッション',
      'files.checkbox': 'このセッションが作成したファイルも削除する ({count})',
      'files.show': 'パスを表示 ({count})',
      'files.risk': 'これらのプロジェクトファイルはディスクから削除されます。元に戻せません。',
      'session.liveNote': 'このセッションは現在開かれています。削除時に閉じられます。',
      'session.runningNote': 'このセッションは応答を生成中です。削除時に停止して閉じます。',
      'error.active': 'セッションを閉じられませんでした。もう一度お試しください。',
      'error.notFound': 'このセッションはもう存在しません。',
      'error.invalid': 'リクエストは拒否されました。',
      'error.network': 'リクエストに失敗しました。何も削除されていません。',
      'error.generic': '操作に失敗しました: {message}',
    }

    const pt = {
      'menu.delete': 'Excluir sessão',
      'dialog.title': 'Excluir sessão?',
      'dialog.question': 'Tem certeza de que deseja excluir esta sessão?',
      'dialog.detail': 'O histórico, o cache de projeções e o registro no workspace serão removidos. Os arquivos do projeto no disco são mantidos, a menos que você escolha excluí-los na próxima etapa.',
      'dialog.checking': 'Verificando sessões vinculadas e arquivos…',
      'dialog.confirmTitle': 'Confirmar exclusão',
      'dialog.confirmDetail': 'A sessão «{title}» será excluída permanentemente. Esta ação não pode ser desfeita.',
      'dialog.confirmDetailUntitled': 'Esta sessão será excluída permanentemente. Esta ação não pode ser desfeita.',
      'dialog.typeWord': 'Digite {word} no campo abaixo e pressione Sim.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Excluindo…',
      'dialog.yes': 'Sim',
      'dialog.no': 'Não',
      'dialog.close': 'Fechar',
      'related.title': 'A sessão está vinculada a outras sessões',
      'related.desc': 'Sessões vinculadas: {count}. As sessões descendentes serão excluídas junto com esta.',
      'related.note': 'Revise as sessões vinculadas antes de continuar.',
      'related.children': 'As sessões filhas serão excluídas junto com esta: {count}. É possível restaurá-las em «Excluídas».',
      'related.show': 'Mostrar a lista ({count})',
      'related.parent': 'sessão pai',
      'related.child': 'sessão filha',
      'related.running': 'em execução',
      'related.untitled': 'Sessão sem título',
      'files.checkbox': 'Excluir também os arquivos criados por esta sessão ({count})',
      'files.show': 'Mostrar os caminhos ({count})',
      'files.risk': 'Esses arquivos do projeto serão removidos do disco. Não é possível desfazer.',
      'session.liveNote': 'Esta sessão está aberta agora. Ela será fechada ao ser excluída.',
      'session.runningNote': 'Esta sessão está gerando uma resposta. Ela será interrompida e fechada ao ser excluída.',
      'error.active': 'Não foi possível fechar a sessão. Tente novamente.',
      'error.notFound': 'Esta sessão não existe mais.',
      'error.invalid': 'A solicitação foi recusada.',
      'error.network': 'A solicitação falhou. Nada foi excluído.',
      'error.generic': 'Falha na operação: {message}',
    }

    const zh = {
      'menu.delete': '删除会话',
      'dialog.title': '删除会话？',
      'dialog.question': '您确定要删除此会话吗？',
      'dialog.detail': '将删除对话历史、投影缓存和工作区记录。除非在下一步选择，磁盘上的项目文件会保留。',
      'dialog.checking': '正在检查关联会话和文件…',
      'dialog.confirmTitle': '确认删除',
      'dialog.confirmDetail': '会话“{title}”将被永久删除。此操作无法撤销。',
      'dialog.confirmDetailUntitled': '此会话将被永久删除。此操作无法撤销。',
      'dialog.typeWord': '在下方输入 {word}，然后点击“是”。',
      'dialog.placeholder': 'delete',
      'dialog.deleting': '正在删除…',
      'dialog.yes': '是',
      'dialog.no': '否',
      'dialog.close': '关闭',
      'related.title': '会话与其他会话相关联',
      'related.desc': '关联会话：{count}。子会话也将随之删除。',
      'related.note': '继续前请检查关联会话。',
      'related.children': '将随此会话一起删除子会话: {count}。可在「已删除」中恢复。',
      'related.show': '显示列表（{count}）',
      'related.parent': '父会话',
      'related.child': '子会话',
      'related.running': '运行中',
      'related.untitled': '未命名会话',
      'files.checkbox': '同时删除此会话创建的文件（{count}）',
      'files.show': '显示路径（{count}）',
      'files.risk': '这些项目文件将从磁盘删除，无法恢复。',
      'session.liveNote': '此会话当前已打开，删除时会被关闭。',
      'session.runningNote': '此会话正在生成回复，删除时会被停止并关闭。',
      'error.active': '无法关闭会话。请重试。',
      'error.notFound': '此会话已不存在。',
      'error.invalid': '请求被拒绝。',
      'error.network': '请求失败，未删除任何内容。',
      'error.generic': '操作失败：{message}',
    }

    const dictionaries = { en, ru, de, es, fr, ja, pt, zh }

    const CSS = `
.${P}-item-wrap{position:relative}
.${P}-separator{height:.5px;margin:3px 8px;background:var(--dsw-alias-border-l2,#e3e3e6)}
.${P}-item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:none;border-radius:var(--dsw-radius-md,8px);background:transparent;cursor:pointer;font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#16181d);text-align:left}
.${P}-item:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));outline:none}
.${P}-item-danger,.${P}-item-danger .${P}-item-icon{color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-item-icon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;color:var(--dsw-alias-menu-icon,currentColor)}
.${P}-item-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media(hover:hover){
.${P}-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.${P}-item-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(217,45,32,.08))}
}
.${P}-root{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}
.${P}-mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;backdrop-filter:var(--dsw-mask-blur,blur(2px))}
.${P}-mask:after{content:"";position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.35));animation:${P}-enter var(--ds-transition-duration,150ms) var(--ds-ease-in-out,ease)}
.${P}-dialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(460px,100%);max-height:calc(100dvh - 48px);padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.24));color:var(--dsw-alias-label-primary,#16181d);font:inherit;animation:${P}-enter var(--ds-transition-duration,150ms) var(--ds-ease-in-out,ease)}
.${P}-dialog:focus{outline:none}
.${P}-content{display:flex;flex-direction:column;width:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.${P}-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 14px 12px 24px}
.${P}-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary,#16181d)}
.${P}-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border:1px solid transparent;border-radius:10px;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-close:disabled{opacity:.4;cursor:not-allowed}
.${P}-description{margin:0;padding:0 24px;font-size:14px;line-height:22px;font-weight:400;color:var(--dsw-alias-label-primary,#16181d)}
.${P}-body{display:flex;flex-direction:column;gap:12px;min-width:0;margin-top:20px;padding:0 24px}
.${P}-note{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-warning{display:flex;align-items:flex-start;gap:10px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-warning p{margin:0}
.${P}-warning svg{margin-top:2px;color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding:0 24px}
.${P}-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 14px;border:1px solid var(--dsw-alias-border-l4,#c9ccd4);border-radius:10px;background:transparent;cursor:pointer;font:inherit;font-size:12.5px;font-weight:600;line-height:1;white-space:nowrap;color:var(--dsw-alias-label-primary,#16181d);min-width:0}
.${P}-button:disabled{cursor:not-allowed;opacity:.55}
.${P}-button-outline{background:transparent;border-color:var(--dsw-alias-border-l4,#c9ccd4)}
.${P}-button-primary{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2a6df4) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2a6df4) 18%,transparent);color:var(--dsw-alias-brand-primary,#2a6df4)}
.${P}-button-delete:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d92d20) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d92d20) 16%,transparent);color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-field{box-sizing:border-box;width:100%;height:44px;padding:7px 14px;border:.5px solid var(--dsw-alias-border-l4,#c9ccd4);border-radius:var(--dsw-radius-lg,12px);background:transparent;outline:none;font:inherit;font-size:16px;line-height:22px;color:var(--dsw-alias-label-primary,#16181d)}
.${P}-field::placeholder{color:var(--dsw-alias-label-dimmed,#9aa0ae)}
.${P}-field:focus{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#2a6df4))}
.${P}-field:disabled{color:var(--dsw-alias-label-dimmed,#9aa0ae)}
.${P}-status{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-details{margin-top:2px}
.${P}-summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#5a6070);font-size:13px;line-height:20px}
.${P}-summary:hover{color:var(--dsw-alias-label-primary,#16181d)}
.${P}-list{display:flex;flex-direction:column;gap:4px;max-height:190px;overflow:auto;margin-top:8px;padding:8px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,#f6f7f9);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-row{display:flex;flex-direction:column;gap:1px;min-width:0}
.${P}-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary,#16181d);font-size:13px;line-height:18px}
.${P}-row-meta{color:var(--dsw-alias-label-tertiary,#7a8294);font-size:11px;line-height:16px}
.${P}-path{word-break:break-all}
.${P}-check{display:flex;align-items:flex-start;gap:10px;margin-top:2px;color:var(--dsw-alias-label-primary,#16181d);font-size:14px;line-height:22px;cursor:pointer}
.${P}-check input{flex:none;width:16px;height:16px;margin:3px 0 0;accent-color:var(--dsw-alias-button-primary-fill,#2a6df4);cursor:pointer}
.${P}-check input:disabled{cursor:default}
@media(hover:hover){
.${P}-button-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2a6df4) 28%,transparent)}
.${P}-button-outline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.${P}-button-delete:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d92d20) 24%,transparent)}
.${P}-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
}
@keyframes ${P}-enter{0%{opacity:0}to{opacity:1}}
@media (max-width:640px){.${P}-footer{padding:0 16px}.${P}-button{flex:1 1 auto;justify-content:center}.${P}-dialog{border-radius:14px}}
@media(prefers-reduced-motion:reduce){
.${P}-mask:after,.${P}-dialog{animation:none}
}
`

    /* ---------------------------------------------------------------- state */

    let pluginCtx = null
    let translate = (key) => key
    // Итог регистрации секции страницы плагина: показываем в карточке списка.
    let detailState = 'не регистрировали'

    const initialState = {
      open: false,
      step: 'confirm',
      target: null,
      info: null,
      draft: '',
      busy: false,
      error: null,
      deleteFiles: false,
      localOnly: false,
      relatedOpen: false,
      filesOpen: false,
    }

    let state = { ...initialState }
    const listeners = new Set()

    function getState() {
      return state
    }

    function patch(next) {
      state = { ...state, ...next }
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch (error) {
          console.error('[session-delete] state listener failed:', error)
        }
      }
    }

    function subscribeState(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }

    function usePluginStateSync() {
      return React.useSyncExternalStore(subscribeState, getState, getState)
    }

    function usePluginStateLegacy() {
      const [value, setValue] = React.useState(getState)
      React.useEffect(() => {
        setValue(getState())
        return subscribeState(() => setValue(getState()))
      }, [])
      return value
    }

    const usePluginState = typeof React.useSyncExternalStore === 'function'
      ? usePluginStateSync
      : usePluginStateLegacy

    /* -------------------------------------------------------------- actions */

    function openDialog(target) {
      patch({ ...initialState, open: true, target })
    }

    function closeDialog() {
      if (state.busy) return
      patch({ ...initialState })
    }

    function describeFailure(payload, status) {
      const code = payload !== null && typeof payload === 'object' && typeof payload.code === 'string' ? payload.code : ''
      if (code === 'session/active') return translate('error.active')
      if (code === 'session/not-found') return translate('error.notFound')
      if (code === 'request/invalid') return translate('error.invalid')
      const message = payload !== null && typeof payload === 'object' && typeof payload.message === 'string' && payload.message !== ''
        ? payload.message
        : `HTTP ${String(status)}`
      return translate('error.generic', { message })
    }

    async function postJson(endpoint, body) {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => null)
      return { response, payload }
    }

    /** Step one: ask the Host what this deletion would touch. */
    async function startInspection() {
      const target = state.target
      if (target === null || state.busy) return
      patch({ busy: true, error: null })
      try {
        const { response, payload } = await postJson(INSPECT_PATH, { sessionId: target.sessionId })
        if (response.ok && payload !== null && payload.ok === true) {
          const related = Array.isArray(payload.related) ? payload.related : []
          patch({
            busy: false,
            info: payload,
            step: related.length > 0 ? 'related' : 'word',
            relatedOpen: false,
            filesOpen: false,
            deleteFiles: false,
            error: null,
          })
          return
        }
        patch({ busy: false, error: describeFailure(payload, response.status) })
      } catch (error) {
        console.error('[session-delete] inspect request failed:', error)
        patch({ busy: false, error: translate('error.network') })
      }
    }

    /** Last step: perform the confirmed deletion. */
    async function confirmDelete() {
      const target = state.target
      if (target === null || state.busy) return
      patch({ busy: true, error: null })
      try {
        const { response, payload } = await postJson(DELETE_PATH, {
          sessionId: target.sessionId,
          confirm: CONFIRM_WORD,
          deleteFiles: state.deleteFiles === true,
          // Область удаления: по умолчанию расходится на другие устройства.
          localOnly: state.localOnly === true,
        })
        if (response.ok && payload !== null && payload.ok === true) {
          patch({ ...initialState })
          refreshSessions()
          return
        }
        patch({ busy: false, error: describeFailure(payload, response.status) })
      } catch (error) {
        console.error('[session-delete] delete request failed:', error)
        patch({ busy: false, error: translate('error.network') })
      }
    }

    /** Ask the Session Controller to re-read its durable list after a removal. */
    function refreshSessions() {
      if (pluginCtx === null) return
      const sessions = pluginCtx.get('sessions')
      if (sessions === undefined || sessions === null || typeof sessions.refresh !== 'function') return
      try {
        const pending = sessions.refresh()
        if (pending !== undefined && pending !== null && typeof pending.catch === 'function') {
          pending.catch((error) => console.warn('[session-delete] session list refresh failed:', error))
        }
      } catch (error) {
        console.warn('[session-delete] session list refresh failed:', error)
      }
    }


    /* -------------------------------------------------------------- entries */

    function SessionDeleteMenuItem(props) {
      const sessionId = props.sessionId
      const displayTitle = props.displayTitle ?? ''
      const [, setMenuOpen] = props.useMenuOpenState()
      return h('div', { className: `${P}-item-wrap` }, [
        h('div', { key: 'separator', className: `${P}-separator`, role: 'separator' }),
        h('button', {
          key: 'item',
          type: 'button',
          role: 'menuitem',
          className: `${P}-item ${P}-item-danger`,
          onClick: () => {
            setMenuOpen(false)
            openDialog({ sessionId, displayTitle })
          },
        }, [
          h('span', { key: 'icon', className: `${P}-item-icon` }, h(TrashIcon, { size: 14 })),
          h('span', { key: 'label', className: `${P}-item-label` }, translate('menu.delete')),
        ]),
      ])
    }

    function SessionDeleteDialog() {
      const current = usePluginState()
      if (current.open !== true || current.target === null) return null

      const t = translate
      const target = current.target
      const info = current.info
      const related = info !== null && Array.isArray(info.related) ? info.related : []
      // Субагенты исчезнут вместе с родителем: их количество показываем в
      // подтверждении, чтобы удаление группы не было неожиданностью.
      const childrenCount = related.filter((row) => row?.relation === 'child').length
      const files = info !== null && Array.isArray(info.files) ? info.files : []
      const busy = current.busy === true
      const typed = current.draft.trim().toLowerCase() === CONFIRM_WORD
      const errorNode = current.error === null
        ? null
        : h('p', { key: 'error', className: `${P}-error`, role: 'alert' }, current.error)

      const close = () => {
        closeDialog()
      }

      let title
      let description
      let body
      let footer

      if (current.step === 'related') {
        title = t('related.title')
        description = t('related.desc', { count: String(related.length) })
        body = [
          h('p', { key: 'note', className: `${P}-note` }, t('related.note')),
          childrenCount > 0
            ? h('p', { key: 'children', className: `${P}-error` }, t('related.children', { count: String(childrenCount) }))
            : null,
          h(RelatedList, {
            key: 'related',
            rows: related,
            open: current.relatedOpen === true,
            onToggle: (open) => patch({ relatedOpen: open }),
            t,
          }),
          errorNode,
        ]
        footer = [
          h(Button, { key: 'no', variant: 'outline', disabled: busy, onClick: close }, t('dialog.no')),
          h(Button, {
            key: 'yes',
            variant: 'primary',
            disabled: busy,
            onClick: () => patch({ step: 'word', error: null }),
          }, t('dialog.yes')),
        ]
      } else if (current.step === 'word') {
        const sessionTitle = info !== null && info.session !== undefined && typeof info.session.title === 'string'
          ? info.session.title
          : ''
        const shownTitle = sessionTitle !== '' ? sessionTitle : (target.displayTitle ?? '')
        title = t('dialog.confirmTitle')
        description = shownTitle === '' ? t('dialog.confirmDetailUntitled') : t('dialog.confirmDetail', { title: shownTitle })
        body = [
          h('div', { key: 'warning', className: `${P}-warning` }, [
            h(WarningIcon, { key: 'icon', size: 18 }),
            h('p', { key: 'prompt' }, t('dialog.typeWord', { word: CONFIRM_WORD })),
          ]),
          // «Вместе с N субагентами»: у родителя в подтверждении видно, что
          // удаляется вся группа, а не одна сессия.
          childrenCount > 0
            ? h('p', { key: 'children', className: `${P}-error`, 'data-children': String(childrenCount) }, t('related.children', { count: String(childrenCount) }))
            : null,
          h('input', {
            key: 'field',
            type: 'text',
            className: `${P}-field`,
            value: current.draft,
            placeholder: t('dialog.placeholder'),
            autoComplete: 'off',
            autoCapitalize: 'off',
            autoCorrect: 'off',
            spellCheck: false,
            autoFocus: true,
            'data-modal-autofocus': true,
            disabled: busy,
            onChange: (event) => patch({ draft: event.target.value, error: null }),
            onKeyDown: (event) => {
              if (event.key !== 'Enter' || event.shiftKey) return
              event.preventDefault()
              if (current.draft.trim().toLowerCase() === CONFIRM_WORD && !busy) {
                void confirmDelete()
              }
            },
          }),
          info !== null && info.live === true
            ? h('p', { key: 'live', className: `${P}-note` }, info.running === true
              ? t('session.runningNote')
              : t('session.liveNote'))
            : null,
          h('div', { key: 'scope', className: `${P}-scope` }, [
            h('p', { key: 'title', className: `${P}-status` }, t('dialog.scopeTitle')),
            h('label', { key: 'everywhere', className: `${P}-check` }, [
              h('input', {
                key: 'radio',
                type: 'radio',
                name: 'dshsd-scope',
                checked: current.localOnly !== true,
                disabled: busy,
                onChange: () => patch({ localOnly: false }),
              }),
              h('span', { key: 'text' }, t('dialog.scopeEverywhere')),
            ]),
            h('label', { key: 'local', className: `${P}-check` }, [
              h('input', {
                key: 'radio',
                type: 'radio',
                name: 'dshsd-scope',
                checked: current.localOnly === true,
                disabled: busy,
                onChange: () => patch({ localOnly: true }),
              }),
              h('span', { key: 'text' }, t('dialog.scopeLocal')),
            ]),
            h('p', { key: 'warning', className: `${P}-error` }, t('dialog.warning')),
          ]),
          files.length > 0 ? h('label', { key: 'check', className: `${P}-check` }, [
            h('input', {
              key: 'box',
              type: 'checkbox',
              checked: current.deleteFiles === true,
              disabled: busy,
              onChange: (event) => patch({ deleteFiles: event.target.checked }),
            }),
            h('span', { key: 'text' }, t('files.checkbox', { count: String(files.length) })),
          ]) : null,
          files.length > 0 ? h(FilesList, {
            key: 'files',
            files,
            open: current.filesOpen === true,
            onToggle: (open) => patch({ filesOpen: open }),
            t,
          }) : null,
          files.length > 0 && current.deleteFiles === true
            ? h('p', { key: 'risk', className: `${P}-error` }, t('files.risk'))
            : null,
          busy ? h('p', { key: 'status', className: `${P}-status`, role: 'status' }, t('dialog.deleting')) : null,
          errorNode,
        ]
        footer = [
          h(Button, { key: 'no', variant: 'outline', disabled: busy, onClick: close }, t('dialog.no')),
          h(Button, {
            key: 'yes',
            variant: 'outline',
            danger: true,
            disabled: busy || !typed,
            onClick: () => {
              void confirmDelete()
            },
          }, t('dialog.yes')),
        ]
      } else {
        title = t('dialog.title')
        description = t('dialog.question')
        body = [
          h('p', { key: 'note', className: `${P}-note` }, t('dialog.detail')),
          busy ? h('p', { key: 'status', className: `${P}-status`, role: 'status' }, t('dialog.checking')) : null,
          errorNode,
        ]
        footer = [
          h(Button, { key: 'no', variant: 'outline', disabled: busy, onClick: close }, t('dialog.no')),
          h(Button, {
            key: 'yes',
            variant: 'primary',
            disabled: busy,
            onClick: () => {
              void startInspection()
            },
          }, t('dialog.yes')),
        ]
      }

      return h(Modal, {
        open: true,
        onClose: close,
        closeLabel: t('dialog.close'),
        title,
        description,
        footer,
        busy,
      }, body)
    }

    /* ---------------------------------------------------------------- apply */

    function apply(ctx) {
      pluginCtx = ctx
      translate = ctx.locale.bind(NS)

      for (const [locale, dictionary] of Object.entries(dictionaries)) {
        ctx.effect(() => ctx.locale.register(NS, locale, dictionary), `session-delete: ${locale} dictionary`)
      }

      /* Re-render open surfaces with the new language; `translate` reads it live. */
      ctx.effect(() => ctx.locale.subscribe(() => patch({})), 'session-delete: locale changes')

      ctx.effect(() => {
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-session-delete'
        tag.dataset.pluginCss = 'dsh-session-delete/client.css'
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => {
          tag.remove()
        }
      }, 'session-delete: styles')

      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'session-delete.delete',
        order: 500,
      }, SessionDeleteMenuItem))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-delete.dialog',
        order: 1000,
      }, SessionDeleteDialog))
    }

      return {
        inject: ['slots', 'locale'],
        apply,
        // Крючок для headless-тестов диалога удаления: состояние и подсчёт
        // группы. На живое поведение не влияет.
        __test: {
          getState,
          setState: (next) => patch(next ?? {}),
          resetState: () => patch({ ...initialState }),
          relatedChildren: (related) => (Array.isArray(related) ? related.filter((row) => row?.relation === 'child').length : 0),
          relatedSummary: (related) => {
            const rows = Array.isArray(related) ? related : [];
            return {
              total: rows.length,
              children: rows.filter((row) => row?.relation === 'child').length,
              parents: rows.filter((row) => row?.relation === 'parent').length,
            };
          },
        },
      };
    })(require);

    exports.apply = (ctx) => {
      apply(ctx);
      try {
        deleteClient.apply(ctx);
      } catch (error) {
        console.error('[dsh-sessions] удаление сессий недоступно:', error);
      }
    };
    exports.inject = ['slots', 'locale'];
    exports.NS = NS;
    // Внутренний крючок для headless-тестов (`npm test`): позволяет отрисовать
    // список сессий с данными без настоящего React и сети. На поведение
    // интерфейса не влияет и ничего не регистрирует в DSH.
    exports.__test = {
      setSessionStates: (value) => {
        sessionStates.data = value ?? null;
        sessionStates.at = Date.now();
        for (const listener of sessionStates.listeners) listener();
      },
      readSessionStates: () => sessionStates.data,
      // Состояние host-части для тестов панели: в живом интерфейсе его
      // приносит опрос STATE_PATH (раз в 30 секунд).
      setHostState: (value) => {
        store.publish({ loading: false, data: value ?? null, error: '' });
      },
      readHostState: () => store.getSnapshot().data,
      // M4: отчёт онбординга и открытая карточка «Это новое устройство».
      // В живом интерфейсе отчёт приносит GET /api/dsh-sync/onboarding.
      setOnboarding: (value) => {
        store.publish({ onboarding: value ?? null });
      },
      readOnboarding: () => store.getSnapshot().onboarding,
      setOnboardingOpen: (value) => {
        store.publish({
          onboardingOpen: value === true,
          onboardingBusy: false,
          onboardingError: '',
          onboardingNotice: '',
          onboardingConfirm: '',
        });
      },
      readOnboardingOpen: () => store.getSnapshot().onboardingOpen === true,
      readOnboardingConfirm: () => store.getSnapshot().onboardingConfirm,
      // Действия шагов онбординга: только существующие маршруты плагина.
      runOnboardingAction: (route) => onboardingActions?.run?.(route),
      refreshOnboarding: () => onboardingActions?.refresh?.(),
      onboardingCounts: (report) => {
        const steps = Array.isArray(report?.steps) ? report.steps : [];
        return {
          ready: report?.ready === true,
          count: Number(report?.count ?? 0) || 0,
          warn: steps.filter((step) => step.status === 'warn').length,
          fail: steps.filter((step) => step.status === 'fail').length,
          todo: steps.filter((step) => step.status === 'todo').length,
        };
      },
      // Черновик настроек для headless-тестов перестроенной страницы: бейдж
      // «есть изменения» и кнопка «Сохранить» рядом с полями.
      setDraft: (patch) => {
        draftOverride = { ...(draftOverride ?? {}), ...(patch ?? {}) };
        touchedOverride = true;
        store.notify();
      },
      resetDraft: () => {
        draftOverride = null;
        touchedOverride = false;
        store.notify();
      },
      readDraftOverride: () => draftOverride,
      // Статусы резервного канала и человеческие тексты ошибок сверки.
      reserveStatusOf,
      reserveErrorText,
      reserveStatusLabel: (payload) => reserveStatusOf(payload).label,
      // Полоса прогресса полной сверки резерва: для headless-тестов рендера
      // (N из M файлов, X из Y МБ, текущий файл, кнопка «Отменить»).
      ReserveProgress: (props) => (typeof reserveProgressComponent === 'function' ? reserveProgressComponent(props ?? {}) : null),
      storageDirtyOf,
      // План «Проверить» для тестов карточки: в живом интерфейсе его приносит
      // маршрут /api/dsh-sync/plan по кнопке.
      setPlan: (value) => {
        store.publish({ plan: value ?? null });
      },
      readPlan: () => store.getSnapshot().plan,
      // Состояние обновления для headless-тестов плашки: в живом интерфейсе его
      // приносит маршрут /api/dsh-sync/update, значение null — «ещё не проверено».
      setUpdateState: (value) => {
        updateOverride = value ?? null;
      },
      readUpdateState: () => updateOverride,
      // Отчёт «Найти дубли» для тестов карточки: в живом интерфейсе его
      // приносит маршрут /api/dsh-sync/duplicates по кнопке.
      setDuplicates: (value) => {
        store.publish({ duplicates: value ?? null });
      },
      readDuplicates: () => store.getSnapshot().duplicates,
      setTombstones: (value) => {
        tombstonesState.data = value ?? null;
        tombstonesState.at = Date.now();
        for (const listener of tombstonesState.listeners) listener();
      },
      readTombstones: () => tombstonesState.data,
      requestSessionStatesRefresh,
      sessionLabel,
      shortSessionId,
      badgeOf,
      SESSION_BADGES,
      INDICATOR_STATES,
      INDICATOR_COLORS,
      indicatorStateOf,
      indicatorTip,
      lastErrorLine,
      outboxCount,
      formatBytesShort,
      SessionSyncIndicator,
      SyncDot,
      // Переключатель режима в шапке сессии: для headless-тестов рендера
      // (меню, подтверждение и тост «Отменить» без настоящего React).
      SessionModeToggle,
      SessionModeMenu,
      LocalOnlyToast,
      DELETED_REASON_LABELS,
      DELETED_BY_LABELS,
      // Группы «родитель + субагенты»: сводка для шапки, строки с вложенностью,
      // счётчик и диалог удаления (подтверждение с числом субагентов).
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      // M6: правила сессий — данные сводки и проверки, компоненты и чистые
      // помощники для headless-тестов рендера и тела POST.
      setSessionRules: (value) => {
        rulesState.data = value ?? null;
        rulesState.at = Date.now();
        for (const listener of rulesState.listeners) listener();
      },
      readSessionRules: () => rulesState.data,
      setRulesVerify: (value) => {
        rulesVerify.data = value ?? null;
        rulesVerify.at = Date.now();
        for (const listener of rulesState.listeners) listener();
      },
      readRulesVerify: () => rulesVerify.data,
      verifyRules,
      SessionRulesPanel,
      SessionRulesDialog,
      SessionRulesDialogHost,
      SessionRulesMenuItem,
      SessionMenuItems,
      openRulesDialog,
      closeRulesDialog,
      ShieldIcon,
      RULE_PRESETS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      RULE_SOURCE_LABELS,
      RULES_VERIFY_BUCKETS,
      formatMbValue,
      rulesRowOf,
      rulesIdsOf,
      rulesFilterRows,
      rulesVisibleRows,
      rulesRowTitle,
      emptyRuleDraft,
      draftFromRule,
      buildRulePayload,
      deleteDialog: deleteClient.__test,
    };
    return module.exports;
  },
});