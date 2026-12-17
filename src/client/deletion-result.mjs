/**
 * Разбор ответа безвозвратного удаления: overall (done|partial|failed),
 * слои (ledger/local/mirror/primary/secondary/attachments/history), jobId и
 * alreadyDeleted. Чистые помощники без React — их используют карточка
 * «Опасная зона» и диалог встроенного плагина удаления.
 */

/** Человеческие подписи слоёв; неизвестный ключ показывается как есть. */
export const LAYER_LABELS = {
  ledger: 'Журнал удалений',
  local: 'Локальные сессии',
  mirror: 'Git-зеркало',
  primary: 'Основное хранилище',
  secondary: 'Резервный канал',
  attachments: 'Вложения',
  history: 'История Git',
};

/** Порядок показа слоёв: сначала данные пользователя, потом служебные. */
export const LAYER_ORDER = ['local', 'mirror', 'primary', 'secondary', 'attachments', 'history', 'ledger'];

const STATUS_LABELS = {
  done: 'готово',
  pending: 'не завершено',
  failed: 'ошибка',
  skipped: 'пропущено',
  queued: 'в фоне',
};

/** Подпись слоя; неизвестный ключ возвращается как есть. */
export function layerLabel(key, fallback) {
  const code = String(key ?? '');
  if (typeof fallback === 'string' && fallback.trim() !== '') return fallback.trim();
  return LAYER_LABELS[code] ?? (code === '' ? 'Слой' : code);
}

/** Статус слоя: из ответа, иначе по ok/error. */
export function layerStatusOf(value) {
  if (typeof value === 'string') return STATUS_LABELS[value] !== undefined ? value : value;
  if (value !== null && typeof value === 'object') {
    const status = String(value.status ?? '');
    if (status !== '') return status;
    if (value.ok === false || (value.error !== undefined && value.error !== '')) return 'failed';
    if (value.pending !== undefined) return 'pending';
    if (value.skipped === true) return 'skipped';
    return 'done';
  }
  return 'done';
}

/** Подпись статуса слоя; неизвестный код показывается как есть. */
export function layerStatusLabel(status) {
  return STATUS_LABELS[status] ?? String(status ?? '');
}

/** Тон слоя для оформления: done → ok, failed → error, остальное — warn. */
export function layerTone(status) {
  if (status === 'done') return 'ok';
  if (status === 'failed') return 'error';
  if (status === 'skipped' || status === 'queued') return 'muted';
  return 'warn';
}

/**
 * Нормализовать ответ удаления. Старый ответ без layers/overall не ломает
 * карточку: overall выводится из ok, слоёв просто нет.
 */
export function normalizeDeletionResult(result) {
  const source = result !== null && typeof result === 'object' ? result : {};
  const rawLayers = source.layers !== null && typeof source.layers === 'object' ? source.layers : {};
  const keys = Object.keys(rawLayers);
  const ordered = [
    ...LAYER_ORDER.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !LAYER_ORDER.includes(key)).sort(),
  ];
  const layers = ordered.map((key) => {
    const value = rawLayers[key];
    const status = layerStatusOf(value);
    const info = value !== null && typeof value === 'object' ? value : {};
    const pending = Array.isArray(info.pending) ? info.pending.filter((id) => typeof id === 'string' && id !== '') : [];
    const countRaw = Number(info.count ?? info.deleted ?? info.removed ?? 0);
    const error = typeof info.error === 'string' && info.error !== ''
      ? info.error
      : info.error !== undefined && info.error !== null && typeof info.error !== 'string'
        ? String(info.error)
        : '';
    return {
      key,
      label: layerLabel(key, info.label),
      status,
      statusLabel: layerStatusLabel(status),
      tone: layerTone(status),
      count: Number.isFinite(countRaw) ? countRaw : 0,
      pending,
      error,
    };
  });
  let overall = String(source.overall ?? '');
  if (!['done', 'partial', 'failed'].includes(overall)) {
    if (source.ok === false) overall = 'failed';
    else if (source.partial === true || layers.some((layer) => layer.status === 'failed' || layer.status === 'pending')) overall = 'partial';
    else overall = 'done';
  }
  // Слои важнее противоречивого overall: провал любого слоя — partial/failed.
  if (overall === 'done' && layers.some((layer) => layer.status === 'failed' || layer.status === 'pending')) {
    overall = layers.every((layer) => layer.status === 'failed') ? 'failed' : 'partial';
  }
  const jobId = typeof source.jobId === 'string' ? source.jobId : '';
  return {
    overall,
    partial: overall === 'partial',
    failed: overall === 'failed',
    done: overall === 'done',
    alreadyDeleted: source.alreadyDeleted === true,
    jobId,
    layers,
    message: typeof source.message === 'string' ? source.message : '',
  };
}

/** Заголовок итога удаления. */
export function deletionOutcomeTitle(normalized) {
  if (normalized?.alreadyDeleted === true) return 'Уже удалено';
  if (normalized?.overall === 'failed') return 'Удалить не удалось';
  if (normalized?.overall === 'partial') return 'Удаление не завершено';
  return 'Удалено навсегда';
}
