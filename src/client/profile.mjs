/**
 * Профильный слой: статус профиля, план приёма/применения, журнал, рабочие
 * пространства и мост браузерных настроек (localStorage не виден host-части).
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 2).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 *
 * React, h, стили S и refreshSessionStates передаются фабрикой:
 * статический import 'react' сломал бы loader-контракт.
 */
import { post, explain } from './api.mjs';
import { PROFILE_PATH, PROFILE_APPLY_PATH, BROWSER_SETTINGS_PATH } from './constants.mjs';
import { formatMoment } from './format.mjs';

/**
 * Ключ browser-настроек, который принадлежит устройству: состав и закрепление
 * панелей левого меню. Профиль его не возит (задача 50): чужой pending раньше
 * затирал локально снятые/закреплённые плагины. Здесь ключ явно отбрасывается,
 * даже если старая host-часть пришлёт его в очереди.
 */
export const LOCAL_ONLY_BROWSER_KEYS = Object.freeze(['panelVisibility']);

/** Пояснение для консоли/статуса: панель живёт на устройстве. */
export const PANEL_LOCAL_ONLY_NOTICE = 'состав панели не синхронизируется (свойство устройства)';

/**
 * Строка защиты задач планировщика для карточки профиля:
 * «задачи: до N (активных A) → после M (активных B)». Пустая строка — защиты
 * в итоге применения не было.
 */
export function formatScheduleProtectionLine(protection) {
  if (protection === null || typeof protection !== 'object' || protection.unknown === true) return '';
  const before = protection.before ?? {};
  const after = protection.after ?? {};
  const lost = Number(protection.lostActive ?? 0) || 0;
  const restored = Number(protection.restored ?? 0) || 0;
  const suffix = lost > 0 ? `; потеряно активных ${lost}, восстановлено ${restored}` : '';
  return `задачи: до ${before.total ?? 0} (активных ${before.active ?? 0}) → после ${after.total ?? 0} (активных ${after.active ?? 0})${suffix}`;
}

/** Предупреждение о потерянных задачах; пустая строка — потерь не было. */
export function scheduleProtectionWarning(protection) {
  if (protection === null || typeof protection !== 'object') return '';
  const lost = Number(protection.lostActive ?? 0) || 0;
  if (lost === 0) {
    // Снимок не прочитан — строку «до/после» не показываем, но причину сообщаем.
    const problems = Array.isArray(protection.warnings) ? protection.warnings.filter(text => typeof text === 'string' && text !== '') : [];
    return protection.unknown === true && problems.length > 0 ? problems.join(' ') : '';
  }
  const restored = Number(protection.restored ?? 0) || 0;
  const backup = typeof protection.backup === 'string' && protection.backup !== ''
    ? ` Бэкап: ${protection.backup.split(/[\\/]/).pop()}.`
    : '';
  return `Задачи планировщика: потеряно активных ${lost}, восстановлено ${restored}${restored < lost ? ' — проверьте задачи вручную' : ''}.${backup}`;
}

export function makeProfile({ h, React, S, refreshSessionStates }) {
    /** Секция панели: план приёма, применение, журнал и рабочие пространства. */
    function ProfileLayerSection() {
      const [state, setState] = React.useState(null);
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState('');

      const load = async () => {
        try {
          const result = await post(PROFILE_PATH, { action: 'status' });
          setState(result);
        } catch (error) {
          setNote(`Статус профиля не получен: ${explain(error)}`);
        }
      };

      React.useEffect(() => {
        void load();
      }, []);

      const attachWorkspace = async (hint) => {
        setBusy('attach');
        setNote('');
        try {
          const result = await post(PROFILE_PATH, {
            action: 'attach-workspace',
            projectId: hint.projectId ?? '',
            path: hint.path,
            sessionIds: hint.sessionIds ?? [],
          });
          await load();
          await refreshSessionStates(true);
          setNote(`Привязано сессий: ${result?.attached ?? 0}.`);
        } catch (error) {
          setNote(`Не удалось привязать: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const applyPlan = async () => {
        setBusy('apply');
        setNote('');
        try {
          const result = await post(PROFILE_APPLY_PATH, { action: 'apply' });
          await load();
          if (result?.ok === true) {
            const skipped = (result.skipped ?? []).length;
            const protection = result?.scheduleProtection ?? null;
            const protectionLine = protection === null ? '' : ` ${formatScheduleProtectionLine(protection)}.`;
            const lostLine = protection !== null && (Number(protection.lostActive ?? 0) || 0) > 0
              ? ` ${scheduleProtectionWarning(protection)}`
              : '';
            setNote(`Применено файлов: ${result.applied ?? 0}${(result.conflicts ?? 0) > 0 ? `, конфликтов: ${result.conflicts}` : ''}${skipped > 0 ? `; пропущено: ${skipped}` : ''}.${protectionLine}${lostLine} Резервная копия каждого файла лежит рядом с ним (суффикс .before-sync-).`);
          } else {
            setNote(result?.message || 'Применение не удалось.');
          }
        } catch (error) {
          setNote(`Не удалось применить план: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const refreshPlan = async () => {
        setBusy('plan');
        setNote('');
        try {
          const result = await post(PROFILE_APPLY_PATH, { action: 'plan' });
          await load();
          setNote(result?.pending === true
            ? `План обновлён: файлов к применению ${result.plan?.files ?? 0}.`
            : 'Применять нечего: профиль совпадает с зеркалом.');
        } catch (error) {
          setNote(`Не удалось обновить план: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const discardPlan = async () => {
        setBusy('discard');
        setNote('');
        try {
          await post(PROFILE_APPLY_PATH, { action: 'discard' });
          await load();
          setNote('План отменён: локальные файлы не менялись.');
        } catch (error) {
          setNote(`Не удалось отменить план: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const toggleAutoApply = async (enabled) => {
        setBusy('auto');
        setNote('');
        try {
          const result = await post(PROFILE_PATH, { action: 'auto-apply', enabled });
          await load();
          setNote(result?.autoApply === true
            ? 'Авто-применение включено: план применится сам, только если конфликтов нет.'
            : 'Авто-применение выключено: план применяется кнопкой «Применить».');
        } catch (error) {
          setNote(`Не удалось изменить режим: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const profile = state?.profile ?? null;
      const workspace = state?.workspace ?? null;
      const journal = state?.journal ?? [];
      const plan = profile?.plan ?? null;
      const lastApply = profile?.lastApply ?? null;
      const scheduleProtection = lastApply?.scheduleProtection ?? null;
      const scheduleLine = scheduleProtection === null ? '' : formatScheduleProtectionLine(scheduleProtection);
      const scheduleWarning = scheduleProtection === null ? '' : scheduleProtectionWarning(scheduleProtection);
      const canApply = busy === '' && plan?.present === true && (plan.files ?? 0) > 0;

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        profile === null
          ? h('span', { style: S.hint }, 'Загрузка состояния профиля…')
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
              h(
                'div',
                { style: S.row },
                h('span', {
                  style: { ...S.dot, background: profile.available ? 'var(--dsw-alias-state-success-primary, #2f9e44)' : 'rgba(128,128,128,0.6)' },
                }),
                h('span', { style: { fontWeight: 600 } }, profile.available ? 'Профиль найден' : 'Профиль не найден'),
                h('span', { style: S.meta }, profile.profileDir || 'каталог профиля не определён'),
              ),
              profile.available
                ? h(
                    'span',
                    { style: S.meta },
                    `Патч: ${(profile.patch?.entries ?? []).join(', ') || 'без безопасных записей'} · включено плагинов: ${profile.bundles?.count ?? 0} · настроек плагинов: ${(profile.settings ?? []).length}`,
                  )
                : null,
              profile.available
                ? h(
                    'span',
                    { style: S.meta, 'data-dsh-panel-visibility-note': 'device-local' },
                    `Состав панели: ${profile.panelVisibility?.note || PANEL_LOCAL_ONLY_NOTICE} — у каждого устройства свой.`,
                  )
                : null,
              profile.available
                ? h(
                    'span',
                    { style: S.meta },
                    `История расходов: ${profile.extras?.expenses ?? 0} записей · задачи автоматизации: ${profile.extras?.schedule ?? 0} · «Входящие»: настроек ${profile.extras?.inbox ?? 0}`,
                  )
                : null,
              profile.mirror?.present
                ? h(
                    'span',
                    { style: S.meta },
                    `В зеркале: тема/язык/MCP — ${(profile.mirror.patchEntries ?? []).join(', ') || 'нет'} · плагинов ${profile.mirror.bundles ?? 0} · настроек ${(profile.mirror.settings ?? []).length} · расходов ${profile.mirror.expenses ?? 0} · задач ${profile.mirror.schedule ?? 0}`,
                  )
                : h('span', { style: S.hint }, 'В зеркале профильного слоя пока нет: он появится после первой отправки с этого устройства или другого.'),
              profile.mirror?.manifest?.present
                ? h(
                    'span',
                    { style: S.meta },
                    `Манифест зеркала: ${formatMoment(profile.mirror.manifest.updatedAt)} · устройство ${profile.mirror.manifest.device || '—'} · файлов ${profile.mirror.manifest.files ?? 0}`,
                  )
                : null,
              (profile.patch?.warnings ?? []).length > 0
                ? h('span', { style: S.note }, `Предупреждения: ${profile.patch.warnings.join('; ')}`)
                : null,
              (profile.conflictCount ?? 0) > 0
                ? h('span', { style: S.note }, `Конфликтов в журнале: ${profile.conflictCount}. Локальные настройки при конфликте не затираются.`)
                : null,
              h('span', { style: S.hint }, 'Переносятся только тема/язык/шрифт/MCP, настройки плагинов по белому списку, история расходов, задачи автоматизации и настройки «Входящих». Состав левой панели (скрытые и закреплённые плагины) остаётся на устройстве. Секреты, deviceId/offset/queue и машинные пути не уезжают.'),
              // --- план приёма: сначала показываем, потом применяем ------------
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, marginTop: 4 } },
                h('span', { style: { ...S.row, fontWeight: 600 } }, 'План применения'),
                plan?.present === true
                  ? h(
                      'span',
                      { style: S.meta },
                      `Источник: ${plan.source?.device || 'неизвестное устройство'} · зеркало обновлено ${formatMoment(plan.source?.updatedAt)} · к применению: ${plan.files ?? 0} файлов, конфликтов: ${plan.conflictCount ?? 0}`,
                    )
                  : h(
                      'span',
                      { style: S.hint },
                      profile.autoApply === true
                        ? 'Авто-применение включено: при приёме план применится сам, если конфликтов нет.'
                        : 'Плана нет. При приёме с другого устройства здесь появится список файлов: сначала показываем, потом применяем.',
                    ),
                plan?.present === true
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 } },
                      ...(plan.entries ?? []).slice(-8).map((entry, index) =>
                        h(
                          'span',
                          { key: index, style: S.meta },
                          `${entry.file} — ${entry.action === 'apply' ? 'применить' : entry.action === 'conflict' ? 'конфликт, локальная копия сохранена' : 'без изменений'}${entry.bytes !== undefined ? ` · ${entry.bytes} Б` : ''}`,
                        ),
                      ),
                    )
                  : null,
                (plan?.conflicts ?? []).length > 0
                  ? h(
                      'span',
                      { style: S.note },
                      `Конфликты: ${(plan.conflicts ?? []).map((item) => `${item.file} — ${item.reason}`).join('; ')}`,
                    )
                  : null,
                plan?.present === true
                  ? h(
                      'div',
                      { style: S.cardActions },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshs-btn-primary',
                          style: S.primary,
                          disabled: !canApply,
                          onClick: () => void applyPlan(),
                        },
                        busy === 'apply' ? 'Применяем…' : 'Применить',
                      ),
                      h('button', { type: 'button', style: S.buttonSmall, disabled: busy !== '', onClick: () => void refreshPlan() }, 'Обновить план'),
                      h('button', { type: 'button', style: S.buttonSmall, disabled: busy !== '', onClick: () => void discardPlan() }, 'Отменить план'),
                    )
                  : null,
                h(
                  'label',
                  { style: { ...S.row, cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: profile.autoApply === true,
                    disabled: busy !== '',
                    onChange: (event) => void toggleAutoApply(event.target.checked),
                  }),
                  h('span', { style: S.hint }, 'Применять автоматически, если конфликтов нет (по умолчанию — вручную)'),
                ),
                lastApply?.present
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 } },
                      h(
                        'span',
                        { style: S.meta },
                        `Последнее применение: ${formatMoment(lastApply.at)} (${lastApply.mode === 'auto' ? 'авто' : 'вручную'}) · файлов ${lastApply.applied ?? 0} · конфликтов ${lastApply.conflicts ?? 0}`,
                      ),
                      scheduleLine !== '' ? h('span', { style: S.meta }, scheduleLine) : null,
                      scheduleWarning !== '' ? h('span', { style: S.note }, scheduleWarning) : null,
                    )
                  : null,
              ),
            ),
        workspace !== null
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
              h('span', { style: { ...S.row, fontWeight: 600 } }, 'Рабочие пространства'),
              h(
                'span',
                { style: S.meta },
                `В зеркале: ${workspace.mirrorWorkspaces ?? 0} · здесь: ${workspace.localWorkspaces ?? 0} · совпало: ${workspace.matched ?? 0} · к привязке: ${workspace.toAttach ?? 0}`,
              ),
              (workspace.hints ?? []).map((hint, index) =>
                h(
                  'div',
                  { key: `${hint.title}-${index}`, className: 'dshs-ws-hint' },
                  h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, hint.title || 'Без названия'),
                  h('span', { style: S.meta }, `${hint.path} · сессий: ${(hint.sessionIds ?? []).length}`),
                  h(
                    'span',
                    { style: S.hint },
                    hint.projectId !== ''
                      ? `Рабочее пространство с другого устройства: сессии привяжутся к локальному пути проекта «${hint.projectId}».`
                      : 'Рабочее пространство с другого устройства, а проект не настроен в плагине: укажите путь в «Подключении» или откройте эту папку в DSH.',
                  ),
                  h(
                    'div',
                    { style: S.cardActions },
                    h(
                      'button',
                      {
                        type: 'button',
                        style: S.buttonSmall,
                        disabled: busy !== '' || (hint.sessionIds ?? []).length === 0,
                        onClick: () => void attachWorkspace(hint),
                      },
                      'Привязать',
                    ),
                  ),
                ),
              ),
              (workspace.hints ?? []).length === 0
                ? h('span', { style: S.hint }, 'Все рабочие пространства из зеркала нашлись на этом устройстве.')
                : null,
            )
          : null,
        journal.length > 0
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
              h('span', { style: { ...S.row, fontWeight: 600 } }, 'Журнал конфликтов'),
              journal.slice(-5).map((entry, index) =>
                h(
                  'span',
                  { key: index, style: S.meta },
                  `${entry.file}: ${entry.reason} — ${entry.resolution}`,
                ),
              ),
            )
          : null,
        h(
          'div',
          { style: S.cardActions },
          h('button', { type: 'button', style: S.buttonSmall, disabled: busy !== '', onClick: () => void load() }, 'Обновить состояние'),
        ),
        note !== '' ? h('span', { style: S.note }, note) : null,
      );
    }

    /**
     * Мост браузерных настроек: localStorage не виден host-части, поэтому
     * панель отдаёт значения dsh-polish наверх и забирает очередь после приёма
     * профильного слоя с другого устройства.
     *
     * `panelVisibility` сюда не входит: состав левой панели — свойство
     * устройства. Он не отправляется наверх, не приезжает из очереди и не
     * добавляет локально отсутствующие панели (задача 50).
     */
    const BROWSER_SETTING_KEYS = {
      'dsh-polish': {
        enabled: ['dsh-polish:enabled', (value) => (value === true ? '1' : '0')],
      },
    };

    function readBrowserSettingsSnapshot() {
      const result = {};
      for (const [plugin, keys] of Object.entries(BROWSER_SETTING_KEYS)) {
        const values = {};
        for (const [field, [storageKey, encode]] of Object.entries(keys)) {
          try {
            const raw = localStorage.getItem(storageKey);
            if (raw === null || raw === undefined) continue;
            values[field] = encode === undefined ? raw : raw === '1' || raw === 'true';
          } catch {
            // значение не читается — пропускаем
          }
        }
        if (Object.keys(values).length > 0) result[plugin] = values;
      }
      return result;
    }

    function applyBrowserSettings(settings) {
      let ignoredLocalOnly = false;
      for (const [plugin, fields] of Object.entries(settings ?? {})) {
        const keys = BROWSER_SETTING_KEYS[plugin];
        for (const [field, value] of Object.entries(fields ?? {})) {
          const entry = keys?.[field];
          if (entry === undefined) {
            if (LOCAL_ONLY_BROWSER_KEYS.includes(field)) ignoredLocalOnly = true;
            continue;
          }
          try {
            localStorage.setItem(entry[0], entry[1](value));
          } catch {
            // хранилище недоступно — настройка применится в следующий раз
          }
        }
      }
      if (ignoredLocalOnly) console.warn(`[dsh-sync] ${PANEL_LOCAL_ONLY_NOTICE}`);
      try {
        window.dispatchEvent(new CustomEvent('dsh-polish:panels-changed'));
      } catch {
        // событие — необязательное
      }
    }

    function BrowserSettingsBridge() {
      React.useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const current = readBrowserSettingsSnapshot();
            const result = await post(BROWSER_SETTINGS_PATH, { current });
            if (typeof result?.warning === 'string' && result.warning !== '') {
              console.warn(`[dsh-sync] ${result.warning}`);
            }
            const pending = result?.pending?.settings ?? {};
            if (alive && pending !== null && typeof pending === 'object' && Object.keys(pending).length > 0) {
              applyBrowserSettings(pending);
              // После применения отправляем актуальный снимок: host хранит его
              // в browser-settings.json и сверяет профиль. Иначе план профиля
              // бесконечно показывает «2 файла ждут применения», хотя панели
              // уже перестроены в localStorage.
              await post(BROWSER_SETTINGS_PATH, { current: readBrowserSettingsSnapshot() });
              await post(BROWSER_SETTINGS_PATH, { applied: true });
            }
          } catch {
            // браузерные настройки — вспомогательная часть профиля
          }
        })();
        return () => {
          alive = false;
        };
      }, []);
      return null;
    }
    return { ProfileLayerSection, BrowserSettingsBridge, readBrowserSettingsSnapshot, applyBrowserSettings, BROWSER_SETTING_KEYS };
}
