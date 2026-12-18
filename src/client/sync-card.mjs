/**
 * Карточка синхронизации: главная карточка плагина, онбординг нового
 * устройства, диагностика окружения, резервный канал и обновление плагина.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 3).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 *
 * React, h, стили S и компоненты страницы передаются фабрикой makeSyncCard:
 * статический import 'react' сломал бы loader-контракт (top-level require
 * вне factory). reserveStatusOf/reserveErrorText/storageDirtyOf — чистые
 * помощники, их можно импортировать напрямую.
 */
import { ARCHIVE_EXPORT_PATH, ARCHIVE_IMPORT_PATH, ATTACHMENTS_RETENTION_DEFAULT_DAYS, ATTACHMENTS_RETENTION_MAX_DAYS, BLANK_QUARANTINE_DEFAULT_HOURS, BLANK_QUARANTINE_MAX_HOURS, BLANK_QUARANTINE_PATH, CREATE_REPO_PATH, DIAG_PATH, DUPLICATES_PATH, DUPLICATES_QUARANTINE_PATH, GC_PATH, PRUNE_PATH, SECONDARY_INIT_CANCEL_PATH, SECONDARY_INIT_PATH, SECONDARY_PROBE_PATH, UPDATE_APPLY_PATH, UPDATE_PATH } from './constants.mjs';
import { post, explain, TIMEOUT_RUN_MS } from './api.mjs';
import { formatBytesShort, shortSha, shortSessionId } from './format.mjs';
import { describeHistoryProvenance } from './provenance.mjs';
import { syncResultTone, syncResultText, syncResultNext, syncProjectLines, summarizePlan, skipReasonsOf, skipReasonsText, SYNC_REASON_HINT } from './sync-summary.mjs';
import { normalizeDeletionResult, deletionOutcomeTitle, layerStatusLabel } from './deletion-result.mjs';

    /** Вкладки страницы: порядок и подписи. «Опасная зона» — красная. */
    export const TABS = [
      { id: 'overview', label: 'Обзор' },
      { id: 'sync', label: 'Синхронизация' },
      { id: 'sessions', label: 'Сессии' },
      { id: 'more', label: 'Ещё' },
      { id: 'danger', label: 'Опасная зона' },
    ];

    /**
     * Человеческая пауза: «45 с», «2 мин». 0 — повтор уже можно выполнять.
     */
    export function formatRetryDelay(value) {
      const ms = Number(value) || 0;
      if (ms <= 0) return 'сейчас';
      if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} с`;
      return `${Math.ceil(ms / 60_000)} мин`;
    }

    /**
     * Строка состояния фоновой синхронизации для панели.
     *
     * Машина состояний host-части: idle | running | backoff | error | paused.
     * Для backoff показываем «повтор через X» и число ошибок подряд — именно
     * это просил пользователь: не «долбить» зеркало, но видеть, когда будет
     * следующая попытка. Ошибка в тексте — уже очищенная host-частью строка.
     */
    export function automationStateLine(automation) {
      if (automation === null || automation === undefined || typeof automation !== 'object') return '';
      if (automation.enabled === false || automation.state === 'paused') return 'Автосинхронизация выключена в настройках.';
      const settings = automation.settings ?? {};
      const parts = [
        `Автосинхронизация: приём раз в ${settings.pullIntervalMinutes ?? 15} мин, отправка при изменениях (не чаще ${settings.pushMinIntervalMinutes ?? 5} мин)`,
      ];
      const backoff = automation.backoff ?? {};
      if (automation.state === 'running') parts.push('выполняется');
      if (automation.state === 'backoff') {
        const attempts = Number(backoff.attempts ?? 0) || 0;
        parts.push(`повтор через ${formatRetryDelay(backoff.retryInMs)}${attempts > 0 ? ` (ошибок подряд: ${attempts})` : ''}`);
      }
      if (automation.state === 'error') parts.push('ошибка — повтор не запланирован, нажмите «Повторить»');
      if (automation.lastPushAt) {
        parts.push(`последняя отправка ${new Date(automation.lastPushAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`);
      }
      const error = typeof automation.lastError === 'string' ? automation.lastError : '';
      const backoffError = typeof backoff.lastError === 'string' ? backoff.lastError : '';
      const shownError = error !== '' ? error : backoffError;
      if (shownError !== '' && (automation.state === 'backoff' || automation.state === 'error')) {
        parts.push(`ошибка: ${shownError}`);
      }
      return parts.join('; ');
    }

    /**
     * Верхний блок «Ручная синхронизация»: три явных шага для панели.
     *
     * Пользователь не находил кнопки ручного обмена — они лежали в карточке
     * «План и синхронизация» ниже настроек. Теперь блок стоит первым в панели:
     * «Проверить» (только сравнить), «Отправить» (primary) и «Принять».
     * Состояния берутся из общего store: busy — общий для всех кнопок,
     * syncResult — итог последнего действия с «что дальше» и «Повторить».
     */
    export function makeManualSyncCard({ h, S, Card, useSnapshot, run, runPlan, useState }) {
      /**
       * Легенда шагов — одна строка вместо трёх абзацев. Подробности у каждой
       * кнопки в title/aria-label: дублировать их в карточке больше не нужно.
       */
      const STEPS_HINT = 'Синхронизировать — принять изменения с сервера и отправить свои · Отправить — ваши изменения уйдут на сервер · Принять — забрать изменения с сервера · Проверить — только сравнить, ничего не менять.';
      return function ManualSyncCard() {
        const state = useSnapshot();
        const busy = state.busy !== '';
        const result = state.syncResult ?? null;
        const tone = syncResultTone(result);
        const automation = state.data?.automation;
        const automationOn = automation !== null && automation !== undefined && automation.enabled !== false;
        const trigger = (action) => {
          if (busy) return;
          if (action === 'plan') void runPlan();
          else void run(action);
        };
        const retry = () => {
          if (busy || result === null || result === undefined) return;
          if (result.action === 'plan') void runPlan();
          else if (typeof result.action === 'string' && result.action !== '') void run(result.action);
        };
        const spinner = () => h('span', { className: 'dshs-sync-spinner', 'aria-hidden': 'true' });
        const button = ({ key, label, busyText, hint, primary }) => h(
          'button',
          {
            key,
            type: 'button',
            className: primary ? 'dshs-btn-primary' : undefined,
            style: primary ? S.primary : S.button,
            disabled: busy,
            title: hint,
            // Доступное имя — видимая подпись кнопки; подсказка остаётся в title.
            'data-action': key,
            onClick: () => trigger(key),
          },
          state.busy === key ? spinner() : null,
          state.busy === key ? busyText : label,
        );
        // Итог последнего действия: ok/ошибка, «что дальше» и «Повторить».
        const resultStyle = tone === 'error' ? S.error : tone === 'ok' ? S.ok : S.note;
        // Задача 45: по проектам — «к отправке N» / «только приём — не
        // отправляется M» (план) или «отправлено X, пропущено Y» (push).
        const projectLines = result === null || result === undefined ? [] : syncProjectLines(result);
        const reasonHint = result !== null && result !== undefined && (result.action === 'plan' || result.action === 'push')
          ? SYNC_REASON_HINT
          : '';
        return h(
          Card,
          {
            title: 'Ручная синхронизация',
            hint: STEPS_HINT,
            meta: automationOn
              ? h(
                  'span',
                  {
                    // На узком окне подпись уходит в многоточие, а не распирает шапку.
                    style: {
                      ...S.badge,
                      // inline-block (а не inline-flex): только так работает
                      // text-overflow:ellipsis, когда шапка узкая.
                      display: 'inline-block',
                      lineHeight: '24px',
                      minWidth: 0,
                      maxWidth: '100%',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      background: 'rgba(40,150,80,0.16)',
                      color: 'var(--dsw-alias-state-success-primary, #2f9e44)',
                    },
                    title: 'Автосинхронизация работает в фоне: приём по расписанию и отправка при изменениях. Кнопки ниже запускают обмен вручную.',
                  },
                  'автосинхронизация включена',
                )
              : null,
          },
          h(
            'div',
            { className: 'dshs-manual-row', style: { ...S.buttons, gap: 8 } },
            button({ key: 'sync', label: 'Синхронизировать', busyText: 'Синхронизация…', hint: 'Принять изменения с сервера и отправить свои', primary: true }),
            button({ key: 'push', label: 'Отправить', busyText: 'Отправляю…', hint: 'Отправить разрешённые изменения; проект «только принимать» не отправляется' }),
            button({ key: 'pull', label: 'Принять', busyText: 'Принимаю…', hint: 'Забрать изменения с сервера' }),
            button({ key: 'plan', label: 'Проверить', busyText: 'Проверяю…', hint: 'Проверить, что есть в хранилище: только сравнить локальные сессии с зеркалом, ничего не менять' }),
          ),
          result === null || result === undefined
            ? null
            : h(
                'div',
                {
                  className: 'dshs-manual-result',
                  'data-tone': tone,
                  'aria-live': 'polite',
                  style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8, minWidth: 0 },
                },
                h('span', { style: { ...resultStyle, minWidth: 0 } }, syncResultText(result)),
                ...projectLines.map((line, index) => h(
                  'span',
                  { key: `project-${index}`, className: 'dshs-manual-project', style: { ...S.meta, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } },
                  line,
                )),
                reasonHint !== ''
                  ? h('span', { className: 'dshs-manual-reason-hint', style: { ...S.meta, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } }, reasonHint)
                  : null,
                h('span', { style: { ...S.meta, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } }, syncResultNext(result)),
                tone === 'error'
                  ? h(
                      'button',
                      { type: 'button', style: { ...S.buttonSmall, alignSelf: 'flex-start' }, disabled: busy, title: 'Повторить последнее действие', onClick: retry },
                      'Повторить',
                    )
                  : null,
              ),
        );
      };
    }

    /**
     * Статус резервного канала для бейджа карточки. Состояния из аудита:
     * не включён / не сохранён / не сверен / сверяется / сверен / ошибка.
     * `init` — живой прогресс полной сверки (`data.secondary.init`).
     *
     * Подписи и тон — из host-словаря `labels.reserveStatuses` (второй аргумент,
     * помощник src/client/labels.mjs). Своих подписей статусов в клиенте нет;
     * подсказки-действия остаются здесь: они зависят от живых счётчиков.
     */
    export function reserveStatusOf({ secondary, activeBackend, dirty, probe, init } = {}, labels) {
      const entry = (key) => ({
        key,
        label: labels === undefined || labels === null ? key : labels.labelOf('reserveStatuses', key),
        tone: labels === undefined || labels === null ? '' : labels.toneOf('reserveStatuses', key),
      });
      const backend = activeBackend ?? secondary?.backend ?? 'none';
      if (backend === 'none') {
        return { ...entry('off'), hint: 'Резерв выключен: сессии хранятся только в основном хранилище.' };
      }
      if (dirty === true) {
        return { ...entry('dirty'), hint: 'Настройки резерва ещё не сохранены — сначала «Сохранить», потом «Сверить».' };
      }
      // Полная сверка идёт прямо сейчас: это отдельное состояние, не ошибка.
      const comparing = init?.running === true
        || secondary?.init?.running === true
        || secondary?.status?.running === true;
      if (comparing) {
        const progress = init?.progress ?? secondary?.init?.progress ?? secondary?.status?.progress ?? null;
        const done = Number(progress?.filesDone ?? 0);
        const total = Number(progress?.filesTotal ?? 0);
        const dirs = Number(progress?.directoriesDone ?? 0);
        const listing = total === 0 && (progress?.phase === 'listing' || progress?.phase === 'starting' || dirs > 0);
        return {
          ...entry('comparing'),
          hint: !listing && total > 0
            ? `Полная сверка идёт: ${done} из ${total} файлов. Уже скачанное сохраняется — сверку можно отменить.`
            : dirs > 0
              ? `Полная сверка идёт: читаем состав облака, проверено папок: ${dirs}. Уже скачанное сохраняется — сверку можно отменить.`
              : 'Полная сверка идёт: читаем состав облака. Уже скачанное сохраняется — сверку можно отменить.',
        };
      }
      const status = secondary?.status;
      // Отмена — не ошибка канала: после неё резерв снова «не сверен».
      const statusFailed = status !== undefined && status !== null
        && status.ok === false
        && status.cancelled !== true
        && !/needs-compare|cancelled|отмен/i.test(String(status.code ?? ''));
      if ((probe !== null && probe !== undefined && probe.ok === false) || statusFailed) {
        const source = probe !== null && probe !== undefined && probe.ok === false ? probe : status;
        return { ...entry('error'), hint: reserveErrorText(source) };
      }
      if (secondary?.initialized === true) {
        return { ...entry('compared'), hint: 'Состав облака сверен: отправка в резерв разрешена.' };
      }
      return { ...entry('not-compared'), hint: 'Сначала сверка: отправка в резерв заблокирована, пока состав облака не проверен.' };
    }

    /**
     * Человеческий текст ошибки сверки: 401/403, таймаут, TLS, квота, сеть и
     * неподдерживаемый канал — с действием, а не «HTTP 403». Если известен
     * файл, на котором сорвалось скачивание, он называется в тексте.
     */
    export function reserveErrorText(result) {
      const code = String(result?.code ?? '');
      const message = String(result?.message ?? '');
      const both = `${code} ${message}`;
      const file = typeof result?.file === 'string' && result.file !== '' ? result.file : '';
      const withFile = (text) => (file === '' ? text : `${text} Файл: ${file}.`);
      if (/secondary\/not-configured/.test(code)) {
        return 'Резерв не включён: выберите режим в карточке «Резервный канал» и нажмите «Сохранить».';
      }
      if (/reserve\/unsupported/.test(code) || result?.skipped === true) {
        return 'Этот канал не умеет быструю сверку состава. Нажмите «Синхронизировать резерв» — она выполнит полную сверку с загрузкой.';
      }
      if (/reserve\/unauthorized|\b401\b|\b403\b|не принял логин|пароль приложения/i.test(both)) {
        return withFile('Логин или пароль приложения не принят (401/403). Проверьте логин Яндекс.Диска и пароль приложения «Файлы», затем сохраните настройки и повторите сверку.');
      }
      if (/reserve\/timeout|уложилась/i.test(both)) {
        return withFile('Облако не ответило за отведённое время (10–30 с). Проверьте интернет и повторите «Сверить»; для крупного облака используйте «Синхронизировать резерв».');
      }
      if (/Timeout|timeout|истекло/i.test(both)) {
        return withFile('Облако не ответило за отведённое время (файл — 30 с, операция — 15 мин). Проверьте интернет и повторите: уже скачанное не скачивается заново, сверка продолжится с места остановки.');
      }
      if (/TLS|SSL|certificate|schannel|EPROTO|сертификат/i.test(both)) {
        return 'Соединение TLS не установлено: проверьте системные сертификаты и время на компьютере, затем повторите сверку.';
      }
      if (/quota|507|недостаточно места|места на диске|переполнен/i.test(both)) {
        return 'В облаке закончилось место или превышен лимит запросов. Освободите место на Диске и повторите сверку — скачанное сохранено.';
      }
      if (/cancelled|отменена/i.test(both)) {
        return 'Сверка отменена. Уже скачанное сохранено: при следующем запуске скачивание продолжится с места остановки.';
      }
      if (/network|сеть|fetch failed|ECONN|EACCES|ENOTFOUND|оборвалось/i.test(both)) {
        return withFile('Сеть недоступна или соединение оборвалось. Проверьте интернет и повторите: скачивание продолжится с места остановки.');
      }
      return withFile(message || 'Сверка резерва не удалась: проверьте настройки канала и повторите.');
    }

    /** Есть ли несохранённые изменения в карточке «Хранилище». */
    export function storageDirtyOf(draft, saved) {
      const current = draft ?? {};
      const stored = saved ?? {};
      const same = (left, right) => String(left ?? '') === String(right ?? '');
      return !(
        same(current.backend ?? 'git', stored.backend ?? 'git')
        && same(current.branch ?? 'main', stored.branch ?? 'main')
        && same(current.remote, stored.remote)
        && same(current.repoDir, stored.repoDir)
        && same(current.projectPath, stored.projectPath)
        && same(current.projectId, stored.projectId)
        // Секреты и пути WebDAV/Yandex: смена логина, пароля/токена или
        // папки на Диске — тоже изменение «Хранилища». В /state секретов нет,
        // поэтому непустое поле пароля/токена означает «есть что сохранить».
        && same(current.webdavLogin, stored.webdavLogin)
        && same(current.webdavPath ?? 'dsh-sync', stored.webdavPath ?? 'dsh-sync')
        && same(current.webdavPassword, '')
        && same(current.yandexPath ?? 'dsh-sync', stored.yandexPath ?? 'dsh-sync')
        && same(current.yandexToken, '')
        // P0-3: пометка «только принимать (pull-only)» — часть настроек проекта.
        && (current.pullOnly === true) === (stored.pullOnly === true)
        && (current.attachments === true) === (stored.attachments === true)
        // Предпочтение внешнего плагина — часть настроек хранилища.
        && (current.useExternal !== false) === (stored.useExternal !== false)
      );
    }

    /**
     * Автоматизация и вложения: срок хранения вложений, автоудаление пустых
     * и уведомления об ошибках. Своя группа «грязных» полей — бейдж только
     * на карточке «Автоматизация и вложения».
     */
    export function automationDirtyOf(draft, saved) {
      const current = draft ?? {};
      const stored = saved ?? {};
      return !(
        Number(clampRetentionDays(current.attachmentsRetentionDays, stored.attachmentsRetentionDays ?? ATTACHMENTS_RETENTION_DEFAULT_DAYS))
          === Number(clampRetentionDays(stored.attachmentsRetentionDays ?? ATTACHMENTS_RETENTION_DEFAULT_DAYS))
        && Number(clampBlankQuarantineHours(current.blankQuarantineHours, stored.blankQuarantineHours ?? BLANK_QUARANTINE_DEFAULT_HOURS))
          === Number(clampBlankQuarantineHours(stored.blankQuarantineHours ?? BLANK_QUARANTINE_DEFAULT_HOURS))
        && (current.alertsNotify !== false) === (stored.alerts?.notify !== false)
      );
    }

    /**
     * Резервный канал: выбранный режим и его поля против сохранённых.
     * Изменение secondaryBackend/remote/folder/login/path/пароля зажигает
     * бейдж только на карточке «Резервный канал».
     */
    export function secondaryDirtyOf(draft, savedConfig) {
      const current = draft ?? {};
      const config = savedConfig ?? {};
      const saved = config.secondary ?? config;
      const same = (left, right) => String(left ?? '') === String(right ?? '');
      const backend = current.secondaryBackend ?? 'none';
      if (!same(backend, saved.backend ?? 'none')) return true;
      if (backend === 'folder') return !same(current.secondaryFolder, saved.folderDir);
      if (backend === 'webdav') {
        return !same(current.secondaryLogin, saved.webdavLogin ?? '')
          || !same(current.secondaryPath ?? 'dsh-sync', saved.webdavPath ?? 'dsh-sync')
          || !same(current.secondaryPassword, '');
      }
      if (backend === 'git') {
        return !same(current.secondaryRemote, saved.remote ?? '') || !same(current.secondaryPassword, '');
      }
      return false;
    }

    /** Известные бэкенды: всё остальное (в том числе непонятное из /state) — git. */
    const KNOWN_BACKENDS = ['git', 'folder', 'webdav', 'yandex'];

    /**
     * Черновик настроек «Хранилища» из сохранённого /state.
     *
     * `backend` берётся из `data.config.backend` как есть: раньше webdav и
     * yandex схлопывались в git, и после перезагрузки страницы «Сохранить»
     * молча переключало бэкенд на git. Секретов в /state нет — поля ввода
     * всегда пустые, а факт «сохранён» показывают флаги `*Stored`.
     */
    export function draftFromConfig(config, data) {
      const c = config ?? {};
      const saved = c.secondary ?? {};
      const live = data?.secondary ?? {};
      return {
        // P0: не схлопывать webdav/yandex в git.
        backend: KNOWN_BACKENDS.includes(c.backend) ? c.backend : 'git',
        branch: c.branch ?? 'main',
        remote: c.remote ?? '',
        repoDir: c.repoDir ?? '',
        projectPath: c.projectPath ?? '',
        projectId: c.projectId ?? '',
        pullOnly: c.pullOnly === true,
        attachments: c.attachments === true,
        attachmentsRetentionDays: clampRetentionDays(c.attachmentsRetentionDays),
        blankQuarantineHours: clampBlankQuarantineHours(c.blankQuarantineHours),
        // A4: уведомления об ошибках синхронизации (default true).
        alertsNotify: c.alerts?.notify !== false,
        autoUpdate: c.autoUpdate === true,
        // Секреты не приходят из /state: поля пустые, флаг — «есть в сейфе».
        yandexToken: '',
        yandexTokenStored: c.yandexTokenStored === true,
        yandexPath: c.yandexPath ?? 'dsh-sync',
        webdavLogin: c.webdavLogin ?? '',
        webdavPassword: '',
        webdavPasswordStored: c.webdavPasswordStored === true,
        webdavPath: c.webdavPath ?? 'dsh-sync',
        secondaryBackend: saved.backend ?? live.backend ?? 'none',
        secondaryRemote: saved.remote ?? '',
        secondaryLogin: saved.webdavLogin ?? '',
        secondaryPassword: '',
        secondaryPasswordStored: saved.passwordStored === true,
        secondaryPath: saved.webdavPath ?? live.webdavPath ?? 'dsh-sync',
        secondaryFolder: saved.folderDir ?? live.folderDir ?? '',
        useExternal: c.useExternal !== false,
      };
    }


    /**
     * «Хранить вложения в облаке (дней)»: целое 0–3650, 0 — не хранить.
     * Пустое/нечисловое значение не сбрасывает настройку: возвращается
     * `fallback` (в форме — сохранённое или 30).
     */
    export function clampRetentionDays(value, fallback = ATTACHMENTS_RETENTION_DEFAULT_DAYS) {
      const base = Number.isFinite(Number(fallback))
        ? Math.min(ATTACHMENTS_RETENTION_MAX_DAYS, Math.max(0, Math.trunc(Number(fallback))))
        : ATTACHMENTS_RETENTION_DEFAULT_DAYS;
      if (value === undefined || value === null) return base;
      if (typeof value === 'string' && value.trim() === '') return base;
      const days = Number(value);
      if (!Number.isFinite(days)) return base;
      return Math.min(ATTACHMENTS_RETENTION_MAX_DAYS, Math.max(0, Math.trunc(days)));
    }

    /**
     * «Убирать пустые сессии через (часов)»: целое 0–8760, 0 — выключено.
     * Пустое/нечисловое значение не сбрасывает настройку: возвращается
     * `fallback` (в форме — сохранённое или 24).
     */
    export function clampBlankQuarantineHours(value, fallback = BLANK_QUARANTINE_DEFAULT_HOURS) {
      const base = Number.isFinite(Number(fallback))
        ? Math.min(BLANK_QUARANTINE_MAX_HOURS, Math.max(0, Math.trunc(Number(fallback))))
        : BLANK_QUARANTINE_DEFAULT_HOURS;
      if (value === undefined || value === null) return base;
      if (typeof value === 'string' && value.trim() === '') return base;
      const hours = Number(value);
      if (!Number.isFinite(hours)) return base;
      return Math.min(BLANK_QUARANTINE_MAX_HOURS, Math.max(0, Math.trunc(hours)));
    }

      /** «1,4 МБ» из байт — как в остальных подписях страницы. */
      function megabytesText(bytes) {
        return `${(Number(bytes ?? 0) / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
      }

      /** Хвост длинного пути: имя файла и одна папка перед ним. */
      function shortReserveFile(rel) {
        const text = String(rel ?? '');
        const parts = text.split('/').filter((part) => part !== '');
        if (parts.length <= 2) return text;
        return `…/${parts.slice(-2).join('/')}`;
      }

/** Адрес хранилища без логина/пароля и query — чтобы не светить токены в UI. */
export function redactPrivacyAddress(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return '';
  try {
    const url = new URL(text);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      return url.toString().replace(/\/$/, '');
    }
  } catch {
    // scp-подобный адрес или путь
  }
  return text;
}

/**
 * «Куда уходят данные» для «Обзора»: основное хранилище, резерв, состав
 * передачи и честное предупреждение, что шифрования содержимого нет.
 * Секреты из config сюда не попадают; адрес очищается от userinfo.
 */
export function privacyFactsOf(data) {
  const cfg = data?.config;
  if (cfg === null || cfg === undefined || typeof cfg !== 'object') {
    return { loading: true, configured: false, primary: '', secondary: '', secondaryConfigured: false, attachments: false, profile: false, workspace: false };
  }
  const backend = cfg.backend ?? 'git';
  let primary = '';
  let primaryConfigured = false;
  if (backend === 'folder') {
    primary = typeof cfg.repoDir === 'string' && cfg.repoDir.trim() !== '' ? `облачная папка: ${cfg.repoDir}` : '';
    primaryConfigured = primary !== '';
  } else if (backend === 'webdav') {
    primary = `Яндекс.Диск (WebDAV)${cfg.webdavPath ? ` /${cfg.webdavPath}` : ''}`;
    primaryConfigured = Boolean(cfg.webdavLogin) || cfg.webdavPasswordStored === true;
  } else if (backend === 'yandex') {
    primary = `Яндекс.Диск (API)${cfg.yandexPath ? ` /${cfg.yandexPath}` : ''}`;
    primaryConfigured = cfg.yandexTokenStored === true;
  } else {
    const remote = redactPrivacyAddress(cfg.remote);
    primaryConfigured = remote !== '';
    primary = remote !== ''
      ? `Git: ${remote}`
      : (data?.ready === true && cfg.repoDir ? `локальный Git-репозиторий: ${cfg.repoDir}` : '');
  }
  const secondary = cfg.secondary;
  const secondaryBackend = secondary?.backend ?? 'none';
  let secondaryLabel = '';
  if (secondaryBackend === 'folder') secondaryLabel = `папка: ${secondary?.folderDir ?? ''}`.trim();
  else if (secondaryBackend === 'git') secondaryLabel = `Git: ${redactPrivacyAddress(secondary?.remote) || secondary?.repoDir || ''}`.trim();
  else if (secondaryBackend === 'webdav') secondaryLabel = 'Яндекс.Диск (WebDAV)';
  else if (secondaryBackend === 'yandex') secondaryLabel = 'Яндекс.Диск (API)';
  const secondaryConfigured = secondaryBackend !== 'none' && secondaryLabel !== '';
  return {
    loading: false,
    configured: primaryConfigured || secondaryConfigured,
    primary,
    secondary: secondaryLabel,
    secondaryConfigured,
    attachments: cfg.attachments === true,
    profile: cfg.profile?.enabled !== false,
    workspace: cfg.workspace?.enabled !== false,
  };
}

/**
 * Фабрика карточки: отдаёт компоненты и помощники в замыкание index.mjs.
 * Зависимости apply(ctx) (t/publish/refresh/run/save и действия онбординга) и
 * компоненты страницы приходят аргументами, поэтому поведение остаётся прежним.
 */
export function makeSyncCard({ h, React, S, CollapsedItem, useSnapshot, themeScheme, lastErrorLine, outboxCount, SessionGroupsCounter, ProfileLayerSection, SessionModesSection, SessionRulesPanel, Card, Collapsible, PlanBucket, ReserveStatusBadge, SaveBadge, SaveRow, SectionAccordion, SyncProgress, ConflictsSection, t, publish, refresh, run, runPlan, save, setAutoSync, refreshOnboarding, runOnboardingAction, copyOnboardingCommand, cardHooks, labels }) {
      // Верхний блок «Ручная синхронизация»: три шага и итог последнего запуска.
      const ManualSyncCard = makeManualSyncCard({ h, S, Card, useSnapshot, run, runPlan, useState: React.useState });
      /**
       * Полоса прогресса полной сверки резерва (П6/П7).
       *
       * Показывает «N из M файлов», «X из Y МБ», текущий файл и фазу; во время
       * работы — кнопку «Отменить». После завершения — отчёт: скачано,
       * пропущено, ошибки с файлом и подсказкой. Источник данных —
       * `data.secondary.init` (живой снимок) и `data.secondary.status`
       * (сохранённый итог `scope: 'secondary-init'`).
       */
      function ReserveProgress({ init, status, busy, onCancel }) {
        const progress = init?.progress ?? null;
        const running = init?.running === true || status?.running === true;
        const totals = status?.totals ?? progress?.totals ?? null;
        const failedNow = status?.ok === false && running !== true;
        const report = status?.scope === 'secondary-init' || totals !== null;
        if (running !== true && report !== true && failedNow !== true) return null;
        const filesTotal = Number(progress?.filesTotal ?? totals?.files ?? 0);
        const filesDone = Number(progress?.filesDone ?? (totals ? Number(totals.downloaded ?? 0) + Number(totals.skipped ?? 0) : 0));
        const dirsDone = Number(progress?.directoriesDone ?? 0);
        const listing = filesTotal === 0
          && (progress?.phase === 'listing' || progress?.phase === 'starting' || dirsDone > 0);
        const bytesTotal = Number(progress?.bytesTotal ?? totals?.bytes ?? 0);
        const bytesDone = Number(progress?.bytesDone ?? (running === true ? 0 : Number(totals?.bytes ?? 0)));
        const percent = Math.max(0, Math.min(100, Math.round(Number(
          progress?.percent ?? status?.percent ?? (running === true ? 0 : 100),
        ))));
        const phase = String(progress?.phase ?? status?.phase ?? (running === true ? 'download' : 'done'));
        // Подпись фазы — из host-словаря labels.reservePhases; неизвестная фаза
        // показывается кодом, а не исчезает из строки прогресса.
        const phaseLabel = labels.labelOf('reservePhases', phase);
        const currentFile = typeof progress?.currentFile === 'string' ? progress.currentFile : '';
        const currentDirectory = typeof progress?.currentDirectory === 'string' ? progress.currentDirectory : '';
        const cancelRequested = init?.cancelRequested === true;
        const file = typeof status?.file === 'string' ? status.file : '';
        const hint = typeof status?.hint === 'string' && status.hint !== '' ? status.hint : '';
        const failText = failedNow
          ? `${status?.message || 'полная сверка резерва не удалась'}${file !== '' ? ` Файл: ${file}.` : ''}${hint !== '' ? ` ${hint}` : ''}`
          : '';
        const counts = totals !== null
          ? `скачано: ${Number(totals.downloaded ?? 0)} · пропущено: ${Number(totals.skipped ?? 0)}${Number(totals.failed ?? 0) > 0 ? ` · ошибок: ${Number(totals.failed)}` : ''}`
          : '';
        return h(
          'div',
          {
            className: 'dshs-reserve-progress',
            'data-state': running === true ? 'running' : failedNow ? 'error' : 'done',
          },
          h(
            'div',
            { className: 'dshs-reserve-progress-head' },
            h('span', { className: 'dshs-reserve-progress-title' }, running === true ? 'Полная сверка резерва' : 'Сверка резерва завершена'),
            h(
              'span',
              { className: 'dshs-reserve-progress-count' },
              running === true && listing
                ? `проверено папок: ${dirsDone}`
                : `${filesDone} из ${filesTotal} файлов`,
            ),
          ),
          h(
            'div',
            {
              className: 'dshs-reserve-progress-track',
              role: 'progressbar',
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuenow': String(percent),
              'aria-label': 'Прогресс полной сверки резерва',
            },
            h('span', { className: 'dshs-reserve-progress-fill', style: { width: `${percent}%` } }),
          ),
          h(
            'span',
            { className: 'dshs-reserve-progress-meta' },
            `${megabytesText(bytesDone)} из ${megabytesText(bytesTotal)} · ${percent}%${phaseLabel !== '' ? ` · ${phaseLabel}` : ''}`,
          ),
          running === true && currentFile !== ''
            ? h('span', { className: 'dshs-reserve-progress-file', title: currentFile }, `сейчас: ${shortReserveFile(currentFile)}`)
            : running === true && currentDirectory !== ''
              ? h('span', { className: 'dshs-reserve-progress-file', title: currentDirectory }, `сейчас: ${shortReserveFile(currentDirectory)}`)
              : null,
          running !== true && counts !== ''
            ? h('span', { className: 'dshs-reserve-progress-file' }, counts)
            : null,
          failText !== ''
            ? h('span', { className: 'dshs-reserve-progress-error' }, failText)
            : null,
          running === true
            ? h(
                'div',
                { className: 'dshs-reserve-progress-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dshs-reserve-cancel',
                    style: S.buttonSmall,
                    disabled: busy === true && cancelRequested === true,
                    title: 'Остановить скачивание: уже скачанное останется, следующий запуск продолжит с места остановки',
                    onClick: () => { if (typeof onCancel === 'function') onCancel(); },
                  },
                  cancelRequested === true ? 'Отмена…' : 'Отменить',
                ),
              )
            : null,
        );
      }

      // --- M4: онбординг нового устройства ---------------------------------
      // Карточка «Это новое устройство» и чип в шапке карточки «Сессии и режим».
      // Данные приходят только из host-маршрута /api/dsh-sync/onboarding: ни
      // значения секретов, ни их маски в браузер не передаются.

      // Подписи и тон статусов онбординга — из host-словаря
      // labels.onboardingStatuses; здесь остаётся только оформление по тону.
      const ONBOARDING_TONE_STYLES = {
        ok: { background: 'rgba(47,158,68,0.14)', border: '1px solid rgba(47,158,68,0.45)', color: 'var(--dsw-alias-state-success-primary, #2f9e44)' },
        warn: { background: 'rgba(247,190,76,0.16)', border: '1px solid rgba(247,190,76,0.5)', color: 'var(--dsw-alias-state-warn-primary, #b36b00)' },
        error: { background: 'rgba(209,36,47,0.14)', border: '1px solid rgba(209,36,47,0.5)', color: 'var(--dsw-alias-state-error-primary, #d1242f)' },
        muted: { background: 'rgba(128,128,128,0.14)', border: '1px solid rgba(128,128,128,0.4)', color: 'inherit' },
      };

      /** Русская форма «1 шаг / 2 шага / 5 шагов». */
      const stepsWord = (count) => {
        const value = Math.abs(Number(count) || 0) % 100;
        const last = value % 10;
        if (value >= 11 && value <= 14) return 'шагов';
        if (last === 1) return 'шаг';
        if (last >= 2 && last <= 4) return 'шага';
        return 'шагов';
      };

      /** Оформление бейджа статуса: тон приходит от host-части. */
      const onboardingToneStyle = (status) => ONBOARDING_TONE_STYLES[labels.toneOf('onboardingStatuses', status) || 'muted']
        ?? ONBOARDING_TONE_STYLES.muted;

      function OnboardingBadge({ status }) {
        // Код статуса приходит от host-части; неизвестный показываем как есть,
        // оформление — по тону из того же словаря (fallback — приглушённый).
        const code = typeof status === 'string' && status !== '' ? status : 'todo';
        return h('span', {
          className: 'dshs-onboarding-badge',
          'data-status': code,
          style: onboardingToneStyle(code),
        }, labels.labelOf('onboardingStatuses', code));
      }

      /** Компактный чип «Это новое устройство? N шагов» в шапке карточки «Сессии». */
      function OnboardingChip({ open, summary }) {
        const data = summary ?? null;
        const count = Math.max(0, Number(data?.count ?? 0) || 0);
        const ready = data?.ready === true && count === 0;
        const label = ready
          ? 'Всё готово'
          : count > 0
            ? `Это новое устройство? ${count} ${stepsWord(count)}`
            : 'Это новое устройство?';
        const readyTone = ready
          ? {
              background: 'rgba(47,158,68,0.1)',
              border: '1px solid rgba(47,158,68,0.5)',
              color: 'var(--dsw-alias-state-success-primary, #2f9e44)',
            }
          : {};
        return h('button', {
          type: 'button',
          className: 'dshs-onboarding-chip',
          'data-ready': ready ? 'true' : 'false',
          'data-count': String(count),
          'aria-expanded': open === true ? 'true' : 'false',
          title: ready ? 'Все шаги нового устройства выполнены' : 'Открыть проверку нового устройства',
          // Кнопка — из общей системы (32 px, radius 10, 600/12.5), только
          // компактнее по горизонтали: чип стоит в шапке карточки.
          style: { ...S.buttonSmall, padding: '0 12px', ...readyTone },
          onClick: () => {
            const next = open !== true;
            publish({ onboardingOpen: next, onboardingNotice: '', onboardingError: '' });
            if (next) void refreshOnboarding();
          },
        }, ready ? '✓ ' : '', label, open === true ? ' ▴' : ' ▾');
      }

      function OnboardingActionButton({ action, busy, confirm }) {
        if (action === null || action === undefined) return null;
        const awaiting = action.route === 'local-only-migration' && confirm === action.route;
        return h(
          'button',
          {
            type: 'button',
            style: S.buttonSmall,
            disabled: busy === true,
            'data-confirm': awaiting ? 'true' : 'false',
            onClick: () => void runOnboardingAction(action.route),
          },
          awaiting ? 'Подтвердить удаление копий' : (action.label ?? 'Выполнить'),
        );
      }

      /** Один шаг онбординга: бейдж статуса, заголовок, пояснение, действие. */
      function OnboardingStep({ step, busy, confirm }) {
        return h(
          'div',
          { className: 'dshs-onboarding-step', 'data-step': step.id, 'data-status': step.status },
          h(OnboardingBadge, { status: step.status }),
          h(
            'div',
            { className: 'dshs-onboarding-step-text' },
            h('span', { className: 'dshs-onboarding-step-title' }, step.title),
            step.detail ? h('span', { className: 'dshs-onboarding-step-detail' }, step.detail) : null,
          ),
          h(OnboardingActionButton, { action: step.action, busy, confirm }),
        );
      }

      /** Блок «Песочница и доступы»: статус из ctx/filePolicy, unknown если API нет. */
      function SandboxBlock({ sandbox }) {
        const value = sandbox ?? {
          status: 'unknown',
          label: 'Песочница: состояние неизвестно',
          detail: 'Версия DSH не отдаёт политику файловой песочницы.',
          allowed: [],
          denied: [],
          approvals: '',
        };
        const allowed = Array.isArray(value.allowed) ? value.allowed : [];
        const denied = Array.isArray(value.denied) ? value.denied : [];
        return h(
          'div',
          { className: 'dshs-onboarding-block', 'data-status': value.status, 'data-sandbox': value.status },
          h('div', { className: 'dshs-onboarding-block-title' }, value.label),
          value.detail ? h('div', { className: 'dshs-onboarding-step-detail' }, value.detail) : null,
          allowed.length > 0 || denied.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
                allowed.length > 0
                  ? h(
                      'div',
                      null,
                      h('span', { style: S.label }, 'Разрешено'),
                      h('ul', { className: 'dshs-onboarding-list' }, ...allowed.map((item, index) => h('li', { key: `a${index}`, className: 'dshs-onboarding-allow' }, item))),
                    )
                  : null,
                denied.length > 0
                  ? h(
                      'div',
                      null,
                      h('span', { style: S.label }, 'Запрещено'),
                      h('ul', { className: 'dshs-onboarding-list' }, ...denied.map((item, index) => h('li', { key: `d${index}`, className: 'dshs-onboarding-deny' }, item))),
                    )
                  : null,
              )
            : null,
          value.approvals ? h('div', { className: 'dshs-onboarding-step-detail' }, value.approvals) : null,
        );
      }

      /** Блок «Секреты»: какие рефы есть, без значений и масок. */
      function SecretsBlock({ secrets, busy }) {
        const list = Array.isArray(secrets) ? secrets : [];
        return h(
          'div',
          { className: 'dshs-onboarding-block', 'data-secrets': String(list.length) },
          h('div', { className: 'dshs-onboarding-block-title' }, 'Секреты'),
          h('div', { className: 'dshs-onboarding-step-detail' }, 'Значения хранятся в credential store DSH и в браузер не передаются — здесь только «есть/нет».'),
          ...list.map((secret) => h(
            'div',
            { key: secret.id, className: 'dshs-secret-row', 'data-secret': secret.id, 'data-present': secret.present === true ? 'true' : 'false' },
            h('span', {
              style: {
                ...S.dot,
                background: secret.present === true
                  ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
                  : 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))',
              },
            }),
            h('span', { style: { fontWeight: 600 } }, secret.title),
            h('span', { style: { ...S.meta, overflowWrap: 'anywhere' } }, secret.ref),
            h('span', { style: secret.present === true ? S.ok : S.note }, secret.present === true ? 'есть' : 'нет'),
            h('span', { style: S.hint }, secret.purpose),
          )),
          h(
            'button',
            { type: 'button', style: S.buttonSmall, disabled: busy === true, onClick: () => void runOnboardingAction('refresh') },
            busy === true ? 'Проверка…' : 'Проверить',
          ),
        );
      }

      /** Git-команды нового устройства: адрес уже без логина/пароля. */
      function OnboardingCommands({ commands }) {
        const list = Array.isArray(commands) ? commands : [];
        if (list.length === 0) return null;
        return h(
          'div',
          { className: 'dshs-onboarding-block' },
          h('div', { className: 'dshs-onboarding-block-title' }, 'Git-команды для нового устройства'),
          h('div', { className: 'dshs-onboarding-step-detail' }, 'Скопируйте и выполните в терминале. Токен в команды не подставляется.'),
          h(
            'div',
            { className: 'dshs-onboarding-commands' },
            ...list.map((item, index) => h(
              'div',
              { key: `cmd${index}`, className: 'dshs-onboarding-command' },
              h('code', null, item.command),
              h(
                'button',
                { type: 'button', style: S.buttonSmall, onClick: () => void copyOnboardingCommand(item.command) },
                'Копировать',
              ),
            )),
          ),
        );
      }

      /** Карточка онбординга: шаги, песочница, секреты и git-команды. */
      function OnboardingCard({ data, busy, error, notice, confirm }) {
        const report = data ?? null;
        const steps = Array.isArray(report?.steps) ? report.steps : [];
        const okCount = steps.filter((step) => step.status === 'ok').length;
        const counts = report === null
          ? null
          : [
              ['fail', report.fail, 'ошибок'],
              ['warn', report.warn, 'внимание'],
              ['todo', report.todo, 'не настроено'],
            ].filter(([, value]) => Number(value ?? 0) > 0);
        return h(
          Card,
          {
            title: 'Это новое устройство',
            hint: 'Проверка нового компьютера: инструменты, версия DSH, секреты, профиль, синхронизация и рабочие пространства. Значения секретов не показываются — только «есть/нет».',
            meta: h(
              'span',
              { className: 'dshs-groups-counter' },
              report === null ? 'шаги не загружены' : `готово ${okCount} из ${steps.length}`,
            ),
          },
          h(
            'div',
            { className: 'dshs-onboarding-top', style: S.buttons },
            h(
              'button',
              {
                type: 'button',
                className: 'dshs-btn-primary',
                style: S.primary,
                disabled: busy === true,
                onClick: () => void runOnboardingAction('refresh'),
              },
              busy === true ? 'Проверка…' : 'Проверить',
            ),
            h(
              'button',
              { type: 'button', style: S.buttonSmall, onClick: () => publish({ onboardingOpen: false }) },
              'Свернуть',
            ),
            report !== null
              ? h('span', { style: S.meta }, `версия DSH: ${report.version?.current || 'неизвестна'} (нужна ${report.version?.min ?? '0.2.3-alpha.2'}+)`)
              : null,
          ),
          error ? h('div', { style: S.error }, error) : null,
          notice ? h('div', { style: S.ok }, notice) : null,
          report === null
            ? h('span', { style: S.hint }, busy === true ? 'Собираем шаги нового устройства…' : 'Шаги ещё не загружены — нажмите «Проверить».')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
                counts !== null && counts.length > 0
                  ? h(
                      'div',
                      { style: S.buttons },
                      ...counts.map(([status, value, label]) => h(
                        'span',
                        { key: status, className: 'dshs-onboarding-badge', 'data-status': status, style: onboardingToneStyle(status) },
                        `${label}: ${value}`,
                      )),
                    )
                  : h('span', { style: S.ok }, report.ready === true ? 'Все обязательные шаги выполнены.' : 'Шаги требуют внимания.'),
                h(
                  'div',
                  { className: 'dshs-onboarding-steps', 'data-count': String(steps.length) },
                  ...steps.map((step) => h(OnboardingStep, { key: step.id, step, busy: busy === true, confirm: confirm ?? '' })),
                ),
                h(SandboxBlock, { sandbox: report.sandbox }),
                h(SecretsBlock, { secrets: report.secrets, busy: busy === true }),
                h(OnboardingCommands, { commands: report.commands }),
                h('span', { style: S.hint }, 'Данные собраны на этом устройстве: сеть используется только для проверки репозитория. Секреты читаются как «есть/нет» и в браузер не попадают.'),
              ),
        );
      }

      /**
       * Подтверждение безвозвратного удаления: role=alertdialog,
       * aria-modal, фокус входит в блок, Tab зациклен, Escape — отмена,
       * фокус возвращается на кнопку, открывшую подтверждение.
       */
      function DangerConfirm({ label, onCancel, className, children }) {
        const ref = React.useRef(null);
        React.useEffect(() => {
          const node = ref.current;
          const previous = typeof document !== 'undefined' ? document.activeElement : null;
          const selector = 'button:not(:disabled), input:not(:disabled), [href], [tabindex="0"]';
          try {
            const first = node && typeof node.querySelector === 'function' ? node.querySelector(selector) : null;
            (first ?? node)?.focus?.({ preventScroll: true });
          } catch { /* фокус — улучшение */ }
          const onKeyDown = (event) => {
            if (event.key === 'Escape') {
              event.preventDefault?.();
              if (typeof onCancel === 'function') onCancel();
              return;
            }
            if (event.key !== 'Tab' || !node || typeof node.querySelectorAll !== 'function') return;
            const items = [...node.querySelectorAll(selector)].filter((el) => !el.closest?.('[hidden]'));
            if (items.length === 0) {
              event.preventDefault?.();
              node.focus?.();
              return;
            }
            const first = items[0];
            const last = items[items.length - 1];
            const active = document.activeElement;
            if (event.shiftKey && (active === first || active === node)) {
              event.preventDefault?.();
              last.focus?.();
            } else if (!event.shiftKey && active === last) {
              event.preventDefault?.();
              first.focus?.();
            }
          };
          document.addEventListener('keydown', onKeyDown, true);
          return () => {
            document.removeEventListener('keydown', onKeyDown, true);
            try {
              if (previous && previous.isConnected !== false && typeof previous.focus === 'function') {
                previous.focus({ preventScroll: true });
              }
            } catch { /* не критично */ }
          };
        }, []);
        return h(
          'div',
          {
            ref,
            className: `dshs-danger-confirm${typeof className === 'string' && className !== '' ? ` ${className}` : ''}`,
            role: 'alertdialog',
            'aria-modal': 'true',
            'aria-label': label,
            'aria-live': 'assertive',
            tabIndex: -1,
            style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, outline: 'none' },
          },
          children,
        );
      }

      /**
       * Архив и восстановление: «Забрать всё» собирает ZIP на host-части,
       * «Проверить архив» показывает план без записи, «Восстановить» —
       * отдельное подтверждение, которое пишет только отсутствующие файлы
       * в текущий dshHome и не перезаписывает существующие.
       */
      function ArchiveSection() {
        const [exportPath, setExportPath] = React.useState('');
        const [importPath, setImportPath] = React.useState('');
        const [passphrase, setPassphrase] = React.useState('');
        const [busy, setBusy] = React.useState('');
        const [exportNote, setExportNote] = React.useState(null);
        const [importNote, setImportNote] = React.useState(null);
        const [check, setCheck] = React.useState(null);

        const errorText = (error) => (error instanceof Error ? error.message : String(error));
        const message = (note) => {
          if (note === null) return null;
          const color = note.tone === 'error'
            ? 'var(--dsw-alias-state-error-primary, #d1242f)'
            : note.tone === 'ok'
              ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
              : undefined;
          return h(
            'div',
            {
              role: note.tone === 'error' ? 'alert' : 'status',
              'aria-live': 'polite',
              style: { ...S.note, color, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 0 },
            },
            note.text,
            note.sub ? h('span', { style: { ...S.hint, display: 'block', overflowWrap: 'anywhere' } }, note.sub) : null,
          );
        };

        const handleExport = async () => {
          if (busy !== '') return;
          setBusy('export');
          setExportNote(null);
          try {
            const result = await post(ARCHIVE_EXPORT_PATH, { outPath: exportPath.trim(), passphrase }, { timeoutMs: TIMEOUT_RUN_MS });
            if (result?.ok !== true) {
              setExportNote({ tone: 'error', text: result?.message || 'Не удалось собрать архив.' });
              return;
            }
            setExportPath(result.path || exportPath);
            setImportPath(result.path || '');
            setCheck(null);
            setImportNote(null);
            const missing = Number(result.attachmentMissing ?? 0);
            setExportNote({
              tone: 'ok',
              text: `Архив готов: ${result.path}`,
              sub: `${result.encrypted === true ? 'Архив зашифрован (AES-256-GCM). ' : 'Архив не зашифрован. '}Сессий: ${result.sessions}, вложений: ${result.attachments}, файлов: ${result.files}, размер: ${formatBytesShort(result.archiveBytes)}${missing > 0 ? `; не найдено вложений: ${missing}` : ''}.`,
            });
          } catch (error) {
            setExportNote({ tone: 'error', text: errorText(error) });
          } finally {
            setBusy('');
          }
        };

        const handleCheck = async () => {
          if (busy !== '') return;
          const archivePath = importPath.trim();
          if (archivePath === '') {
            setImportNote({ tone: 'error', text: 'Укажите путь к архиву.' });
            return;
          }
          setBusy('check');
          setImportNote(null);
          setCheck(null);
          try {
            const result = await post(ARCHIVE_IMPORT_PATH, { archivePath, apply: false, passphrase }, { timeoutMs: TIMEOUT_RUN_MS });
            if (result?.ok !== true) {
              const problems = Array.isArray(result?.problems) && result.problems.length > 0 ? result.problems.join('\n') : '';
              setImportNote({ tone: 'error', text: result?.message || 'Архив не прошёл проверку.', sub: problems });
              return;
            }
            setCheck(result);
            const counts = result.manifest?.counts ?? null;
            const parts = [];
            if (counts) parts.push(`В архиве: сессий ${counts.sessions}, вложений ${counts.attachments}, файлов ${counts.files}, размер ${formatBytesShort(counts.bytes)}.`);
            parts.push(`Будет записано файлов: ${result.plannedWrites}; уже существуют и будут пропущены: ${result.skippedExisting}.`);
            const sub = [];
            if (result.workspaceSkipped) sub.push('Текущий workspace.json не будет заменён: версия из архива сохранится рядом как workspace.from-archive.json.');
            if (Number(result.manifest?.missingAttachments ?? 0) > 0) sub.push(`В архиве не хватало вложений: ${result.manifest.missingAttachments}.`);
            setImportNote({ tone: 'ok', text: `Проверка пройдена. ${parts.join(' ')}`, sub: sub.join(' ') });
          } catch (error) {
            setImportNote({ tone: 'error', text: errorText(error) });
          } finally {
            setBusy('');
          }
        };

        const handleApply = async () => {
          if (busy !== '' || check?.ok !== true || check.applied === true) return;
          setBusy('apply');
          setImportNote(null);
          try {
            const result = await post(ARCHIVE_IMPORT_PATH, { archivePath: importPath.trim(), apply: true, passphrase }, { timeoutMs: TIMEOUT_RUN_MS });
            if (result?.ok !== true) {
              const stopped = Number(result?.written ?? 0);
              setImportNote({
                tone: 'error',
                text: result?.message || 'Восстановление не выполнено.',
                sub: stopped > 0 ? `Успело записаться файлов: ${stopped}. Проверьте сообщение и при необходимости повторите проверку и восстановление.` : '',
              });
              return;
            }
            setCheck((current) => (current ? { ...current, applied: true } : current));
            setPassphrase('');
            const sub = ['Перезапустите DSH, чтобы восстановленные сессии и вложения появились в интерфейсе.'];
            if (result.workspaceSkipped) sub.push('Текущий workspace.json не заменён; версия из архива сохранена рядом как workspace.from-archive.json.');
            if (typeof result.workspaceAlternate === 'string' && result.workspaceAlternate !== '') sub.push(`Файл из архива: ${result.workspaceAlternate}`);
            setImportNote({
              tone: 'ok',
              text: `Восстановление выполнено: записано файлов ${result.written}, пропущено существующих ${result.skippedExisting}.`,
              sub: sub.join(' '),
            });
          } catch (error) {
            setImportNote({ tone: 'error', text: errorText(error) });
          } finally {
            setBusy('');
          }
        };

        const fieldStyle = { ...S.input, colorScheme: themeScheme(), width: '100%', boxSizing: 'border-box', minWidth: 0 };
        const rowStyle = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', minWidth: 0 };
        // Подписи лежат в колонке, а не в строке: flex-basis 280px растянул бы
        // каждое поле по вертикали на 280px (проверено живой вёрсткой).
        const fieldWrap = S.field;
        const canApply = check?.ok === true && check.applied !== true;
        return h(
          'div',
          { className: 'dshs-archive', style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
            h(
              'label',
              { style: fieldWrap },
              h('span', { style: S.label }, 'Куда сохранить архив (необязательно)'),
              h('input', {
                className: 'dshs-archive-export-path',
                style: fieldStyle,
                type: 'text',
                value: exportPath,
                placeholder: 'по умолчанию: папка DSH / dsh-sync / exports / dsh-sessions-export-….zip',
                disabled: busy !== '',
                onChange: (event) => setExportPath(event.target.value),
                'aria-label': 'Путь для сохранения архива',
              }),
            ),
            h(
              'label',
              { style: fieldWrap },
              h('span', { style: S.label }, 'Пароль архива (необязательно)'),
              h('input', {
                className: 'dshs-archive-passphrase',
                style: fieldStyle,
                type: 'password',
                value: passphrase,
                autoComplete: 'new-password',
                placeholder: 'если задан — ZIP шифруется AES-256-GCM; пароль не сохраняется',
                disabled: busy !== '',
                onChange: (event) => {
                  setPassphrase(event.target.value);
                  setCheck(null);
                  setImportNote(null);
                },
                'aria-label': 'Пароль архива (необязательно)',
              }),
            ),
            h(
              'div',
              { style: rowStyle },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshs-btn-primary dshs-archive-export',
                  style: S.primary,
                  disabled: busy !== '',
                  onClick: () => void handleExport(),
                },
                busy === 'export' ? 'Собираем архив…' : 'Забрать всё',
              ),
              h('span', { style: S.hint }, 'Один ZIP: сессии, нужные вложения и профиль. Остановите синхронизацию на время экспорта.'),
            ),
            message(exportNote),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, borderTop: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))', paddingTop: 10 } },
            h(
              'label',
              { style: fieldWrap },
              h('span', { style: S.label }, 'Путь к архиву для восстановления'),
              h('input', {
                className: 'dshs-archive-import-path',
                style: fieldStyle,
                type: 'text',
                value: importPath,
                placeholder: 'вставьте путь к ZIP; после экспорта он подставится сам',
                disabled: busy !== '',
                onChange: (event) => {
                  setImportPath(event.target.value);
                  setCheck(null);
                  setImportNote(null);
                },
                'aria-label': 'Путь к архиву для восстановления',
              }),
            ),
            h(
              'div',
              { style: rowStyle },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshs-archive-check',
                  style: S.button,
                  disabled: busy !== '' || importPath.trim() === '',
                  onClick: () => void handleCheck(),
                },
                busy === 'check' ? 'Проверяем архив…' : 'Проверить архив',
              ),
              canApply
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dshs-btn-primary dshs-archive-apply',
                      style: S.primary,
                      disabled: busy !== '',
                      onClick: () => void handleApply(),
                    },
                    busy === 'apply' ? 'Восстанавливаем…' : 'Восстановить',
                  )
                : null,
              h('span', { style: S.hint }, 'Проверка ничего не меняет. Восстановление пишет только отсутствующие файлы в текущий DSH; существующие не перезаписываются.'),
            ),
            message(importNote),
          ),
        );
      }

      function SyncCard(props) {
        const view = props?.view;
        const state = useSnapshot();
        const data = state.data;
        const [update, setUpdate] = React.useState(cardHooks.update());
        const [updateNote, setUpdateNote] = React.useState('');
        const [probe, setProbe] = React.useState(null);
        // Активная вкладка страницы; состояние синхронизации и фокус приходят
        // через store (syncTab/syncFocus), чтобы клики из шапки переключали её.
        const [localTab, setLocalTab] = React.useState('overview');
        const [tabMount] = React.useState(() => ({ current: false }));
        // Результат лёгкой сверки резерва («Сверить» → secondary-probe).
        const [secondaryProbe, setSecondaryProbe] = React.useState(null);
        const [draft, setDraft] = React.useState(() => ({ backend: 'git', branch: 'main', remote: '', repoDir: '', yandexToken: '', yandexPath: 'dsh-sync', webdavLogin: '', webdavPassword: '', webdavPath: 'dsh-sync', secondaryBackend: 'none', secondaryRemote: '', secondaryLogin: '', secondaryPassword: '', secondaryPath: 'dsh-sync', secondaryFolder: '', projectPath: '', projectId: '', pullOnly: false, attachments: false, attachmentsRetentionDays: ATTACHMENTS_RETENTION_DEFAULT_DAYS, blankQuarantineHours: BLANK_QUARANTINE_DEFAULT_HOURS, alertsNotify: true, autoUpdate: false, useExternal: true, ...(cardHooks.draft() ?? {}) }));
        const [touched, setTouched] = React.useState(cardHooks.touched());

        React.useEffect(() => {
          let alive = true;
          fetch(UPDATE_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
            .then((response) => response.json())
            .then((payload) => { if (alive && payload?.ok === true) setUpdate(payload); })
            .catch(() => {});
          return () => { alive = false; };
        }, []);

        const applyUpdate = async () => {
          setUpdateNote('Обновляем…');
          try {
            const response = await fetch(UPDATE_APPLY_PATH, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
            const payload = await response.json();
            setUpdateNote(payload?.ok === true
              ? 'Обновление запущено. Перезапустите DSH.'
              : (payload?.message ?? 'не удалось запустить обновление'));
          } catch (error) {
            setUpdateNote(String(error?.message ?? error));
          }
        };

        React.useEffect(() => {
          void refresh();
        }, []);

        // Клик по чипу конфликтов/алерту в шапке: переключаемся на «Обзор» и
        // переводим фокус на нужный блок (id приходит через store.syncFocus).
        React.useEffect(() => {
          if (!tabMount.current) {
            tabMount.current = true;
            // Панель всегда открывается на «Обзоре»: сохранённая вкладка
            // прошлого визита (например, «Опасная зона») не должна пугать
            // пользователя при каждом открытии. Клики из шапки после mount
            // по-прежнему переключают вкладку через store.
            if (state.syncTab) publish({ syncTab: '', syncFocus: '' });
            return undefined;
          }
          if (!state.syncTab || !TABS.some((item) => item.id === state.syncTab)) return undefined;
          setLocalTab(state.syncTab);
          if (!state.syncFocus) return undefined;
          const timer = setTimeout(() => {
            try {
              const node = document.getElementById(state.syncFocus === 'conflicts' ? 'dshs-sync-conflicts' : 'dshs-sync-alert');
              if (node) {
                node.focus?.({ preventScroll: true });
                node.scrollIntoView?.({ block: 'nearest' });
              }
            } catch {
              // фокус — улучшение, не критично
            }
            publish({ syncFocus: '' });
          }, 30);
          return () => clearTimeout(timer);
        }, [state.syncTab, state.syncFocus]);

        React.useEffect(() => {
          if (data?.config === undefined || touched) return;
          // Единый чистый маппинг: backend webdav/yandex не схлопывается в git,
          // секретов из /state нет — только флаги «сохранён».
          setDraft(draftFromConfig(data.config, data));
        }, [data?.config?.remote, data?.config?.branch, data?.config?.backend, data?.config?.projectPath, data?.config?.projectId, data?.config?.pullOnly, data?.config?.attachments, data?.config?.attachmentsRetentionDays, data?.config?.blankQuarantineHours, data?.config?.alerts?.notify, data?.config?.useExternal, data?.config?.webdavLogin, data?.config?.webdavPath, data?.config?.yandexPath, data?.config?.webdavPasswordStored, data?.config?.yandexTokenStored, touched]);

        if (view === 'summary') {
          const status = data?.status;
          const ready = data?.ready === true;
          const last = data?.lastRun;
          return h(
            'span',
            { style: { display: 'inline-flex', gap: 8, alignItems: 'center', fontSize: 12.5 } },
            h('span', null, t('title')),
            h(
              'span',
              { style: { ...S.badge, background: ready ? 'rgba(40,150,80,0.16)' : 'rgba(200,140,0,0.16)' } },
              ready ? 'готово' : state.loading ? 'проверка…' : 'не настроено',
            ),
            status ? h('span', { style: S.meta }, `${status.local}/${status.mirror}`) : null,
            last ? h('span', { style: S.meta }, new Date(last.at).toLocaleString('ru-RU', { hour: '2-digit', minute: '2-digit' })) : null,
            update?.status === 'behind'
              ? h('span', { style: { ...S.badge, background: 'rgba(200,140,0,0.18)' } }, `обновление: ${shortSha(update.installed)} → ${shortSha(update.latest)}`)
              : null,
          );
        }

        const set = (patch) => {
          setTouched(true);
          setDraft((current) => ({ ...current, ...patch }));
        };

        const createRepo = async () => {
          publish({ busy: 'create', notice: '', error: '' });
          try {
            const result = await post(CREATE_REPO_PATH, {});
            if (result?.ok === true) {
              setDraft((current) => ({ ...current, remote: result.remote ?? current.remote }));
              setTouched(true);
              publish({ busy: '', notice: result.message ?? 'Репозиторий готов' });
              await run('sync');
            } else {
              publish({ busy: '', error: result?.message ?? 'Не удалось создать репозиторий' });
            }
          } catch (error) {
            publish({ busy: '', error: explain(error) });
          }
        };

        const checkYandex = async () => {
          setProbe({ ok: false, text: 'Проверяю доступ…' });
          publish({ busy: 'yandex', notice: '', error: '' });
          try {
            const result = await post('/api/dsh-sync/yandex-check', {
              backend: draft.backend,
              yandexToken: draft.yandexToken,
              yandexPath: draft.yandexPath,
              webdavLogin: draft.webdavLogin,
              webdavPassword: draft.webdavPassword,
              webdavPath: draft.webdavPath,
            });
            if (result?.ok === true) {
              setProbe({ ok: true, text: result.message ?? 'Доступ к Диску подтверждён' });
              publish({ busy: '', notice: '', error: '' });
            } else {
              setProbe({ ok: false, text: result?.message ?? 'Не удалось войти в Яндекс.Диск' });
              publish({ busy: '', notice: '', error: '' });
            }
          } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            setProbe({ ok: false, text: text.includes('404') ? 'Маршрут проверки недоступен — перезапустите DSH' : text });
            publish({ busy: '', notice: '', error: '' });
          }
        };

        const copyDiagnostics = async () => {
          publish({ busy: 'diag', notice: '', error: '' });
          try {
            const result = await post(DIAG_PATH, {});
            if (result?.ok !== true) {
              publish({ busy: '', error: result?.message ?? 'Не удалось собрать диагностику' });
              return;
            }
            try {
              await navigator.clipboard.writeText(result.report);
              publish({ busy: '', notice: 'Диагностика скопирована в буфер обмена' });
            } catch {
              publish({ busy: '', notice: result.report.slice(0, 4000) });
            }
          } catch (error) {
            publish({ busy: '', error: explain(error) });
          }
        };

        /**
         * Сверка резервного канала: сравнить локальные сессии с облаком,
         * принять из него данные и разрешить первую выгрузку.
         */
        /**
         * «Сверить» резерва — лёгкая сверка: PROPFIND корня и
         * profile/manifest.json, без скачивания логов. Ничего не принимает и
         * не отправляет: показывает только расхождения.
         */
        const compareSecondaryLight = async () => {
          setSecondaryProbe(null);
          publish({ busy: 'secondary-probe', notice: '', error: '' });
          try {
            const result = await post(SECONDARY_PROBE_PATH, {});
            setSecondaryProbe(result);
            if (result?.ok === true) {
              publish({ busy: '', notice: result.message || 'Лёгкая сверка выполнена: логи не скачивались.' });
            } else {
              const hint = typeof result?.hint === 'string' && result.hint !== '' ? result.hint : reserveErrorText(result);
              publish({ busy: '', error: hint });
            }
            await refresh();
          } catch (error) {
            publish({ busy: '', error: `Сверка резерва не удалась: ${explain(error)}` });
          }
        };

        /**
         * «Синхронизировать резерв» — полная сверка с загрузкой: принимает
         * данные из облака и разрешает первую выгрузку. Отдельная кнопка,
         * чтобы лёгкая сверка не тянула блобы. Пока операция идёт, карточка
         * каждые 2 с обновляет /state и показывает полосу прогресса
         * (`secondary.init`), а «Отменить» зовёт POST /secondary-init/cancel.
         */
        const syncSecondaryFull = async () => {
          publish({ busy: 'secondary-init', notice: '', error: '' });
          try {
const result = await post(SECONDARY_INIT_PATH, {});
if (result?.ok === true && result?.running === true) {
publish({
busy: 'secondary-init',
notice: result.message ?? 'Полная сверка запущена в фоне — прогресс виден в карточке «Резервный канал»',
error: '',
});
await refresh();
return;
}
if (result?.ok === true) {
              const totals = result?.totals ?? null;
              const report = totals !== null
                ? `скачано ${Number(totals.downloaded ?? 0)}, пропущено ${Number(totals.skipped ?? 0)}${Number(totals.failed ?? 0) > 0 ? `, ошибок ${Number(totals.failed)}` : ''}`
                : '';
              publish({ busy: '', notice: result.message ? `${result.message}${report !== '' ? ` (${report})` : ''}` : 'Резерв синхронизирован' });
            } else if (result?.cancelled === true || result?.code === 'cancelled') {
              publish({ busy: '', notice: result?.message ?? 'Сверка отменена — уже скачанное сохранено.', error: '' });
            } else {
              const hint = typeof result?.hint === 'string' && result.hint !== '' ? result.hint : reserveErrorText(result);
              publish({ busy: '', error: hint || (result?.message ?? 'Синхронизация резерва не удалась') });
            }
            await refresh();
          } catch (error) {
            publish({ busy: '', error: `Синхронизация резерва не удалась: ${explain(error)}` });
          }
        };

        /**
         * «Отменить» полную сверку резерва: скачивание останавливается, уже
         * скачанные файлы и `.part` остаются — следующий запуск продолжит.
         */
        const cancelSecondaryFull = async () => {
          try {
            const result = await post(SECONDARY_INIT_CANCEL_PATH, {});
            publish({
              notice: result?.message ?? (result?.ok === true ? 'Отмена запрошена' : 'Сверка уже завершена'),
              error: '',
            });
            await refresh();
          } catch (error) {
            publish({ error: `Не удалось отменить сверку: ${explain(error)}` });
          }
        };

        // Пока идёт полная синхронизация резерва, состояние обновляем чаще:
        // так видно рост прогресса выгрузки, а не только итог.
        React.useEffect(() => {
          if (state.busy !== 'secondary-init') return undefined;
          const timer = setInterval(() => { void refresh(); }, 2000);
          return () => clearInterval(timer);
        }, [state.busy]);

        // Подтверждение безвозвратного удаления — второй клик в «Опасной зоне».
        const [confirmDeletions, setConfirmDeletions] = React.useState(false);
        const [confirmDuplicates, setConfirmDuplicates] = React.useState(false);
        const [confirmBlanks, setConfirmBlanks] = React.useState(false);
        const [confirmGc, setConfirmGc] = React.useState(false);

        /**
         * «Проверить»: сравнить локальные сессии с зеркалом по id и хвостам
         * логов. Только чтение: ничего не отправляется, не принимается и не
         * удаляется. Логика шага живёт в runtime (runPlan).
         */
        const checkPlan = async () => {
          await runPlan();
        };

        /** id сессий из плана, которые удаляем безвозвратно. */
        const planDeletionIds = () => (Array.isArray(plan?.deletions) ? plan.deletions : [])
          .map((item) => (typeof item?.id === 'string' ? item.id : ''))
          .filter((id) => id !== '');

        /**
         * Единый сценарий безвозвратного удаления для «Опасной зоны»:
         * план/prune, дубли, пустые и GC. Все четыре маршрута возвращают
         * layers/overall/jobId; partial показывает, что удаление не завершено
         * везде, и даёт «Повторить» тем же вызовом (с теми же ids и jobId).
         */
        const runDeletion = async (kind, options = {}) => {
          const configs = {
            plan: { busy: 'prune', path: PRUNE_PATH, error: 'Не удалось удалить сессии' },
            duplicates: { busy: 'duplicates-quarantine', path: DUPLICATES_QUARANTINE_PATH, error: 'Не удалось удалить дубли' },
            blank: { busy: 'blank-quarantine', path: BLANK_QUARANTINE_PATH, error: 'Не удалось удалить пустые сессии' },
            gc: { busy: 'gc', path: GC_PATH, error: 'Не удалось убрать старые бэкапы' },
          };
          const cfg = configs[kind];
          if (cfg === undefined) return;
          const ids = Array.isArray(options.ids) ? options.ids.filter((id) => typeof id === 'string' && id !== '') : [];
          const jobId = typeof options.jobId === 'string' ? options.jobId : '';
          const body = { confirm: true, ...(jobId !== '' ? { jobId } : {}) };
          if (kind === 'plan' || kind === 'duplicates') {
            if (ids.length > 0) body.ids = ids;
          }
          if (kind === 'blank') body.manual = true;
          publish({
            busy: cfg.busy,
            planError: kind === 'plan' ? '' : state.planError,
            planNote: '',
            duplicatesError: kind === 'duplicates' ? '' : state.duplicatesError,
            duplicatesNote: '',
            deletionResult: null,
            deletionError: '',
            deletionKind: kind,
            deletionIds: ids,
            deletionJobId: jobId,
          });
          try {
            const result = await post(cfg.path, body);
            const normalized = normalizeDeletionResult(result);
            if (result?.ok === false) {
              publish({
                busy: '',
                deletionKind: kind,
                deletionIds: ids,
                deletionJobId: result?.jobId ?? jobId,
                deletionResult: normalized,
                deletionError: result?.message ?? cfg.error,
                planError: kind === 'plan' ? (result?.message ?? cfg.error) : state.planError,
                duplicatesError: kind === 'duplicates' ? (result?.message ?? cfg.error) : state.duplicatesError,
              });
              return;
            }
            const done = normalized.overall === 'done' || normalized.alreadyDeleted === true;
            publish({
              busy: '',
              deletionKind: kind,
              deletionIds: ids,
              deletionJobId: result?.jobId ?? jobId,
              deletionResult: normalized,
              deletionError: '',
              notice: done
                ? (result?.message || (kind === 'gc' ? 'Старые бэкапы и кэши убраны' : kind === 'duplicates' ? 'Лишние копии удалены навсегда' : kind === 'blank' ? 'Пустые сессии удалены навсегда' : 'Сессии удалены навсегда'))
                : '',
              ...(kind === 'plan' && done ? { plan: null } : {}),
              ...(kind === 'duplicates' && done ? { duplicates: null, duplicatesNote: result?.message ?? '' } : {}),
              ...(kind === 'blank' && done ? { notice: result?.message || 'Пустые сессии удалены' } : {}),
            });
            await refresh();
            if ((kind === 'plan' || kind === 'duplicates') && done) await checkPlan();
          } catch (error) {
            const message = `${cfg.error}: ${explain(error)}`;
            publish({
              busy: '',
              deletionKind: kind,
              deletionIds: ids,
              deletionJobId: jobId,
              deletionResult: null,
              deletionError: message,
              ...(kind === 'plan' ? { planError: message } : {}),
              ...(kind === 'duplicates' ? { duplicatesError: message } : {}),
            });
          }
        };

        /** «Повторить» удаление: тот же вызов, те же ids и jobId. */
        const retryDeletion = async () => {
          const kind = state.deletionKind;
          if (!['plan', 'duplicates', 'blank', 'gc'].includes(kind)) return;
          await runDeletion(kind, {
            ids: Array.isArray(state.deletionIds) ? state.deletionIds : [],
            jobId: state.deletionJobId ?? '',
          });
        };

        /**
         * «Применить удаления (N)»: безвозвратное удаление сессий по плану.
         * После завершения обновляем план; partial можно повторить.
         */
        const applyPlanDeletions = async () => {
          setConfirmDeletions(false);
          await runDeletion('plan', { ids: planDeletionIds() });
        };

        /**
         * «Найти дубли»: группы копий одной сессии с разными id (локально,
         * зеркало). Только чтение — ничего не удаляет.
         */
        const findDuplicates = async () => {
          setConfirmDuplicates(false);
          publish({ busy: 'duplicates', duplicatesError: '', duplicatesNote: '' });
          try {
            const result = await post(DUPLICATES_PATH, {});
            if (result?.ok === true) {
              publish({ busy: '', duplicates: result, duplicatesNote: result.message ?? '' });
            } else {
              publish({ busy: '', duplicatesError: result?.message ?? 'Не удалось найти дубли' });
            }
          } catch (error) {
            publish({ busy: '', duplicatesError: `Поиск дублей не удался: ${explain(error)}` });
          }
        };

        /** id лишних копий из отчёта — их и удаляем безвозвратно. */
        const duplicateLoserIds = () => {
          const ids = [];
          for (const group of Array.isArray(state.duplicates?.groups) ? state.duplicates.groups : []) {
            for (const id of group.supersededIds ?? []) {
              if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id);
            }
          }
          return ids;
        };

        /** «Удалить дубли навсегда»: лишние копии удаляются, основные остаются. */
        const applyDuplicateQuarantine = async () => {
          setConfirmDuplicates(false);
          await runDeletion('duplicates', { ids: duplicateLoserIds() });
        };

        /** «Убрать пустые сейчас»: подтверждённое безвозвратное удаление пустых. */
        const removeBlanks = async () => {
          setConfirmBlanks(false);
          await runDeletion('blank', {});
        };

        const checks = data?.checks ?? [];
        const busy = state.busy !== '';
        // P2-GC: сводка уборки из /state и сроки из настроек. gc === null —
        // host-часть ещё не отдала сводку (старый ответ/ошибка чтения).
        const gc = data?.gc ?? null;
        const gcConfigSaved = data?.config?.gc ?? {};
        const gcEnabled = gc?.enabled !== false && gcConfigSaved.enabled !== false;
        const gcCount = Number(gc?.candidates ?? 0) || 0;
        const gcBytes = Number(gc?.bytes ?? 0) || 0;
        const gcActiveDays = [
          Number(gc?.groups?.backups?.days ?? gc?.backupDays ?? 0),
          Number(gc?.groups?.deleted?.days ?? gc?.quarantineDays ?? 0),
        ].filter(days => days > 0);
        const gcMinDays = gcActiveDays.length === 0 ? 0 : Math.min(...gcActiveDays);
        const gcSize = formatBytesShort(gcBytes);
        const gcText = !gcEnabled
          ? 'Уборка старых бэкапов и кэшей выключена (gc.enabled: false в настройках синхронизации).'
          : gc === null
            ? 'Сколько старых бэкапов можно убрать — пока неизвестно: обновите состояние.'
            : gcCount > 0
              ? `К уборке: ${gcCount} каталог(ов), ${gcSize || '0 Б'}${gcMinDays > 0 ? `; старше ${gcMinDays} дн.` : ''}`
              : 'Старых бэкапов и безопасных кэшей нет.';
        const blankInfo = data?.status?.blank ?? null;
        const blankCount = Number(blankInfo?.count ?? 0) || 0;
        const blankHours = Number(blankInfo?.hours ?? BLANK_QUARANTINE_DEFAULT_HOURS);
        const plan = state.plan;
        // Задача 45: понятные числа плана. `summarizePlan` считает «к отправке»
        // по writable-проектам и отдельно — вклад pull-only; `syncProjectLines`
        // даёт строку на проект. Старый ответ без новых полей тоже поддержан.
        const planSummary = plan === null || plan === undefined ? null : summarizePlan(plan);
        const planProjectLines = planSummary === null ? [] : syncProjectLines(planSummary);
        const planAllReasons = plan === null || plan === undefined ? [] : skipReasonsOf(plan.skipReasons);
        const planReasonPhrase = planSummary === null
          ? ''
          : skipReasonsText(skipReasonsOf(plan?.skipReasons).filter((reason) => reason.code !== 'same' && reason.code !== 'duplicate'));
        const planPullOnlyReason = planAllReasons.find((reason) => reason.code === 'pullOnly');
        const planLocalReasons = planAllReasons.filter((reason) => reason.code === 'local' || reason.code === 'parentMissing');
        const planSummaryLine = planSummary === null
          ? ''
          : planSummary.counts.nothingToDo
            ? 'Всё на месте: отправлять и принимать нечего.'
            : `К отправке: ${planSummary.counts.toPush}`
              + (planSummary.counts.pullOnlyLocal > 0 ? ` · только приём — не отправляется: ${planSummary.counts.pullOnlyLocal}` : '')
              + (planSummary.counts.onlyCloud > 0 ? ` · к приёму: ${planSummary.counts.onlyCloud}` : '')
              + (planReasonPhrase !== '' ? ` · пропущено ${planReasonPhrase}` : '');
        const onlyLocalReasonNote = planPullOnlyReason === undefined
          ? undefined
          : `не отправляется ${planPullOnlyReason.count} (${planPullOnlyReason.label})`;
        // «Найти дубли»: отчёт последнего поиска и его подтверждение.
        const duplicates = state.duplicates;
        const duplicateGroups = Array.isArray(duplicates?.groups) ? duplicates.groups : [];
        const status = data?.status;
        const last = data?.lastRun;
        // Задача 45: последняя отправка — «отправлено X из N · пропущено …».
        // Причины берутся из записи запуска (top-level или push), если host-часть
        // новой версии их прислала; старые записи просто не показывают строку.
        const lastPushReasons = skipReasonsOf(last?.push?.skipReasons ?? last?.skipReasons)
          .filter((reason) => reason.code !== 'same' && reason.code !== 'duplicate');
        const lastPushPushed = Number(last?.push?.pushed ?? 0) || 0;
        const lastPushConsidered = Number(last?.push?.considered ?? 0) || 0;
        const lastPushUnsent = Number(last?.push?.unsent ?? 0) || 0;
        // Частая причина «отправлено 1 из 23» — pull-only проект: сессии чужой
        // машины читаются, но обратно не пишутся. Пишем это словами, а не кодом.
        const lastPushPullOnly = lastPushReasons.filter((reason) => reason.code === 'pullOnly');
        const lastPushOnlyPullOnly = lastPushPullOnly.length > 0
          && lastPushReasons.every((reason) => reason.code === 'pullOnly');
        const lastPushLine = lastPushConsidered > 0 || lastPushUnsent > 0
          ? `Отправлено ${lastPushPushed}${lastPushConsidered > 0 ? ` из ${lastPushConsidered}` : ''}`
            + (lastPushUnsent > 0
              ? lastPushOnlyPullOnly
                ? ` · ${lastPushUnsent} не отправлено: проект только на приём — защита чужой машины`
                : ` · не отправлено ${skipReasonsText(lastPushReasons) || lastPushUnsent}`
              : '')
          : '';
        // Вид последней ошибки и число неудач — из summary (контракт с host).
        const lastError = lastErrorLine(data);
        // Непустая очередь повторов: «в очереди: N» рядом со статусом.
        const queued = outboxCount(data);
        const external = data?.external;
        const mode = data?.mode;
        const secondary = data?.secondary;
        const savedSecondary = data?.config?.secondary ?? {};
        // До первого срабатывания эффекта черновик ещё пустой: для отрисовки
        // берём сохранённые значения, иначе карточка резерва мигает «выключено».
        const activeSecondaryBackend = touched ? draft.secondaryBackend : (savedSecondary.backend ?? draft.secondaryBackend);
        const activeSecondaryFolder = touched ? draft.secondaryFolder : (savedSecondary.folderDir ?? draft.secondaryFolder);
        const activeSecondaryLogin = touched ? draft.secondaryLogin : (savedSecondary.webdavLogin ?? draft.secondaryLogin);
        const activeSecondaryPath = touched ? draft.secondaryPath : (savedSecondary.webdavPath ?? draft.secondaryPath);
        const activeSecondaryRemote = touched ? draft.secondaryRemote : (savedSecondary.remote ?? draft.secondaryRemote);
        // Три независимые группы «грязных» полей: хранилище, автоматизация и
        // резерв. Каждая карточка показывает свой бейдж и свою кнопку.
        const savedConfig = data?.config ?? {};
        const secondaryDirty = touched && secondaryDirtyOf(draft, savedConfig);
        const storageDirty = touched && storageDirtyOf(draft, savedConfig);
        const automationDirty = touched && automationDirtyOf(draft, savedConfig);
        const openConflicts = Number(data?.conflicts?.open ?? 0) || 0;
        // P0-3: проекты из /state — для списка с пометкой «только приём»;
        // чекбокс показывает сохранённое значение, пока черновик не трогали.
        const configuredProjects = Array.isArray(savedConfig.projects) ? savedConfig.projects : [];
        const pullOnlyChecked = touched ? draft.pullOnly === true : savedConfig.pullOnly === true;
        // A4: галка «Уведомлять об ошибках синхронизации»: сохранённое значение,
        // пока черновик не трогали (notify по умолчанию включён).
        const alertsNotifyChecked = touched
          ? draft.alertsNotify !== false
          : savedConfig.alerts?.notify !== false;
        // Статус резерва для бейджа: не включён / не сохранён / не сверен /
        // сверен / ошибка.
        const reserveState = reserveStatusOf({
          secondary,
          activeBackend: activeSecondaryBackend,
          dirty: secondaryDirty,
          probe: secondaryProbe,
          init: secondary?.init,
        }, labels);

        /**
         * «Сохранить» внутри карточки: тот же маршрут, что у глобальной кнопки,
         * но после успеха снимает бейдж «есть изменения».
         */
        const saveCard = async () => {
          if (data === null) {
            publish({ error: 'Настройки ещё загружаются — подождите пару секунд.' });
            return;
          }
          const payload = {
            ...draft,
            attachmentsRetentionDays: clampRetentionDays(draft.attachmentsRetentionDays),
            blankQuarantineHours: clampBlankQuarantineHours(draft.blankQuarantineHours),
          };
          // Бэкенд отправляем только если его меняли: иначе сохранение формы
          // молча переключит webdav/yandex на git (host сохраняет присланное).
          if (String(payload.backend ?? '') === String(savedConfig?.backend ?? 'git')) delete payload.backend;
          // Флаги «секрет сохранён» — только для отрисовки, не для записи.
          delete payload.webdavPasswordStored;
          delete payload.yandexTokenStored;
          delete payload.secondaryPasswordStored;
          const ok = await save(payload);
          if (ok) {
            setTouched(false);
            // Введённые пароли после успешного сохранения не должны оставлять
            // бейдж «есть изменения» и передаваться повторно.
            setDraft((current) => ({ ...current, webdavPassword: '', yandexToken: '', secondaryPassword: '' }));
          }
        };

        /**
         * «Убрать старые бэкапы»: два шага. Первый клик — подтверждение (ничего
         * не меняет), второй — confirm:true: host пишет манифест и удаляет
         * каталоги старше срока. Сессии, зеркало и важные json не трогаются.
         */
        /**
         * «Убрать старые бэкапы»: два шага. Первый клик — подтверждение
         * (ничего не меняет), второй — confirm:true: host удаляет безопасные
         * старые бэкапы и кэши. Сессии, зеркало и важные json не трогаются.
         */
        const cleanupBackups = async () => {
          if (busy) return;
          if (!confirmGc) {
            setConfirmGc(true);
            return;
          }
          setConfirmGc(false);
          await runDeletion('gc', {});
        };

        // Вкладки «Обзор / Синхронизация / Сессии / Ещё / Опасная зона»: все
        // панели остаются смонтированными (hidden + display:none), поэтому
        // черновики, планы и раскрытые блоки не теряются при переключении.
        const activeTab = state.syncTab && TABS.some((item) => item.id === state.syncTab) ? state.syncTab : localTab;
        const selectTab = (id) => {
          if (!TABS.some((item) => item.id === id)) return;
          setLocalTab(id);
          publish({ syncTab: id, syncFocus: '' });
        };
        const onTabKeyDown = (event, index) => {
          const key = event?.key;
          let next = -1;
          if (key === 'ArrowRight') next = (index + 1) % TABS.length;
          else if (key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
          else if (key === 'Home') next = 0;
          else if (key === 'End') next = TABS.length - 1;
          if (next < 0) return;
          event.preventDefault?.();
          selectTab(TABS[next].id);
          try { document.getElementById(`dshs-tab-${TABS[next].id}`)?.focus?.(); } catch {}
        };
        const panelStyle = { display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 };
        const panelProps = (id) => ({
          id: `dshs-panel-${id}`,
          role: 'tabpanel',
          'aria-labelledby': `dshs-tab-${id}`,
          hidden: activeTab !== id,
          tabIndex: 0,
          className: `dshs-tabpanel dshs-tabpanel-${id}`,
          style: activeTab === id ? panelStyle : { ...panelStyle, display: 'none' },
        });

        // Единый честный статус синхронизации: последний запуск и его итог,
        // прогресс, pending, одна строка автосинхронизации и алерт метрик.
        const syncReady = data?.ready === true;
        const syncLastFailed = last?.ok === false;
        const syncTone = data === null || data === undefined ? 'idle' : syncLastFailed ? 'error' : syncReady ? 'ok' : 'warn';
        const syncToneColor = syncTone === 'ok'
          ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
          : syncTone === 'error'
            ? 'var(--dsw-alias-state-error-primary, #d1242f)'
            : syncTone === 'warn'
              ? 'var(--dsw-alias-state-warn-primary, #e8590c)'
              : 'rgba(128,128,128,0.65)';
        const syncStatusTitle = data === null || data === undefined
          ? (state.loading !== false ? 'Загрузка состояния…' : 'Состояние недоступно')
          : syncLastFailed
            ? 'Ошибка синхронизации'
            : syncReady
              ? 'Синхронизация настроена'
              : 'Синхронизация не настроена';
        const syncStatusLine = last
          ? `Последняя синхронизация: ${new Date(last.at).toLocaleString('ru-RU')} — ${last.ok === false ? 'ошибка' : 'успешно'}${last.message ? `: ${last.message}` : ''}`
          : 'Синхронизация ещё не запускалась.';
        const metrics = data?.metrics;
        const metricsAlert = metrics?.alert ?? metrics?.pendingAlert ?? null;
        const privacy = privacyFactsOf(data);

        // «Требует внимания»: только реальные поводы, каждый ведёт в свою вкладку.
        const attention = [];
        if (update?.status === 'behind') {
          attention.push({ key: 'update', text: `Доступно обновление плагина${update.version ? ` ${update.version}` : ''} — установите его в разделе «Ещё».`, tab: 'more', action: 'Открыть «Ещё»' });
        }
        if (checks.some((check) => !check.ok)) {
          attention.push({ key: 'checks', text: `Проверка окружения: не пройдено проверок — ${checks.filter((check) => !check.ok).length}.`, tab: 'more', action: 'Открыть «Ещё»' });
        }
        if (Number(data?.onboarding?.count ?? 0) > 0) {
          attention.push({ key: 'onboarding', text: `Новое устройство: осталось шагов — ${Number(data.onboarding.count)}.`, tab: 'sessions', action: 'Открыть «Сессии»' });
        }
        if (gcEnabled && gcCount > 0) {
          attention.push({ key: 'gc', text: `Можно убрать старые бэкапы и кэши: ${gcCount} каталог(ов), ${gcSize || '0 Б'}.`, tab: 'danger', action: 'Открыть «Опасную зону»' });
        }

        return h(
          'div',
          { className: 'dshs-card dshs-sync-sections', style: S.sections },

          // Итог последнего действия и ошибки — над вкладками, чтобы их было
          // видно сразу после нажатия кнопки.
          state.notice ? h('div', { style: S.ok }, state.notice) : null,
          state.error ? h('div', { style: S.error }, state.error) : null,

          // Совместимость со старыми якорями/тестами: прежние заголовки
          // аккордеонов остаются в DOM скрытыми, но не видны и не читаются
          // скринридером (реальные разделы теперь — вкладки).
          h(
            'div',
            { className: 'dshs-legacy-headings', hidden: true, 'aria-hidden': 'true', style: { display: 'none' } },
            h('h2', null, 'Дополнительно'),
            h('h2', null, 'Опасная зона'),
          ),

          // Шапка вкладок: role=tablist, стрелки ←/→, Home/End.
          h(
            'div',
            { className: 'dshs-tabs', role: 'tablist', 'aria-label': 'Разделы синхронизации', style: S.tabs },
            ...TABS.map((item, index) => {
              const selected = activeTab === item.id;
              const danger = item.id === 'danger';
              return h(
                'button',
                {
                  key: item.id,
                  id: `dshs-tab-${item.id}`,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': selected ? 'true' : 'false',
                  'aria-controls': `dshs-panel-${item.id}`,
                  tabIndex: selected ? 0 : -1,
                  'data-tab': item.id,
                  className: `dshs-tab${danger ? ' dshs-tab-danger' : ''}${selected ? ' dshs-tab-active' : ''}`,
                  style: selected ? { ...S.tab, ...S.tabActive, ...(danger ? S.tabDangerActive : {}) } : { ...S.tab, ...(danger ? S.tabDanger : {}) },
                  onClick: () => selectTab(item.id),
                  onKeyDown: (event) => onTabKeyDown(event, index),
                },
                item.label,
              );
            }),
          ),

          // --- 1. «Обзор»: статус, ручные действия, конфликты, внимание -------
          h(
            'div',
            panelProps('overview'),
            h(
              'section',
              {
                id: 'dshs-sync-status',
                tabIndex: -1,
                className: 'dshs-sync-status dshs-sync-card',
                'aria-label': 'Состояние синхронизации',
                style: { ...S.card, gap: 10 },
              },
              h(
                'div',
                { style: S.cardHead },
                h('span', { style: S.accent }),
                h('h2', { style: S.cardTitle }, 'Состояние синхронизации'),
              ),
              h(
                'div',
                { className: 'dshs-sync-status-row', style: S.statusRow, role: 'status', 'aria-live': 'polite' },
                h('span', { 'aria-hidden': 'true', style: { width: 12, height: 12, borderRadius: 6, background: syncToneColor, flex: '0 0 auto' } }),
                h('span', { style: { fontWeight: 600, minWidth: 0 } }, syncStatusTitle),
              ),
              h('span', { className: 'dshs-sync-status-line', style: syncLastFailed ? S.error : last ? S.hint : S.hint }, syncStatusLine),
              h(SyncProgress, { data }),
              queued > 0
                ? h('span', { style: S.note, 'data-outbox': String(queued) }, `в очереди: ${queued}`)
                : null,
              data?.pending
                ? h('span', { style: S.note }, 'Есть неотправленные изменения — они уйдут при следующей отправке (не чаще раза в 5 минут) или по кнопке.')
                : null,
              lastError !== '' ? h('span', { style: S.note }, lastError) : null,
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
                h(
                  'label',
                  { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', cursor: state.busy === 'autoSync' ? 'wait' : 'pointer', fontSize: '12px', fontWeight: 600 } },
                  h('input', {
                    type: 'checkbox',
                    role: 'switch',
                    'aria-label': 'Автосинхронизация',
                    checked: data?.automation ? (data.automation.enabled !== false && data.automation.state !== 'paused') : (data?.settings?.enabled !== false),
                    disabled: state.busy === 'autoSync',
                    onChange: (event) => {
                      if (typeof setAutoSync === 'function') void setAutoSync(event.target.checked === true);
                    },
                    style: { width: '16px', height: '16px', accentColor: 'var(--dsw-alias-brand-primary, #4f8ef7)', cursor: 'inherit' },
                  }),
                  state.busy === 'autoSync' ? 'Сохраняем настройку…' : 'Автосинхронизация',
                ),
                h(
                  'span',
                  { style: S.hint, className: 'dshs-autosync-line' },
                  data?.automation ? automationStateLine(data.automation) : 'Автосинхронизация: приём при старте и раз в 15 минут, отправка при изменениях.',
                ),
              ),
              metricsAlert
                ? h(
                    'span',
                    {
                      id: 'dshs-sync-alert',
                      tabIndex: -1,
                      className: 'dshs-sync-alert',
                      style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary, #e8590c)' },
                      title: `${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ''}`,
                    },
                    `${t('metricsAlert')}: ${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ''}`,
                  )
                : null,
              metrics?.line ? h('span', { className: 'dshs-sync-metrics', style: S.hint }, metrics.line) : null,
            ),
          // --- 0. «Ручная синхронизация»: ручные действия вверху панели ----
          // Пользователь не находил кнопки в карточке «План и синхронизация»
          // ниже настроек, поэтому ручной обмен стоит первым.
          h(ManualSyncCard, null),
          privacy.loading
            ? null
            : h(
                'section',
                {
                  id: 'dshs-sync-privacy',
                  className: 'dshs-privacy-note dshs-sync-card',
                  'aria-label': 'Куда уходят данные',
                  'data-privacy-configured': privacy.configured ? 'true' : 'false',
                  style: {
                    ...S.card,
                    gap: 8,
                    ...(privacy.configured ? { borderColor: 'rgba(200,140,0,0.32)' } : {}),
                  },
                },
                h(
                  'div',
                  { style: { ...S.cardHead, flexWrap: 'wrap', gap: 8 } },
                  h('span', { style: S.accent }),
                  h('h2', { style: S.cardTitle }, 'Куда уходят данные'),
                  privacy.configured
                    ? h('span', { style: { ...S.badge, background: 'rgba(200,140,0,0.16)', color: 'var(--dsw-alias-state-warn-primary, #b35c00)' } }, 'без шифрования')
                    : null,
                ),
                privacy.configured
                  ? [
                      h('span', { key: 'primary', className: 'dshs-privacy-primary', style: S.note }, `Основное хранилище — ${privacy.primary || 'не задано'}`),
                      h('span', { key: 'secondary', style: S.note }, privacy.secondaryConfigured ? `Резервная копия — ${privacy.secondary}` : 'Резервная копия не настроена.'),
                      h(
                        'span',
                        { key: 'layers', style: S.hint },
                        `Передаются сообщения сессий; вложения — ${privacy.attachments ? 'включены' : 'выключены'}; настройки профиля — ${privacy.profile ? 'включены' : 'выключены'}; привязка к рабочим пространствам — ${privacy.workspace ? 'включена' : 'выключена'}.`,
                      ),
                      h('span', { key: 'secrets', style: S.hint }, 'Пароли, OAuth-токены, пароль приложения и credential store плагин не синхронизирует.'),
                      h(
                        'span',
                        { key: 'warning', className: 'dshs-privacy-warning', style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary, #b35c00)' } },
                        'Сессии и вложения лежат в хранилище без шифрования плагина — используйте приватный репозиторий или папку; для чувствительных сессий выбирайте режим «только локально». Экспортный ZIP можно зашифровать паролем в «Ещё» → «Архив и восстановление»: это защищает архив, но не зеркало.',
                      ),
                    ]
                  : h('span', { style: S.note }, 'Синхронизация не настроена — данные никуда не отправляются. Локальный экспорт архива работает без неё.'),
                h('span', { key: 'audit', style: S.hint }, 'Проверить зеркало на секреты: dsh-sync privacy'),
              ),
            openConflicts > 0 ? h('div', { id: 'dshs-sync-conflicts', tabIndex: -1, style: { minWidth: 0 } }, h(ConflictsSection, { conflicts: data?.conflicts ?? null })) : null,
            attention.length > 0
              ? h(
                  'section',
                  { className: 'dshs-attention', 'aria-label': 'Требует внимания', style: { ...S.card, gap: 10, borderColor: 'rgba(232,89,12,0.4)' } },
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
                    h('span', { style: S.accent }),
                    h('h2', { style: { ...S.cardTitle, margin: 0 } }, 'Требует внимания'),
                  ),
                  ...attention.map((item) => h(
                    'div',
                    { key: item.key, className: 'dshs-attention-row', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
                    h('span', { style: { ...S.hint, flex: '1 1 200px', minWidth: 0, textAlign: 'justify', hyphens: 'auto' } }, item.text),
                    h('button', { type: 'button', style: S.buttonSmall, onClick: () => selectTab(item.tab) }, item.action),
                  )),
                )
              : null,
          ),

          // --- 2. «Синхронизация»: хранилище, действия, резерв, план, автоматизация
          h(
            'div',
            panelProps('sync'),
            // Действия «Создать репозиторий» и «Диагностика» — ровно две кнопки.
          // --- 1. «Хранилище»: бэкенд, адрес/папка, ветка, проект ---------
          // Поля и «Сохранить» рядом: не нужно искать общую кнопку внизу.
          h(
            Card,
            {
              title: 'Хранилище',
              hint: 'Хранилище с копией сессий и проект, который синхронизируется с этого компьютера. «Сохранить» применяет поля карточки.',
              meta: h(SaveBadge, { dirty: storageDirty }),
            },
            h(
              'label',
              { style: S.field },
              h('span', { style: S.label }, 'Тип хранилища'),
              h(
                'select',
                {
                  style: { ...S.input, colorScheme: themeScheme() },
                  value: draft.backend,
                  onChange: (event) => set({ backend: event.target.value }),
                },
                h('option', { value: 'git' }, 'Git-репозиторий (GitHub, GitLab)'),
                h('option', { value: 'folder' }, 'Папка облачного диска (клиент Яндекс.Диска, OneDrive)'),
                h('option', { value: 'webdav' }, 'Яндекс.Диск (WebDAV, пароль приложения)'),
                h('option', { value: 'yandex' }, 'Яндекс.Диск через API (OAuth-токен)'),
              ),
            ),
            draft.backend === 'folder'
              ? h(
                  'div',
                  { style: S.field },
                  h('span', { style: S.label }, 'Папка Яндекс.Диска'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    value: draft.repoDir,
                    placeholder: data?.suggestedFolder || 'C:\\Users\\me\\YandexDisk\\dsh-sync',
                    onChange: (event) => set({ repoDir: event.target.value }),
                  }),
                  h(
                    'span',
                    { style: S.hint },
                    'Установите клиент Яндекс.Диска и выберите папку внутри него — синхронизацией займётся сам клиент, git и токены не нужны.',
                  ),
                  data?.suggestedFolder && draft.repoDir === ''
                    ? h(
                        'button',
                        {
                          type: 'button',
                          style: S.button,
                          onClick: () => set({ repoDir: data.suggestedFolder }),
                        },
                        `Подставить ${data.suggestedFolder}`,
                      )
                    : null,
                )
              : draft.backend === 'webdav'
              ? h(
                  'div',
                  { style: S.field },
                  h('span', { style: S.label }, 'Логин Яндекс.Диска'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    value: draft.webdavLogin,
                    placeholder: 'narzik',
                    onChange: (event) => set({ webdavLogin: event.target.value }),
                  }),
                  h('span', { style: S.label }, 'Пароль приложения'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    type: 'password',
                    value: draft.webdavPassword,
                    placeholder: 'xxxx xxxx xxxx xxxx',
                    onChange: (event) => set({ webdavPassword: event.target.value }),
                  }),
                  draft.webdavPasswordStored
                    ? h('span', { style: S.hint }, 'Пароль сохранён в хранилище секретов — оставьте поле пустым, чтобы не менять.')
                    : null,
                  h('span', { style: { fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))' } }, "Пароль приложения: Яндекс ID → Безопасность → Пароли приложений → создать для «Файлы»."),
                  h('span', { style: S.label }, 'Папка на Диске'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    value: draft.webdavPath,
                    placeholder: 'dsh-sync',
                    onChange: (event) => set({ webdavPath: event.target.value }),
                  }),
                  h(
                    'button',
                    { type: 'button', style: S.button, disabled: busy, onClick: () => void checkYandex() },
                    state.busy === 'yandex' ? 'Проверка…' : 'Проверить доступ',
                  ),
                  probe
                    ? h(
                        'span',
                        { style: { fontSize: 12, color: probe.ok ? 'var(--dsw-alias-state-success-primary, #2f9e44)' : 'var(--dsw-alias-state-error-primary, #d1242f)' } },
                        probe.text,
                      )
                    : null,
                )
              : draft.backend === 'yandex'
              ? h(
                  'div',
                  { style: S.field },
                  h('span', { style: S.label }, 'OAuth-токен Яндекс.Диска'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    type: 'password',
                    value: draft.yandexToken,
                    placeholder: 'y0_AgAAAA…',
                    onChange: (event) => set({ yandexToken: event.target.value }),
                  }),
                  draft.yandexTokenStored
                    ? h('span', { style: S.hint }, 'Токен сохранён в хранилище секретов — оставьте поле пустым, чтобы не менять.')
                    : null,
                  h('span', { style: { fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))' } }, "OAuth-токен выдаётся приложению с доступом к диску: oauth.yandex.ru → «Создать приложение» → права на файлы."),
                  h('span', { style: S.label }, 'Папка на Диске'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    value: draft.yandexPath,
                    placeholder: 'dsh-sync',
                    onChange: (event) => set({ yandexPath: event.target.value }),
                  }),
                  h(
                    'button',
                    { type: 'button', style: S.button, disabled: busy, onClick: () => void checkYandex() },
                    state.busy === 'yandex' ? 'Проверка…' : 'Проверить доступ',
                  ),
                  probe
                    ? h(
                        'span',
                        { style: { fontSize: 12, color: probe.ok ? 'var(--dsw-alias-state-success-primary, #2f9e44)' : 'var(--dsw-alias-state-error-primary, #d1242f)' } },
                        probe.text,
                      )
                    : null,
                )
              : h(
                  'label',
                  { style: S.field },
                  h('span', { style: S.label }, 'Адрес репозитория с сессиями (приватный)'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    value: draft.remote,
                    placeholder: 'https://github.com/user/dsh-sessions.git',
                    onChange: (event) => set({ remote: event.target.value }),
                  }),
                ),
            h(
              'label',
              { style: S.field },
              h('span', { style: S.label }, 'Путь к проекту на этом компьютере'),
              h('input', {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.projectPath,
                placeholder: 'C:\\work\\my-project',
                onChange: (event) => set({ projectPath: event.target.value }),
              }),
            ),
            h(
              'label',
              { style: S.field },
              h('span', { style: S.label }, 'Идентификатор проекта (одинаковый на всех устройствах)'),
              h('input', {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.projectId,
                placeholder: 'harness',
                onChange: (event) => set({ projectId: event.target.value }),
              }),
            ),
            // P0-3: проект может быть «только приём» — второе зеркало того же
            // локального пути, из которого сессии принимаются, но не отправляются.
            h(
              'label',
              { style: S.checkboxRow, title: 'Проект только принимается: push в него не отправляет сессии с этого устройства.' },
              h('input', {
                type: 'checkbox',
                checked: pullOnlyChecked,
                onChange: (event) => set({ pullOnly: event.target.checked }),
              }),
              h('span', null, 'Только принимать (pull-only)'),
            ),
            configuredProjects.length > 0
              ? h(
                  'div',
                  { style: { ...S.field, gap: 6 } },
                  h('span', { style: S.label }, 'Проекты в настройках'),
                  ...configuredProjects.map((project) => h(
                    'div',
                    { key: project.id, style: { ...S.row, justifyContent: 'space-between', gap: 8 } },
                    h('span', { style: { fontSize: 12.5 } }, `${project.id} → ${project.path || '(путь не задан)'}`),
                    project.pullOnly === true
                      ? h('span', { style: S.badge }, 'только приём')
                      : null,
                  )),
                )
              : null,
            draft.backend === 'git'
              ? h(
                  'label',
                  { style: S.field },
                  h('span', { style: S.label }, 'Ветка репозитория'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    value: draft.branch,
                    placeholder: 'main',
                    onChange: (event) => set({ branch: event.target.value }),
                  }),
                )
              : null,
            h(
              'label',
              { style: S.checkboxRow },
              h('input', {
                type: 'checkbox',
                checked: draft.attachments,
                onChange: (event) => set({ attachments: event.target.checked }),
              }),
              h('span', null, 'Синхронизировать вложения (картинки и файлы из чата)'),
            ),
            h(SaveRow, {
              dirty: storageDirty,
              busy: busy,
              busyText: 'Сохранение…',
              onSave: saveCard,
              note: storageDirty ? 'Поля изменены — нажмите «Сохранить».' : 'Все изменения сохранены.',
            }),
          ),
            h(
            'div',
            { className: 'dshs-sync-actions', style: S.actions },
            h(
              'div',
              { style: S.actionsText },
              h('span', { style: S.label }, 'Действия'),
            ),
            h(
              'div',
              { style: S.buttons },
              h(
                'button',
                {
                  type: 'button',
                  style: S.button,
                  disabled: busy,
                  title: 'Создать приватный репозиторий dsh-sessions в вашем аккаунте GitHub',
                  onClick: () => void createRepo(),
                },
                state.busy === 'create' ? 'Создание…' : 'Создать репозиторий',
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: S.button,
                  disabled: busy,
                  title: 'Собрать отчёт о состоянии и скопировать в буфер обмена',
                  onClick: () => void copyDiagnostics(),
                },
                state.busy === 'diag' ? 'Сбор…' : 'Диагностика',
              ),
            ),
          ),
            h(
            'span',
            { style: S.hint },
            'Репозиторий создаётся приватным через токен GitHub из хранилища DSH.',
          ),
          // --- 4. «Резервный канал»: выбор режима, поля, сверка -----------
          h(
            Card,
            {
              title: 'Резервный канал',
              hint: 'Второе место для копии сессий. Папка облачного клиента (OneDrive, Яндекс.Диск, Syncthing) — рекомендуемый вариант: без сети, паролей и токенов.',
              meta: h(
                'div',
                { className: 'dshs-reserve-card-meta', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, justifyContent: 'flex-end' } },
                h(SaveBadge, { dirty: secondaryDirty }),
                h(ReserveStatusBadge, { state: reserveState }),
              ),
            },
            h(
              'div',
              { className: 'dshs-reserve-modes', style: S.buttons },
              ...[
                { value: 'folder', label: 'Папка облака (рекомендуется)' },
                { value: 'webdav', label: 'WebDAV' },
                { value: 'git', label: 'Git' },
                { value: 'none', label: 'Не дублировать' },
              ].map((option) => {
                const active = activeSecondaryBackend === option.value;
                const choose = () => {
                  const patch = { secondaryBackend: option.value };
                  // Путь рядом с уже найденной папкой облака: резерв включится
                  // «из коробки», без ручного поиска каталога.
                  if (option.value === 'folder' && activeSecondaryFolder === '') {
                    patch.secondaryFolder = data?.suggestedSecondaryFolder ?? data?.secondary?.folderDir ?? '';
                  }
                  set(patch);
                };
                return h(
                  'button',
                  {
                    key: option.value,
                    type: 'button',
                    className: active ? 'dshs-btn-primary' : undefined,
                    style: active ? { ...S.primary, height: 32 } : S.buttonSmall,
                    'aria-pressed': active ? 'true' : 'false',
                    disabled: busy,
                    onClick: choose,
                  },
                  option.label,
                );
              }),
            ),
            activeSecondaryBackend === 'none'
              ? h('span', { style: S.hint }, 'Резерв выключен: сессии дублируются только в основное хранилище. Основная синхронизация работает как обычно.')
              : null,
            activeSecondaryBackend === 'folder'
              ? h(
                  'div',
                  { style: S.field },
                  h('span', { style: S.label }, 'Папка облака для резерва'),
                  h('input', {
                    style: { ...S.input, colorScheme: themeScheme() },
                    value: activeSecondaryFolder,
                    placeholder: data?.suggestedSecondaryFolder || 'C:\\Users\\me\\OneDrive\\dsh-sync-backup',
                    onChange: (event) => set({ secondaryFolder: event.target.value }),
                  }),
                  h(
                    'span',
                    { style: S.hint },
                    'Отдельная папка внутри папки облачного диска: клиент сам разнесёт её на другие компьютеры. Не указывайте ту же папку, что основное хранилище.',
                  ),
                  data?.suggestedSecondaryFolder && activeSecondaryFolder === ''
                    ? h(
                        'button',
                        { type: 'button', style: S.button, onClick: () => set({ secondaryFolder: data.suggestedSecondaryFolder }) },
                        `Подставить ${data.suggestedSecondaryFolder}`,
                      )
                    : null,
                )
              : activeSecondaryBackend === 'webdav'
                ? h(
                    'div',
                    { style: S.field },
                    h('span', { style: S.label }, 'Логин Яндекса для резерва'),
                    h('input', {
                      style: { ...S.input, colorScheme: themeScheme() },
                      value: activeSecondaryLogin,
                      placeholder: 'логин Яндекса',
                      onChange: (event) => set({ secondaryLogin: event.target.value }),
                    }),
                    h('span', { style: S.label }, 'Пароль приложения'),
                    h('input', {
                      style: { ...S.input, colorScheme: themeScheme() },
                      type: 'password',
                      value: draft.secondaryPassword,
                      placeholder: data?.secondaryPasswordStored === true ? 'пароль сохранён в хранилище' : 'пароль приложения',
                      onChange: (event) => set({ secondaryPassword: event.target.value }),
                    }),
                    h('span', { style: S.label }, 'Папка на Диске'),
                    h('input', {
                      style: { ...S.input, colorScheme: themeScheme() },
                      value: activeSecondaryPath,
                      placeholder: 'dsh-sync-backup',
                      onChange: (event) => set({ secondaryPath: event.target.value }),
                    }),
                  )
                : activeSecondaryBackend === 'git'
                  ? h(
                      'label',
                      { style: S.field },
                      h('span', { style: S.label }, 'Адрес репозитория резерва'),
                      h('input', {
                        style: { ...S.input, colorScheme: themeScheme() },
                        value: activeSecondaryRemote,
                        placeholder: 'https://github.com/user/dsh-sessions-backup.git',
                        onChange: (event) => set({ secondaryRemote: event.target.value }),
                      }),
                    )
                  : null,
            // Статус сверки и последней выгрузки.
            secondary?.enabled === true
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
                  h(
                    'span',
                    { style: secondary.initialized ? S.ok : S.note },
                    secondary.initialized
                      ? `Сверено: локально ${secondary.compare?.local ?? 0}, в облаке ${secondary.compare?.cloud ?? 0}, расходятся ${secondary.compare?.differ ?? 0}`
                        + (Number(secondary.files ?? 0) > 0
                          ? `; файлов ${secondary.files} (${megabytesText(secondary.bytes ?? 0)})`
                          : '')
                        + ((secondary.pulled?.imported ?? 0) > 0 ? `; принято из облака: ${secondary.pulled.imported}` : '')
                      : 'Сначала сверка: отправка в резерв заблокирована, пока состав облака не проверен.',
                  ),
                  secondary.initializedAt
                    ? h('span', { style: S.meta }, `последняя сверка: ${new Date(secondary.initializedAt).toLocaleString('ru-RU')}`)
                    : null,
                  secondary.lastPushAt
                    ? h(
                        'span',
                        { style: secondary.lastPushOk === false ? S.error : S.meta },
                        secondary.lastPushOk === false
                          ? `последняя выгрузка не удалась: ${secondary.lastPushMessage || 'ошибка'}`
                          : `последняя выгрузка: ${new Date(secondary.lastPushAt).toLocaleString('ru-RU')} — отправлено ${secondary.lastPushUploaded ?? 0}`,
                      )
                    : h('span', { style: S.meta }, 'выгрузка в резерв ещё не выполнялась'),
                  secondary.backend === 'folder' && secondary.folderDir
                    ? h('span', { style: S.meta }, `папка облака: ${secondary.folderDir}`)
                    : null,
                  secondary?.status?.ok === false
                    && secondary.status.cancelled !== true
                    && secondary.status.message
                    ? h('span', { style: S.error }, reserveErrorText(secondary.status))
                    : null,
                )
              // Резерв выключен — об этом уже сказано одним пояснением выше,
              // второй такой же строки не нужно.
              : null,
            secondaryDirty && secondary?.enabled === true
              ? h('span', { style: S.note }, 'Настройки резерва ещё не сохранены — сначала «Сохранить», потом «Сверить».')
              : null,
            reserveState.hint !== '' && reserveState.key === 'error'
              ? h('span', { style: S.error }, reserveState.hint)
              : null,
            // Результат лёгкой сверки: сравнивались только состав и манифест.
            secondaryProbe !== null && secondaryProbe !== undefined
              ? h(
                  'div',
                  { className: 'dshs-reserve-probe' },
                  h(
                    'span',
                    { style: secondaryProbe.ok === true ? S.ok : S.error },
                    secondaryProbe.ok === true
                      ? `Лёгкая сверка выполнена за ${Math.max(1, Math.round(Number(secondaryProbe.durationMs ?? 0) / 1000))} с: локально ${secondaryProbe.local?.count ?? 0}, в облаке ${secondaryProbe.cloud?.count ?? 0}, только локально ${secondaryProbe.onlyLocal ?? 0}, только в облаке ${secondaryProbe.onlyCloud ?? 0}, расходятся ${secondaryProbe.differ ?? 0}.`
                      : (secondaryProbe.hint || reserveErrorText(secondaryProbe)),
                  ),
                  secondaryProbe.ok === true
                    ? h('span', { style: S.meta }, 'Файлы не скачивались: сравнивались только состав облака и список файлов профиля.')
                    : (secondaryProbe.code ? h('span', { style: S.meta }, `код: ${secondaryProbe.code}`) : null),
                )
              : null,
            // «Сохранить» рядом с полями резерва.
            h(SaveRow, {
              dirty: secondaryDirty,
              busy: busy,
              busyText: 'Сохранение…',
              onSave: saveCard,
              note: secondaryDirty ? 'Поля изменены — нажмите «Сохранить».' : 'Настройки резерва сохранены.',
            }),
            // Две разные сверки: лёгкая «Сверить» и полная «Синхронизировать резерв».
            h(
              'div',
              { style: S.buttons },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshs-btn-primary',
                  style: S.primary,
                  disabled: busy || secondary?.enabled !== true || secondaryDirty,
                  title: secondaryDirty ? 'Сначала сохраните настройки резерва' : 'Проверить, что есть в резерве: сравнить состав облака с локальными сессиями без скачивания файлов (10–30 с). Подробнее: PROPFIND корня и profile/manifest.json.',
                  onClick: () => void compareSecondaryLight(),
                },
                state.busy === 'secondary-probe' ? 'Сверка…' : 'Сверить',
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: S.button,
                  disabled: busy || secondary?.enabled !== true || secondaryDirty,
                  title: 'Полная сверка: принять данные из облака и разрешить выгрузку',
                  onClick: () => void syncSecondaryFull(),
                },
                state.busy === 'secondary-init' ? 'Синхронизация…' : 'Синхронизировать резерв',
              ),
            ),
            // Прогресс и отчёт полной сверки: полоса «N из M файлов, X из Y МБ»,
            // текущий файл, «Отменить» во время работы и итог после неё.
            secondary?.enabled === true
              ? h(ReserveProgress, {
                  init: secondary?.init,
                  status: secondary?.status,
                  busy,
                  onCancel: () => void cancelSecondaryFull(),
                })
              : null,
            h(
              'span',
              {
                style: S.hint,
                title: '«Сверить» — проверить, что есть в резерве, без скачивания файлов (10–30 с): только состав облака (PROPFIND корня и profile/manifest.json). «Синхронизировать резерв» — полная сверка с загрузкой: сначала принимает данные из облака, потом разрешает выгрузку; скачивание резюмируемое, кнопка «Отменить».',
              },
              '«Сверить» — проверить, что есть в резерве, без скачивания файлов (10–30 с). «Синхронизировать резерв» — полная сверка с загрузкой, продолжается с места остановки.',
            ),
          ),
          // --- 2b. «План и синхронизация»: состояние и «Проверить» -----------
          h(
            Card,
            {
              title: 'План и синхронизация',
              hint: 'Состояние зеркала и проверка плана: «Проверить» только читает — ничего не изменяется.',
            },
            status
              ? h(
                  'span',
                  { style: S.hint },
                  `Сессий локально: ${status.local}, в зеркале: ${status.mirror}. Только локально: ${status.onlyLocal}, только в зеркале: ${status.onlyMirror}.`
                  + ((status.subagents ?? 0) > 0 ? ` Субагентов: ${status.subagents}, доступны ${status.subagentsAvailable ?? 0}.` : '')
                    + ((status.blank?.count ?? 0) > 0
                    ? ` Пустых: ${status.blank.count} — в облако не отправляются`
                      + ((status.blank.hours ?? 24) > 0 ? `, автоудаление через ${status.blank.hours} ч.` : '; автоудаление выключено.')
                    : ''),
                )
              : h('span', { style: S.hint }, state.loading ? 'Читаем состояние…' : 'Состояние пока неизвестно — обновите страницу.'),
            h(
              'div',
              { style: { display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)' } },
              h('span', { style: S.row }, h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-success-primary, #2f9e44)' } }), 'синхронизировано'),
              h('span', { style: S.row }, h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-warn-primary, #e8590c)' } }), 'есть изменения'),
              h('span', { style: S.row }, h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-error-primary, #d1242f)' } }), 'не отправлялось'),
            ),
            h(SyncProgress, { data }),
            queued > 0
              ? h('span', { style: S.note, 'data-outbox': String(queued) }, `в очереди: ${queued}`)
              : null,
            data?.pending
              ? h('span', { style: S.note }, 'Есть неотправленные изменения — они уйдут при следующей отправке (не чаще раза в 5 минут) или по кнопке.')
              : null,
            status && status.local === 0 && status.mirror > 0
              ? h(
                  'span',
                  { style: S.note },
                  'На этом устройстве пока нет локальных сессий — они появятся после первой отправки или скачивания из зеркала.',
                )
              : null,
            last
              ? h(
                  'span',
                  { style: last.ok ? S.ok : S.error },
                  `${new Date(last.at).toLocaleString('ru-RU')} — ${last.ok ? 'успешно' : 'ошибка'}: ${last.message}`,
                )
              : h('span', { style: S.hint }, 'Ещё не запускалось.'),
            lastPushLine !== ''
              ? h('span', { className: 'dshs-last-push', style: S.note }, `${lastPushLine}.`)
              : null,
            (last?.removed ?? 0) > 0
              ? h(
                  'span',
                  { style: S.note },
                  `Удалено: ${last.removed} — ${last.removedReason !== undefined && last.removedReason !== '' ? last.removedReason : 'причина не указана'}.`,
                )
              : null,
            lastError !== ''
              ? h('span', { style: S.note }, lastError)
              : null,
            (last?.childrenQuarantined ?? 0) > 0
              ? h('span', { style: S.note }, `Вместе с родителями удалено субагентов: ${last.childrenQuarantined}.`)
              : null,
            (Array.isArray(last?.childrenMissing) ? last.childrenMissing.length : 0) > 0
              ? h('span', { style: S.note }, `Субагентов нет локально: ${last.childrenMissing.length} — их копии в зеркале защищены от удаления.`)
              : null,
            (last?.skippedLocal ?? 0) > 0
              ? h(
                  'span',
                  { style: S.note },
                  `Локальных сессий пропущено: ${last.skippedLocal}`
                  + ((last?.localMirrorProtected ?? 0) > 0 ? ` (копий в зеркале защищено: ${last.localMirrorProtected})` : '')
                  + '.',
                )
              : null,
            (last?.duplicatesSkipped ?? 0) > 0
              ? h(
                  'span',
                  { style: S.note },
                  `Копий-дублей при импорте пропущено: ${last.duplicatesSkipped} — такая сессия уже была локально.`,
                )
              : null,
            (last?.skippedDeletions?.removed ?? last?.requireConfirmation?.removed ?? 0) > 0
              ? h(
                  'span',
                  { style: S.note },
                  `Удалений ждёт подтверждения: ${last?.skippedDeletions?.removed ?? last.requireConfirmation.removed} — ничего не удалено. Нажмите «Проверить», затем «Применить удаления» на вкладке «Опасная зона».`,
                )
              : null,
            (data?.history?.length ?? 0) > 0
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                  h('span', { style: S.label }, 'Последние запуски'),
                  ...data.history.slice(-3).reverse().map((entry, index) => {
                    const origin = describeHistoryProvenance(entry.provenance);
                    return h(
                      'span',
                      { key: `h${index}`, style: entry.ok ? S.meta : S.error },
                      `${new Date(entry.at).toLocaleString('ru-RU', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })} — ${entry.ok ? 'ok' : 'ошибка'}: ${entry.message}${(entry.skippedLocal ?? 0) > 0 ? ` · локальных пропущено: ${entry.skippedLocal}` : ''}${origin === '' ? '' : ` · ${origin}`}`,
                    );
                  }),
                )
              : null,
            h('span', { style: S.hint }, 'После приёма новых сессий перезапустите DSH — список обновляется при старте.'),
            data?.automation
              ? h(
                  'span',
                  { style: data.automation.state === 'backoff' || data.automation.state === 'error' || data.automation.lastError ? S.error : S.hint },
                  automationStateLine(data.automation),
                )
              : null,
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
              h(
                'div',
                { style: S.buttons },
                plan !== null && plan !== undefined
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dshs-btn-primary',
                        style: S.primary,
                        disabled: busy,
                        title: 'Проверить ещё раз: только сравнить локальные сессии с зеркалом, ничего не менять',
                        onClick: () => void checkPlan(),
                      },
                      state.busy === 'plan' ? 'Проверяю…' : 'Проверить снова',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    style: S.button,
                    disabled: busy,
                    title: 'Найти копии одной сессии с разными id: локально и в зеркале',
                    onClick: () => void findDuplicates(),
                  },
                  state.busy === 'duplicates' ? 'Ищу дубли…' : 'Найти дубли',
                ),
                plan !== null && plan !== undefined
                  ? h('span', { style: S.meta }, `Проверено: ${new Date(plan.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`)
                  : null,
                duplicates !== null && duplicates !== undefined
                  ? h('span', { style: S.meta }, `Дублей: ${duplicates.duplicates ?? 0} · групп: ${duplicates.count ?? 0}`)
                  : null,
              ),
              state.planError ? h('div', { style: S.error }, state.planError) : null,
              state.duplicatesError ? h('div', { style: S.error }, state.duplicatesError) : null,
              plan === null || plan === undefined
                ? h(
                    'span',
                    {
                      style: S.hint,
                      title: 'Сравнение идёт с копией зеркала на этом компьютере: сеть не используется, журнал запусков не меняется.',
                    },
                    'Сравнение локальных сессий с зеркалом; ничего не изменяется. Удаления выполняются только кнопкой «Применить удаления» в «Опасной зоне».',
                  )
                : h(
                    Collapsible,
                    {
                      key: `plan-${plan.at ?? ''}`,
                      title: 'Результат проверки',
                      summary: 'ничего не изменено',
                      badge: (plan.deletionCount ?? 0) > 0 ? String(plan.deletionCount) : undefined,
                      defaultOpen: true,
                      className: 'dshs-plan-result',
                    },
                    h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
                      h('span', { style: S.ok }, state.planNote || 'Проверка выполнена: ничего не изменено.'),
                      ...(plan.warnings?.length > 0
                        ? [h('div', { key: 'warnings', style: S.error }, ...plan.warnings.map((warning, index) => h('div', { key: `w${index}` }, `Внимание: ${warning}`)))]
                        : []),
                      // Задача 45: общий итог без пугающих сумм и разбивка по
                      // проектам: «к отправке N» / «только приём — не отправляется M».
                      h(
                        'div',
                        { className: 'dshs-plan-summary', style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                        h('span', { style: { ...S.meta, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } }, planSummaryLine),
                        ...planProjectLines.map((line, index) => h(
                          'span',
                          { key: `plan-project-${index}`, className: 'dshs-plan-project', style: { ...S.hint, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } },
                          line,
                        )),
                        h(
                          'span',
                          { className: 'dshs-plan-reason-hint', style: { ...S.hint, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } },
                          SYNC_REASON_HINT,
                        ),
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
                        h(PlanBucket, { label: 'Только локально', count: plan.counts?.onlyLocal ?? 0, bytes: plan.sizes?.onlyLocal ?? 0, items: plan.buckets?.onlyLocal ?? [], note: onlyLocalReasonNote }),
                        h(PlanBucket, { label: 'Только в зеркале', count: plan.counts?.onlyCloud ?? 0, bytes: plan.sizes?.onlyCloud ?? 0, items: plan.buckets?.onlyCloud ?? [] }),
                        h(PlanBucket, { label: 'Совпадают', count: plan.counts?.same ?? 0, bytes: plan.sizes?.same ?? 0, items: plan.buckets?.same ?? [] }),
                        h(PlanBucket, { label: 'Локально новее', count: plan.counts?.localAhead ?? 0, bytes: plan.sizes?.localAhead ?? 0, items: plan.buckets?.localAhead ?? [] }),
                        h(PlanBucket, { label: 'В зеркале новее', count: plan.counts?.cloudAhead ?? 0, bytes: plan.sizes?.cloudAhead ?? 0, items: plan.buckets?.cloudAhead ?? [] }),
                        h(PlanBucket, { label: 'Расхождения', count: plan.counts?.conflicts ?? 0, bytes: plan.sizes?.conflicts ?? 0, items: plan.buckets?.conflicts ?? [] }),
                        h(PlanBucket, { label: 'Дубли', count: plan.counts?.duplicates ?? 0, bytes: plan.sizes?.duplicates ?? 0, items: plan.buckets?.duplicates ?? [] }),
                      ),
                      (plan.duplicates?.groups?.length ?? 0) > 0
                        ? h(
                            Collapsible,
                            {
                              title: 'Группы дублей',
                              summary: 'основные копии помечены «=»',
                              badge: String(plan.duplicates.count ?? 0),
                              defaultOpen: false,
                            },
                            h(
                              'div',
                              { className: 'dshs-duplicates-groups' },
                              ...(plan.duplicates.groups ?? []).slice(0, 20).map((group, index) => h(
                                'div',
                                { key: `pg${index}`, className: 'dshs-duplicates-group' },
                                h(
                                  'span',
                                  { className: 'dshs-duplicates-head' },
                                  h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, `Основная копия: ${group.canonicalId}${(group.children ?? 0) > 0 ? ` · детей: ${group.children}` : ''}`),
                                  h('span', { style: S.meta }, group.match === 'contentHash' ? 'по содержимому' : 'по событиям и размеру'),
                                ),
                                ...(group.sessions ?? []).filter(session => session.canonical !== true).map(session => h(
                                  'span',
                                  { key: session.id, style: { fontSize: 11.5, opacity: 0.8, overflowWrap: 'anywhere' } },
                                  `− ${session.id}${session.side !== undefined && session.side !== '' ? ` [${session.side === 'both' ? 'локально и в зеркале' : session.side === 'mirror' ? 'в зеркале' : session.side === 'local' ? 'локально' : 'удалена'}]` : ''}`,
                                )),
                              )),
                              (plan.duplicates?.groups?.length ?? 0) > 20
                                ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, `… ещё групп: ${plan.duplicates.groups.length - 20}`)
                                : null,
                            ),
                          )
                        : null,
                      duplicates !== null && duplicates !== undefined
                        ? h(
                            'div',
                            { className: 'dshs-duplicates-card' },
                            h(
                              'span',
                              { style: (duplicates.duplicates ?? 0) > 0 ? S.note : S.ok },
                              duplicates.duplicates > 0
                                ? `Найдено лишних копий: ${duplicates.duplicates} (групп: ${duplicates.count}). Каноническая копия каждой группы останется.`
                                : (duplicates.message ?? 'Дублей нет: копий одной сессии с разными id не найдено.'),
                            ),
                            duplicateGroups.length > 0
                              ? h(
                                  'div',
                                  { className: 'dshs-duplicates-groups' },
                                  ...duplicateGroups.slice(0, 20).map((group, index) => h(
                                    'div',
                                    { key: `dg${index}`, className: 'dshs-duplicates-group' },
                                    h(
                                      'span',
                                      { className: 'dshs-duplicates-head' },
                                      h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, `Основная копия: ${group.canonicalId}${(group.children ?? 0) > 0 ? ` · детей: ${group.children}` : ''}`),
                                      h('span', { style: S.meta }, `лишних: ${(group.supersededIds ?? []).length}`),
                                    ),
                                    ...(group.sessions ?? []).map(session => h(
                                      'span',
                                      { key: session.id, style: { fontSize: 11.5, opacity: session.canonical === true ? 0.95 : 0.75, overflowWrap: 'anywhere' } },
                                      `${session.canonical === true ? '= основная' : '− лишняя'} ${session.id}`,
                                    )),
                                  )),
                                  duplicateGroups.length > 20
                                    ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, `… ещё групп: ${duplicateGroups.length - 20}`)
                                    : null,
                                )
                              : null,
                            h('span', { style: S.hint }, 'Удалить лишние копии навсегда можно в «Опасной зоне»: основная копия каждой группы останется.'),
                          )
                        : null,
                      (plan.localSkipped ?? 0) > 0
                        ? h(
                            'span',
                            { style: S.note },
                            `Локальных сессий не участвует в обмене: ${plan.localSkipped}`
                            + (planLocalReasons.length > 0
                              ? ` (${planLocalReasons.map((reason) => `${reason.label}: ${reason.count}`).join('; ')})`
                              : ' (режим «локальная»)')
                            + '.',
                          )
                        : null,
                    ),
                  ),
            ),
          ),
          // --- 2a. «Автоматизация и вложения»: retention/пустые/GC/уведомления
          h(
            Card,
            {
              title: 'Автоматизация и вложения',
              hint: 'Вложения, пустые сессии, уведомления и уборка старых бэкапов. «Сохранить» применяет поля карточки.',
              meta: h(SaveBadge, { dirty: automationDirty }),
            },
            // §5.4: сколько дней вложения хранятся в облаке. 0 — не хранить:
            // в зеркало они не уходят, локальные копии остаются.
            h(
              'label',
              { style: S.field, title: 'Сколько дней вложения остаются в облачной копии. 0 — не хранить в облаке (локальные файлы остаются).' },
              h('span', { style: S.label }, 'Хранить вложения в облаке (дней)'),
              h('input', {
                style: { ...S.input, maxWidth: 160, colorScheme: themeScheme() },
                type: 'number',
                inputMode: 'numeric',
                min: 0,
                max: ATTACHMENTS_RETENTION_MAX_DAYS,
                step: 1,
                title: 'От 0 до 3650 дней. 0 — не хранить вложения в облаке, 30 — значение по умолчанию.',
                value: draft.attachmentsRetentionDays,
                onChange: (event) => set({ attachmentsRetentionDays: clampRetentionDays(event.target.value) }),
              }),
              h(
                'span',
                { style: { fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))' } },
                '0 — не хранить в облаке; локальные копии остаются. Максимум 3650 дней.',
              ),
            ),
            // P1-4: пустые сессии (только заголовок, без названия) не уходят в
            // облако; локальная копия через N часов удаляется безвозвратно.
            h(
              'label',
              { style: S.field, title: 'Пустые сессии — только заголовок лога, без названия и переписки. Через N часов локальная копия удаляется безвозвратно. 0 — не удалять автоматически.' },
              h('span', { style: S.label }, 'Убирать пустые сессии через (часов)'),
              h('input', {
                style: { ...S.input, maxWidth: 160, colorScheme: themeScheme() },
                type: 'number',
                inputMode: 'numeric',
                min: 0,
                max: BLANK_QUARANTINE_MAX_HOURS,
                step: 1,
                title: 'От 0 до 8760 часов. 0 — автоудаление пустых сессий выключено, 24 — значение по умолчанию.',
                value: draft.blankQuarantineHours,
                onChange: (event) => set({ blankQuarantineHours: clampBlankQuarantineHours(event.target.value) }),
              }),
              h(
                'span',
                { style: { fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))' } },
                'Пустые в облако не отправляются; 0 — не удалять автоматически. Кнопка «Убрать пустые сейчас» в «Опасной зоне» работает всегда.',
              ),
            ),
            // A4: записанный алерт синхронизации дублируется в общий канал
            // dsh-notify (плагин «Уведомления»). Один алерт — одно уведомление.
            h(
              'label',
              {
                style: S.checkboxRow,
                title: 'При серии ошибок синхронизации показать уведомление через плагин «Уведомления» (dsh-notify). Один алерт — одно уведомление, не чаще раза в 6 часов.',
              },
              h('input', {
                type: 'checkbox',
                checked: alertsNotifyChecked,
                onChange: (event) => set({ alertsNotify: event.target.checked }),
              }),
              h('span', null, 'Уведомлять об ошибках синхронизации'),
            ),
            h(
              'span',
              { style: { fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))' } },
              'Через dsh-notify: «DSH: ошибка синхронизации» с видом ошибки и советом. Нужен установленный dsh-notify.',
            ),
            h(
              'div',
              { style: S.row },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-success-primary, #2f9e44)' } }),
              h('span', null, data?.config?.autoUpdate === true
                ? 'Автообновление включено: проверка раз в 6 часов, установка — автоматически.'
                : 'Автообновление выключено: новые версии ставит пользователь вручную.'),
            ),
            h(SaveRow, {
              dirty: automationDirty,
              busy: busy,
              busyText: 'Сохранение…',
              onSave: saveCard,
              note: automationDirty ? 'Поля изменены — нажмите «Сохранить».' : 'Все изменения сохранены.',
            }),
          ),
          ),

          // --- 3. «Сессии»: режимы, правила и онбординг нового устройства ----
          h(
            'div',
            panelProps('sessions'),
          // --- 3. «Сессии и режим»: группы, поиск, локальные/облачные -----
          h(
            Card,
            {
              title: 'Сессии и режим',
              hint: 'Локальная сессия остаётся только на этом устройстве: не отправляется, не принимается и не удаляется отметкой с другого компьютера.',
              meta: h(
                'div',
                { className: 'dshs-sessions-card-meta', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, justifyContent: 'flex-end' } },
                // M4: чип «Это новое устройство? N шагов» открывает карточку.
                h(OnboardingChip, { open: state.onboardingOpen === true, summary: data?.onboarding }),
                h(SessionGroupsCounter, null),
              ),
            },
            h(SessionModesSection, null),
            // M6: карточка «Правила» — внутри «Сессии и режим», чтобы четыре
            // основные карточки страницы остались как в M3.
            h(SessionRulesPanel, null),
          ),
          // --- 3b. «Это новое устройство»: онбординг нового компьютера ------
          // Открывается чипом в шапке карточки «Сессии и режим»; шаги и блоки
          // «Песочница и доступы»/«Секреты» приносит GET /onboarding.
          state.onboardingOpen === true
            ? h(OnboardingCard, {
                data: state.onboarding,
                busy: state.onboardingBusy === true,
                error: state.onboardingError ?? '',
                notice: state.onboardingNotice ?? '',
                confirm: state.onboardingConfirm ?? '',
              })
            : null,
          ),

          // --- 4. «Ещё»: профиль, окружение, обслуживание, внешний плагин -----
          h(
            'div',
            panelProps('more'),
            h(
            Card,
            {
              title: 'Профиль',
              hint: 'Оформление, язык, плагины, настройки, история расходов и задачи переезжают на другое устройство. Сначала показываем план приёма, применяем — по кнопке.',
            },
            h(ProfileLayerSection, null),
          ),
            h(
            Card,
            {
              title: t('sectionChecks'),
              hint: 'Зелёная точка — проверка пройдена, красная — нужна настройка.',
            },
            checks.length === 0
              ? h('span', { style: S.hint }, state.loading ? 'Проверка…' : 'Не удалось получить данные от host-части.')
              : null,
            ...checks.map((check) =>
              h(
                'div',
                { key: check.id, style: S.row },
                h('span', {
                  style: {
                    ...S.dot,
                    background: check.ok
                      ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
                      : 'var(--dsw-alias-state-error-primary, #d1242f)',
                  },
                }),
                h('span', { style: { minWidth: 150 } }, check.title),
                h('span', { style: S.meta }, check.detail),
              ),
            ),
            checks.some((check) => !check.ok)
              ? h('span', { style: S.note }, checks.filter((check) => !check.ok).map((check) => check.hint).join(' '))
              : null,
          ),
            h(
            Card,
            { title: t('sectionMaintenance'), hint: 'Проверка версии плагина и служебные действия.' },
            
            
            update?.status === 'behind'
              ? h('span', { style: { ...S.label, fontWeight: 600 } }, `${t('title')}: доступно обновление`)
              : null,
            h(
              'span',
              { style: S.hint },
              update === null
                ? 'Проверяем версию…'
                
                
                
                : update.status === 'behind'
                  ? `плагин «${t('title')}»: ${update.version ? `v${update.version} ` : ''}${shortSha(update.installed)} → ${shortSha(update.latest)} — установится автоматически.`
                  : typeof update.description === 'string' && update.description !== ''
                    ? update.description
                    : update.status === 'local'
                      ? 'Локальная установка — автообновление не применяется; свежий код уже на месте.'
                      : update.status === 'current'
                        ? `Актуально (${shortSha(update.installed)})`
                        : update.detail !== undefined && update.detail !== ''
                          ? `Проверка не удалась: ${update.detail}`
                          : 'Состояние неизвестно',
            ),
            update?.status === 'behind'
              ? h(
                  'div',
                  { style: S.cardActions },
                  h('button', { type: 'button', style: S.button, onClick: () => void applyUpdate() }, 'Обновить'),
                )
              : null,
            updateNote !== '' ? h('span', { style: S.note }, updateNote) : null,
            h('span', { style: S.hint }, 'Проверка обновлений идёт раз в 6 часов; установленная версия применяется при следующем запуске DSH.'),
          ),
          h(
            Card,
            {
              title: 'Архив и восстановление',
              hint: '«Забрать всё» собирает сессии, вложения и профиль в один ZIP. Восстановление сначала проверяет архив и показывает план, затем по отдельной кнопке пишет только отсутствующие файлы; существующие не перезаписываются.',
            },
            h(ArchiveSection, null),
          ),
          // --- служебные карточки идут внутри «Дополнительно» ---------------
          external?.found
            ? h(
                Card,
                {
                  title: t('sectionExternal'),
                  meta: h(SaveBadge, { dirty: storageDirty }),
                },
                h(
                  'span',
                  { style: S.hint },
                  external.callable
                    ? `Найден «${external.name}» с программным интерфейсом — синхронизация выполняется через него.`
                    : `Найден «${external.name}»${external.configured ? ' (настроен)' : ''}, но он не публикует интерфейс для вызова. Используется встроенный движок; чтобы плагины не мешали друг другу, оставьте активным один.`,
                ),
                external.callable
                  ? h(
                      'label',
                      { style: S.checkboxRow },
                      h('input', {
                        type: 'checkbox',
                        checked: draft.useExternal,
                        onChange: (event) => set({ useExternal: event.target.checked }),
                      }),
                      h('span', null, 'Предпочитать внешний плагин, пока он доступен'),
                    )
                  : null,
                mode === 'external' ? h('span', { style: S.ok }, 'Активен режим: через внешний плагин') : null,
                // «Предпочитать внешний плагин» сохраняется тем же полным
                // payload, что и «Хранилище»; без своей кнопки изменение
                // оставалось бы несохранённым.
                h(SaveRow, {
                  dirty: storageDirty,
                  busy: busy,
                  busyText: 'Сохранение…',
                  onSave: saveCard,
                  note: storageDirty
                    ? 'Поля изменены — нажмите «Сохранить».'
                    : 'Все изменения сохранены.',
                }),
              )
            : null,
          ),

          // --- 5. «Опасная зона»: только безвозвратное удаление ----------------
          h(
            'div',
            { ...panelProps('danger'), className: 'dshs-tabpanel dshs-tabpanel-danger dshs-danger-panel' },
            h(
              'div',
              {
                className: 'dshs-danger-warning',
                role: 'note',
                style: { ...S.card, gap: 8, borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent)' },
              },
              h('div', { style: S.cardHead }, h('span', { style: S.accent }), h('h2', { style: S.cardTitle }, 'Удаление безвозвратное')),
              h(
                'span',
                { style: { ...S.hint, minWidth: 0, textAlign: 'justify', hyphens: 'auto' } },
                'Отменить удаление или восстановить сессии нельзя. Сессия удаляется сразу и навсегда — на этом устройстве, в зеркале, резервном канале и вложениях. В истории Git могут остаться старые коммиты с прежними версиями, но в рабочей ветке и на устройствах сессии исчезнут.',
              ),
            ),
            state.deletionResult !== null && state.deletionResult !== undefined || state.deletionError
              ? (() => {
                  const outcome = state.deletionResult ?? null;
                  const layers = Array.isArray(outcome?.layers) ? outcome.layers : [];
                  const overall = outcome?.overall ?? 'failed';
                  const color = overall === 'done'
                    ? 'var(--dsw-alias-state-success-primary, #2f9e44)'
                    : overall === 'failed'
                      ? 'var(--dsw-alias-state-error-primary, #d1242f)'
                      : 'var(--dsw-alias-state-warn-primary, #e8590c)';
                  return h(
                    'section',
                    {
                      className: 'dshs-deletion-result',
                      'data-overall': overall,
                      role: 'status',
                      'aria-live': 'polite',
                      'aria-label': 'Итог удаления',
                      style: { ...S.card, gap: 8, borderColor: color },
                    },
                    h(
                      'div',
                      { style: S.cardHead },
                      h('span', { style: { ...S.accent, background: color } }),
                      h('h2', { style: { ...S.cardTitle, margin: 0 } }, outcome !== null ? deletionOutcomeTitle(outcome) : 'Удаление не удалось'),
                    ),
                    state.deletionError ? h('span', { style: S.error, role: 'alert' }, state.deletionError) : null,
                    outcome?.alreadyDeleted === true
                      ? h('span', { style: S.hint }, 'Эти сессии уже удалены — повторять нечего.')
                      : null,
                    outcome?.overall === 'partial'
                      ? h('span', { style: S.note }, 'Удаление не завершено на всех слоях. Нажмите «Повторить» — будет продолжено с того же места.')
                      : null,
                    outcome?.jobId
                      ? h('span', { style: S.meta }, `Задание: ${outcome.jobId}`)
                      : null,
                    ...layers.map((layer) => h(
                      'div',
                      {
                        key: layer.key,
                        className: 'dshs-deletion-layer',
                        'data-layer': layer.key,
                        'data-status': layer.status,
                        style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', minWidth: 0, fontSize: 12 },
                      },
                      h('span', { 'aria-hidden': 'true', style: { fontWeight: 700 } }, layer.tone === 'ok' ? '✓' : layer.tone === 'error' ? '✕' : layer.tone === 'warn' ? '!' : '–'),
                      h('span', { style: { fontWeight: 600, minWidth: 0 } }, layer.label),
                      h(
                        'span',
                        { style: S.meta },
                        `${layer.statusLabel !== '' ? layer.statusLabel : layerStatusLabel(layer.status)}${layer.count > 0 ? ` · ${layer.count}` : ''}${layer.pending.length > 0 ? ` · ещё ${layer.pending.length}` : ''}`,
                      ),
                      layer.error !== '' ? h('span', { style: { ...S.error, minWidth: 0, overflowWrap: 'anywhere' } }, layer.error) : null,
                    )),
                    overall !== 'done' || state.deletionError
                      ? h(
                          'div',
                          { style: S.buttons },
                          h(
                            'button',
                            {
                              type: 'button',
                              style: S.danger,
                              disabled: busy,
                              title: 'Повторить удаление тем же вызовом с теми же сессиями',
                              onClick: () => void retryDeletion(),
                            },
                            busy ? 'Повторяю…' : 'Повторить',
                          ),
                        )
                      : null,
                  );
                })()
              : null,
            h(
              Card,
              {
                title: 'Удалить сессии по плану',
                hint: 'Безвозвратное удаление сессий, которые план предлагает убрать из зеркала. Сначала постройте план кнопкой «Проверить» на вкладке «Синхронизация».',
                meta: plan !== null && plan !== undefined && (plan.deletionCount ?? 0) > 0
                  ? h('span', { style: { ...S.badge, background: 'rgba(209,36,47,0.16)' } }, String(plan.deletionCount))
                  : null,
              },
              plan === null || plan === undefined
                ? h('span', { style: S.hint }, 'План ещё не построен: нажмите «Проверить» на вкладке «Синхронизация», затем вернитесь сюда.')
                : (plan.deletionCount ?? 0) <= 0
                  ? h('span', { style: { fontSize: 12, opacity: 0.75 } }, 'Удалять нечего: в плане нет сессий к удалению.')
                  : h(
                      'div',
                      { className: 'dshs-danger-block' },
                      h('span', { style: S.note }, `Было бы удалено из зеркала: ${plan.deletionCount}. Это только список — до подтверждения ничего не удаляется.`),
                      (plan.requireConfirmation?.subagents ?? 0) > 0
                        ? h('span', { style: S.note }, `Вместе с родителем будут удалены субагенты: ${plan.requireConfirmation.subagents}. Восстановить их будет нельзя.`)
                        : null,
                      plan.requireConfirmation?.overCount === true
                        ? h('span', { style: S.note }, `Больше ${plan.requireConfirmation.maxCount ?? 5} сессий: убедитесь, что это не сбой доступа к диску.`)
                        : null,
                      h(
                        CollapsedItem,
                        {
                          title: 'Удаления',
                          summary: `${plan.deletionCount} · безвозвратно`,
                          badge: String(plan.deletionCount),
                        },
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, maxHeight: 200, overflowY: 'auto', overscrollBehavior: 'contain' } },
                          ...(plan.deletions ?? []).slice(0, 50).map((item) => h(
                            'span',
                            {
                              key: item.id,
                              title: String(item.shortId ?? shortSessionId(item.id)),
                              style: { fontSize: 11.5, overflowWrap: 'anywhere' },
                            },
                            `${item.title !== undefined && item.title !== '' ? item.title : 'Без названия'} (${item.humanReason ?? item.reason})`,
                          )),
                          (plan.deletions?.length ?? 0) > 50
                            ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, `… ещё ${plan.deletions.length - 50}`)
                            : null,
                        ),
                      ),
                      confirmDeletions
                        ? h(
                            DangerConfirm,
                            { label: 'Подтверждение безвозвратного удаления', onCancel: () => setConfirmDeletions(false) },
                            h('span', { style: S.error }, `Удалить ${plan.deletionCount} сессий навсегда? Сессии исчезнут на этом устройстве, в зеркале, резервном канале и вложениях. Восстановить их будет нельзя.`),
                            h('span', { style: S.hint }, 'В истории Git могут остаться старые коммиты с прежними версиями, но из рабочей ветки они исчезнут.'),
                            h(
                              'div',
                              { style: S.buttons },
                              h(
                                'button',
                                { type: 'button', style: S.danger, disabled: busy || planDeletionIds().length === 0, 'data-action': 'prune-confirm', onClick: () => void applyPlanDeletions() },
                                state.busy === 'prune' ? 'Удаляю…' : `Удалить навсегда (${plan.deletionCount})`,
                              ),
                              h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => setConfirmDeletions(false) }, 'Отмена'),
                            ),
                          )
                        : h(
                            'div',
                            { style: S.buttons },
                            h(
                              'button',
                              {
                                type: 'button',
                                style: S.danger,
                                disabled: busy || planDeletionIds().length === 0,
                                'data-action': 'prune',
                                title: 'Удалить эти сессии из зеркала и всех копий безвозвратно; восстановить их будет нельзя',
                                onClick: () => setConfirmDeletions(true),
                              },
                              `Применить удаления (${plan.deletionCount})`,
                            ),
                          ),
                    ),
            ),
            h(
              Card,
              {
                title: 'Удалить дубли',
                hint: 'Лишние копии одной и той же сессии с разными id. Основная копия каждой группы остаётся; лишние копии удаляются безвозвратно.',
                meta: duplicateGroups.length > 0
                  ? h('span', { style: { ...S.badge, background: 'rgba(209,36,47,0.16)' } }, String(duplicates.duplicates ?? duplicateLoserIds().length))
                  : null,
              },
              duplicateGroups.length === 0
                ? h('span', { style: S.hint }, 'Дублей не найдено. Нажмите «Найти дубли» на вкладке «Синхронизация».')
                : (confirmDuplicates
                  ? h(
                      DangerConfirm,
                      { label: 'Подтверждение удаления дублей', onCancel: () => setConfirmDuplicates(false), className: 'dshs-duplicates-actions' },
                      h('span', { style: S.error }, `Удалить ${duplicates.duplicates ?? duplicateLoserIds().length} лишних копий навсегда? Основные копии останутся. Восстановить лишние копии будет нельзя.`),
                      h(
                        'button',
                        {
                          type: 'button',
                          style: S.danger,
                          disabled: busy,
                          'data-action': 'duplicates-confirm',
                          onClick: () => void applyDuplicateQuarantine(),
                        },
                        state.busy === 'duplicates-quarantine' ? 'Удаляю…' : `Удалить дубли навсегда (${duplicates.duplicates ?? duplicateLoserIds().length})`,
                      ),
                      h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => setConfirmDuplicates(false) }, 'Отмена'),
                    )
                  : h(
                      'div',
                      { className: 'dshs-duplicates-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          style: S.danger,
                          disabled: busy || duplicateLoserIds().length === 0,
                          'data-action': 'duplicates',
                          title: 'Удалить лишние копии навсегда; основные копии останутся',
                          onClick: () => setConfirmDuplicates(true),
                        },
                        `Удалить дубли навсегда (${duplicates.duplicates ?? duplicateLoserIds().length})`,
                      ),
                      h('span', { style: S.hint }, 'Будут удалены только лишние копии: основная копия каждой группы останется. Отменить удаление будет нельзя.'),
                    )),
            ),
            h(
              Card,
              {
                title: 'Удалить пустые сессии',
                hint: 'Пустые сессии — только заголовок лога, без названия и переписки. Удаляются безвозвратно; непустые, активные и защищённые правилами не трогаются.',
                meta: blankCount > 0
                  ? h('span', { style: { ...S.badge, background: 'rgba(209,36,47,0.16)' } }, String(blankCount))
                  : null,
              },
              h(
                'div',
                {
                  className: 'dshs-blank-line',
                  'data-blank-count': String(blankCount),
                  style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, fontSize: 12 },
                },
                h(
                  'span',
                  { style: { minWidth: 0, textAlign: 'justify', hyphens: 'auto' } },
                  blankInfo === null
                    ? 'Сколько пустых сессий — пока неизвестно: обновите состояние.'
                    : blankCount > 0
                      ? `Пустых сессий: ${blankCount}${blankHours > 0 ? `; автоудаление через ${blankHours} ч` : ' — автоудаление выключено'}`
                      : `Пустых сессий нет${blankHours === 0 ? ' — автоудаление выключено' : ''}`,
                ),
                confirmBlanks
                  ? h(
                      DangerConfirm,
                      { label: 'Подтверждение удаления пустых сессий', onCancel: () => setConfirmBlanks(false) },
                      h('span', { style: S.error }, `Удалить ${blankCount} пустых сессий навсегда? Восстановить их будет нельзя.`),
                      h(
                        'div',
                        { style: S.buttons },
                        h(
                          'button',
                          { type: 'button', style: S.danger, disabled: busy || blankCount === 0, 'data-action': 'blank-quarantine-confirm', onClick: () => void removeBlanks() },
                          state.busy === 'blank-quarantine' ? 'Удаляю…' : `Да, удалить навсегда (${blankCount})`,
                        ),
                        h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => setConfirmBlanks(false) }, 'Отмена'),
                      ),
                    )
                  : h(
                      'div',
                      { style: S.buttons },
                      h(
                        'button',
                        {
                          type: 'button',
                          style: S.danger,
                          className: 'dshs-btn-small',
                          disabled: busy || blankCount === 0,
                          title: 'Удалить пустые сессии безвозвратно. Потребует подтверждения; непустые, активные и явно защищённые не трогаются. Запись убирается и из workspace.',
                          'data-action': 'blank-quarantine',
                          onClick: () => setConfirmBlanks(true),
                        },
                        `Убрать пустые сейчас`,
                      ),
                    ),
              ),
            ),
            h(
              Card,
              {
                title: 'Убрать старые бэкапы и кэши',
                hint: 'Удаляет только безопасные старые бэкапы и кэши старше срока. Сессии, зеркало, настройки и вложения не трогаются.',
                meta: gcCount > 0
                  ? h('span', { style: { ...S.badge, background: 'rgba(209,36,47,0.16)' } }, String(gcCount))
                  : null,
              },
              h(
                'div',
                { style: { ...S.field, gap: 6 } },
                h(
                  'span',
                  { style: S.hint, className: 'dshs-gc-line', 'data-gc-count': String(gcCount), 'data-gc-bytes': String(gcBytes) },
                  gcText,
                ),
                confirmGc
                  ? h(
                      DangerConfirm,
                      { label: 'Подтверждение уборки старых бэкапов', onCancel: () => setConfirmGc(false) },
                      h('span', { style: S.note }, `Убрать ${gcCount} каталог(ов) старых бэкапов и кэшей? Сессии и зеркало не пострадают.`),
                      h(
                        'div',
                        { style: S.buttons },
                        h(
                          'button',
                          { type: 'button', style: S.danger, disabled: busy || gcCount === 0, 'data-action': 'gc-confirm', onClick: () => void cleanupBackups() },
                          state.busy === 'gc' ? 'Убираю…' : 'Да, убрать',
                        ),
                        h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => setConfirmGc(false) }, 'Отмена'),
                      ),
                    )
                  : h(
                      'div',
                      { style: S.buttons },
                      h(
                        'button',
                        {
                          type: 'button',
                          style: S.button,
                          disabled: busy || !gcEnabled || gcCount === 0,
                          title: 'Убрать безопасные старые бэкапы и кэши старше срока. Потребует подтверждения; сессии, зеркало и важные json не трогаются.',
                          'aria-label': 'Убрать старые бэкапы',
                          'data-action': 'gc',
                          onClick: () => void cleanupBackups(),
                        },
                        state.busy === 'gc' ? 'Убираю…' : 'Убрать старые бэкапы',
                      ),
                    ),
              ),
            ),
          ),
        );

      }

    // --- строка состояния в подвале боковой панели ------------------------
    /**
     * Компактная строка над «Pending changes»: состояние сессий и готовность
     * резервной копии. Читает тот же снимок, что и карточка плагина.
     */
    function SyncFooterRow() {
      const state = useSnapshot();
      const data = state.data;
      // Строка рисуется даже до загрузки состояния: так сразу видно, что место
      // в подвале панели действительно отдано, а не проигнорировано.
      const ready = data !== null && data !== undefined;

      const pending = ready && data.pending === true;
      const backup = ready ? data.backup : undefined;
      const percent = backup?.percent;
      const done = typeof percent === 'number' && percent >= 100;

      const dot = !ready ? 'rgba(128,128,128,0.6)' : pending ? '#e8590c' : '#2f9e44';
      const label = !ready ? 'Синхронизация…' : pending ? 'Есть изменения' : 'Синхронизировано';
      const text = typeof percent === 'number' && !done ? `Резерв ${percent}%` : label;

      return h(
        'div',
        {
          id: 'dsh-sync-footer-row',
          title: backup
            ? `Резервная копия: ${percent}% (${backup.doneFiles} из ${backup.totalFiles} файлов)`
            : 'Синхронизация сессий',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            height: 32,
            width: 136,
            minWidth: 136,
            maxWidth: 136,
            flex: '0 1 136px',
            padding: '0 10px',
            margin: '0 2px',
            border: '1px solid var(--dsw-alias-border-l2)',
            borderRadius: 8,
            background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)',
            boxSizing: 'border-box',
            fontSize: 12.5,
            fontWeight: 700,
            lineHeight: 1,
            color: 'inherit',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          },
        },
        h('span', {
          style: {
            width: 7,
            height: 7,
            borderRadius: 4,
            background: dot,
            flex: '0 0 auto',
          },
        }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, text),
      );
    }

  return {
    SyncCard,
    SyncFooterRow,
    ReserveProgress,
    megabytesText,
    shortReserveFile,
  };
}
