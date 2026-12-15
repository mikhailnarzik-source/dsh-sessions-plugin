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
    };
