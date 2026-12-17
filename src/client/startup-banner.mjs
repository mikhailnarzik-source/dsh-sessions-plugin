/**
 * Полноэкранная плашка стартовой сверки.
 *
 * Она занимает весь `shell.overlay` и перехватывает клики, пока DSH
 * синхронизируется. Если host сообщил `restartRequired`, плашка остаётся до
 * полного перезапуска DSH — так DSH перечитает логи сессий с диска, а не
 * использует старое состояние из памяти. Это важнее косметики: без этого
 * открытие обновлённой сессии приводило к записи событий со старым seq.
 */
export function makeStartupBanner({ h, React, createPortal }) {
  const { useEffect, useState } = React;
  const NS = 'dsh-sync:startup';

  function StartupBanner() {
    const [state, setState] = useState({
      enabled: true,
      active: true,
      phase: 'queued',
      percent: 1,
      message: 'Проверяем состояние синхронизации…',
      startedAt: new Date().toISOString(),
      restartRequired: false,
      summary: null,
      error: '',
    });
    const [hidden, setHidden] = useState(false);
    const [now, setNow] = useState(Date.now());

    useEffect(() => {
      let stopped = false;
      let hideTimer;
      let pollTimer;
      let tickTimer;
      let failures = 0;
      let hideScheduled = false;
      const skipKey = 'dsh-sync:startup-skip';

      const poll = async () => {
        if (stopped) return;
        try {
          const response = await fetch('/api/dsh-sync/startup', { cache: 'no-store' });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const next = await response.json();
          if (stopped) return;
          failures = 0;
          if (next.phase === 'active' || next.active === true || next.restartRequired === true) {
            try { sessionStorage.removeItem(skipKey); } catch {}
          }
          setState(next);
          if (next.enabled === false || next.phase === 'disabled' || next.phase === 'idle') {
            setHidden(true);
            return;
          }
          if (next.phase === 'error') {
            let skipped = false;
            try { skipped = sessionStorage.getItem(skipKey) === '1'; } catch {}
            if (skipped) setHidden(true);
            return;
          }
          if (next.phase === 'done' && next.restartRequired !== true && !hideScheduled) {
            hideScheduled = true;
            hideTimer = setTimeout(() => { if (!stopped) setHidden(true); }, 1600);
          }
        } catch {
          failures += 1;
          // Host мог не успеть подняться: не держим интерфейс вечно.
          if (failures >= 10) setHidden(true);
        }
      };

      void poll();
      pollTimer = setInterval(() => { void poll(); }, 700);
      tickTimer = setInterval(() => setNow(Date.now()), 1000);
      return () => {
        stopped = true;
        clearInterval(pollTimer);
        clearInterval(tickTimer);
        clearTimeout(hideTimer);
      };
    }, []);

    if (hidden || !state || state.enabled === false || state.phase === 'idle' || state.phase === 'disabled') {
      return null;
    }

    const percent = Math.max(0, Math.min(100, Number(state.percent) || 0));
    const failed = state.phase === 'error';
    const done = state.phase === 'done';
    const restart = state.restartRequired === true;
    const active = state.active === true && !done && !failed;
    const started = Date.parse(state.startedAt || '');
    let eta = '';
    if (active && Number.isFinite(started) && percent >= 5) {
      const elapsed = Math.max(0, now - started);
      const remainingMs = elapsed * (100 - percent) / percent;
      const seconds = Math.max(1, Math.ceil(remainingMs / 1000 / 5) * 5);
      eta = `Осталось примерно ${seconds} с`;
    } else if (active) {
      eta = 'Оценка времени…';
    }

    const summary = state.summary && typeof state.summary === 'object' ? state.summary : null;
    const summaryText = summary
      ? [
          summary.imported > 0 ? `принято новых: ${summary.imported}` : '',
          summary.updated > 0 ? `обновлено: ${summary.updated}` : '',
          summary.deleted > 0 ? `удалено: ${summary.deleted}` : '',
          summary.conflicts > 0 ? `конфликтов: ${summary.conflicts}` : '',
        ].filter(Boolean).join(' · ')
      : '';

    const card = h('div', {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Синхронизация сессий DSH',
      style: {
        width: 'min(560px, calc(100vw - 32px))',
        boxSizing: 'border-box',
        padding: '28px 28px 24px',
        borderRadius: '16px',
        border: '1px solid #343c4c',
        background: '#1b202b',
        color: '#f4f6fb',
        boxShadow: '0 24px 90px rgba(0,0,0,.55)',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
      },
    }, [
      h('div', { key: 'eyebrow', style: { fontSize: '11px', letterSpacing: '.09em', textTransform: 'uppercase', color: '#8da2c4', fontWeight: 700 } },
        'DeepSeek Harness · синхронизация сессий'),
      h('div', { key: 'title', style: { marginTop: '10px', fontSize: '22px', lineHeight: 1.25, fontWeight: 700 } },
        failed ? 'Синхронизация не завершилась' : done ? (restart ? 'Синхронизация готова' : 'Всё готово') : 'Синхронизируем сессии с облаком'),
      h('div', { key: 'message', style: { marginTop: '10px', fontSize: '14px', lineHeight: 1.55, color: '#c8d2e2' } },
        failed ? (state.error || state.message || 'Проверьте подключение и повторите.') : state.message || 'Проверяем облако и локальные сессии…'),
      h('div', { key: 'bar', style: { marginTop: '20px', height: '8px', borderRadius: '999px', background: '#2b3240', overflow: 'hidden' } },
        h('div', { style: { width: `${done ? 100 : percent}%`, height: '100%', borderRadius: '999px', background: failed ? '#c25b5b' : '#63b3ed', transition: 'width .35s ease' } })),
      h('div', { key: 'meta', style: { display: 'flex', justifyContent: 'space-between', gap: '12px', marginTop: '9px', fontSize: '12px', color: '#9aa8bd' } }, [
        h('span', { key: 'phase' }, failed ? 'Ошибка' : done ? (restart ? 'Требуется перезапуск DSH' : 'Готово') : `${Math.round(percent)}%`),
        h('span', { key: 'eta' }, eta),
      ]),
      summaryText !== ''
        ? h('div', { key: 'summary', style: { marginTop: '14px', fontSize: '12px', color: '#a9b8cf' } }, summaryText)
        : null,
      restart && done
        ? h('div', { key: 'restart-hint', style: { marginTop: '16px', padding: '12px 14px', borderRadius: '10px', background: '#27354a', color: '#d9e8ff', fontSize: '13px', lineHeight: 1.5 } },
            'Закройте окно DSH полностью и откройте его снова. Это нужно, чтобы приложение перечитало обновлённые логи сессий и не использовало старое состояние из памяти.')
        : null,
      done && !restart
        ? h('div', { key: 'done-note', style: { marginTop: '16px', fontSize: '15px', color: '#b9e2c1' } }, 'Синхронизация завершена. Приятного пользования!')
        : null,
      failed
        ? h('div', { key: 'actions', style: { display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '20px' } }, [
            h('button', {
              key: 'retry', type: 'button',
              onClick: () => { window.location.reload(); },
              style: { height: '36px', padding: '0 16px', borderRadius: '10px', border: '1px solid #4d668b', background: '#2c415e', color: '#eaf2ff', fontSize: '12.5px', fontWeight: 600, cursor: 'pointer' },
            }, 'Повторить'),
            h('button', {
              key: 'skip', type: 'button',
              onClick: () => {
                try { sessionStorage.setItem(skipKey, '1'); } catch {}
                setHidden(true);
              },
              style: { height: '36px', padding: '0 16px', borderRadius: '10px', border: '1px solid #414b5d', background: 'transparent', color: '#b9c5d8', fontSize: '12.5px', fontWeight: 600, cursor: 'pointer' },
            }, 'Продолжить без синхронизации'),
          ])
        : null,
    ]);

    return createPortal(h('div', {
      style: {
        position: 'fixed', inset: 0, zIndex: 2147483000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '16px', boxSizing: 'border-box',
        background: 'rgba(8, 11, 17, .72)', backdropFilter: 'blur(4px)',
        pointerEvents: 'all',
      },
    }, card), document.body);
  }

  StartupBanner.displayName = 'DshSyncStartupBanner';
  return StartupBanner;
}
