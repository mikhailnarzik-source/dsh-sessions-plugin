/**
 * Browser half of `dsh-sync`.
 *
 * Карточка на странице «Плагины» в настройках: проверка окружения, поля для
 * адреса зеркала и пути к проекту, кнопка синхронизации и отчёт о последнем
 * запуске. Все действия идут через host-маршруты `/api/dsh-sync/*`; токены в
 * браузер не попадают.
 *
 * Исходники: src/client/{constants,api,format,locale,styles,icons,primitives,
 * labels,store,sessions,rules,delete-plugin,profile,sync-card,modes,
 * runtime,shell,sections,test-api}.mjs. index.mjs — только loader, сборка
 * фабрик, регистрации слотов и экспорт __test; client.js не править вручную.
 */
import { NS } from './constants.mjs';
import { en, ru } from './locale.mjs';
import { BASE_CSS } from './styles.mjs';
import { makeSyncCard } from './sync-card.mjs';
import { makeRuntime } from './runtime.mjs';
import { makeShell } from './shell.mjs';
import { makeSections } from './sections.mjs';
import { makeTestApi } from './test-api.mjs';
import { makeStartupBanner } from './startup-banner.mjs';
import { makeContextMeter } from './context-meter.mjs';

// Собственная панель плагина в левой панели: ключ main-панели и id строки
// обязаны совпадать, иначе клик не найдёт страницу. id в состоянии видимости
// dsh-polish — короткий ('dsh-sessions'), без префикса 'plugin-'.
const PANEL_ID = 'plugin-dsh-sessions';
const PANEL_SHORT_ID = 'dsh-sessions';
const PANEL_ORDER = 6;
// Старые ключи main оставлены для совместимости: по ним могли открывать
// страницу DSH прошлых версий. Строку левой панели даёт только PANEL_ID.
const LEGACY_PANEL_KEYS = ['dsh-sessions', 'dsh-sync'];
const PANEL_VISIBILITY_KEY = 'dsh-polish:panel-visibility';
const PANELS_CHANGED_EVENT = 'dsh-polish:panels-changed';

function readPanelState() {
  try {
    const raw = globalThis.localStorage?.getItem(PANEL_VISIBILITY_KEY);
    if (raw === null || raw === undefined || raw === '') return null;
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const ids = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []);
    return { visible: ids(parsed.visible), pinned: ids(parsed.pinned), known: ids(parsed.known) };
  } catch {
    return null;
  }
}

/**
 * Закреплена ли панель синхронизации. Состояния ещё нет — панель видна и
 * закреплена (как у dsh-polish для новой панели); id вне `known` — тоже.
 * Выключенная панель (`visible` без id) строку не получает.
 */
function isPanelPinned() {
  const state = readPanelState();
  if (state === null) return true;
  const known = state.known.length > 0 ? state.known : [...state.visible, ...state.pinned];
  if (!known.includes(PANEL_SHORT_ID)) return true;
  if (!state.pinned.includes(PANEL_SHORT_ID)) return false;
  return state.visible.length === 0 || state.visible.includes(PANEL_SHORT_ID);
}

window.__ModuleLoader__.load({
  id: 'dsh-sessions',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');
    const h = React.createElement;
    const { createPortal } = require('react-dom');
    // Подмены для headless-тестов (`__test`): в живом интерфейсе всегда пусты.
    const hooks = {
      draft: null,
      touched: false,
      update: null,
      reserveProgress: null,
      onboarding: null,
      // Компонент кнопок в подвале панели: подставляется в apply, чтобы
      // headless-тесты могли отрисовать его без настоящего слота.
      footerActions: null,
    };
    // Базовые слои: стили и тема, store, сессии, профиль, правила,
    // режимы, встроенный плагин удаления и действия страницы (вне ctx).
    const runtime = makeRuntime({ h, React, createPortal, require });
    const StartupBanner = makeStartupBanner({ h, React, createPortal });
    const ContextMeter = makeContextMeter({ h, React });
    const { S, store, labels, sessions, profile, rules, modes, deleteClient, icons, actions } = runtime;
    const { CollapsedItem } = runtime;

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
      hooks.onboarding = actions.onboarding;
      // Состояние регистрации секции на странице плагина (для отладки/тестов).
      let detailState = 'не зарегистрирована';

      // Состояние нужно и в панели, а не только на открытой странице плагина:
      // опрашиваем его сами, иначе строка в подвале всегда видит пустоту.
      try {
        ctx.effect(() => {
          let stopped = false;
          let timer;

          const tick = async () => {
            if (stopped) return;
            await actions.refresh();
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

      // Каркас страницы: секции-карточки, аккордеоны, шапка (shell.mjs).
      const shell = makeShell({ h, React, S, t, refresh: actions.refresh, CollapsedItem, labels });

      // Взаимные ссылки: карточке нужен блок конфликтов из sections.mjs, а
      // странице — сама карточка. Форвардеры разрешают ссылку в момент рендера.
      let SyncCardImpl = null;
      const SyncCardSlot = (props) => (SyncCardImpl ? h(SyncCardImpl, props) : null);
      const ConflictsSlot = (props) => h(sections.ConflictsSection, props);

      // Карточка синхронизации, онбординг и строка подвала живут в
      // sync-card.mjs: фабрика получает React/h, стили и компоненты apply(ctx).
      const { SyncCard, ReserveProgress } = makeSyncCard({
        h,
        React,
        S,
        CollapsedItem,
        useSnapshot: store.useSnapshot,
        themeScheme: runtime.themeScheme,
        lastErrorLine: sessions.lastErrorLine,
        outboxCount: sessions.outboxCount,
        SessionGroupsCounter: sessions.SessionGroupsCounter,
        ProfileLayerSection: profile.ProfileLayerSection,
        SessionModesSection: modes.SessionModesSection,
        SessionRulesPanel: rules.SessionRulesPanel,
        Card: shell.Card,
        Collapsible: shell.Collapsible,
        PlanBucket: shell.PlanBucket,
        ReserveStatusBadge: shell.ReserveStatusBadge,
        SaveBadge: shell.SaveBadge,
        SaveRow: shell.SaveRow,
        SectionAccordion: shell.SectionAccordion,
        SyncProgress: shell.SyncProgress,
        ConflictsSection: ConflictsSlot,
        t,
        publish,
        refresh: actions.refresh,
        run: actions.run,
        runPlan: actions.runPlan,
        save: actions.save,
        setAutoSync: actions.setAutoSync,
        refreshOnboarding: actions.refreshOnboarding,
        runOnboardingAction: actions.runOnboardingAction,
        copyOnboardingCommand: actions.copyOnboardingCommand,
        labels,
        cardHooks: {
          draft: () => hooks.draft,
          touched: () => hooks.touched,
          update: () => hooks.update,
        },
      });
      hooks.reserveProgress = ReserveProgress;

      // Страница пункта панели и всплывающие слои — sections.mjs.
      const sections = makeSections({
        h,
        React,
        S,
        createPortal,
        t,
        useSnapshot: store.useSnapshot,
        run: actions.run,
        runPlan: actions.runPlan,
        cancelRun: actions.cancelRun,
        resolveConflict: actions.resolveConflict,
        publish,
        refresh: actions.refresh,
        SyncCard: SyncCardSlot,
        SyncPageHeader: shell.SyncPageHeader,
        ProgressRow: shell.ProgressRow,
        BrowserSettingsBridge: profile.BrowserSettingsBridge,
        SessionRulesDialogHost: rules.SessionRulesDialogHost,
        labels,
      });
      SyncCardImpl = SyncCard;
      const { SyncPanel, SyncSidebarIcon, SyncHeaderBadge, DetailSection, SyncFooterActions } = sections;
      const { ErrorBoundary } = shell;
      const { SessionSyncIndicator } = sessions;
      const { SessionMenuItems } = rules;
      const { SessionModeToggle } = modes;
      // Компонент подвала доступен headless-тестам (__test.SyncFooterActions),
      // но в подвал не регистрируется: автосинхронизация работает сама, а ручные
      // «Проверить / Отправить / Принять» остались на странице синхронизации.
      hooks.footerActions = SyncFooterActions;

      // На странице плагина карточка не нужна: менеджер показывает описание, а
      // настройки живут в карточке своего плагина в списке. Иначе одна и та же
      // секция появляется на странице каждого установленного плагина.

      // Пункт в левой панели (рядом с «Расходами» и «Плагинами») и его страница:
      // пара slots.main + sidebar.panellist — тот же приём, что у других плагинов.
      // Страница регистрируется всегда (панель доступна из «Плагинов»), строка —
      // только пока закреплена: это состояние ведёт dsh-polish.
      try {
        ctx.slots.inject('main', () => {
          const SafePanel = () => h(ErrorBoundary, null, h(SyncPanel))
          ctx.slots.register({ name: 'main', key: PANEL_ID }, SafePanel)
          for (const key of LEGACY_PANEL_KEYS) ctx.slots.register({ name: 'main', key }, SafePanel)
        });
      } catch (error) {
        console.error('[dsh-sync] страница панели недоступна:', error);
      }

      // Строка левой панели: появляется/исчезает по общему состоянию
      // dsh-polish, поэтому регистрация динамическая и снимается через disposer.
      let disposePanelRow = null;
      const unregisterPanelRow = () => {
        const dispose = disposePanelRow;
        disposePanelRow = null;
        if (typeof dispose !== 'function') return;
        try {
          dispose();
        } catch (error) {
          console.error('[dsh-sync] не удалось снять строку левой панели:', error);
        }
      };
      const registerPanelRow = () => {
        if (disposePanelRow !== null) return;
        try {
          const dispose = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: PANEL_ORDER,
            label: () => 'Синхронизация сессий',
            locale: NS,
          }, SyncSidebarIcon));
          disposePanelRow = typeof dispose === 'function' ? dispose : () => {};
        } catch (error) {
          console.error('[dsh-sync] пункт в левой панели недоступен:', error);
        }
      };
      const syncPanelRow = () => {
        if (isPanelPinned()) registerPanelRow();
        else unregisterPanelRow();
      };
      syncPanelRow();

      // dsh-polish шлёт событие после каждого изменения видимости/закрепления.
      const onPanelsChanged = () => syncPanelRow();
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener(PANELS_CHANGED_EVENT, onPanelsChanged);
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener(PANELS_CHANGED_EVENT, onPanelsChanged);
          }
          unregisterPanelRow();
        }, 'dsh-sync: panel row');
      }

      // Индикатор перед названием сессии: облако/монитор по макету.
      try {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-sync.startup',
          order: 200,
        }, StartupBanner));
      } catch (error) {
        console.error('[dsh-sync] плашка стартовой сверки недоступна:', error);
      }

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
      try {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'dsh-sync-context',
          order: 82,
          inject: (sessionId) => ({ sessionId: String(sessionId ?? '') }),
        }, ContextMeter));
      } catch (error) {
        console.error('[dsh-sync] индикатор контекста недоступен:', error);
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
    exports.__test = makeTestApi({ store, hooks, labels, sessions, rules, modes, icons, deleteClient, actions });
    return module.exports;
  },
});
