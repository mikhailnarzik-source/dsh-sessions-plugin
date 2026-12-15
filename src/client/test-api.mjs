/**
 * exports.__test — внутренние крючки для headless-тестов (npm test).
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 5). Крючки позволяют
 * отрисовать компоненты и подменить состояние без настоящего React и сети; в
 * живом интерфейсе ничего не регистрируют. Ссылки на состояние (store/сессии/
 * правила/режимы) и hooks-подмены приходят из index.mjs аргументами.
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
import { shortSessionId, formatBytesShort, formatMbValue } from './format.mjs';
import { automationStateLine, formatRetryDelay, reserveStatusOf, reserveErrorText, storageDirtyOf, automationDirtyOf, secondaryDirtyOf, draftFromConfig, clampRetentionDays, clampBlankQuarantineHours, TABS } from './sync-card.mjs';
import { conflictActionNeedsConfirm, conflictKeyOf, conflictKindLabel, conflictResolutionLabel } from './sections.mjs';
import { summarizePlan, summarizeSync, syncProjectLines, skipReasonsOf, skipReasonsText, SYNC_REASON_HINT } from './sync-summary.mjs';
import { NOTIFY_PUSH_ROUTE, alertPushPayload, pushSyncAlert, resetAlertPushMemory } from './notify.mjs';

/** Собрать объект exports.__test из ссылок модулей и hooks-подмен. */
export function makeTestApi({ store, hooks, labels, sessions, rules, modes, icons, deleteClient, actions }) {
  // Ссылки на состояние и компоненты сессий/правил/режимов.
  const {
    sessionStates,
    tombstonesState,
    requestSessionStatesRefresh,
    sessionLabel,
    badgeOf,
    INDICATOR_STATES,
    INDICATOR_COLORS,
    indicatorTitleOf,
    indicatorStateOf,
    indicatorTip,
    indicatorTipLines,
    indicatorTipId,
    shortIndicatorMoment,
    placeIndicatorTip,
    indicatorPanelBounds,
    computeIndicatorTipBox,
    lastErrorLine,
    outboxCount,
    quarantineLabel,
    sessionGroupSummary,
    sessionGroupRows,
    SessionGroupsCounter,
    SessionSyncIndicator,
    SyncDot,
  } = sessions;
  const {
    rulesState,
    rulesVerify,
    verifyRules,
    SessionRulesPanel,
    SessionRulesDialog,
    SessionRulesDialogHost,
    SessionRulesMenuItem,
    SessionMenuItems,
    openRulesDialog,
    closeRulesDialog,
    RULE_PRESET_FIELDS,
    RULE_PRESET_ORDER,
    RULE_FILTERS,
    rulePresetLabel,
    rulePresetHint,
    ruleSourceLabel,
    RULES_VERIFY_BUCKETS,
    rulesRowOf,
    rulesIdsOf,
    rulesFilterRows,
    rulesVisibleRows,
    rulesRowTitle,
    emptyRuleDraft,
    draftFromRule,
    buildRulePayload,
  } = rules;
  const { SessionModeToggle, SessionModeMenu, LocalOnlyToast } = modes;
  const { ShieldIcon } = icons;

  return {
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
      runOnboardingAction: (route) => hooks.onboarding?.run?.(route),
      refreshOnboarding: () => hooks.onboarding?.refresh?.(),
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
        hooks.draft = { ...(hooks.draft ?? {}), ...(patch ?? {}) };
        hooks.touched = true;
        store.notify();
      },
      resetDraft: () => {
        hooks.draft = null;
        hooks.touched = false;
        store.notify();
      },
      // Черновик, совпадающий с сохранёнными настройками: нужен стенду, чтобы
      // показать поле с реальным сохранённым значением и без бейджа «изменено».
      setDraftSaved: (patch) => {
        hooks.draft = { ...(hooks.draft ?? {}), ...(patch ?? {}) };
        hooks.touched = false;
        store.notify();
      },
      readDraftOverride: () => hooks.draft,
      // Статусы резервного канала и человеческие тексты ошибок сверки.
      // Подписи статусов — из словаря /state: биндим помощник к снимку store.
      reserveStatusOf: (payload) => reserveStatusOf(payload, labels),
      reserveStatusOfWith: (payload, customLabels) => reserveStatusOf(payload, customLabels),
      reserveErrorText,
      // Машина состояний автоматизации: строка панели и «повтор через X».
      automationStateLine,
      formatRetryDelay,
      // Центр конфликтов: подписи видов и разрешений для headless-тестов.
      conflictKindLabel,
      conflictResolutionLabel,
      conflictActionNeedsConfirm,
      conflictKeyOf,
      // Полоса прогресса полной сверки резерва: для headless-тестов рендера
      // (N из M файлов, X из Y МБ, текущий файл, кнопка «Отменить»).
      ReserveProgress: (props) => (typeof hooks.reserveProgress === 'function' ? hooks.reserveProgress(props ?? {}) : null),
      // Кнопки ручного обмена в подвале левой панели: компонент создаётся в
      // apply (makeSections), тесты рисуют его с wide true/false без слота.
      SyncFooterActions: (props) => (typeof hooks.footerActions === 'function' ? hooks.footerActions(props ?? {}) : null),
      // Итог последнего ручного действия и busy для тестов карточки и подвала:
      // в живом интерфейсе их публикуют actions.run/runPlan.
      setSyncResult: (value) => {
        store.publish({ syncResult: value ?? null });
      },
      // Ручной обмен и его отмена: тесты подменяют fetch и проверяют, что
      // «Отменить» снимает ожидание, а не оставляет панель в «Выполняется…».
      actionRun: (action, extra) => actions?.run?.(action ?? 'sync', extra ?? {}),
      actionRunPlan: () => actions?.runPlan?.(),
      actionCancelRun: () => actions?.cancelRun?.(),
      readRunCanCancel: () => store.getSnapshot().runCanCancel === true,
      readSyncBusy: () => store.getSnapshot().busy ?? '',
      readSyncNotice: () => store.getSnapshot().notice ?? '',
      // Сводка плана «Проверить» из сырого ответа /plan: тесты проверяют, что
      // «к отправке» считается по pushCounts, а pull-only идёт в пояснение.
      summarizePlan,
      // Задача 45: сводка push с причинами («отправлено X из N · пропущено …»),
      // строки по проектам и текст причин — тесты U1–U4.
      summarizeSync,
      syncProjectLines,
      skipReasonsOf,
      skipReasonsText,
      SYNC_REASON_HINT,
      readSyncResult: () => store.getSnapshot().syncResult,
      setSyncBusy: (value) => {
        store.publish({ busy: typeof value === 'string' ? value : '' });
      },
      storageDirtyOf,
      automationDirtyOf,
      secondaryDirtyOf,
      TABS,
      // Вкладки страницы: тесты могут переключить активную вкладку через store.
      selectTab: (id) => store.publish({ syncTab: id, syncFocus: '' }),
      readActiveTab: () => store.getSnapshot().syncTab ?? 'overview',
      setSyncFocus: (value) => store.publish({ syncFocus: value ?? '' }),
      // P1: чистый черновик «Хранилища» из /state — backend webdav/yandex не
      // схлопывается в git, секретов в черновике нет (только флаги).
      draftFromConfig,
      // «Хранить вложения в облаке (дней)»: clamp 0–3650 для headless-тестов поля.
      clampRetentionDays,
      // P1-4: «Убирать пустые сессии через (часов)» — clamp 0–8760.
      clampBlankQuarantineHours,
      // План «Проверить» для тестов карточки: в живом интерфейсе его приносит
      // маршрут /api/dsh-sync/plan по кнопке.
      setPlan: (value) => {
        store.publish({ plan: value ?? null });
      },
      readPlan: () => store.getSnapshot().plan,
      // Состояние обновления для headless-тестов плашки: в живом интерфейсе его
      // приносит маршрут /api/dsh-sync/update, значение null — «ещё не проверено».
      setUpdateState: (value) => {
        hooks.update = value ?? null;
      },
      readUpdateState: () => hooks.update,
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
      // Словари подписей «код → подпись/тон» из host-части (/state.labels).
      // Тесты проверяют рендер из снимка и fallback на неизвестный код.
      labels,
      labelOf: (group, code, fallback) => labels.labelOf(group, code, fallback),
      toneOf: (group, code) => labels.toneOf(group, code),
      INDICATOR_STATES,
      INDICATOR_COLORS,
      indicatorTitleOf,
      indicatorStateOf,
      indicatorTip,
      indicatorTipLines,
      indicatorTipId,
      shortIndicatorMoment,
      placeIndicatorTip,
      indicatorPanelBounds,
      computeIndicatorTipBox,
      lastErrorLine,
      outboxCount,
      quarantineLabel,
      formatBytesShort,
      SessionSyncIndicator,
      SyncDot,
      // Переключатель режима в шапке сессии: для headless-тестов рендера
      // (меню, подтверждение и тост «Отменить» без настоящего React).
      SessionModeToggle,
      SessionModeMenu,
      LocalOnlyToast,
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
      RULE_PRESET_FIELDS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      rulePresetLabel,
      rulePresetHint,
      ruleSourceLabel,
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
      // A4: уведомления об ошибках синхронизации через dsh-notify. Тесты
      // подменяют fetch и проверяют: один POST на алерт, дедупликация по `at`,
      // notify=false, повтор после 500 и молчание для pendingAlert.
      NOTIFY_PUSH_ROUTE,
      alertPushPayload,
      pushSyncAlert,
      resetAlertPushMemory,
      // Опрос состояния как в живом интерфейсе: проверяет, что записанный
      // алерт из /state сам уходит в dsh-notify (refresh вызывается таймером).
      refreshState: () => actions?.refresh?.(),
  };
}
