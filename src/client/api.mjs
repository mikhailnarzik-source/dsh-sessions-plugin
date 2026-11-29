/**
 * HTTP-хелперы host-маршрутов (fetch, без React).
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 1).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
export async function post(path, payload) {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      });
      const text = await response.text().catch(() => '');
      if (!response.ok) {
        const error = new Error(`${response.status} ${path}${text ? `: ${text.slice(0, 200)}` : ''}`);
        error.status = response.status;
        throw error;
      }
      try {
        return JSON.parse(text);
      } catch {
        const error = new Error(`ответ без JSON: ${text.slice(0, 200)}`);
        error.status = response.status;
        throw error;
      }
    }

    /** GET-маршрут (онбординг): только чтение, без тела запроса. */
export async function get(path) {
      const response = await fetch(path, { method: 'GET', credentials: 'same-origin' });
      const text = await response.text().catch(() => '');
      if (!response.ok) {
        const error = new Error(`${response.status} ${path}${text ? `: ${text.slice(0, 200)}` : ''}`);
        error.status = response.status;
        throw error;
      }
      try {
        return JSON.parse(text);
      } catch (error) {
        const errorJson = new Error(`ответ без JSON: ${text.slice(0, 200)}`);
        errorJson.status = response.status;
        throw errorJson;
      }
    }

export function explain(error) {
      const message = String(error?.message ?? error);
      if (error?.status === 404) {
        return `${message}. Host-часть плагина не загрузилась — полностью закройте DSH (включая значок в трее) и запустите снова, обновления страницы недостаточно.`;
      }
      return message;
    }
