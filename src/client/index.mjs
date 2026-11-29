/**
 * Browser half of `dsh-sync`.
 *
 * Карточка на странице «Плагины» в настройках: проверка окружения, поля для
 * адреса зеркала и пути к проекту, кнопка синхронизации и отчёт о последнем
 * запуске. Все действия идут через host-маршруты `/api/dsh-sync/*`; токены в
 * браузер не попадают.
 *
 * Исходники: src/client/{constants,api,format,locale,styles,icons,primitives,store,sessions,rules,deleted,delete-plugin,profile,sync-card,modes}.mjs.
 * Сборка: node tools/build-client.mjs; client.js не править вручную.
 */
import { NS, STATE_PATH, CONFIG_PATH, RUN_PATH, LOCAL_ONLY_MIGRATION_PATH, PROFILE_APPLY_PATH, ONBOARDING_PATH } from './constants.mjs';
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
import { makeRules } from './rules.mjs';
import { makeDeleted } from './deleted.mjs';
import { createDeletePlugin } from './delete-plugin.mjs';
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
    // Button/Modal/RelatedList/FilesList и иконки удаления переехали в
    // delete-plugin.mjs: модуль создаёт свои примитивы в своей области видимости.
    const { ToggleIcon, CollapsedItem } = primitives;
    const { CloudModeIcon, LocalModeIcon, ShieldIcon } = icons;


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

    // rules.mjs: панель и модалка правил сессий. Пункт меню «Режим» создаёт
    // makeModes ниже, поэтому SessionMenuItems получает его ленивым геттером.
    let sessionSyncMenuItem = null;
    const {
      SessionRulesPanel,
      SessionRulesDialog,
      SessionRulesDialogHost,
      SessionRulesMenuItem,
      SessionMenuItems,
      useSessionRules,
      verifyRules,
      rulesState,
      rulesVerify,
      rulesRowOf,
      rulesIdsOf,
      rulesFilterRows,
      rulesVisibleRows,
      rulesRowTitle,
      emptyRuleDraft,
      draftFromRule,
      buildRulePayload,
      openRulesDialog,
      closeRulesDialog,
      RULE_PRESETS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      RULE_SOURCE_LABELS,
      RULES_VERIFY_BUCKETS,
    } = makeRules({
      h,
      React,
      S,
      ShieldIcon,
      createPortal,
      getSessionSyncMenuItem: () => sessionSyncMenuItem,
    });
    // deleted.mjs: секция «Удалённые» — надгробия, карантин, восстановление.
    const { DeletedSection } = makeDeleted({
      h,
      React,
      S,
      useTombstones,
      refreshTombstones,
      refreshSessionStates,
      DELETED_REASON_LABELS,
      DELETED_BY_LABELS,
      quarantineLabel,
      sessionLabel,
    });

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
    // Пункт «Режим» нужен SessionMenuItems из rules.mjs: связываем после makeModes.
    sessionSyncMenuItem = SessionSyncMenuItem;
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



    // M6: правила сессий — в rules.mjs, секция «Удалённые» — в deleted.mjs:
    // фабрики вызваны выше, здесь остаются склейка и apply(ctx).

    // Встроенный плагин удаления сессий — отдельный модуль delete-plugin.mjs:
    // фабрика получает loader-require и держит свой React, portal и состояние.
    const deleteClient = createDeletePlugin(require);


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