/**
 * Чистые форматтеры: id, размеры, даты, sha.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 1).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
export const shortSha = (value) => (value === null || value === undefined || value === '' ? '?' : String(value).slice(0, 7));

    /** Короткий id сессии для tooltip: в тексте строки он не показывается. */
export function shortSessionId(value) {
      const id = String(value ?? '').replace(/^session-/, '');
      if (id === '') return '';
      return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
    }

    /** Размер в коротком виде: 12,3 КБ. */
export function formatBytesShort(bytes) {
      const value = Number(bytes);
      if (!Number.isFinite(value) || value <= 0) return '';
      if (value < 1024) return `${Math.round(value)} Б`;
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1).replace('.', ',')} КБ`;
      return `${(value / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
    }

    /** Мегабайты для подписи: 15 → «15», 18.42 → «18,4», 0.012 → «0,012». */
export function formatMbValue(value) {
      const number = Number(value);
      if (!Number.isFinite(number)) return '—';
      const rounded = number >= 1 ? Math.round(number * 10) / 10 : Math.round(number * 1000) / 1000;
      return String(rounded).replace('.', ',');
    }

    /** Момент времени для подписи: 2026-11-23 22:30. */
export const formatMoment = (value) => {
      const text = typeof value === 'string' ? value : '';
      if (text === '') return '—';
      return text.replace('T', ' ').replace('Z', '').slice(0, 16);
    };
