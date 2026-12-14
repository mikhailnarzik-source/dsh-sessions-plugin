/**
 * Итог ручного обмена: компактная сводка результата маршрутов run/plan и
 * человеческие тексты для панели и кнопок подвала левой панели.
 *
 * Задача 45: числа должны быть понятными. «К отправке 10» и «отправлено 0»
 * пугали, хотя 10 — субагенты проекта «только приём» (pull-only). Поэтому:
 * - «к отправке» считается по writable-проектам (`pushCounts`), а вклад
 *   pull-only показывается отдельно: «только приём — не отправляется M»;
 * - после «Отправить» пишем «отправлено X из N · пропущено 10: pull-only
 *   родитель» — причинами, а не только числом;
 * - красный тон — только при реальной ошибке, а «0 отправлено при 0 к
 *   отправке» — зелёное «всё на месте».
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

/** Коды причин пропусков → подписи. Порядок — от частых к редким. */
export const SKIP_REASON_LABELS = {
  pullOnly: 'pull-only родитель',
  local: 'локальная по режиму',
  parentMissing: 'ждёт родителя',
  blank: 'пустая',
  tombstone: 'удалена — не отправляется',
  ownerBlocked: 'только владелец',
  ruleLocal: 'правило: только локальная',
  guarded: 'в зеркале новее',
  failure: 'ошибка чтения',
  same: 'совпадает',
  duplicate: 'дубль',
};

/**
 * Причины, которые объясняют, почему сессия не уехала: только они входят в
 * «пропущено N». `same`/`duplicate` — «уже на месте», это не потеря.
 */
export const ACTIONABLE_REASON_CODES = [
  'pullOnly',
  'local',
  'parentMissing',
  'blank',
  'tombstone',
  'ownerBlocked',
  'ruleLocal',
  'guarded',
  'failure',
];

/** Подсказка про субагентов: почему ребёнок не уезжает без родителя. */
export const SYNC_REASON_HINT = 'Субагенты едут вместе с родителем: если родитель в pull-only, дети остаются локальными.';

/**
 * Нормализовать причины из ответа host-части в список
 * `[{ code, label, count }]`, по убыванию числа. Принимает форму
 * `{ counts, ids }` (задача 45), просто счётчики или массив.
 */
export function skipReasonsOf(raw) {
  const source = raw?.counts ?? raw;
  const list = [];
  if (Array.isArray(source)) {
    for (const item of source) {
      const code = String(item?.code ?? item?.reason ?? '');
      const count = toNumber(item?.count);
      if (code === '' || count <= 0 || SKIP_REASON_LABELS[code] === undefined) continue;
      list.push({ code, label: SKIP_REASON_LABELS[code], count });
    }
  } else if (source !== null && typeof source === 'object') {
    for (const [code, value] of Object.entries(source)) {
      const count = toNumber(value);
      if (count <= 0 || SKIP_REASON_LABELS[code] === undefined) continue;
      list.push({ code, label: SKIP_REASON_LABELS[code], count });
    }
  }
  const order = Object.keys(SKIP_REASON_LABELS);
  return list.sort((left, right) => (
    right.count - left.count || order.indexOf(left.code) - order.indexOf(right.code)
  ));
}

/** Только «объясняющие» причины (без «совпадает»/«дубль»). */
export function actionableReasonsOf(raw) {
  return skipReasonsOf(raw).filter(reason => ACTIONABLE_REASON_CODES.includes(reason.code));
}

/** Сумма причин из списка. */
function reasonsTotal(reasons) {
  return (reasons ?? []).reduce((total, reason) => total + toNumber(reason?.count), 0);
}

/**
 * «10: pull-only родитель» или «13: pull-only родитель 10, локальная по
 * режиму 2, пустая 1» — без пугающих сумм: у каждой цифры подпись.
 */
export function skipReasonsText(reasons) {
  const list = (reasons ?? []).filter(reason => reason !== null && reason !== undefined && toNumber(reason.count) > 0);
  if (list.length === 0) return '';
  if (list.length === 1) return `${toNumber(list[0].count)}: ${list[0].label}`;
  return `${reasonsTotal(list)}: ${list.map(reason => `${reason.label} ${toNumber(reason.count)}`).join(', ')}`;
}

/** Сводка запуска push/pull/sync: только те поля, которые нужны интерфейсу. */
export function summarizeSync(action, result) {
  const normalized = action === 'push' || action === 'pull' ? action : 'sync';
  const pull = result?.pull ?? null;
  const push = result?.push ?? null;
  const reasons = skipReasonsOf(push?.skipReasons ?? result?.skipReasons);
  const actionable = reasons.filter(reason => ACTIONABLE_REASON_CODES.includes(reason.code));
  const sameReasons = reasons.filter(reason => !ACTIONABLE_REASON_CODES.includes(reason.code));
  const pushed = toNumber(push?.pushed);
  const unsent = push?.unsent !== undefined ? toNumber(push.unsent) : reasonsTotal(actionable);
  const considered = push?.considered !== undefined ? toNumber(push.considered) : pushed + unsent;
  return {
    action: normalized,
    ok: result?.ok === true,
    at: new Date().toISOString(),
    skipped: result?.skipped === true,
    busy: result?.busy === true,
    message: typeof result?.message === 'string' ? result.message : '',
    counts: {
      pushed,
      committed: push?.committed === true,
      failures: toNumber(push?.failures),
      imported: toNumber(pull?.imported),
      updated: toNumber(pull?.updated),
      conflicts: toNumber(pull?.conflicts),
      deleted: toNumber(pull?.deleted) + toNumber(result?.removed),
      // P1-4: пустые сессии, которые не отправлены/не приняты.
      blankSkipped: toNumber(result?.blank?.skipped),
      // Задача 45: «отправлено X из N · пропущено …».
      skipped: unsent,
      considered,
      sameSkipped: reasonsTotal(sameReasons),
    },
    // Причины пропусков и разбивка по проектам: панель показывает их рядом
    // с числом, чтобы «0 отправлено» не выглядело потерей данных.
    skipReasons: actionable,
    projects: normalizePushProjects(push?.byProject),
  };
}

/** Сводка плана «Проверить». */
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
  const reasons = skipReasonsOf(result?.skipReasons);
  const actionable = reasons.filter(reason => ACTIONABLE_REASON_CODES.includes(reason.code));
  return {
    action: 'plan',
    ok: result?.ok === true,
    at: new Date().toISOString(),
    skipped: result?.skipped === true,
    busy: result?.busy === true,
    message: typeof result?.message === 'string' ? result.message : '',
    counts: {
      onlyLocal: toNumber(counts.onlyLocal),
      onlyCloud: toNumber(counts.onlyCloud),
      conflicts: toNumber(counts.conflicts),
      deletions: toNumber(result?.deletionCount),
      toPush,
      pullOnlyLocal,
      // «Всё на месте»: ни отправлять, ни принимать нечего.
      nothingToDo: toPush === 0
        && toNumber(counts.onlyCloud) === 0
        && toNumber(counts.conflicts) === 0
        && toNumber(result?.deletionCount) === 0
        && pullOnlyLocal === 0
        && reasonsTotal(actionable) === 0,
    },
    skipReasons: actionable,
    projects: normalizePlanProjects(result),
  };
}

/** Разбивка push по проектам: `{ id, pullOnly, pushed, unsent, considered, skipReasons }`. */
function normalizePushProjects(byProject) {
  return (Array.isArray(byProject) ? byProject : []).map((project) => ({
    id: String(project?.id ?? ''),
    pullOnly: project?.pullOnly === true,
    pushed: toNumber(project?.pushed),
    unsent: toNumber(project?.unsent),
    considered: toNumber(project?.considered),
    skipReasons: actionableReasonsOf(project?.skipReasons),
  })).filter(project => project.id !== '');
}

/** Разбивка плана по проектам: `{ id, pullOnly, toPush, pullOnlyLocal }`. */
function normalizePlanProjects(result) {
  const byProject = Array.isArray(result?.byProject) ? result.byProject : [];
  if (byProject.length > 0) {
    return byProject.map((project) => ({
      id: String(project?.id ?? ''),
      pullOnly: project?.pullOnly === true,
      toPush: toNumber(project?.toPush),
      pullOnlyLocal: toNumber(project?.pullOnlyLocal),
      skipReasons: actionableReasonsOf(project?.skipReasons),
    })).filter(project => project.id !== '');
  }
  // Старый ответ host-части: разбивка выводится из projects и pullOnlyProjects.
  const pullOnlyIds = new Set(Array.isArray(result?.pullOnlyProjects) ? result.pullOnlyProjects : []);
  return (Array.isArray(result?.projects) ? result.projects : []).map((project) => {
    const id = String(project?.id ?? '');
    const pullOnly = pullOnlyIds.has(id);
    const projectCounts = project?.counts ?? {};
    const localPart = toNumber(projectCounts.onlyLocal) + toNumber(projectCounts.localAhead);
    return {
      id,
      pullOnly,
      toPush: pullOnly ? 0 : localPart,
      pullOnlyLocal: pullOnly ? localPart : 0,
      skipReasons: [],
    };
  }).filter(project => project.id !== '');
}

/** «к отправке 3» / «только приём — не отправляется 11» — по строке на проект. */
export function syncProjectLines(summary) {
  const projects = Array.isArray(summary?.projects) ? summary.projects : [];
  const lines = [];
  for (const project of projects) {
    const id = String(project?.id ?? '');
    if (id === '') continue;
    if (summary?.action === 'plan') {
      const parts = [];
      if (toNumber(project.toPush) > 0) parts.push(`к отправке ${toNumber(project.toPush)}`);
      if (toNumber(project.pullOnlyLocal) > 0) parts.push(`только приём — не отправляется ${toNumber(project.pullOnlyLocal)}`);
      if (parts.length > 0) lines.push(`${id}: ${parts.join(', ')}`);
    } else {
      const pushed = toNumber(project.pushed);
      const unsent = toNumber(project.unsent);
      if (pushed === 0 && unsent === 0) continue;
      const parts = [`отправлено ${pushed}`];
      if (unsent > 0) {
        const phrase = skipReasonsText(project.skipReasons);
        parts.push(phrase === '' ? `пропущено ${unsent}` : `пропущено ${phrase}`);
      }
      lines.push(`${id}: ${parts.join(', ')}`);
    }
  }
  return lines;
}

/** Тон итога: ok / warn (операция уже идёт) / error. Красный — только ошибки. */
export function syncResultTone(summary) {
  if (summary === null || summary === undefined) return 'idle';
  const counts = summary.counts ?? {};
  if (summary.busy === true || summary.skipped === true) return 'warn';
  if (summary.ok !== true) return 'error';
  // Ошибки чтения — реальная ошибка: красный тон, даже если остальное уехало.
  if (toNumber(counts.failures) > 0) return 'error';
  return 'ok';
}

/** Короткая строка для кнопок подвала. */
export function syncResultShort(summary) {
  const tone = syncResultTone(summary);
  if (tone === 'idle') return '';
  if (tone === 'warn') return 'Уже выполняется';
  if (tone === 'error') return 'Ошибка';
  const counts = summary.counts ?? {};
  if (summary.action === 'plan') {
    if (counts.nothingToDo === true) return 'Проверено: всё на месте';
    const parts = [`к отправке ${toNumber(counts.toPush)}`];
    if (toNumber(counts.pullOnlyLocal) > 0) parts.push(`только приём ${toNumber(counts.pullOnlyLocal)}`);
    return `Проверено: ${parts.join(' · ')}`;
  }
  if (summary.action === 'push') {
    if (toNumber(counts.considered) === 0 && toNumber(counts.pushed) === 0) return 'Готово: всё на месте';
    const details = syncResultDetailLine(summary);
    return `Готово: ${details}`;
  }
  if (summary.action === 'pull') return `Готово: принято ${toNumber(counts.imported)}`;
  return 'Готово: синхронизировано';
}

/** «отправлено 0 из 10 · пропущено 10: pull-only родитель» — без точки. */
function syncResultDetailLine(summary) {
  const counts = summary.counts ?? {};
  const pushed = toNumber(counts.pushed);
  const considered = toNumber(counts.considered);
  const phrase = skipReasonsText(summary.skipReasons);
  const parts = [considered > 0 ? `отправлено ${pushed} из ${considered}` : `отправлено ${pushed}`];
  if (phrase !== '') parts.push(`пропущено ${phrase}`);
  if (toNumber(counts.failures) > 0) parts.push(`ошибок чтения: ${toNumber(counts.failures)}`);
  return parts.join(' · ');
}

/** Полная строка итога для карточки «Ручная синхронизация». */
export function syncResultText(summary) {
  const tone = syncResultTone(summary);
  if (tone === 'idle') return '';
  const message = typeof summary.message === 'string' ? summary.message.trim() : '';
  if (tone === 'warn') return `Операция уже выполняется: ${message !== '' ? message : 'повторите позже'}`;
  const counts = summary.counts ?? {};
  if (summary.ok !== true) return `Ошибка: ${message !== '' ? message : 'действие не выполнено'}`;
  if (summary.action === 'plan') {
    if (counts.nothingToDo === true) return 'Всё на месте: отправлять и принимать нечего. Ничего не изменено.';
    const parts = [];
    const localPart = toNumber(counts.pullOnlyLocal);
    parts.push(`К отправке: ${toNumber(counts.toPush)}${localPart > 0 ? ` · только приём — не отправляется: ${localPart}` : ''}`);
    if (toNumber(counts.onlyCloud) > 0) parts.push(`К приёму: ${toNumber(counts.onlyCloud)}`);
    if (toNumber(counts.conflicts) > 0) parts.push(`Расхождений: ${toNumber(counts.conflicts)}`);
    if (toNumber(counts.deletions) > 0) parts.push(`К удалению: ${toNumber(counts.deletions)}`);
    const phrase = skipReasonsText(summary.skipReasons);
    if (phrase !== '') parts.push(`Пропущено: ${phrase}`);
    return `Проверено, ничего не изменено. ${parts.join('. ')}.`;
  }
  if (summary.action === 'push') {
    if (toNumber(counts.considered) === 0 && toNumber(counts.pushed) === 0 && toNumber(counts.failures) === 0) {
      return 'Всё на месте: отправлять нечего.';
    }
    const details = syncResultDetailLine(summary);
    return `Готово: ${details}${counts.committed === true ? ', коммит создан' : ''}.`;
  }
  if (summary.action === 'pull') {
    return `Готово: принято ${toNumber(counts.imported)}`
      + `${toNumber(counts.updated) > 0 ? `, обновлено ${toNumber(counts.updated)}` : ''}`
      + `${toNumber(counts.conflicts) > 0 ? `, конфликтов: ${toNumber(counts.conflicts)}` : ''}`
      + `${toNumber(counts.deleted) > 0 ? `, удалено по отметкам: ${toNumber(counts.deleted)}` : ''}`
      + `${toNumber(counts.blankSkipped) > 0 ? `, пустых копий не принято: ${toNumber(counts.blankSkipped)}` : ''}.`;
  }
  return `Готово: синхронизировано${message !== '' ? `; ${message}` : ''}.`;
}

/** Подсказка «что дальше» после итога. */
export function syncResultNext(summary) {
  const tone = syncResultTone(summary);
  if (tone === 'idle') return '';
  if (tone === 'warn') return 'Дождитесь окончания текущей операции и повторите.';
  const counts = summary.counts ?? {};
  if (summary.ok !== true) return 'Повторите кнопкой «Повторить»; если не помогает — «Проверить» и «Диагностика».';
  if (summary.action === 'plan') {
    if (counts.nothingToDo === true) return 'Дальше ничего делать не нужно — всё на месте.';
    return `Дальше: «Отправить», если ваши изменения новее, или «Принять», если новее на сервере. ${SYNC_REASON_HINT}`;
  }
  if (summary.action === 'push') {
    if (toNumber(counts.considered) === 0 && toNumber(counts.pushed) === 0) return 'Отправлять нечего — всё уже на сервере.';
    const hint = toNumber(counts.skipped) > 0 ? ` ${SYNC_REASON_HINT}` : '';
    return `Изменения на сервере: на других устройствах нажмите «Принять».${hint}`;
  }
  if (summary.action === 'pull') return 'Новые сессии появятся в списке после перезапуска DSH.';
  return 'Проверьте состояние зеркала в карточке «План и синхронизация».';
}
