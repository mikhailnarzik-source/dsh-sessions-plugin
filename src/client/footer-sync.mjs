/**
 * Кнопки ручной синхронизации в подвале левой панели (слот
 * `sidebar.footer.action`, id `dsh-sessions-footer-sync`, order 85 — выше
 * «Обновить» у dsh-polish с order 90).
 *
 * Развёрнутая панель (props.wide === true): один ряд из трёх кнопок 36 px —
 * «Проверить», «Отправить» (primary), «Принять». Свёрнутая (wide === false):
 * три иконки 32×32 в колонку на рельсе 56 px. Состояния берутся из общего
 * store: busy — общий с панелью, syncResult — итог последнего действия
 * (в развёрнутом виде подпись под рядом, в свёрнутом — в title).
 *
 * После завершения шлём window-событие `dsh-sessions:sync-finished`, чтобы
 * другие части интерфейса могли обновиться, не зная про этот модуль.
 *
 * Часть браузерной половины dsh-sessions. Сборка: node tools/build-client.mjs.
 */
import { syncResultTone, syncResultShort, syncResultText, syncResultNext } from './sync-summary.mjs';

/** Общий рисунок иконок: тонкие линии, currentColor, без эмодзи. */
const svg = (h, size, path) => h(
  'svg',
  {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
  },
  ...path.map((d, index) => h('path', {
    key: `p${index}`,
    d,
    stroke: 'currentColor',
    strokeWidth: 1.3,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  })),
);

function PlanIcon({ h, size }) {
  return svg(h, size, ['M7 3.2a3.8 3.8 0 1 1 0 7.6 3.8 3.8 0 0 1 0-7.6Z', 'M9.8 9.8l3.1 3.1']);
}

function PushIcon({ h, size }) {
  return svg(h, size, [
    'M5.2 11.5h5.6a2.4 2.4 0 0 0 .2-4.8 3.4 3.4 0 0 0-6.5-.3 2.8 2.8 0 0 0 .7 5.1Z',
    'M8 10.1V7.3',
    'M6.9 8.4 8 7.3l1.1 1.1',
  ]);
}

function PullIcon({ h, size }) {
  return svg(h, size, [
    'M5.2 11.5h5.6a2.4 2.4 0 0 0 .2-4.8 3.4 3.4 0 0 0-6.5-.3 2.8 2.8 0 0 0 .7 5.1Z',
    'M8 7.3v2.8',
    'M6.9 9.1 8 10.2l1.1-1.1',
  ]);
}

/** Крестик «Отменить»: тот же рисунок линиями, что у остальных иконок. */
function CancelIcon({ h, size }) {
  return svg(h, size, ['M4.6 4.6l6.8 6.8', 'M11.4 4.6l-6.8 6.8']);
}

/** Пункты ряда: одно действие = один шаг ручного обмена. */
const ITEMS = [
  { action: 'plan', label: 'Проверить', hint: 'Только сравнить, ничего не менять', Icon: PlanIcon },
  { action: 'push', label: 'Отправить', hint: 'Отправить ваши изменения на сервер', Icon: PushIcon, primary: true },
  { action: 'pull', label: 'Принять', hint: 'Забрать изменения с сервера', Icon: PullIcon },
];

/**
 * Фабрика компонента для слота: h, снимок store и действия панели приходят
 * из index.mjs. Своих таймеров и сети компонент не заводит.
 */
export function makeFooterSync({ h, useSnapshot, run, runPlan, cancelRun }) {
  /**
   * Сообщить остальному интерфейсу, что ручной обмен завершён. Событие
   * необязательное: без window/CustomEvent (headless-тест) молча пропускаем.
   */
  const notifyFinished = (action, result) => {
    try {
      const target = globalThis.window;
      if (target === undefined || target === null || typeof target.dispatchEvent !== 'function') return;
      if (typeof globalThis.CustomEvent !== 'function') return;
      target.dispatchEvent(new globalThis.CustomEvent('dsh-sessions:sync-finished', {
        detail: {
          action,
          ok: result?.ok === true,
          message: typeof result?.message === 'string' ? result.message : '',
        },
      }));
    } catch {
      // событие — подсказка другим панелям, а не условие работы кнопки
    }
  };

  /** Кнопки ручного обмена: wide — ряд с подписями, иначе иконки 32×32. */
  function SyncFooterActions(props) {
    const wide = props?.wide !== false;
    const state = useSnapshot();
    const busy = typeof state?.busy === 'string' ? state.busy : '';
    const running = busy !== '';
    // Долгий ручной обмен можно перестать ждать: host-процесс продолжит работу,
    // но панель не висит в «Выполняется…» и сразу покажет это текстом.
    const canCancel = state?.runCanCancel === true && typeof cancelRun === 'function';
    const result = state?.syncResult ?? null;
    const tone = syncResultTone(result);
    const shortText = result === null || result === undefined ? '' : syncResultShort(result);
    const fullText = result === null || result === undefined
      ? ''
      : `${syncResultText(result)} ${syncResultNext(result)}`.trim();
    const trigger = (action) => {
      if (running) return;
      const promise = action === 'plan' ? runPlan() : run(action);
      void Promise.resolve(promise)
        .then((value) => notifyFinished(action, value))
        .catch(() => {});
    };
    return h(
      'div',
      {
        className: 'dshs-footer-sync',
        'data-wide': wide ? 'true' : 'false',
        'data-tone': tone,
        title: fullText !== '' ? fullText : 'Ручная синхронизация сессий: проверить, отправить, принять',
      },
      h(
        'div',
        { className: 'dshs-footer-sync-row' },
        ...ITEMS.map((item) => h(
          'button',
          {
            key: item.action,
            type: 'button',
            className: 'dshs-footer-sync-btn',
            'data-action': item.action,
            'data-primary': item.primary === true ? 'true' : undefined,
            'data-busy': busy === item.action ? 'true' : undefined,
            'aria-label': `${item.label}: ${item.hint}`,
            'aria-busy': busy === item.action ? 'true' : undefined,
            title: `${item.label} — ${item.hint}${fullText !== '' ? `. ${fullText}` : ''}`,
            disabled: running,
            onClick: () => trigger(item.action),
          },
          busy === item.action
            ? h('span', { className: 'dshs-footer-sync-spin', 'aria-hidden': 'true' })
            : h(item.Icon, { h, size: wide ? 12 : 16 }),
          wide ? h('span', { className: 'dshs-footer-sync-label' }, item.label) : null,
        )),
        canCancel
          ? h(
            'button',
            {
              key: 'cancel',
              type: 'button',
              className: 'dshs-footer-sync-btn',
              'data-cancel': 'true',
              'aria-label': 'Отменить: не ждать ответа сервера',
              title: 'Отменить — не ждать ответа сервера. Синхронизация продолжится, состояние обновится после её завершения.',
              onClick: () => {
                try {
                  cancelRun();
                } catch {
                  // отмена — подсказка, а не условие работы панели
                }
              },
            },
            wide
              ? h('span', { className: 'dshs-footer-sync-label' }, 'Отменить')
              : h(CancelIcon, { h, size: 16 }),
          )
          : null,
      ),
      wide && shortText !== ''
        ? h('span', { className: 'dshs-footer-sync-result', 'data-tone': tone }, shortText)
        : null,
    );
  }

  return { SyncFooterActions };
}
