/**
 * Иконки клиента. React передаётся фабрикой: makeIcons(h).
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 1).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */

export function makeIcons(h) {
  function CloudModeIcon({ size = 14 }) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { flex: '0 0 auto' },
      },
      h('path', {
        d: 'M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.2 4.5 4.5 0 0 0 7 18Z',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
    );
  }

  function LocalModeIcon({ size = 14 }) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { flex: '0 0 auto' },
      },
      h('rect', {
        x: 4,
        y: 5,
        width: 16,
        height: 12,
        rx: 2,
        stroke: 'currentColor',
        strokeWidth: 1.6,
      }),
      h('path', { d: 'M9 20h6', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
    );
  }

  /** Щит: «защищена правилом». Рисуется currentColor, читается на 14–24 px. */
  function ShieldIcon({ size = 14, protectedByRule = true }) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { flex: '0 0 auto' },
      },
      h('path', {
        d: 'M12 3.2 5.5 5.9v5.2c0 3.9 2.7 6.9 6.5 8.7 3.8-1.8 6.5-4.8 6.5-8.7V5.9L12 3.2Z',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinejoin: 'round',
      }),
      protectedByRule === true
        ? h('path', {
            d: 'm9.2 11.6 2 2 3.7-4',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          })
        : null,
    );
  }

  function TrashIcon({ size = 14 }) {
    return h('svg', {
      viewBox: '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
      focusable: false,
      style: { display: 'block' },
    },
    h('path', { key: 'lid', d: 'M4 7h16' }),
    h('path', { key: 'handle', d: 'M9.5 4h5' }),
    h('path', { key: 'body', d: 'M6.5 7l.9 12.1a1 1 0 0 0 1 .9h7.2a1 1 0 0 0 1-.9L17.5 7' }),
    h('path', { key: 'ribs', d: 'M10 11v5.5M14 11v5.5' }))
  }

  function CloseIcon({ size = 14 }) {
    return h('svg', {
      viewBox: '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      'aria-hidden': true,
      focusable: false,
      style: { display: 'block' },
    }, h('path', { d: 'M6 6l12 12M18 6L6 18' }))
  }

  function WarningIcon({ size = 18 }) {
    return h('svg', {
      viewBox: '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
      focusable: false,
      style: { display: 'block', flex: 'none' },
    },
    h('path', { key: 'shape', d: 'M12 3.6l9 15.8H3z' }),
    h('path', { key: 'stem', d: 'M12 9.5v4.4' }),
    h('path', { key: 'dot', d: 'M12 16.8h.01' }))
  }

  return { CloudModeIcon, LocalModeIcon, ShieldIcon, TrashIcon, CloseIcon, WarningIcon }
}
