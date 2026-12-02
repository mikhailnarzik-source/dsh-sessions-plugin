/**
 * Уведомления об ошибках синхронизации через общий канал dsh-notify.
 *
 * Клиент и так опрашивает `/api/dsh-sync/state` раз в 30 с. Когда host-часть
 * записала алерт (`dsh-sync/alerts.json`, в снимке — `metrics.alert`), о нём
 * стоит сообщить один раз общим каналом: `POST /api/dsh-notify/push`.
 *
 * Правила, чтобы не спамить:
 * - уведомляем только о **записанном** алерте; `pendingAlert` — условие, которое
 *   ещё не записано (host запишет не раньше следующего прогона), и о нём молчим;
 * - один алерт — одно уведомление: дедупликация по `at` в памяти клиента и
 *   `dedupeKey: dsh-sync-alert:<at>` на стороне dsh-notify (тот помнит ключи
 *   7 дней и сам ограничивает частоту);
 * - `alerts.enabled === false` выключает алерты целиком, `alerts.notify === false`
 *   — только уведомления;
 * - dsh-notify не установлен или ответил ошибкой — тихо, следующий опрос повторит.
 *
 * dsh-notify принимает `actions` только с `type: 'reload'` (см. validatePush в
 * dsh-notify), поэтому действие одно — «Перезагрузить», как у dsh-expenses.
 * Своей плашки у «Синхронизации» нет: уведомления идут общим каналом.
 *
 * Часть браузерной половины dsh-sessions. Сборка: node tools/build-client.mjs —
 * client.js править вручную нельзя.
 */
export const NOTIFY_PUSH_ROUTE = '/api/dsh-notify/push';
export const SYNC_ALERT_SOURCE = 'dsh-sessions';
export const SYNC_ALERT_TITLE = 'DSH: ошибка синхронизации';
/** Префикс dedupeKey: один ключ на записанный алерт (по его `at`). */
export const SYNC_ALERT_DEDUPE_PREFIX = 'dsh-sync-alert:';
/** Предел dsh-notify для message (PUSH_MAX_MESSAGE) и заголовка (PUSH_MAX_TITLE). */
export const SYNC_ALERT_MESSAGE_MAX = 600;
export const SYNC_ALERT_TITLE_MAX = 160;

/**
 * Алерты, о которых уже сообщили: dedupeKey → true. Память живёт, пока
 * загружена страница; dsh-notify дополнительно дедуплицирует ключ на диске.
 * @type {Set<string>}
 */
const pushedAlerts = new Set();

/** Забыть отправленные алерты (headless-тесты; в живом интерфейсе не нужен). */
export function resetAlertPushMemory() {
  pushedAlerts.clear();
}

/** Строка без лишних пробелов; не строка — пусто. */
function textOf(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
}

/** Обрезать с многоточием: dsh-notify отклоняет слишком длинные поля целиком. */
function clip(value, max) {
  const text = textOf(value);
  if (text === '') return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Тело push-запроса для записанного алерта.
 *
 * `message` = «<errorKind или reason>: <message>. <hint>» — вид ошибки, что
 * случилось и что сделать. Если у алерта нет `at`, дедупликация невозможна:
 * возвращаем null и ничего не отправляем.
 *
 * @param {object|null|undefined} alert записанный алерт из metrics.alert
 * @returns {object|null}
 */
export function alertPushPayload(alert) {
  if (alert === null || alert === undefined || typeof alert !== 'object' || Array.isArray(alert)) return null;
  const at = textOf(alert.at);
  if (at === '') return null;
  const kind = clip(alert.errorKind, 40) || clip(alert.reason, 40) || 'unknown';
  const detail = clip(alert.message, 400);
  const hint = clip(alert.hint, 300);
  const head = detail === '' ? kind : `${kind}: ${detail}`;
  const message = (hint === '' ? head : `${head}. ${hint}`).slice(0, SYNC_ALERT_MESSAGE_MAX);
  return {
    source: SYNC_ALERT_SOURCE,
    tone: 'error',
    title: clip(SYNC_ALERT_TITLE, SYNC_ALERT_TITLE_MAX),
    message,
    dedupeKey: `${SYNC_ALERT_DEDUPE_PREFIX}${at}`,
    actions: [{ type: 'reload', label: 'Перезагрузить' }],
  };
}

/**
 * Отправить уведомление о записанном алерте в общий канал dsh-notify.
 *
 * Вызывается после каждого опроса состояния (и после ручных действий):
 * повторный вызов с тем же алертом ничего не отправляет. Возвращает короткий
 * итог для headless-тестов: `{ sent, reason }`.
 *
 * @param {object|null|undefined} state ответ `/api/dsh-sync/state`
 * @returns {Promise<{ sent: boolean, reason: string }>}
 */
export async function pushSyncAlert(state) {
  if (state === null || state === undefined || typeof state !== 'object') {
    return { sent: false, reason: 'no-state' };
  }
  // Состояние не собралось (нет конфигурации и т. п.) — уведомлять не о чем.
  if (state.ok === false) return { sent: false, reason: 'state-error' };
  const alerts = state.config?.alerts;
  if (alerts?.enabled === false) return { sent: false, reason: 'alerts-disabled' };
  // notify по умолчанию включён: выключено может быть только явным false.
  if (alerts?.notify === false) return { sent: false, reason: 'notify-disabled' };
  const alert = state.metrics?.alert;
  if (alert === null || alert === undefined) return { sent: false, reason: 'no-alert' };
  const payload = alertPushPayload(alert);
  if (payload === null) return { sent: false, reason: 'no-at' };
  if (pushedAlerts.has(payload.dedupeKey)) return { sent: false, reason: 'duplicate' };
  try {
    const response = await fetch(NOTIFY_PUSH_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response?.ok !== true) {
      // Канал ответил ошибкой: попытку не запоминаем — повторим на следующем опросе.
      return { sent: false, reason: `http-${response?.status ?? 0}` };
    }
    pushedAlerts.add(payload.dedupeKey);
    return { sent: true, reason: 'ok' };
  } catch {
    // dsh-notify недоступен (не установлен / сеть): тихо, повторим на следующем опросе.
    return { sent: false, reason: 'unavailable' };
  }
}
