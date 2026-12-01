/**
 * Итог ручного обмена: компактная сводка результата маршрутов run/plan и
 * человеческие тексты для панели и кнопок подвала левой панели.
 *
 * Часть браузерной половины dsh-sessions. Чистые функции без React/DOM:
 * их используют runtime (сводка после POST), sync-card (карточка «Ручная
 * синхронизация») и footer-sync (кнопки в sidebar.footer.action).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */

/** Число из ответа host-части: undefined/null/NaN — 0, строки приводятся. */
const toNumber = (value) => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
};

/**
 * Сводка запуска push/pull/sync: только те поля, которые нужны интерфейсу.
 * `result` — ответ маршрута /api/dsh-sync/run (структура описана в
 * lib/sync-child.mjs: pull/push/removed/skipped/message).
 */
export function summarizeSync(action, result) {
  const normalized = action === 'push' || action === 'pull' ? action : 'sync';
  const pull = result?.pull ?? null;
  const push = result?.push ?? null;
  return {
    action: normalized,
    ok: result?.ok === true,
    at: new Date().toISOString(),
    skipped: result?.skipped === true,
    busy: result?.busy === true,
    message: typeof result?.message === 'string' ? result.message : '',
    counts: {
      pushed: toNumber(push?.pushed),
      committed: push?.committed === true,
      failures: toNumber(push?.failures),
      imported: toNumber(pull?.imported),
      updated: toNumber(pull?.updated),
      conflicts: toNumber(pull?.conflicts),
      deleted: toNumber(pull?.deleted) + toNumber(result?.removed),
      // P1-4: пустые сессии, которые не отправлены/не приняты.
      blankSkipped: toNumber(result?.blank?.skipped),
    },
  };
}

/**
 * Сводка плана «Проверить»: сколько уедет, сколько приедет, сколько удалений
 * ждёт подтверждения. План ничего не меняет — это подписано в тексте.
 *
 * «К отправке» — из `pushCounts` (только writable-проекты, корзины «только
 * локально» + «локально новее»), а не из общих `counts`: в общие корзины входят
 * pull-only-проекты, которые push не отправляет. Их вклад — `pullOnlyCounts`:
 * он идёт в пояснение «(pull-only не отправляется: M)». Если ответ пришёл от
 * старой host-части без pushCounts, счёт остаётся прежним — по counts.
 */
export function summarizePlan(result) {
  const counts = result?.counts ?? {};
  const push = result?.pushCounts;
  const pullOnly = result?.pullOnlyCounts;
  const toPush = push === null || push === undefined
    ? toNumber(counts.onlyLocal) + toNumber(counts.localAhead)
    : toNumber(push.onlyLocal) + toNumber(push.localAhead);
  const pullOnlyLocal = pullOnly === null || pullOnly === undefined
    ? 0
    : toNumber(pullOnly.onlyLocal) + toNumber(pullOnly.localAhead);
  return {
    action: 'plan',
    ok: result?.ok === true,
    at: new Date().toISOString(),
    skipped: false,
    busy: false,
    message: typeof result?.message === 'string' ? result.message : '',
    counts: {
      onlyLocal: toNumber(counts.onlyLocal),
      onlyCloud: toNumber(counts.onlyCloud),
      conflicts: toNumber(counts.conflicts),
      deletions: toNumber(result?.deletionCount),
      toPush,
      pullOnlyLocal,
    },
  };
}

/** Пояснение к «к отправке», если часть локальных сессий лежит в pull-only. */
function pullOnlyNote(counts) {
  const skipped = toNumber(counts?.pullOnlyLocal);
  return skipped > 0 ? ` (pull-only не отправляется: ${skipped})` : '';
}

/**
 * «К отправке» из сводки: готовое `toPush` (посчитано по pushCounts), иначе —
 * прежний счёт по локальным корзинам (старые сводки и сохранённое состояние).
 */
function pushTotal(counts) {
  if (counts?.toPush !== undefined && counts?.toPush !== null) return toNumber(counts.toPush);
  return toNumber(counts?.onlyLocal) + toNumber(counts?.localAhead);
}

/** Тон итога: ok / warn (операция уже идёт) / error. */
export function syncResultTone(summary) {
  if (summary === null || summary === undefined) return 'idle';
  if (summary.ok !== true) return 'error';
  if (summary.skipped === true || summary.busy === true) return 'warn';
  return 'ok';
}

/** Короткая строка для кнопок подвала: «Готово: отправлено 3». */
export function syncResultShort(summary) {
  const tone = syncResultTone(summary);
  if (tone === 'idle') return '';
  if (tone === 'error') return 'Ошибка';
  if (tone === 'warn') return 'Уже выполняется';
  const counts = summary.counts ?? {};
  if (summary.action === 'plan') return `Проверено: к отправке ${pushTotal(counts)}${pullOnlyNote(counts)}, к приёму ${counts.onlyCloud}`;
  if (summary.action === 'push') return `Готово: отправлено ${counts.pushed}`;
  if (summary.action === 'pull') return `Готово: принято ${counts.imported}`;
  return 'Готово: синхронизировано';
}

/** Полная строка итога для карточки «Ручная синхронизация». */
export function syncResultText(summary) {
  const tone = syncResultTone(summary);
  if (tone === 'idle') return '';
  const message = typeof summary.message === 'string' ? summary.message.trim() : '';
  if (tone === 'error') return `Ошибка: ${message !== '' ? message : 'действие не выполнено'}`;
  if (tone === 'warn') return `Операция уже выполняется: ${message !== '' ? message : 'повторите позже'}`;
  const counts = summary.counts ?? {};
  if (summary.action === 'plan') {
    return `Проверено: к отправке ${pushTotal(counts)}${pullOnlyNote(counts)}, к приёму ${counts.onlyCloud}, конфликтов ${counts.conflicts}`
      + `${counts.deletions > 0 ? `, к удалению ${counts.deletions}` : ''}. Ничего не изменено.`;
  }
  if (summary.action === 'push') {
    return `Готово: отправлено ${counts.pushed}${counts.committed ? ', коммит создан' : ''}`
      + `${counts.failures > 0 ? `, ошибок чтения: ${counts.failures}` : ''}`
      + `${toNumber(counts.blankSkipped) > 0 ? `, пустых не отправлено: ${counts.blankSkipped}` : ''}.`;
  }
  if (summary.action === 'pull') {
    return `Готово: принято ${counts.imported}`
      + `${counts.updated > 0 ? `, обновлено ${counts.updated}` : ''}`
      + `${counts.conflicts > 0 ? `, конфликтов: ${counts.conflicts}` : ''}`
      + `${counts.deleted > 0 ? `, удалено по отметкам: ${counts.deleted}` : ''}`
      + `${toNumber(counts.blankSkipped) > 0 ? `, пустых копий не принято: ${counts.blankSkipped}` : ''}.`;
  }
  return `Готово: синхронизировано${message !== '' ? `; ${message}` : ''}.`;
}

/** Подсказка «что дальше» после итога. */
export function syncResultNext(summary) {
  const tone = syncResultTone(summary);
  if (tone === 'idle') return '';
  if (tone === 'error') return 'Повторите кнопкой «Повторить»; если не помогает — «Проверить» и «Диагностика».';
  if (tone === 'warn') return 'Дождитесь окончания текущей операции и повторите.';
  if (summary.action === 'plan') return 'Дальше: «Отправить», если ваши изменения новее, или «Принять», если новее на сервере.';
  if (summary.action === 'push') return 'Изменения на сервере: на других устройствах нажмите «Принять».';
  if (summary.action === 'pull') return 'Новые сессии появятся в списке после перезапуска DSH.';
  return 'Проверьте состояние зеркала в карточке «План и синхронизация».';
}
