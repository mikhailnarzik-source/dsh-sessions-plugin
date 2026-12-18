/**
 * Константы клиента: пространство имён и маршруты host-части.
 *
 * Часть браузерной половины dsh-sessions (Task 6, фаза 1).
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
export const NS = 'dshSync';
export const STATE_PATH = '/api/dsh-sync/state';
    // Центр конфликтов: GET — открытые конфликты и счётчики, POST — разрешение
    // { id, projectId, resolution: 'local'|'remote'|'fork' }.
export const CONFLICTS_PATH = '/api/dsh-sync/conflicts';
export const CONFLICTS_RESOLVE_PATH = '/api/dsh-sync/conflicts/resolve';
export const CONFIG_PATH = '/api/dsh-sync/config';
export const RUN_PATH = '/api/dsh-sync/run';
export const RUN_CANCEL_PATH = '/api/dsh-sync/cancel';
    // «Хранить вложения в облаке (дней)»: 0 — не хранить, максимум 3650.
export const ATTACHMENTS_RETENTION_DEFAULT_DAYS = 30;
export const ATTACHMENTS_RETENTION_MAX_DAYS = 3650;
    // Пустые сессии: через сколько часов автоудаление, 0 — выключено.
export const BLANK_QUARANTINE_DEFAULT_HOURS = 24;
export const BLANK_QUARANTINE_MAX_HOURS = 24 * 365;
    // «Убрать пустые сейчас»: без confirm — план, с confirm — безвозвратное удаление.
export const BLANK_QUARANTINE_PATH = '/api/dsh-sync/blank-quarantine';
    // План «Проверить»: только чтение.
export const PLAN_PATH = '/api/dsh-sync/plan';
    // Подтверждённые удаления: единственный путь удаления из зеркала.
export const PRUNE_PATH = '/api/dsh-sync/prune';
export const CREATE_REPO_PATH = '/api/dsh-sync/create-repo';
// Архив: экспорт ZIP и восстановление (dry-run без apply; запись — apply:true).
export const ARCHIVE_EXPORT_PATH = '/api/dsh-sync/archive/export';
export const ARCHIVE_IMPORT_PATH = '/api/dsh-sync/archive/import';
export const DIAG_PATH = '/api/dsh-sync/diagnostics';
export const UPDATE_PATH = '/api/dsh-sync/update';
export const UPDATE_APPLY_PATH = '/api/dsh-sync/update/apply';
export const SESSION_MODE_PATH = '/api/dsh-sync/session-mode';
export const SESSION_CLOUD_COPY_PATH = '/api/dsh-sync/session-cloud-copy';
    // «Убрать облачные копии локальных сессий»: миграция «локальная навсегда».
export const LOCAL_ONLY_MIGRATION_PATH = '/api/dsh-sync/local-only-migration';
export const PROFILE_PATH = '/api/dsh-sync/profile';
export const PROFILE_APPLY_PATH = '/api/dsh-sync/profile/apply';
export const BROWSER_SETTINGS_PATH = '/api/dsh-sync/browser-settings';
    // «Найти дубли»: только чтение — группы копий и канонический id.
export const DUPLICATES_PATH = '/api/dsh-sync/duplicates';
    // «Удалить дубли навсегда»: подтверждённое удаление лишних копий (основные не трогаем).
export const DUPLICATES_QUARANTINE_PATH = '/api/dsh-sync/duplicates/quarantine';
export const SECONDARY_INIT_PATH = '/api/dsh-sync/secondary-init';
    // Отмена полной сверки резерва. Прогресс приходит в /state полем
    // `secondary.init`, поэтому полоса обновляется существующим опросом
    // состояния (GET /secondary-init/status — для внешнего наблюдения).
export const SECONDARY_INIT_CANCEL_PATH = '/api/dsh-sync/secondary-init/cancel';
    // Лёгкая сверка резерва: PROPFIND + profile/manifest.json без скачивания
    // логов. Ответ: { ok, local, cloud, onlyLocal, onlyCloud, differ, code }.
export const SECONDARY_PROBE_PATH = '/api/dsh-sync/secondary-probe';
    // M4: онбординг нового устройства. GET — только чтение, без секретов.
export const ONBOARDING_PATH = '/api/dsh-sync/onboarding';
    // M6: правила сессий. GET — сводка и разбор по сессиям, POST — правка.
export const SESSION_RULES_PATH = '/api/dsh-sync/session-rules';
    // «Проверить правила»: только чтение — корзины, источники, конфликты.
export const SESSION_RULES_VERIFY_PATH = '/api/dsh-sync/session-rules/verify';
    // P1-2C: «Назначить владельцев» — без confirm план, с confirm:true миграция.
export const OWNER_RULES_PATH = '/api/dsh-sync/rules/owners';
    // P2-GC: старые бэкапы и безопасные кэши. Без confirm — план, с confirm:true —
    // удаление после записи манифеста (сессии и зеркало не трогаются).
export const GC_PATH = '/api/dsh-sync/gc';
