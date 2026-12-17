/**
 * Компактный индикатор в доке композера: контекст активной сессии и примерная
 * цена следующего шага. Не перекрывает интерфейс: это такая же маленькая
 * пилюля, как индикатор синхронизации. Подробности — в title при наведении.
 */
import { post } from './api.mjs';

export function makeContextMeter({ h, React }) {
  const { useEffect, useState } = React;
  const CONTEXT_PATH = '/api/dsh-sync/context';

  return function ContextMeter(props) {
    const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : '';
    const [info, setInfo] = useState(null);

    useEffect(() => {
      if (sessionId === '') { setInfo(null); return undefined; }
      let stopped = false;
      const tick = async () => {
        try {
          const next = await post(CONTEXT_PATH, { sessionId });
          if (stopped) return;
          if (next?.ok === true) setInfo(next);
          else setInfo(null);
        } catch {
          // Индикатор вспомогательный: при сбое просто не показываем его.
        }
      };
      void tick();
      const timer = setInterval(() => { void tick(); }, 10_000);
      return () => { stopped = true; clearInterval(timer); };
    }, [sessionId]);

    if (!info || !(Number(info.contextTokens) > 0)) return null;
    const tokens = Number(info.contextTokens) || 0;
    const thousands = tokens >= 1_000_000
      ? `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`
      : `${Math.round(tokens / 1000)}k`;
    const cost = Number(info.stepCostUsd);
    const costText = Number.isFinite(cost) && cost > 0
      ? `~$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}/шаг`
      : '';
    const hot = tokens >= 250_000 || (Number.isFinite(cost) && cost >= 0.01);
    const title = [
      `Контекст активной сессии: ${tokens.toLocaleString('ru-RU')} токенов`,
      Number.isFinite(cost) && cost > 0 ? `Оценка следующего шага: $${cost.toFixed(5)} (тариф ${info.peak ? 'пик' : 'вне пика'})` : '',
      info.model ? `Модель: ${info.model}${info.reasoningEffort ? ` · усилия ${info.reasoningEffort}` : ''}` : '',
      'Это оценка по тарифам dsh-expenses; обновляется после нового шага.',
    ].filter(Boolean).join('\n');

    return h('span', {
      className: 'dshs-context-meter',
      title,
      role: 'status',
      'aria-label': title,
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        height: 24,
        padding: '0 9px',
        borderRadius: 8,
        border: `1px solid ${hot ? 'rgba(232,89,12,.35)' : 'rgba(128,128,128,.22)'}`,
        background: hot ? 'rgba(232,89,12,.08)' : 'rgba(128,128,128,.06)',
        color: hot ? 'var(--dsw-alias-state-warn-primary, #e8590c)' : 'inherit',
        font: 'inherit',
        fontSize: 11,
        lineHeight: 1,
        whiteSpace: 'nowrap',
        opacity: 0.82,
        userSelect: 'none',
        minWidth: 0,
      },
    }, [
      h('span', { key: 'dot', 'aria-hidden': 'true', style: { width: 6, height: 6, borderRadius: 3, background: 'currentColor', opacity: 0.7, flex: '0 0 auto' } }),
      h('span', { key: 'text' }, [`контекст ${thousands}`, costText].filter(Boolean).join(' · ')),
    ]);
  };
}
