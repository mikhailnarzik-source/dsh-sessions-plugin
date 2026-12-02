/**
 * Словарь пространства имён dshSync (только тексты, без логики).
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 1).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
    // Подписи страницы «Синхронизация сессий». Только тексты интерфейса:
    // логика, поля и маршруты от языка не зависят.
export const en = {
      title: 'Session sync',
      subtitle: 'Sessions, settings and attachments across devices',
      statusReady: 'configured',
      statusOff: 'not configured',
      statusChecking: 'checking…',
      statusLast: 'Last sync',
      statusNever: 'never synced',
      // P2: предупреждение об алерте метрик (подробности приходят с host-части).
      metricsAlert: 'sync errors',
      statusIdle: 'Ready to sync',
      actionRefresh: 'Refresh',
      actionSyncing: 'Syncing…',
      actionSyncAgain: 'Sync again',
      sectionSync: 'Synchronization',
      sectionPlan: 'Check',
      sectionConnection: 'Connection',
      sectionExtra: 'Advanced',
      sectionChecks: 'Environment check',
      sectionMaintenance: 'Maintenance',
      sectionExternal: 'External sync plugin',
      sectionDeleted: 'Deleted',
      deletedHint: 'Deleted sessions stay in quarantine for 30 days: they can be returned to the mirror and to this computer.',
      deletedEmpty: 'No deleted sessions.',
      deletedLoading: 'Loading the list…',
      deletedRestore: 'Restore',
      deletedRestoreAll: 'Restore all',
      deletedRefresh: 'Refresh list',
      deletedRestored: 'Restored sessions:',
    };
export const ru = {
      title: 'Синхронизация сессий',
      subtitle: 'Сессии, настройки и вложения между устройствами',
      statusReady: 'настроено',
      statusOff: 'не настроено',
      statusChecking: 'проверка…',
      statusLast: 'Последняя синхронизация',
      statusNever: 'ещё не синхронизировалась',
      // P2: предупреждение об алерте метрик (подробности приходят с host-части).
      metricsAlert: 'ошибки синхронизации',
      statusIdle: 'Готово к синхронизации',
      actionRefresh: 'Обновить',
      actionSyncing: 'Синхронизация…',
      actionSyncAgain: 'Синхронизировать снова',
      sectionSync: 'Синхронизация',
      sectionPlan: 'Проверка',
      sectionConnection: 'Подключение',
      sectionExtra: 'Дополнительно',
      sectionChecks: 'Проверка окружения',
      sectionMaintenance: 'Обслуживание',
      sectionExternal: 'Внешний плагин синхронизации',
      sectionDeleted: 'Удалённые',
      deletedHint: 'Удалённые сессии лежат в карантине 30 дней: их можно вернуть в зеркало и на этот компьютер.',
      deletedEmpty: 'Удалённых сессий нет.',
      deletedLoading: 'Загрузка списка…',
      deletedRestore: 'Восстановить',
      deletedRestoreAll: 'Восстановить всё',
      deletedRefresh: 'Обновить список',
      deletedRestored: 'Восстановлено сессий:',
    };
