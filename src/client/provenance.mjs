/**
 * Подписи происхождения версии: откуда и когда пришла последняя
 * синхронизированная версия. Источник данных — host-снимок сессии
 * (`session.provenance`) и история запусков (`entry.provenance`).
 *
 * Человекочитаемого имени устройства протокол пока не хранит — показываем
 * deviceId из зеркала; для push источником всегда является это устройство.
 */

export function normalizeProvenance(value) {
  if (value === null || typeof value !== 'object') return null;
  if (value.direction !== 'pull' && value.direction !== 'push') return null;
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId.trim() : '';
  if (deviceId === '' || typeof value.at !== 'string' || value.at === '') return null;
  if (Number.isNaN(new Date(value.at).getTime())) return null;
  return { direction: value.direction, deviceId, at: value.at };
}

function formatMoment(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** Короткая строка для строки сессии и подсказки индикатора. */
export function describeProvenance(value) {
  const item = normalizeProvenance(value);
  if (item === null) return '';
  const moment = formatMoment(item.at);
  const tail = moment === '' ? '' : ` · ${moment}`;
  if (item.direction === 'pull') {
    return `получено из зеркала с ${item.deviceId} (pull)${tail}`;
  }
  return `отправлено в зеркало (push)${tail}`;
}

/** Строка для записи истории запусков: устройства и количество сессий. */
export function describeHistoryProvenance(value) {
  if (value === null || typeof value !== 'object') return '';
  const parts = [];
  const pulled = Array.isArray(value.pulledFrom) ? value.pulledFrom : [];
  for (const item of pulled) {
    const deviceId = typeof item?.deviceId === 'string' ? item.deviceId.trim() : '';
    const sessions = Number(item?.sessions);
    if (deviceId === '' || !Number.isFinite(sessions) || sessions <= 0) continue;
    parts.push(`получено: ${deviceId} (${Math.trunc(sessions)}, pull)`);
  }
  const pushed = value.pushedBy;
  const pushedId = typeof pushed?.deviceId === 'string' ? pushed.deviceId.trim() : '';
  const pushedSessions = Number(pushed?.sessions);
  if (pushedId !== '' && Number.isFinite(pushedSessions) && pushedSessions > 0) {
    parts.push(`отправлено: ${pushedId} (${Math.trunc(pushedSessions)}, push)`);
  }
  return parts.join(' · ');
}
