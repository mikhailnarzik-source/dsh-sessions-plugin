/**
 * Хранилище состояния синхронизации: снимок /state и подписчики.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 2).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 *
 * Состояние встроенного плагина удаления сессий (getState/patch/
 * subscribeState/usePluginStateSync/usePluginStateLegacy, openDialog/
 * closeDialog, describeFailure, refreshSessions) живёт в его собственной
 * области видимости (deleteClient в index.mjs): плагин удаления специально
 * изолирован от основного кода, поэтому в store.mjs он не переносится.
 *
 * React передаётся фабрикой: статический import 'react' сломал бы
 * loader-контракт (top-level require вне factory).
 */

/** Начальный снимок: состояние ещё грузится, остальное пусто. */
export const INITIAL_SNAPSHOT = Object.freeze({
  loading: true,
  data: null,
  error: '',
  busy: '',
  // Ручной обмен ждёт ответа: в подвале доступна кнопка «Отменить».
  runCanCancel: false,
  notice: '',
  // Компактная сводка последнего ручного действия (plan/push/pull): её
  // показывают карточка «Ручная синхронизация» и кнопки в подвале панели.
  syncResult: null,
  plan: null,
  planError: '',
  planNote: '',
  onboarding: null,
  onboardingOpen: false,
  onboardingBusy: false,
  onboardingError: '',
  onboardingNotice: '',
  onboardingConfirm: '',
});

/**
 * Фабрика хранилища: publish сливает патч в снимок и будит подписчиков,
 * notify будит их без изменения снимка (тестовые крючки пишут состояние
 * напрямую). useSnapshot — хук чтения: перерисовка на каждую публикацию.
 */
export function makeStore({ React }) {
    const listeners = new Set();
    let snapshot = { ...INITIAL_SNAPSHOT };
    const getSnapshot = () => snapshot;
    const publish = (next) => {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    };
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const useSnapshot = () => {
      const [, force] = React.useReducer((n) => n + 1, 0);
      React.useEffect(() => {
        listeners.add(force);
        return () => listeners.delete(force);
      }, []);
      return snapshot;
    };
    return { listeners, getSnapshot, publish, notify, useSnapshot };
}
