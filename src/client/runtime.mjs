/**
 * Базовые слои клиента: тема и стили, store, сессии, профиль, правила,
 * Режимы, встроенный плагин удаления и действия страницы.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 5). Фабрика makeRuntime
 * получает React/h/createPortal и loader-require из index.mjs; действия
 * (refresh/save/run/онбординг) живут здесь же, потому что не зависят от ctx.
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
import { STATE_PATH, CONFIG_PATH, RUN_PATH, PLAN_PATH, CONFLICTS_RESOLVE_PATH, LOCAL_ONLY_MIGRATION_PATH, PROFILE_APPLY_PATH, ONBOARDING_PATH } from './constants.mjs';
import { post, get, explain, TIMEOUT_STATE_MS, TIMEOUT_RUN_MS } from './api.mjs';
import { pushSyncAlert } from './notify.mjs';
import { summarizeSync, summarizePlan } from './sync-summary.mjs';
import { makeStyles } from './styles.mjs';
import { makeIcons } from './icons.mjs';
import { makePrimitives } from './primitives.mjs';
import { makeStore } from './store.mjs';
import { makeLabels } from './labels.mjs';
import { makeSessions } from './sessions.mjs';
import { makeProfile } from './profile.mjs';
import { makeRules } from './rules.mjs';
import { makeModes } from './modes.mjs';
import { createDeletePlugin } from './delete-plugin.mjs';

/**
 * Действия страницы и карточки: чтение /state, сохранение настроек, запуск
 * синхронизации и шаги онбординга. Маршруты — host-части /api/dsh-sync/*.
 */
function makeActions({ publish, store, refreshSessionStates }) {
      /**
       * Активный ручной обмен: позволяет отменить ОЖИДАНИЕ ответа кнопкой.
       * Host-синхронизация при этом не прерывается (это отдельный процесс) —
       * UI честно говорит, что состояние обновится после её завершения.
       */
      let activeRun = null;
      const beginRun = (busy) => {
        const controller = new AbortController();
        activeRun = controller;
        publish({ busy, runCanCancel: true, notice: '', error: '', syncResult: null });
        return controller;
      };
      const endRun = (controller) => {
        if (activeRun === controller) activeRun = null;
        publish({ runCanCancel: false });
      };
      /**
       * «Отменить» ручной обмен: останавливаем только ожидание в браузере.
       * Возвращает true, если что-то ждали.
       */
      const cancelRun = () => {
        if (activeRun === null) return false;
        const controller = activeRun;
        activeRun = null;
        controller.abort();
        publish({
          busy: '',
          runCanCancel: false,
          error: '',
          notice: 'Ожидание остановлено. Синхронизация может продолжаться на сервере — панель обновится, когда он закончит.',
          syncResult: null,
        });
        return true;
      };

      const refresh = async () => {
        try {
const data = await post(STATE_PATH, {}, { timeoutMs: TIMEOUT_STATE_MS });
publish({ data, loading: false, error: data?.ok === false ? String(data.message ?? '') : '' });
const current = store.getSnapshot();
const secondaryRunning = data?.secondary?.init?.running === true || data?.secondary?.status?.running === true;
if (current.busy === 'secondary-init' && secondaryRunning !== true) {
const status = data?.secondary?.status;
const finishedNotice = typeof status?.message === 'string' && status.message !== ''
? status.message
: 'Полная сверка резерва завершена';
publish({
busy: '',
notice: finishedNotice,
error: status?.ok === false
? (typeof status?.hint === 'string' && status.hint !== '' ? status.hint : (typeof status?.message === 'string' ? status.message : ''))
: '',
});
}
// A4: записанный алерт синхронизации уходит в общий канал dsh-notify —
          // один раз на алерт, без спама. Ошибки канала здесь не показываем:
          // уведомление вспомогательное, состояние панели важнее.
          void pushSyncAlert(data);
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
      onboardingNotice: 'Убрать облачные копии локальных сессий? Копии будут удалены безвозвратно, сами сессии останутся локальными. Нажмите кнопку ещё раз для подтверждения.',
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
            const result = await post(RUN_PATH, { action: 'sync' }, { timeoutMs: TIMEOUT_RUN_MS });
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

      /**
       * Разрешение конфликта из центра конфликтов: 'local' | 'remote' | 'fork'.
       * Ответ host-части несёт свежий снимок inbox — сразу публикуем его в
       * store, чтобы блок в панели обновился без ожидания опроса /state.
       * Возвращает ответ host-части (или null при сетевой ошибке).
       */
      const resolveConflict = async (item, resolution) => {
        const id = String(item?.id ?? '');
        const projectId = String(item?.projectId ?? '');
        const choice = ['local', 'remote', 'fork'].includes(resolution) ? resolution : '';
        if (id === '' || choice === '') return null;
        publish({ busy: `conflict:${id}`, conflictsNotice: '', conflictsError: '' });
        try {
          const result = await post(CONFLICTS_RESOLVE_PATH, { id, projectId, resolution: choice });
          if (result?.ok === true) {
            publish({
              busy: '',
              conflictsNotice: result.message || 'Конфликт разрешён.',
              conflictsError: '',
            });
          } else {
            publish({
              busy: '',
              conflictsNotice: '',
              conflictsError: result?.message ?? 'Не удалось разрешить конфликт.',
            });
          }
          // Состояние панели (счётчик и бейдж строки) перечитываем из /state.
          await refresh();
          await refreshSessionStates(true);
          return result;
        } catch (error) {
          publish({ busy: '', conflictsNotice: '', conflictsError: `Не удалось разрешить конфликт: ${explain(error)}` });
          return null;
        }
      };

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

      /** Быстрый тумблер автосинхронизации: host меняет только autoSync.enabled. */
      const setAutoSync = async (enabled) => {
        publish({ busy: 'autoSync', notice: '', error: '' });
        try {
          const data = await post(CONFIG_PATH, { autoSyncEnabled: enabled === true });
          publish({
            data,
            busy: '',
            notice: enabled === true ? 'Автосинхронизация включена' : 'Автосинхронизация выключена',
            error: '',
          });
          return true;
        } catch (error) {
          publish({ busy: '', notice: '', error: `Не удалось переключить автосинхронизацию: ${explain(error)}` });
          return false;
        }
      };

      /**
       * Запуск обмена: push/pull/sync. Рядом с notice/error публикуется
       * компактная сводка `syncResult` — её показывают верхний блок «Ручная
       * синхронизация» и кнопки в подвале левой панели (итог + «Повторить»).
       * Возвращает ответ host-части (или null при сетевой ошибке).
       */
      const run = async (action, extra = {}) => {
        const controller = beginRun(action);
        try {
          const result = await post(RUN_PATH, { action, ...extra }, {
            timeoutMs: TIMEOUT_RUN_MS,
            signal: controller.signal,
          });
          const summary = summarizeSync(action, result);
          if (result?.ok === true) {
            publish({ busy: '', notice: result.message || 'Готово', syncResult: summary });
          } else {
            publish({ busy: '', error: result?.message ?? 'Синхронизация не удалась', syncResult: summary });
          }
          await refresh();
          return result;
        } catch (error) {
          if (error?.code === 'request/cancelled') {
            // Отмену ожидания уже показал cancelRun — ошибки нет.
            return null;
          }
          const message = `Синхронизация не удалась: ${explain(error)}`;
          publish({
            busy: '',
            error: message,
            syncResult: {
              action: action === 'push' || action === 'pull' ? action : 'sync',
              ok: false,
              at: new Date().toISOString(),
              skipped: false,
              busy: false,
              message,
              counts: {},
            },
          });
          return null;
        } finally {
          endRun(controller);
        }
      };

      /**
       * «Проверить» (plan): только чтение — сравнить локальные сессии с
       * зеркалом. Ходит в отдельный маршрут PLAN_PATH: в run неизвестный
       * action приводится host-частью к полному sync, а проверка не должна
       * ничего менять. Публикует plan/planNote/planError и сводку syncResult.
       */
      const runPlan = async () => {
        const controller = beginRun('plan');
        publish({ planError: '', planNote: '', syncResult: null });
        try {
          const result = await post(PLAN_PATH, {}, {
            timeoutMs: TIMEOUT_RUN_MS,
            signal: controller.signal,
          });
          if (result?.ok === true) {
            publish({
              busy: '',
              plan: result,
              planNote: result.message ?? 'Проверка выполнена: ничего не изменено.',
              syncResult: summarizePlan(result),
            });
          } else {
            publish({
              busy: '',
              planError: result?.message ?? 'Не удалось построить план',
              syncResult: {
                ...summarizePlan(result),
                ok: false,
                message: result?.message ?? 'Не удалось построить план',
              },
            });
          }
          await refresh();
          return result;
        } catch (error) {
          if (error?.code === 'request/cancelled') return null;
          const message = `Проверка не удалась: ${explain(error)}`;
          publish({
            busy: '',
            planError: message,
            syncResult: { action: 'plan', ok: false, at: new Date().toISOString(), skipped: false, busy: false, message, counts: {} },
          });
          return null;
        } finally {
          endRun(controller);
        }
      };

  // Действия онбординга для headless-тестов и кнопок карточки.
  const onboarding = {
    refresh: refreshOnboarding,
    run: runOnboardingAction,
    copy: copyOnboardingCommand,
  };

  return {
    refresh,
    refreshOnboarding,
    runOnboardingAction,
    copyOnboardingCommand,
    save,
    setAutoSync,
    run,
    cancelRun,
    runPlan,
    resolveConflict,
    onboarding,
  };
}

/** Фабрика базовых слоёв: возвращает готовые объекты фабрик и действия. */
export function makeRuntime({ h, React, createPortal, require }) {
    // React/h/createPortal и loader-require приходят аргументами из index.mjs.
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
    // labels.mjs: словари подписей «код → подпись/тон» из /state. Один слой на
    // все карточки: локальных реестров подписей в клиенте больше нет.
    const labels = makeLabels({ getSnapshot: store.getSnapshot });
    // sessions.mjs: индикатор, бейджи и группы сессий.
    const sessions = makeSessions({ h, React, labels });
    const {
      sessionStates,
      refreshSessionStates,
      useSessionStates,
      requestSessionStatesRefresh,
      badgeOf,
      sessionLabel,
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      INDICATOR_COLORS,
      INDICATOR_STATES,
      indicatorTitleOf,
      indicatorStateOf,
      outboxCount,
      lastErrorLine,
      indicatorTip,
      SessionSyncIndicator,
      SyncDot,
    } = sessions;
    // profile.mjs: профильный слой и мост браузерных настроек.
    const profile = makeProfile({ h, React, S, refreshSessionStates });
    const { ProfileLayerSection, BrowserSettingsBridge } = profile;

    // rules.mjs: панель и модалка правил сессий. Пункт меню «Режим» создаёт
    // makeModes ниже, поэтому SessionMenuItems получает его ленивым геттером.
    let sessionSyncMenuItem = null;
    const rules = makeRules({
      h,
      React,
      S,
      ShieldIcon,
      createPortal,
      getSessionSyncMenuItem: () => sessionSyncMenuItem,
      labels,
      // Подписи правил резолвят название по id из актуального снимка /sessions:
      // переименование в левой панели меняет подпись без перезаписи правила.
      useSessionStates,
    });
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
      RULE_PRESET_FIELDS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      rulePresetLabel,
      rulePresetHint,
      ruleSourceLabel,
      RULES_VERIFY_BUCKETS,
    } = rules;
    // modes.mjs: пункт меню сессии, переключатель режима, тост и секция панели.
    const modes = makeModes({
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
      labels,
    });
    const {
      SessionSyncMenuItem,
      SessionModeMenu,
      SessionModeToggle,
      LocalOnlyToast,
      portalToBody,
      SessionModesSection,
    } = modes;
    // Пункт «Режим» нужен SessionMenuItems из rules.mjs: связываем после makeModes.
    sessionSyncMenuItem = SessionSyncMenuItem;

    const deleteClient = createDeletePlugin(require);
    // Действия apply(ctx): refresh/save/run и шаги онбординга.
    const actions = makeActions({
      publish: store.publish,
      store,
      refreshSessionStates,
    });

    return {
      S,
      themeScheme,
      store,
      useSnapshot,
      labels,
      sessions,
      profile,
      rules,
      modes,
      icons,
      primitives,
      CollapsedItem,
      deleteClient,
      actions,
    };
}
