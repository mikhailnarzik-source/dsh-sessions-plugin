/**
 * Секция «Удалённые»: надгробия зеркала, карантин и восстановление.
 * Часть браузерной половины dsh-sessions (Task 6, фаза 4).
 *
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
import { RESTORE_PATH } from './constants.mjs';
import { post, explain } from './api.mjs';

/**
 * React/h/стили, состояние сессий и словарь подписей передаются фабрикой:
 * статический import react запрещён — loader-require доступен только внутри
 * factory. Причины/авторы удаления — из host-словаря (labels.*), не из клиента.
 */
export function makeDeleted({ h, React, S, useTombstones, refreshTombstones, refreshSessionStates, labels, quarantineLabel, sessionLabel }) {
    /**
     * Секция «Удалённые»: список надгробий зеркала с причиной, автором и сроком
     * карантина, кнопки «Восстановить» и «Восстановить всё».
     */
    function DeletedSection(props) {
      const t = typeof props?.t === 'function' ? props.t : (key) => key;
      const data = useTombstones();
      const [busy, setBusy] = React.useState('');
      const [note, setNote] = React.useState('');
      const sessions = Array.isArray(data?.sessions) ? data.sessions : [];

      const restore = async (ids, all) => {
        if (!all && (ids === undefined || ids.length === 0)) return;
        setBusy(all === true ? 'all' : String(ids[0] ?? ''));
        setNote('');
        try {
          const result = await post(RESTORE_PATH, all === true ? { all: true } : { ids });
          if (result?.ok === true) {
            const restored = Array.isArray(result.restoredIds) ? result.restoredIds.length : 0;
            const failed = Array.isArray(result.failed) ? result.failed.length : 0;
            // Восстановление группы: host вернул всю семью вместе с детьми.
            const groupChildren = Number(result.restoredGroup?.children ?? 0) || 0;
            const groupNote = groupChildren > 0 ? ` Вся группа: вместе с субагентами (${groupChildren}).` : '';
            setNote(`${t('deletedRestored')} ${restored}${failed > 0 ? `, не удалось: ${failed}` : ''}.${groupNote} ${result.warning ?? ''}`.trim());
          } else {
            setNote(result?.message ?? 'Не удалось восстановить сессии');
          }
          await refreshTombstones(true);
          await refreshSessionStates(true);
        } catch (error) {
          setNote(`Не удалось восстановить: ${explain(error)}`);
        } finally {
          setBusy('');
        }
      };

      const restoreOne = (entry) => {
        if (entry?.canRestore === false) {
          setNote(entry.expired === true
            ? 'Срок карантина истёк — сессию восстановить нельзя.'
            : 'Карантинная копия не найдена — восстанавливать нечего.');
          return;
        }
        void restore([entry.id], false);
      };

      // Коды причин/авторов приходят от host-части, подписи — из словаря /state.
      // Неизвестный код показывается сам, а не пустой строкой.
      const reasonLabel = (reason) => labels.labelOf('deletionReasons', reason);
      const byLabel = (by) => labels.labelOf('deletionAuthors', by);
      const canRestoreAny = sessions.some((entry) => entry.canRestore !== false);

      if (data === null) {
        return h('span', { style: S.hint }, t('deletedLoading'));
      }
      if (sessions.length === 0) {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
          h('span', { style: S.hint }, t('deletedEmpty')),
          h(
            'div',
            { style: S.cardActions },
            h('button', { type: 'button', style: S.buttonSmall, disabled: busy !== '', onClick: () => void refreshTombstones(true) }, t('deletedRefresh')),
          ),
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        h(
          'div',
          { className: 'dshs-deleted-list' },
          sessions.map((entry) => {
            const label = sessionLabel({ id: entry.id, title: entry.title, shortId: entry.shortId });
            const at = entry.at ? new Date(entry.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'дата неизвестна';
            // Группа удалённых: у родителя — сколько субагентов ушло с ним, у
            // ребёнка — к какому родителю он относится. Восстановление группы
            // одной кнопкой возвращает всю семью (host расширяет id до группы).
            const childrenCount = Number(entry.childrenCount ?? 0) || 0;
            const groupSize = Number(entry.groupSize ?? 1) || 1;
            const isGroupMember = childrenCount > 0 || String(entry.parentSession ?? '') !== '' || groupSize > 1;
            const meta = [
              `удалено ${at}`,
              byLabel(entry.by),
              reasonLabel(entry.reason),
              entry.expired === true
                ? quarantineLabel(entry)
                : entry.quarantined === false
                  ? 'копии в карантине нет'
                  : quarantineLabel(entry),
              childrenCount > 0
                ? `вместе с ${childrenCount} ${childrenCount === 1 ? 'субагентом' : 'субагентами'}`
                : '',
            ].filter(Boolean).join(' · ');
            return h(
              'div',
              {
                key: entry.id,
                className: 'dshs-deleted-row',
                title: `${label.shortId}${groupSize > 1 ? ` · группа: ${groupSize}` : ''}`,
                'data-group': isGroupMember ? 'true' : undefined,
              },
              h('span', {
                style: {
                  ...S.dot,
                  background: entry.expired === true
                    ? 'rgba(128,128,128,0.7)'
                    : 'var(--dsw-alias-state-warn-primary, #e8590c)',
                },
              }),
              h(
                'span',
                { className: 'dshs-deleted-text' },
                h('span', { style: { fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label.id),
                h('span', { style: { ...S.meta, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, meta),
              ),
              h(
                'span',
                { style: { ...S.badge, flex: '0 0 auto', background: 'rgba(128,128,128,0.14)' } },
                reasonLabel(entry.reason),
              ),
              entry.orphan === true
                ? h('span', { key: 'orphan', className: 'dshs-orphan-badge', title: 'Родитель этой удалённой сессии не найден в карантине' }, 'сирота')
                : childrenCount > 0
                  ? h('span', { key: 'group', className: 'dshs-group-badge', title: 'Вместе с родителем удалены субагенты' }, `+${childrenCount}`)
                  : null,
              h(
                'button',
                {
                  type: 'button',
                  style: S.buttonSmall,
                  disabled: busy !== '' || entry.canRestore === false,
                  title: entry.expired === true
                    ? 'Срок карантина истёк'
                    : isGroupMember
                      ? 'Вернуть в зеркало всю группу: родителя и субагентов'
                      : 'Вернуть сессию в зеркало',
                  onClick: () => restoreOne(entry),
                },
                isGroupMember ? `Восстановить группу${groupSize > 1 ? ` (${groupSize})` : ''}` : t('deletedRestore'),
              ),
            );
          }),
        ),
        h(
          'div',
          { style: S.cardActions },
          h(
            'button',
            {
              type: 'button',
              className: 'dshs-btn-primary',
              style: S.primary,
              disabled: busy !== '' || !canRestoreAny,
              onClick: () => void restore(undefined, true),
            },
            busy === 'all' ? 'Восстанавливаем…' : `${t('deletedRestoreAll')} (${sessions.filter((entry) => entry.canRestore !== false).length})`,
          ),
          h('button', { type: 'button', style: S.buttonSmall, disabled: busy !== '', onClick: () => void refreshTombstones(true) }, t('deletedRefresh')),
        ),
        note !== '' ? h('span', { style: S.note }, note) : null,
        h('span', { style: S.hint }, 'Если сессия вернулась в зеркало, другие устройства получат её при следующем приёме. После восстановления перезапустите DSH, чтобы сессия появилась в списке.'),
      );
    }

    return { DeletedSection };
}