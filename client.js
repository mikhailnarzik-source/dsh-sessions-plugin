/**
 * Browser half of `dsh-sync` — артефакт сборки.
 *
 * Собран из src/client/*.mjs (Task 6, фаза 1): node tools/build-client.mjs.
 * Не править вручную: guard test/client-build.test.mjs сверяет SHA-256.
 */
(() => {
  // src/client/constants.mjs
  var NS = "dshSync";
  var STATE_PATH = "/api/dsh-sync/state";
  var CONFLICTS_RESOLVE_PATH = "/api/dsh-sync/conflicts/resolve";
  var CONFIG_PATH = "/api/dsh-sync/config";
  var RUN_PATH = "/api/dsh-sync/run";
  var RUN_CANCEL_PATH = "/api/dsh-sync/cancel";
  var ATTACHMENTS_RETENTION_DEFAULT_DAYS = 30;
  var ATTACHMENTS_RETENTION_MAX_DAYS = 3650;
  var BLANK_QUARANTINE_DEFAULT_HOURS = 24;
  var BLANK_QUARANTINE_MAX_HOURS = 24 * 365;
  var BLANK_QUARANTINE_PATH = "/api/dsh-sync/blank-quarantine";
  var PLAN_PATH = "/api/dsh-sync/plan";
  var PRUNE_PATH = "/api/dsh-sync/prune";
  var CREATE_REPO_PATH = "/api/dsh-sync/create-repo";
  var ARCHIVE_EXPORT_PATH = "/api/dsh-sync/archive/export";
  var ARCHIVE_IMPORT_PATH = "/api/dsh-sync/archive/import";
  var DIAG_PATH = "/api/dsh-sync/diagnostics";
  var UPDATE_PATH = "/api/dsh-sync/update";
  var UPDATE_APPLY_PATH = "/api/dsh-sync/update/apply";
  var SESSION_MODE_PATH = "/api/dsh-sync/session-mode";
  var SESSION_CLOUD_COPY_PATH = "/api/dsh-sync/session-cloud-copy";
  var LOCAL_ONLY_MIGRATION_PATH = "/api/dsh-sync/local-only-migration";
  var PROFILE_PATH = "/api/dsh-sync/profile";
  var PROFILE_APPLY_PATH = "/api/dsh-sync/profile/apply";
  var BROWSER_SETTINGS_PATH = "/api/dsh-sync/browser-settings";
  var DUPLICATES_PATH = "/api/dsh-sync/duplicates";
  var DUPLICATES_QUARANTINE_PATH = "/api/dsh-sync/duplicates/quarantine";
  var SECONDARY_INIT_PATH = "/api/dsh-sync/secondary-init";
  var SECONDARY_INIT_CANCEL_PATH = "/api/dsh-sync/secondary-init/cancel";
  var SECONDARY_PROBE_PATH = "/api/dsh-sync/secondary-probe";
  var ONBOARDING_PATH = "/api/dsh-sync/onboarding";
  var SESSION_RULES_PATH = "/api/dsh-sync/session-rules";
  var SESSION_RULES_VERIFY_PATH = "/api/dsh-sync/session-rules/verify";
  var OWNER_RULES_PATH = "/api/dsh-sync/rules/owners";
  var GC_PATH = "/api/dsh-sync/gc";

  // src/client/locale.mjs
  var en = {
    title: "Session sync",
    subtitle: "Sessions, settings and attachments across devices",
    statusReady: "configured",
    statusOff: "not configured",
    statusChecking: "checking…",
    statusLast: "Last sync",
    statusNever: "never synced",
    // P2: предупреждение об алерте метрик (подробности приходят с host-части).
    metricsAlert: "sync errors",
    statusIdle: "Ready to sync",
    actionRefresh: "Refresh",
    actionSyncing: "Syncing…",
    actionSyncAgain: "Sync again",
    sectionSync: "Synchronization",
    sectionPlan: "Check",
    sectionConnection: "Connection",
    sectionExtra: "Advanced",
    sectionChecks: "Environment check",
    sectionMaintenance: "Maintenance",
    sectionExternal: "External sync plugin"
  };
  var ru = {
    title: "Синхронизация сессий",
    subtitle: "Сессии, настройки и вложения между устройствами",
    statusReady: "настроено",
    statusOff: "не настроено",
    statusChecking: "проверка…",
    statusLast: "Последняя синхронизация",
    statusNever: "ещё не синхронизировалась",
    // P2: предупреждение об алерте метрик (подробности приходят с host-части).
    metricsAlert: "ошибки синхронизации",
    statusIdle: "Готово к синхронизации",
    actionRefresh: "Обновить",
    actionSyncing: "Синхронизация…",
    actionSyncAgain: "Синхронизировать снова",
    sectionSync: "Синхронизация",
    sectionPlan: "Проверка",
    sectionConnection: "Подключение",
    sectionExtra: "Дополнительно",
    sectionChecks: "Проверка окружения",
    sectionMaintenance: "Обслуживание",
    sectionExternal: "Внешний плагин синхронизации"
  };

  // src/client/styles.mjs
  function makeStyles(themeScheme) {
    return {
      // Страница целиком: прокрутка и поля по краям задаются классом
      // .dshs-sync-page (на узком экране — 16 px).
      page: {
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        width: "100%",
        height: "100%",
        boxSizing: "border-box",
        overflowY: "auto",
        overflowX: "hidden",
        fontSize: 13
      },
      // Центрированный контейнер контента: до 960 px по центру окна.
      container: {
        width: "100%",
        maxWidth: 960,
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        gap: 16,
        boxSizing: "border-box"
      },
      // Шапка: иконка-квадрат 52/14 с градиентом и тёмной подложкой,
      // название, подзаголовок, чип и «Обновить» (п.9 гайда).
      header: { display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", width: "100%" },
      headerIcon: {
        width: 52,
        height: 52,
        flex: "0 0 auto",
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 14,
        background: "linear-gradient(135deg, #6ee2ff, #4882ff)",
        border: "1px solid rgba(255,255,255,0.28)",
        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.22)",
        color: "#fff"
      },
      // Тёмная подложка под белым символом: та же связка, что в icon.svg.
      headerIconInner: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 36,
        height: 36,
        borderRadius: 10,
        background: "rgba(8,13,24,0.24)",
        color: "#fff"
      },
      headerText: { display: "flex", flexDirection: "column", gap: 4, flex: "1 1 260px", minWidth: 0 },
      headerSide: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
      pageTitle: {
        margin: 0,
        fontSize: 20,
        lineHeight: 1.25,
        fontWeight: 600,
        color: "var(--dsw-alias-label-primary, inherit)"
      },
      subtitle: {
        margin: 0,
        fontSize: 12.5,
        lineHeight: 1.5,
        color: "var(--dsw-alias-label-secondary, rgba(128,128,128,0.95))"
      },
      // Чип статуса — как кнопка: 32 px, radius 10, не «пилюля».
      chip: {
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        height: 32,
        padding: "0 12px",
        borderRadius: 10,
        fontSize: 12.5,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))",
        background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))",
        color: "var(--dsw-alias-label-primary, inherit)"
      },
      chipDot: { width: 8, height: 8, borderRadius: 4, flex: "0 0 auto" },
      sections: { display: "flex", flexDirection: "column", gap: 16 },
      // Метка группы «Основное»: мелкий заголовок-капс над карточками,
      // которые видны сразу. Не карточка, поэтому в общий ряд не попадает.
      groupLabel: {
        display: "flex",
        alignItems: "baseline",
        gap: 8,
        minWidth: 0,
        margin: "2px 2px -4px",
        fontSize: 11.5,
        fontWeight: 700,
        letterSpacing: "0.05em",
        textTransform: "uppercase",
        color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))"
      },
      // Секция-карточка: единые поля 16/18 px и радиус 14.
      card: {
        display: "flex",
        flexDirection: "column",
        gap: 12,
        minWidth: 0,
        padding: "16px 18px",
        boxSizing: "border-box",
        borderRadius: 14,
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))",
        background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.045))"
      },
      cardHead: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 },
      cardTitle: {
        margin: 0,
        minWidth: 0,
        fontSize: 14,
        lineHeight: 1.35,
        fontWeight: 600,
        display: "flex",
        alignItems: "center",
        gap: 8,
        color: "var(--dsw-alias-label-primary, inherit)"
      },
      cardBody: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 },
      cardActions: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
      // Строка статуса на странице синхронизации: результат автозапуска.
      statusPanel: {
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: "12px 16px",
        boxSizing: "border-box",
        borderRadius: 14,
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))",
        background: "var(--dsw-alias-card-fill, rgba(128,128,128,0.045))"
      },
      accent: { width: 3, height: 16, borderRadius: 2, background: "var(--dsw-alias-brand-primary, rgba(80,120,200,0.75))", flex: "0 0 auto" },
      hint: {
        fontSize: 12,
        lineHeight: 1.5,
        color: "var(--dsw-alias-label-secondary, rgba(128,128,128,0.95))",
        textAlign: "justify",
        hyphens: "auto",
        overflowWrap: "break-word",
        wordBreak: "normal"
      },
      row: { display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 },
      dot: { width: 8, height: 8, borderRadius: 4, flex: "0 0 auto" },
      badge: {
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        height: 24,
        padding: "0 9px",
        borderRadius: 10,
        fontSize: 11.5,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap"
      },
      field: { display: "flex", flexDirection: "column", gap: 5, minWidth: 0 },
      label: { fontSize: 12, fontWeight: 500, color: "var(--dsw-alias-label-secondary, inherit)" },
      get input() {
        return {
          width: "100%",
          boxSizing: "border-box",
          height: 34,
          padding: "0 11px",
          borderRadius: 9,
          border: "1px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.35))",
          background: "var(--dsw-alias-bg-base, transparent)",
          color: "var(--dsw-alias-label-primary, inherit)",
          fontSize: 13,
          fontFamily: "inherit",
          colorScheme: themeScheme()
        };
      },
      buttons: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", minWidth: 0 },
      // Кнопки — единая система (`.tools/plugin-design-spec-v2.md`):
      // высота 36 (в шапке 32), padding 0 14, радиус 10, шрифт 600 12.5,
      // ширина по тексту. Только токены темы; мягкие заливки вместо белого.
      button: {
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        height: 36,
        padding: "0 14px",
        borderRadius: 10,
        border: "1px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.35))",
        background: "transparent",
        color: "var(--dsw-alias-label-primary, inherit)",
        fontSize: 12.5,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
        cursor: "pointer",
        fontFamily: "inherit",
        transition: "background-color .14s ease, border-color .14s ease, color .14s ease"
      },
      buttonSmall: {
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        height: 32,
        padding: "0 14px",
        borderRadius: 10,
        border: "1px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.35))",
        background: "transparent",
        color: "var(--dsw-alias-label-primary, inherit)",
        fontSize: 12.5,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
        cursor: "pointer",
        fontFamily: "inherit",
        transition: "background-color .14s ease, border-color .14s ease, color .14s ease"
      },
      primary: {
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        height: 36,
        padding: "0 14px",
        borderRadius: 10,
        border: "1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 55%, transparent)",
        background: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 18%, transparent)",
        color: "var(--dsw-alias-brand-primary, #4a7dcc)",
        fontSize: 12.5,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
        cursor: "pointer",
        fontFamily: "inherit",
        transition: "background-color .14s ease, border-color .14s ease, color .14s ease"
      },
      danger: {
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        height: 36,
        padding: "0 14px",
        borderRadius: 10,
        border: "1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 50%, transparent)",
        background: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 16%, transparent)",
        color: "var(--dsw-alias-state-error-primary, #d1242f)",
        fontSize: 12.5,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
        cursor: "pointer",
        fontFamily: "inherit",
        transition: "background-color .14s ease, border-color .14s ease, color .14s ease"
      },
      note: {
        fontSize: 12,
        lineHeight: 1.5,
        padding: "9px 11px",
        borderRadius: 10,
        background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.10))"
      },
      error: {
        fontSize: 12,
        lineHeight: 1.5,
        padding: "9px 11px",
        borderRadius: 10,
        background: "rgba(209,36,47,0.12)",
        border: "1px solid var(--dsw-alias-state-error-primary, rgba(209,36,47,0.35))"
      },
      ok: {
        fontSize: 12,
        lineHeight: 1.5,
        padding: "9px 11px",
        borderRadius: 10,
        background: "rgba(40,150,80,0.12)",
        border: "1px solid var(--dsw-alias-state-success-primary, rgba(40,150,80,0.35))"
      },
      meta: { fontSize: 11.5, color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))", overflowWrap: "anywhere" },
      checkboxRow: { display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 },
      // Панель действий внизу: «Сохранить», «Создать репозиторий», «Диагностика».
      actions: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
        padding: "12px 16px",
        boxSizing: "border-box",
        borderRadius: 14,
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))",
        background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))"
      },
      actionsText: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 },
      statusRow: { display: "flex", alignItems: "center", gap: 10, fontSize: 14 },
      // Вкладки страницы: 36 px, radius 10; активная — мягкая заливка brand,
      // «Опасная зона» — красный акцент в любом состоянии.
      tabs: {
        display: "flex",
        alignItems: "center",
        gap: 6,
        flexWrap: "wrap",
        minWidth: 0,
        padding: "2px 0",
        borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))"
      },
      tab: {
        boxSizing: "border-box",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        height: 36,
        padding: "0 14px",
        borderRadius: 10,
        border: "1px solid transparent",
        background: "transparent",
        color: "var(--dsw-alias-label-secondary, inherit)",
        font: "inherit",
        fontSize: 12.5,
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
        cursor: "pointer",
        maxWidth: "100%"
      },
      tabActive: {
        color: "var(--dsw-alias-label-primary, inherit)",
        borderColor: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 55%, transparent)",
        background: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 16%, transparent)"
      },
      tabDanger: {
        color: "var(--dsw-alias-state-error-primary, #d1242f)",
        borderColor: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 32%, transparent)"
      },
      tabDangerActive: {
        color: "var(--dsw-alias-state-error-primary, #d1242f)",
        borderColor: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 60%, transparent)",
        background: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 14%, transparent)"
      }
    };
  }
  var BASE_CSS = [
    "@keyframes dsh-sync-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}",
    // Кнопки — единая система: secondary по умолчанию, primary — класс
    // dshs-btn-primary (мягкая заливка brand). Ширина по тексту.
    ".dshs-card button{transition:background-color .12s ease,border-color .12s ease,color .12s ease;min-width:0;max-width:100%}",
    ".dshs-card button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16)) !important;border-color:var(--dsw-alias-border-l4,rgba(150,150,150,0.65))}",
    ".dshs-card button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,0.24)) !important}",
    ".dshs-card button.dshs-btn-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 28%,transparent) !important}",
    ".dshs-card button:disabled{opacity:.55;cursor:default}",
    ".dshs-card button:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    ".dshs-card input:focus-visible,.dshs-card select:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:1px}",
    ".dshs-card select:hover{border-color:var(--dsw-alias-border-l4,rgba(150,150,150,0.65))}",
    ".dshs-card select,.dshs-card select option{color-scheme:inherit;background-color:transparent;color:inherit}",
    ".dshs-card select option{background:var(--dsw-alias-bg-layer-2,#22242a);color:var(--dsw-alias-label-primary,#f2f2f2)}",
    ".dshs-card select option:checked{background:var(--dsw-alias-interactive-bg-active,#3a3f4b);color:var(--dsw-alias-label-primary,#ffffff)}",
    ".dshs-card a{color:inherit}",
    // Страница синхронизации: симметричные поля по краям, на узком
    // экране — 16 px, чтобы контент не прилипал к краям окна.
    ".dshs-sync-page{padding:28px 24px 48px;overflow-wrap:anywhere}",
    "@media (max-width:900px){.dshs-sync-page{padding:20px 18px 36px}}",
    "@media (max-width:640px){.dshs-sync-page{padding:16px 14px 28px}.dshs-sync-header{gap:10px}.dshs-sync-container{min-width:0}}",
    ".dshs-sync-card{transition:background-color .15s ease,border-color .15s ease;overflow-wrap:anywhere}",
    ".dshs-sync-card:hover{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,0.35))}",
    ".dshs-sync-chip{transition:background-color .15s ease}",
    // Пункт меню сессии: локальная/облачная. Тот же вид, что у пунктов
    // штатного меню, но со своей иконкой и состоянием.
    ".dshs-menu-item{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:12.5px;font-weight:500;text-align:left;cursor:pointer;white-space:nowrap}",
    ".dshs-menu-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}",
    ".dshs-menu-item:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:1px}",
    ".dshs-menu-separator{height:1px;margin:4px 8px;background:var(--dsw-alias-border-l2,rgba(128,128,128,0.22))}",
    // Chips фильтра и строки списка сессий.
    ".dshs-modes-chip{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}",
    '.dshs-modes-chip[data-active="true"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 16%,transparent);border-color:var(--dsw-alias-brand-primary,#4a7dcc)}',
    ".dshs-modes-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}",
    ".dshs-modes-row{display:flex;align-items:center;gap:10px;min-width:0;padding:7px 10px;border-radius:10px;border:1px solid transparent}",
    ".dshs-modes-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.1));border-color:var(--dsw-alias-border-l2,rgba(128,128,128,0.22))}",
    ".dshs-modes-list{display:flex;flex-direction:column;gap:4px;min-width:0;max-height:320px;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}",
    ".dshs-ws-hint{display:flex;flex-direction:column;gap:6px;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.05)}",
    // --- индикатор синхронизации сессии по макету -------------------
    // Единый бокс 20×14 под слот строки хоста (16×20 в левой панели):
    // облако или монитор 20×14 + полоса-статус 18×3 (радиус 1.5) в
    // нижних 3 px того же бокса. margin-right 6 px даёт зазор до
    // названия, отрицательных margin и перекрытия текста нет. У
    // локальной сессии полоса — приглушённый трек без заливки. Ряд не
    // меняет высоту от состояния. Свечение/анимации — reduced-motion.
    ".dshs-ind{position:relative;display:inline-block;flex:0 0 auto;box-sizing:border-box;width:20px;height:14px;margin-right:6px;padding:0;border:0;background:transparent;line-height:0;outline:none;vertical-align:middle}",
    ".dshs-ind:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px;border-radius:5px}",
    ".dshs-ind-cloud{position:absolute;left:0;top:0;display:block;width:20px;height:14px;filter:drop-shadow(0 0 2px var(--dshs-ind-glow,transparent))}",
    '.dshs-ind[data-state="synced"]{--dshs-ind-glow:rgba(72,130,255,0.55)}',
    '.dshs-ind[data-state="pending"]{--dshs-ind-glow:rgba(247,190,76,0.45)}',
    '.dshs-ind[data-state="exchanging"]{--dshs-ind-glow:rgba(72,130,255,0.6)}',
    '.dshs-ind[data-state="conflict"]{--dshs-ind-glow:rgba(236,96,100,0.6)}',
    '.dshs-ind[data-state="offline"]{--dshs-ind-glow:transparent}',
    '.dshs-ind[data-state="local"]{--dshs-ind-glow:transparent}',
    ".dshs-ind svg{display:block;overflow:visible}",
    ".dshs-ind-bar{position:absolute;left:1px;bottom:0;display:block;width:18px;height:3px;border-radius:1.5px;background:rgba(126,134,148,0.28);overflow:hidden}",
    ".dshs-ind-bar>span{display:block;height:100%;border-radius:1.5px}",
    ".dshs-ind-bar-fill-synced,.dshs-ind-bar-fill-exchanging{background:linear-gradient(90deg,#6EE2FF,#4882FF)}",
    ".dshs-ind-bar-fill-pending{background:#F7BE4C}",
    ".dshs-ind-bar-fill-conflict{background:#EC6064}",
    ".dshs-ind-bar-fill-offline{background:#7E8694}",
    // Локальная сессия: полоса есть у всех (ряд одной высоты), но это
    // только приглушённый трек — заливки и анимации нет.
    '.dshs-ind[data-state="local"] .dshs-ind-bar{background:rgba(126,134,148,0.16)}',
    '.dshs-ind[data-state="local"] .dshs-ind-bar>span{background:transparent}',
    // «!» у конфликта выровнен по тому же боксу 20×14 и остаётся при
    // reduced-motion: одну красную заливку без анимации иначе не
    // отличить от synced.
    ".dshs-ind-bang{position:absolute;right:-1px;top:-1px;font-size:8px;line-height:9px;font-weight:800;color:#EC6064;text-shadow:0 0 5px rgba(236,96,100,.75)}",
    ".dshs-ind-run{position:absolute;top:0;left:0;width:3px;height:3px;border-radius:50%;background:#EAF6FF}",
    // Подсказка: ширина и координаты задаёт placeIndicatorTip
    // (max 220 px и не шире сайдбара − 16 px), здесь — только вид и
    // две строки без длинных фраз.
    ".dshs-ind-tip{position:fixed;left:0;top:0;z-index:2147482000;box-sizing:border-box;display:flex;flex-direction:column;gap:1px;min-width:0;width:min(220px,calc(100vw - 16px));max-width:220px;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:var(--dsw-alias-bg-layer-2,#22242a);color:var(--dsw-alias-label-primary,#f2f2f2);font-size:11px;line-height:15px;font-weight:500;white-space:normal;overflow-wrap:anywhere;text-align:left;opacity:0;visibility:hidden;pointer-events:none;transition:opacity .12s ease}",
    ".dshs-ind-tip-line{display:block;min-width:0}",
    ".dshs-ind-tip-line:first-child{font-weight:600}",
    ".dshs-ind:hover .dshs-ind-tip,.dshs-ind:focus-visible .dshs-ind-tip{opacity:1;visibility:visible}",
    "@keyframes dshs-ind-soft-pulse{0%,100%{filter:drop-shadow(0 0 2px rgba(247,190,76,.22));opacity:.86}50%{filter:drop-shadow(0 0 6px rgba(247,190,76,.72));opacity:1}}",
    "@keyframes dshs-ind-run{0%{transform:translateX(0)}100%{transform:translateX(15px)}}",
    "@keyframes dshs-ind-breathe{0%,100%{filter:drop-shadow(0 0 2px rgba(236,96,100,.45))}50%{filter:drop-shadow(0 0 6px rgba(236,96,100,.95))}}",
    '.dshs-ind[data-state="pending"] .dshs-ind-cloud{animation:dshs-ind-soft-pulse 2.6s ease-in-out infinite}',
    '.dshs-ind[data-state="exchanging"] .dshs-ind-run{animation:dshs-ind-run 1.1s linear infinite}',
    '.dshs-ind[data-state="conflict"] .dshs-ind-cloud{animation:dshs-ind-breathe 2.4s ease-in-out infinite}',
    "@media(prefers-reduced-motion:reduce){.dshs-ind-cloud,.dshs-ind-run,.dshs-ind-bar>span{animation:none !important}.dshs-ind-tip{transition:none}}",
    // Режим по умолчанию для рабочих пространств и подсказка об
    // облачной копии локальной сессии.
    ".dshs-ws-defaults{display:flex;flex-direction:column;gap:6px;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.05)}",
    ".dshs-ws-default-row{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}",
    ".dshs-ws-default-row>span{flex:1 1 160px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".dshs-cloud-copy{display:flex;flex-direction:column;gap:4px;min-width:0;padding:7px 9px;border-radius:8px;border:1px dashed var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:rgba(247,190,76,0.08)}",
    ".dshs-cloud-copy-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
    // Переключатель режима в шапке сессии: чип 32 px, меню и тост
    // рисуются порталом в body (слот шапки обрезает выпадающие блоки).
    ".dshs-mode-toggle{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:transparent;color:inherit;font:inherit;font-size:12.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;min-width:0;max-width:100%}",
    ".dshs-mode-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16));border-color:var(--dsw-alias-border-l4,rgba(150,150,150,0.65))}",
    ".dshs-mode-toggle:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    ".dshs-mode-toggle:disabled{opacity:.55;cursor:default}",
    '.dshs-mode-toggle[data-mode="local"]{background:rgba(128,128,128,0.12);border-color:rgba(128,128,128,0.45)}',
    ".dshs-mode-toggle-chev{font-size:10px;opacity:.7}",
    ".dshs-mode-layer{position:fixed;inset:0;z-index:70;display:flex;align-items:flex-start;justify-content:flex-end;padding:64px 16px 16px;background:transparent}",
    ".dshs-mode-menu{display:flex;flex-direction:column;gap:10px;box-sizing:border-box;width:min(340px,calc(100vw - 24px));min-width:0;max-height:min(70vh,520px);overflow-y:auto;overscroll-behavior:contain;padding:14px 16px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:var(--dsw-alias-bg-base,#22242a);color:var(--dsw-alias-label-primary,inherit);box-shadow:0 18px 50px rgba(0,0,0,0.45)}",
    ".dshs-mode-menu-title{font-size:13.5px;font-weight:600;line-height:1.3}",
    ".dshs-mode-menu-text{font-size:12px;line-height:1.5;text-align:justify;hyphens:auto;overflow-wrap:normal;word-break:normal;color:var(--dsw-alias-label-secondary,rgba(128,128,128,0.95))}",
    ".dshs-mode-menu-warn{font-size:12px;line-height:1.5;padding:9px 11px;border-radius:10px;border:1px solid rgba(247,190,76,0.45);background:rgba(247,190,76,0.12)}",
    ".dshs-mode-menu-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    ".dshs-mode-menu-actions button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 14px;border-radius:10px;font:inherit;font-size:12.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,0.35));background:transparent;color:inherit;min-width:0;max-width:100%}",
    ".dshs-mode-menu-actions button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}",
    ".dshs-mode-menu-actions button:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    '.dshs-mode-menu-actions button[data-variant="primary"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 18%,transparent);color:var(--dsw-alias-brand-primary,#4a7dcc)}',
    ".dshs-mode-menu-actions button:disabled{opacity:.55;cursor:default}",
    // Уведомление о смене режима — строка в потоке шапки, а не
    // position:fixed поверх экрана (п.15: только общий канал/dsh-notify).
    ".dshs-mode-toast{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px 8px;box-sizing:border-box;max-width:100%;min-width:0;padding:3px 6px 3px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.08));color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:1.4}",
    ".dshs-mode-toast-text{flex:1 1 160px;min-width:0}",
    ".dshs-mode-toast-left{font-size:11.5px;opacity:.75;white-space:nowrap}",
    ".dshs-mode-toast button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,0.35));background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:600;white-space:nowrap;cursor:pointer;flex:0 0 auto}",
    ".dshs-mode-toast button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}",
    ".dshs-mode-toast button:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    "@media (max-width:640px){.dshs-mode-layer{padding:56px 10px 10px;justify-content:center}}",
    // «Дубли»: карточка поиска, список групп и действия удаления.
    ".dshs-duplicates-card{display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.05)}",
    ".dshs-duplicates-groups{display:flex;flex-direction:column;gap:6px;min-width:0;max-height:260px;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}",
    ".dshs-duplicates-group{display:flex;flex-direction:column;gap:2px;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.04)}",
    ".dshs-duplicates-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    ".dshs-duplicates-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    // Строки списков (совместимость со старыми классами).
    ".dshs-deleted-list{display:flex;flex-direction:column;gap:4px;min-width:0;max-height:260px;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}",
    ".dshs-deleted-row{display:flex;align-items:center;gap:10px;min-width:0;padding:7px 10px;border-radius:10px;border:1px solid transparent}",
    ".dshs-deleted-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.1));border-color:var(--dsw-alias-border-l2,rgba(128,128,128,0.22))}",
    ".dshs-deleted-text{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}",
    // --- группы «родитель + субагенты» ------------------------------
    // Субагенты вложены под родителем: отступ и вертикальная линия связи.
    '.dshs-modes-row[data-subagent="true"]{margin-left:18px;border-left:2px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));border-radius:0 10px 10px 0}',
    ".dshs-group-toggle{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:32px;padding:0 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;flex:0 0 auto}",
    ".dshs-group-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16));border-color:var(--dsw-alias-border-l4,rgba(150,150,150,0.65))}",
    ".dshs-group-toggle:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    '.dshs-group-toggle[data-open="true"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 16%,transparent)}',
    // «+N»: сколько субагентов свёрнуто под родителем.
    ".dshs-group-badge{box-sizing:border-box;display:inline-flex;align-items:center;height:22px;padding:0 7px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 12%,transparent);font-size:11px;font-weight:700;line-height:1;white-space:nowrap;flex:0 0 auto}",
    // «сирота»: субагент без родителя на этом устройстве.
    ".dshs-orphan-badge{box-sizing:border-box;display:inline-flex;align-items:center;height:22px;padding:0 7px;border-radius:7px;border:1px dashed rgba(247,190,76,0.6);background:rgba(247,190,76,0.14);font-size:11px;font-weight:600;line-height:1;white-space:nowrap;flex:0 0 auto;cursor:help}",
    // R3: «форк» — отдельная ветка, тон info (как у облака/обмена).
    ".dshs-fork-badge{box-sizing:border-box;display:inline-flex;align-items:center;height:22px;padding:0 7px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4882FF) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4882FF) 12%,transparent);color:var(--dsw-alias-label-primary,inherit);font-size:11px;font-weight:700;line-height:1;white-space:nowrap;flex:0 0 auto;cursor:help}",
    ".dshs-groups-counter{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;min-height:24px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.06);font-size:11.5px;font-weight:600;line-height:1.2;white-space:nowrap;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis}",
    // Заголовок карточки не распирает шапку: счётчик уходит вправо и
    // переносится, если места мало.
    ".dshs-sync-card h2{min-width:0;overflow-wrap:anywhere}",
    "@media (max-width:640px){.dshs-groups-counter{white-space:normal;font-size:11px}.dshs-sync-card h2{flex:1 1 auto}}",
    // --- перестроенная страница: 4 карточки + 2 аккордеона --------
    // Аккордеон второстепенных секций: заголовок-кнопка и тело.
    ".dshs-accordion{display:flex;flex-direction:column;min-width:0;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,0.045));overflow:hidden}",
    ".dshs-accordion-head{width:100%;box-sizing:border-box;justify-content:flex-start;gap:10px;text-align:left}",
    ".dshs-accordion-head:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16)) !important}",
    ".dshs-accordion-body{display:flex;flex-direction:column;gap:16px;min-width:0;padding:14px 16px 16px}",
    ".dshs-accordion-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 45%,transparent)}",
    ".dshs-accordion-danger .dshs-accordion-head{color:var(--dsw-alias-state-error-primary,#d1242f)}",
    ".dshs-accordion-danger .dshs-accordion-body{border-top:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 28%,transparent);padding-top:14px}",
    "@media (max-width:640px){.dshs-accordion-body{padding:12px 12px 14px}.dshs-accordion-summary{display:none}}",
    // Свёрнутый блок результата проверки (корзины, группы дублей).
    ".dshs-collapsible{display:flex;flex-direction:column;gap:8px;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid rgba(128,128,128,0.22);background:rgba(128,128,128,0.04)}",
    ".dshs-collapsible-head{width:100%;box-sizing:border-box;justify-content:flex-start;gap:8px;text-align:left}",
    ".dshs-collapsible-head:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16)) !important}",
    ".dshs-collapsible-body{display:flex;flex-direction:column;gap:10px;min-width:0}",
    // «Сохранить» рядом с полями и бейдж «есть изменения».
    ".dshs-save-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}",
    ".dshs-save-badge{box-sizing:border-box;display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:8px;font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap}",
    // Статус резерва и результат лёгкой сверки.
    ".dshs-reserve-status{box-sizing:border-box;display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:8px;font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap}",
    ".dshs-reserve-probe{display:flex;flex-direction:column;gap:4px;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid rgba(128,128,128,0.24);background:rgba(128,128,128,0.06)}",
    // Полоса прогресса полной сверки резерва: файлы/МБ, текущий файл,
    // «Отменить». Адаптив: шапка и подписи переносятся, ничего не вылезает.
    ".dshs-reserve-progress{display:flex;flex-direction:column;gap:7px;min-width:0;padding:10px 12px;border-radius:10px;border:1px solid rgba(128,128,128,0.24);background:rgba(128,128,128,0.06)}",
    ".dshs-reserve-progress-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;min-width:0}",
    ".dshs-reserve-progress-title{font-size:12.5px;font-weight:600;line-height:1.3;min-width:0}",
    ".dshs-reserve-progress-count{font-size:11.5px;font-weight:600;line-height:1.3;opacity:.85;white-space:nowrap;flex:0 0 auto}",
    ".dshs-reserve-progress-track{position:relative;height:6px;border-radius:3px;background:rgba(128,128,128,0.24);overflow:hidden}",
    ".dshs-reserve-progress-fill{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,#6EE2FF,#4882FF);transition:width .3s ease}",
    '.dshs-reserve-progress[data-state="error"] .dshs-reserve-progress-fill{background:linear-gradient(90deg,#f07070,#d1242f)}',
    ".dshs-reserve-progress-meta{font-size:11.5px;line-height:1.5;opacity:.82;overflow-wrap:anywhere}",
    ".dshs-reserve-progress-file{font-size:11.5px;line-height:1.45;opacity:.72;overflow-wrap:anywhere;word-break:break-word}",
    ".dshs-reserve-progress-error{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#d1242f);overflow-wrap:anywhere;text-align:justify;hyphens:auto}",
    ".dshs-reserve-progress-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:2px}",
    "@media (prefers-reduced-motion:reduce){.dshs-reserve-progress-fill{transition:none}}",
    "@media (max-width:480px){.dshs-reserve-progress{padding:9px 10px}.dshs-reserve-progress-count{white-space:normal}}",
    ".dshs-danger-block{display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px 12px;border-radius:10px;border:1px solid rgba(209,36,47,0.28);background:rgba(209,36,47,0.06)}",
    // Поиск по списку сессий: поле и «Показать ещё».
    ".dshs-sessions-search{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    ".dshs-sessions-search input{flex:1 1 200px;min-width:0}",
    ".dshs-sessions-more{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    // --- M4: карточка онбординга нового устройства ------------------
    // Чип в шапке карточки «Сессии и режим»: 32 px, как остальные чипы.
    ".dshs-onboarding-chip{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:transparent;color:inherit;font:inherit;font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;min-width:0;max-width:100%}",
    ".dshs-onboarding-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16));border-color:var(--dsw-alias-border-l4,rgba(150,150,150,0.65))}",
    ".dshs-onboarding-chip:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    '.dshs-onboarding-chip[data-ready="true"]{border-color:rgba(47,158,68,0.5);background:rgba(47,158,68,0.1);color:var(--dsw-alias-state-success-primary,#2f9e44)}',
    '.dshs-onboarding-chip[data-count="0"]{opacity:.9}',
    ".dshs-onboarding-steps{display:flex;flex-direction:column;gap:8px;min-width:0;max-height:420px;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}",
    ".dshs-onboarding-step{display:flex;align-items:flex-start;gap:10px;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.045)}",
    '.dshs-onboarding-step[data-status="fail"]{border-color:rgba(209,36,47,0.42);background:rgba(209,36,47,0.075)}',
    '.dshs-onboarding-step[data-status="warn"]{border-color:rgba(247,190,76,0.42);background:rgba(247,190,76,0.075)}',
    '.dshs-onboarding-step[data-status="ok"]{border-color:rgba(47,158,68,0.32)}',
    ".dshs-onboarding-step-text{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto}",
    ".dshs-onboarding-step-title{font-size:12.5px;font-weight:600;line-height:1.3}",
    ".dshs-onboarding-step-detail{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(128,128,128,0.95));text-align:justify;hyphens:auto;overflow-wrap:anywhere}",
    ".dshs-onboarding-badge{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 9px;border-radius:8px;font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap;flex:0 0 auto}",
    ".dshs-onboarding-block{display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.05)}",
    '.dshs-onboarding-block[data-status="off"]{border-color:rgba(247,190,76,0.42);background:rgba(247,190,76,0.07)}',
    ".dshs-onboarding-block-title{font-size:12.5px;font-weight:600;line-height:1.3}",
    ".dshs-onboarding-list{margin:0;padding-left:18px;font-size:12px;line-height:1.5}",
    ".dshs-onboarding-allow{color:var(--dsw-alias-state-success-primary,#2f9e44)}",
    ".dshs-onboarding-deny{color:var(--dsw-alias-state-error-primary,#d1242f)}",
    ".dshs-onboarding-commands{display:flex;flex-direction:column;gap:6px;min-width:0}",
    ".dshs-onboarding-command{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    ".dshs-onboarding-command code{flex:1 1 220px;min-width:0;overflow-wrap:anywhere;font-size:11.5px;line-height:1.45;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(0,0,0,0.18)}",
    ".dshs-secret-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:12px;line-height:1.5}",
    "@media (max-width:640px){.dshs-onboarding-step{flex-wrap:wrap}.dshs-onboarding-step .dshs-onboarding-badge{order:-1}.dshs-onboarding-steps{max-height:none}.dshs-onboarding-chip{height:32px;font-size:11px;padding:0 10px}}",
    // --- M6: правила сессий ------------------------------------------
    // Карточка «Правила» внутри «Сессии и режим»: шапка, фильтры, список
    // с прокруткой (max-height 320), бейджи пресета/владельца/лимита и
    // отчёт «Проверить правила» корзинами. Радиус 14, границы из токенов.
    ".dshs-rules-card{display:flex;flex-direction:column;gap:10px;min-width:0;padding:14px 16px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,0.045))}",
    ".dshs-rules-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    ".dshs-rules-title{margin:0;display:flex;align-items:center;gap:8px;min-width:0;font-size:13.5px;line-height:1.35;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}",
    ".dshs-rules-accent{width:3px;height:16px;border-radius:2px;background:var(--dsw-alias-brand-primary,rgba(80,120,200,0.75));flex:0 0 auto}",
    ".dshs-rules-summary{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.06);font-size:11.5px;font-weight:600;line-height:1.2;white-space:nowrap;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis}",
    ".dshs-rules-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
    ".dshs-rules-list{display:flex;flex-direction:column;gap:4px;min-width:0;max-height:320px;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}",
    ".dshs-rules-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding:7px 10px;border-radius:10px;border:1px solid transparent}",
    ".dshs-rules-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.1));border-color:var(--dsw-alias-border-l2,rgba(128,128,128,0.22))}",
    ".dshs-rules-row-text{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 180px}",
    ".dshs-rules-row-title{font-size:12.5px;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".dshs-rules-shield{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;color:var(--dsw-alias-state-success-primary,#2f9e44)}",
    '.dshs-rules-shield[data-protected="false"]{color:var(--dsw-alias-label-tertiary,rgba(128,128,128,0.8))}',
    ".dshs-rules-badge{box-sizing:border-box;display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:rgba(128,128,128,0.1);font-size:11px;font-weight:600;line-height:1;white-space:nowrap;flex:0 0 auto}",
    '.dshs-rules-badge[data-tone="preset"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 12%,transparent)}',
    '.dshs-rules-badge[data-tone="warn"]{border-color:rgba(247,190,76,0.6);background:rgba(247,190,76,0.14)}',
    '.dshs-rules-badge[data-tone="owner"]{border-color:rgba(112,72,232,0.45);background:rgba(112,72,232,0.12)}',
    // Правило владельца, но владелец — это устройство: применяется, не блокирует
    // push. Отдельный мягкий тон, чтобы не путать с чужим владельцем.
    '.dshs-rules-badge[data-tone="info"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 10%,transparent)}',
    '.dshs-rules-badge[data-tone="limit"]{border-color:rgba(209,36,47,0.5);background:rgba(209,36,47,0.12);color:var(--dsw-alias-state-error-primary,#d1242f)}',
    ".dshs-rules-notice{display:flex;flex-direction:column;gap:4px;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid rgba(247,190,76,0.45);background:rgba(247,190,76,0.1);font-size:11.5px;line-height:1.5;text-align:justify;hyphens:auto}",
    ".dshs-rules-grow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid rgba(247,190,76,0.5);background:rgba(247,190,76,0.1)}",
    ".dshs-rules-grow-text{flex:1 1 240px;min-width:0;font-size:12px;line-height:1.5;overflow-wrap:anywhere}",
    ".dshs-rules-report{display:flex;flex-direction:column;gap:6px;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.05)}",
    // P1-2C: «Назначить владельцев» — план и подтверждение в карточке «Правила».
    ".dshs-rules-owners{display:flex;flex-direction:column;gap:6px;min-width:0;padding:9px 11px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.05)}",
    ".dshs-rules-owners-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    ".dshs-rules-buckets{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px;min-width:0}",
    ".dshs-rules-bucket{display:flex;flex-direction:column;gap:2px;min-width:0;padding:7px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:rgba(128,128,128,0.04)}",
    ".dshs-rules-bucket-label{font-size:11px;font-weight:600;line-height:1.3;opacity:.85}",
    ".dshs-rules-bucket-value{font-size:12.5px;font-weight:600;line-height:1.3}",
    ".dshs-rules-bucket-items{font-size:11px;line-height:1.45;opacity:.8;overflow-wrap:anywhere}",
    // Модалка «Правила сессии…»: портал в body, чипы пресетов (32 px),
    // поля, «Сохранить» рядом с «Проверить правила» (36 px).
    ".dshs-rules-layer{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:32px 16px;background:rgba(0,0,0,0.42)}",
    ".dshs-rules-dialog{display:flex;flex-direction:column;gap:12px;box-sizing:border-box;width:min(560px,calc(100vw - 24px));min-width:0;max-height:min(86vh,720px);overflow-y:auto;overscroll-behavior:contain;padding:16px 18px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:var(--dsw-alias-bg-base,#22242a);color:var(--dsw-alias-label-primary,inherit);box-shadow:0 18px 50px rgba(0,0,0,0.45)}",
    ".dshs-rules-dialog-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}",
    ".dshs-rules-dialog-title{flex:1 1 auto;min-width:0;font-size:14px;font-weight:600;line-height:1.35}",
    ".dshs-rules-dialog-text{font-size:12px;line-height:1.5;text-align:justify;hyphens:auto;overflow-wrap:normal;word-break:normal;color:var(--dsw-alias-label-secondary,rgba(128,128,128,0.95))}",
    ".dshs-rules-fields{display:flex;flex-direction:column;gap:8px;min-width:0}",
    ".dshs-rules-field{display:flex;align-items:center;gap:9px;flex-wrap:wrap;min-width:0;font-size:12.5px;line-height:1.45}",
    '.dshs-rules-field input[type="checkbox"]{margin:0;flex:0 0 auto;accent-color:var(--dsw-alias-brand-primary,#4a7dcc)}',
    '.dshs-rules-field input[type="number"]{width:120px;flex:0 0 auto}',
    ".dshs-rules-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
    ".dshs-rules-actions button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,0.35));background:transparent;color:inherit;font:inherit;font-size:12.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;min-width:0;max-width:100%}",
    ".dshs-rules-actions button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}",
    ".dshs-rules-actions button:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    '.dshs-rules-actions button[data-variant="primary"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 18%,transparent);color:var(--dsw-alias-brand-primary,#4a7dcc)}',
    ".dshs-rules-actions button:disabled{opacity:.55;cursor:default}",
    ".dshs-rules-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
    ".dshs-rules-chip{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;min-width:0;max-width:100%}",
    '.dshs-rules-chip[data-active="true"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 16%,transparent);border-color:var(--dsw-alias-brand-primary,#4a7dcc)}',
    ".dshs-rules-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}",
    ".dshs-rules-chip:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    ".dshs-rules-menu-icon{display:inline-flex;align-items:center;color:inherit;flex:0 0 auto}",
    '@media (max-width:640px){.dshs-rules-card{padding:12px}.dshs-rules-layer{padding:12px 8px}.dshs-rules-dialog{max-height:calc(100vh - 24px);padding:14px 14px}.dshs-rules-list{max-height:none}.dshs-rules-actions button{flex:1 1 auto}.dshs-rules-field input[type="number"]{width:100%;flex:1 1 120px}}',
    // --- Ручная синхронизация: карточка сверху панели и кнопки в подвале
    // левой панели (sidebar.footer.action). Кнопки карточки — общая система
    // 36/10 (S.button/S.primary); здесь только спиннер и адаптив подписей.
    ".dshs-sync-spinner{display:inline-block;flex:0 0 auto;width:12px;height:12px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:dsh-sync-spin .9s linear infinite}",
    "@media (max-width:640px){.dshs-manual-row button{flex:1 1 auto}.dshs-group-label{margin:0}}",
    // 480 px: кнопки ручного обмена занимают строку целиком, поля
    // страницы уже, метка группы без верхнего отступа.
    "@media (max-width:480px){.dshs-sync-page{padding:16px 12px 28px}.dshs-manual-row button{flex:1 1 100%}}",
    // Подвал левой панели: кнопки обмена стоят отдельной строкой выше
    // «Обновить» (order 85 против 90 у dsh-polish). Ряд переносится по
    // строкам, чтобы ничего не вылезало за 280 px панели.
    "[class*='footArea'] [class*='footerActions']{flex-wrap:wrap;row-gap:6px}",
    ".dshs-footer-sync{display:flex;flex-direction:column;gap:6px;box-sizing:border-box;width:100%;min-width:0;container-type:inline-size}",
    ".dshs-footer-sync-row{display:flex;gap:8px;width:100%;min-width:0}",
    ".dshs-footer-sync-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:2px;flex:1 1 0;min-width:0;height:36px;margin:0;padding:0 2px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.35));border-radius:10px;background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:11.5px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;overflow:hidden;transition:background-color .14s ease,border-color .14s ease,color .14s ease}",
    ".dshs-footer-sync-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16));border-color:var(--dsw-alias-border-l4,rgba(150,150,150,0.65))}",
    ".dshs-footer-sync-btn:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    ".dshs-footer-sync-btn:disabled{opacity:.55;cursor:default}",
    '.dshs-footer-sync-btn[data-primary="true"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 18%,transparent);color:var(--dsw-alias-brand-primary,#4a7dcc)}',
    '.dshs-footer-sync-btn[data-primary="true"]:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 28%,transparent)}',
    '.dshs-footer-sync-btn[data-cancel="true"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 45%,transparent);color:var(--dsw-alias-state-error-primary,#d1242f)}',
    '.dshs-footer-sync-btn[data-cancel="true"]:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 12%,transparent)}',
    ".dshs-footer-sync-btn>svg{flex:0 0 auto;width:11px;height:11px}",
    // Панель уже 264 px (минимум драга): иконки убираем, подписи важнее.
    '@container (max-width:247px){.dshs-footer-sync[data-wide="true"] .dshs-footer-sync-btn>svg{display:none}}',
    ".dshs-footer-sync-label{min-width:0;overflow:hidden;text-overflow:ellipsis}",
    ".dshs-footer-sync-result{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,0.8));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    '.dshs-footer-sync-result[data-tone="ok"]{color:var(--dsw-alias-state-success-primary,#2f9e44)}',
    '.dshs-footer-sync-result[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary,#e8590c)}',
    '.dshs-footer-sync-result[data-tone="error"]{color:var(--dsw-alias-state-error-primary,#d1242f)}',
    ".dshs-footer-sync-spin{display:inline-block;flex:0 0 auto;width:12px;height:12px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:dsh-sync-spin .9s linear infinite}",
    // Свёрнутая панель — рельс 56 px: три иконки 32×32 в колонку, «Обновить»
    // встаёт под ними. Именно колонка: в ряд три кнопки шире рельса.
    "[class*='collapsed'] [class*='footArea'] [class*='footerActions']{flex-direction:column;align-items:center;justify-content:center;gap:4px;width:auto}",
    '.dshs-footer-sync[data-wide="false"]{width:32px;align-items:center}',
    '.dshs-footer-sync[data-wide="false"] .dshs-footer-sync-row{flex-direction:column;align-items:center;gap:4px;width:32px}',
    '.dshs-footer-sync[data-wide="false"] .dshs-footer-sync-btn{flex:none;width:32px;height:32px;padding:0;border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary,rgba(128,128,128,0.95))}',
    '.dshs-footer-sync[data-wide="false"] .dshs-footer-sync-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}',
    '.dshs-footer-sync[data-wide="false"] .dshs-footer-sync-label{display:none}',
    '.dshs-footer-sync[data-wide="false"] .dshs-footer-sync-btn>svg{width:16px;height:16px}',
    "@media (prefers-reduced-motion:reduce){.dshs-sync-spinner,.dshs-footer-sync-spin{animation:none}}",
    // --- вкладки страницы, доступность и адаптив строк ---------------
    // Панель вкладок переносится на узком экране или прокручивается
    // по горизонтали; активная вкладка видна не только цветом (рамка,
    // заливка и aria-selected).
    ".dshs-tabs{scrollbar-width:thin;overscroll-behavior-x:contain}",
    ".dshs-tab{flex:0 0 auto}",
    ".dshs-tab:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:2px}",
    ".dshs-tab-danger:focus-visible{outline-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 65%,transparent)}",
    ".dshs-tabpanel{outline:none}",
    ".dshs-tabpanel:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 45%,transparent);outline-offset:4px;border-radius:12px}",
    ".dshs-danger-panel{display:flex;flex-direction:column;gap:16px;min-width:0;padding:12px;border-radius:14px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 5%,transparent)}",
    "@media (max-width:480px){.dshs-tabs{flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;padding-bottom:4px}.dshs-tab{height:34px;padding:0 10px;font-size:12px}}",
    // Плашка состояния в шапке: видимый focus-visible и кликабельные чипы.
    ".dshs-sync-badge{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:rgba(128,128,128,0.08);font:inherit;font-size:11.5px;color:inherit;white-space:nowrap;cursor:pointer;min-width:0;max-width:100%}",
    ".dshs-sync-badge:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.16))}",
    ".dshs-sync-badge:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 65%,transparent);outline-offset:2px}",
    ".dshs-sync-popover{pointer-events:auto;box-sizing:border-box;width:min(280px,calc(100vw - 16px));max-width:calc(100vw - 16px)}",
    ".dshs-chip-button{font:inherit;cursor:pointer}",
    ".dshs-chip-button:hover{filter:brightness(1.08)}",
    ".dshs-chip-button:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 65%,transparent);outline-offset:2px}",
    ".dshs-sync-status:focus,.dshs-sync-status:focus-visible,#dshs-sync-conflicts:focus,#dshs-sync-conflicts:focus-visible,#dshs-sync-alert:focus,#dshs-sync-alert:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4a7dcc) 55%,transparent);outline-offset:3px;border-radius:12px}",
    // Строки сессий и «Удалённых» переносятся на 480/360 px: текстовый
    // блок занимает свободное место (flex:1 1 180px), кнопки — ниже.
    ".dshs-modes-row{flex-wrap:wrap}",
    ".dshs-deleted-row{flex-wrap:wrap}",
    ".dshs-deleted-text{flex:1 1 180px}",
    "@media (max-width:480px){.dshs-modes-row,.dshs-deleted-row{gap:8px}.dshs-deleted-row button{flex:1 1 auto}}"
  ].join("\n");

  // src/client/api.mjs
  var TIMEOUT_DEFAULT_MS = 3e4;
  var TIMEOUT_STATE_MS = 15e3;
  var TIMEOUT_RUN_MS = 6e5;
  function requestAborted(message, code) {
    const error = new Error(message);
    error.name = "AbortError";
    error.code = code;
    return error;
  }
  function abortScope(timeoutMs, external) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs) : void 0;
    const forward = () => controller.abort();
    if (external !== void 0 && external !== null) {
      if (external.aborted === true) controller.abort();
      else if (typeof external.addEventListener === "function") external.addEventListener("abort", forward, { once: true });
    }
    return {
      signal: controller.signal,
      timedOut: () => timedOut,
      cleanUp: () => {
        if (timer !== void 0) clearTimeout(timer);
        if (external !== void 0 && external !== null && typeof external.removeEventListener === "function") {
          external.removeEventListener("abort", forward);
        }
      }
    };
  }
  var statusText = (path) => String(path ?? "");
  function httpError(path, response, text) {
    const error = new Error(`${response.status} ${path}${text ? `: ${text.slice(0, 200)}` : ""}`);
    error.status = response.status;
    return error;
  }
  function parseJson(path, response, text) {
    try {
      return JSON.parse(text);
    } catch {
      const error = new Error(`ответ без JSON: ${text.slice(0, 200)}`);
      error.status = response.status;
      throw error;
    }
  }
  async function request(path, init, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : TIMEOUT_DEFAULT_MS;
    const scope = abortScope(timeoutMs, options.signal);
    try {
      if (scope.signal.aborted) {
        throw requestAborted(`ожидание остановлено: ${statusText(path)}`, "request/cancelled");
      }
      let response;
      try {
        response = await fetch(path, { ...init, signal: scope.signal });
      } catch (error) {
        if (scope.timedOut()) {
          throw requestAborted(`сервер не ответил за ${Math.round(timeoutMs / 1e3)} с: ${statusText(path)}`, "request/timeout");
        }
        if (error?.name === "AbortError" || error?.code === "request/cancelled") {
          throw requestAborted(`ожидание остановлено: ${statusText(path)}`, "request/cancelled");
        }
        throw error;
      }
      const text = await response.text().catch(() => "");
      if (!response.ok) throw httpError(path, response, text);
      return parseJson(path, response, text);
    } finally {
      scope.cleanUp();
    }
  }
  async function post(path, payload, options = {}) {
    return request(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload ?? {})
    }, options);
  }
  async function get(path, options = {}) {
    return request(path, { method: "GET", credentials: "same-origin" }, options);
  }
  function explain(error) {
    const message = String(error?.message ?? error);
    if (error?.status === 404) {
      return `${message}. Host-часть плагина не загрузилась — полностью закройте DSH (включая значок в трее) и запустите снова, обновления страницы недостаточно.`;
    }
    if (error?.code === "request/timeout") {
      return `${message}. Действие могло завершиться на сервере — обновите состояние панели, прежде чем повторять.`;
    }
    if (error?.code === "request/cancelled") {
      return message;
    }
    return message;
  }

  // src/client/format.mjs
  var shortSha = (value) => value === null || value === void 0 || value === "" ? "?" : String(value).slice(0, 7);
  function shortSessionId(value) {
    const id = String(value ?? "").replace(/^session-/, "");
    if (id === "") return "";
    return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
  }
  function formatBytesShort(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return "";
    if (value < 1024) return `${Math.round(value)} Б`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1).replace(".", ",")} КБ`;
    return `${(value / (1024 * 1024)).toFixed(1).replace(".", ",")} МБ`;
  }
  function formatMbValue(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return "—";
    const rounded = number >= 1 ? Math.round(number * 10) / 10 : Math.round(number * 1e3) / 1e3;
    return String(rounded).replace(".", ",");
  }
  var formatMoment = (value) => {
    const text = typeof value === "string" ? value : "";
    if (text === "") return "—";
    return text.replace("T", " ").replace("Z", "").slice(0, 16);
  };

  // src/client/provenance.mjs
  function normalizeProvenance(value) {
    if (value === null || typeof value !== "object") return null;
    if (value.direction !== "pull" && value.direction !== "push") return null;
    const deviceId = typeof value.deviceId === "string" ? value.deviceId.trim() : "";
    if (deviceId === "" || typeof value.at !== "string" || value.at === "") return null;
    if (Number.isNaN(new Date(value.at).getTime())) return null;
    return { direction: value.direction, deviceId, at: value.at };
  }
  function formatMoment2(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleString("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return date.toISOString().slice(0, 16).replace("T", " ");
    }
  }
  function describeProvenance(value) {
    const item = normalizeProvenance(value);
    if (item === null) return "";
    const moment = formatMoment2(item.at);
    const tail = moment === "" ? "" : ` · ${moment}`;
    if (item.direction === "pull") {
      return `получено из зеркала с ${item.deviceId} (pull)${tail}`;
    }
    return `отправлено в зеркало (push)${tail}`;
  }
  function describeHistoryProvenance(value) {
    if (value === null || typeof value !== "object") return "";
    const parts = [];
    const pulled = Array.isArray(value.pulledFrom) ? value.pulledFrom : [];
    for (const item of pulled) {
      const deviceId = typeof item?.deviceId === "string" ? item.deviceId.trim() : "";
      const sessions = Number(item?.sessions);
      if (deviceId === "" || !Number.isFinite(sessions) || sessions <= 0) continue;
      parts.push(`получено: ${deviceId} (${Math.trunc(sessions)}, pull)`);
    }
    const pushed = value.pushedBy;
    const pushedId = typeof pushed?.deviceId === "string" ? pushed.deviceId.trim() : "";
    const pushedSessions = Number(pushed?.sessions);
    if (pushedId !== "" && Number.isFinite(pushedSessions) && pushedSessions > 0) {
      parts.push(`отправлено: ${pushedId} (${Math.trunc(pushedSessions)}, push)`);
    }
    return parts.join(" · ");
  }

  // src/client/sync-summary.mjs
  var toNumber = (value) => {
    const number = Number(value ?? 0);
    return Number.isFinite(number) ? number : 0;
  };
  var SKIP_REASON_LABELS = {
    pullOnly: "pull-only родитель",
    local: "локальная по режиму",
    parentMissing: "ждёт родителя",
    blank: "пустая",
    tombstone: "удалена — не отправляется",
    ownerBlocked: "только владелец",
    ruleLocal: "правило: только локальная",
    guarded: "в зеркале новее",
    failure: "ошибка чтения",
    same: "совпадает",
    duplicate: "дубль"
  };
  var ACTIONABLE_REASON_CODES = [
    "pullOnly",
    "local",
    "parentMissing",
    "blank",
    "tombstone",
    "ownerBlocked",
    "ruleLocal",
    "guarded",
    "failure"
  ];
  var SYNC_REASON_HINT = "Субагенты едут вместе с родителем: если родитель в pull-only, дети остаются локальными.";
  function skipReasonsOf(raw) {
    const source = raw?.counts ?? raw;
    const list = [];
    if (Array.isArray(source)) {
      for (const item of source) {
        const code = String(item?.code ?? item?.reason ?? "");
        const count = toNumber(item?.count);
        if (code === "" || count <= 0 || SKIP_REASON_LABELS[code] === void 0) continue;
        list.push({ code, label: SKIP_REASON_LABELS[code], count });
      }
    } else if (source !== null && typeof source === "object") {
      for (const [code, value] of Object.entries(source)) {
        const count = toNumber(value);
        if (count <= 0 || SKIP_REASON_LABELS[code] === void 0) continue;
        list.push({ code, label: SKIP_REASON_LABELS[code], count });
      }
    }
    const order = Object.keys(SKIP_REASON_LABELS);
    return list.sort((left, right) => right.count - left.count || order.indexOf(left.code) - order.indexOf(right.code));
  }
  function actionableReasonsOf(raw) {
    return skipReasonsOf(raw).filter((reason) => ACTIONABLE_REASON_CODES.includes(reason.code));
  }
  function reasonsTotal(reasons) {
    return (reasons ?? []).reduce((total, reason) => total + toNumber(reason?.count), 0);
  }
  function skipReasonsText(reasons) {
    const list = (reasons ?? []).filter((reason) => reason !== null && reason !== void 0 && toNumber(reason.count) > 0);
    if (list.length === 0) return "";
    if (list.length === 1) return `${toNumber(list[0].count)}: ${list[0].label}`;
    return `${reasonsTotal(list)}: ${list.map((reason) => `${reason.label} ${toNumber(reason.count)}`).join(", ")}`;
  }
  function summarizeSync(action, result) {
    const normalized = action === "push" || action === "pull" ? action : "sync";
    const pull = result?.pull ?? null;
    const push = result?.push ?? null;
    const reasons = skipReasonsOf(push?.skipReasons ?? result?.skipReasons);
    const actionable = reasons.filter((reason) => ACTIONABLE_REASON_CODES.includes(reason.code));
    const sameReasons = reasons.filter((reason) => !ACTIONABLE_REASON_CODES.includes(reason.code));
    const pushed = toNumber(push?.pushed);
    const unsent = push?.unsent !== void 0 ? toNumber(push.unsent) : reasonsTotal(actionable);
    const considered = push?.considered !== void 0 ? toNumber(push.considered) : pushed + unsent;
    return {
      action: normalized,
      ok: result?.ok === true,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      skipped: result?.skipped === true,
      busy: result?.busy === true,
      message: typeof result?.message === "string" ? result.message : "",
      counts: {
        pushed,
        committed: push?.committed === true,
        failures: toNumber(push?.failures),
        imported: toNumber(pull?.imported),
        updated: toNumber(pull?.updated),
        conflicts: toNumber(pull?.conflicts),
        deleted: toNumber(pull?.deleted) + toNumber(result?.removed),
        // P1-4: пустые сессии, которые не отправлены/не приняты.
        blankSkipped: toNumber(result?.blank?.skipped),
        // Задача 45: «отправлено X из N · пропущено …».
        skipped: unsent,
        considered,
        sameSkipped: reasonsTotal(sameReasons)
      },
      // Причины пропусков и разбивка по проектам: панель показывает их рядом
      // с числом, чтобы «0 отправлено» не выглядело потерей данных.
      skipReasons: actionable,
      projects: normalizePushProjects(push?.byProject)
    };
  }
  function summarizePlan(result) {
    const counts = result?.counts ?? {};
    const push = result?.pushCounts;
    const pullOnly = result?.pullOnlyCounts;
    const toPush = push === null || push === void 0 ? toNumber(counts.onlyLocal) + toNumber(counts.localAhead) : toNumber(push.onlyLocal) + toNumber(push.localAhead);
    const pullOnlyLocal = pullOnly === null || pullOnly === void 0 ? 0 : toNumber(pullOnly.onlyLocal) + toNumber(pullOnly.localAhead);
    const reasons = skipReasonsOf(result?.skipReasons);
    const actionable = reasons.filter((reason) => ACTIONABLE_REASON_CODES.includes(reason.code));
    return {
      action: "plan",
      ok: result?.ok === true,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      skipped: result?.skipped === true,
      busy: result?.busy === true,
      message: typeof result?.message === "string" ? result.message : "",
      counts: {
        onlyLocal: toNumber(counts.onlyLocal),
        onlyCloud: toNumber(counts.onlyCloud),
        conflicts: toNumber(counts.conflicts),
        deletions: toNumber(result?.deletionCount),
        toPush,
        pullOnlyLocal,
        // «Всё на месте»: ни отправлять, ни принимать нечего.
        nothingToDo: toPush === 0 && toNumber(counts.onlyCloud) === 0 && toNumber(counts.conflicts) === 0 && toNumber(result?.deletionCount) === 0 && pullOnlyLocal === 0 && reasonsTotal(actionable) === 0
      },
      skipReasons: actionable,
      projects: normalizePlanProjects(result)
    };
  }
  function normalizePushProjects(byProject) {
    return (Array.isArray(byProject) ? byProject : []).map((project) => ({
      id: String(project?.id ?? ""),
      pullOnly: project?.pullOnly === true,
      pushed: toNumber(project?.pushed),
      unsent: toNumber(project?.unsent),
      considered: toNumber(project?.considered),
      skipReasons: actionableReasonsOf(project?.skipReasons)
    })).filter((project) => project.id !== "");
  }
  function normalizePlanProjects(result) {
    const byProject = Array.isArray(result?.byProject) ? result.byProject : [];
    if (byProject.length > 0) {
      return byProject.map((project) => ({
        id: String(project?.id ?? ""),
        pullOnly: project?.pullOnly === true,
        toPush: toNumber(project?.toPush),
        pullOnlyLocal: toNumber(project?.pullOnlyLocal),
        skipReasons: actionableReasonsOf(project?.skipReasons)
      })).filter((project) => project.id !== "");
    }
    const pullOnlyIds = new Set(Array.isArray(result?.pullOnlyProjects) ? result.pullOnlyProjects : []);
    return (Array.isArray(result?.projects) ? result.projects : []).map((project) => {
      const id = String(project?.id ?? "");
      const pullOnly = pullOnlyIds.has(id);
      const projectCounts = project?.counts ?? {};
      const localPart = toNumber(projectCounts.onlyLocal) + toNumber(projectCounts.localAhead);
      return {
        id,
        pullOnly,
        toPush: pullOnly ? 0 : localPart,
        pullOnlyLocal: pullOnly ? localPart : 0,
        skipReasons: []
      };
    }).filter((project) => project.id !== "");
  }
  function syncProjectLines(summary) {
    const projects = Array.isArray(summary?.projects) ? summary.projects : [];
    const lines = [];
    for (const project of projects) {
      const id = String(project?.id ?? "");
      if (id === "") continue;
      if (summary?.action === "plan") {
        const parts = [];
        if (toNumber(project.toPush) > 0) parts.push(`к отправке ${toNumber(project.toPush)}`);
        if (toNumber(project.pullOnlyLocal) > 0) parts.push(`только приём — не отправляется ${toNumber(project.pullOnlyLocal)}`);
        if (parts.length > 0) lines.push(`${id}: ${parts.join(", ")}`);
      } else {
        const pushed = toNumber(project.pushed);
        const unsent = toNumber(project.unsent);
        if (pushed === 0 && unsent === 0) continue;
        const parts = [`отправлено ${pushed}`];
        if (unsent > 0) {
          const phrase = skipReasonsText(project.skipReasons);
          parts.push(phrase === "" ? `пропущено ${unsent}` : `пропущено ${phrase}`);
        }
        lines.push(`${id}: ${parts.join(", ")}`);
      }
    }
    return lines;
  }
  function syncResultTone(summary) {
    if (summary === null || summary === void 0) return "idle";
    const counts = summary.counts ?? {};
    if (summary.busy === true || summary.skipped === true) return "warn";
    if (summary.ok !== true) return "error";
    if (toNumber(counts.failures) > 0) return "error";
    return "ok";
  }
  function syncResultShort(summary) {
    const tone = syncResultTone(summary);
    if (tone === "idle") return "";
    if (tone === "warn") return "Уже выполняется";
    if (tone === "error") return "Ошибка";
    const counts = summary.counts ?? {};
    if (summary.action === "plan") {
      if (counts.nothingToDo === true) return "Проверено: всё на месте";
      const parts = [`к отправке ${toNumber(counts.toPush)}`];
      if (toNumber(counts.pullOnlyLocal) > 0) parts.push(`только приём ${toNumber(counts.pullOnlyLocal)}`);
      return `Проверено: ${parts.join(" · ")}`;
    }
    if (summary.action === "push") {
      if (toNumber(counts.considered) === 0 && toNumber(counts.pushed) === 0) return "Готово: всё на месте";
      const details = syncResultDetailLine(summary);
      return `Готово: ${details}`;
    }
    if (summary.action === "pull") return `Готово: принято ${toNumber(counts.imported)}`;
    return "Готово: синхронизировано";
  }
  function syncResultDetailLine(summary) {
    const counts = summary.counts ?? {};
    const pushed = toNumber(counts.pushed);
    const considered = toNumber(counts.considered);
    const phrase = skipReasonsText(summary.skipReasons);
    const parts = [considered > 0 ? `отправлено ${pushed} из ${considered}` : `отправлено ${pushed}`];
    if (phrase !== "") parts.push(`пропущено ${phrase}`);
    if (toNumber(counts.failures) > 0) parts.push(`ошибок чтения: ${toNumber(counts.failures)}`);
    return parts.join(" · ");
  }
  function syncResultText(summary) {
    const tone = syncResultTone(summary);
    if (tone === "idle") return "";
    const message = typeof summary.message === "string" ? summary.message.trim() : "";
    if (tone === "warn") return `Операция уже выполняется: ${message !== "" ? message : "повторите позже"}`;
    const counts = summary.counts ?? {};
    if (summary.ok !== true) return `Ошибка: ${message !== "" ? message : "действие не выполнено"}`;
    if (summary.action === "plan") {
      if (counts.nothingToDo === true) return "Всё на месте: отправлять и принимать нечего. Ничего не изменено.";
      const parts = [];
      const localPart = toNumber(counts.pullOnlyLocal);
      parts.push(`К отправке: ${toNumber(counts.toPush)}${localPart > 0 ? ` · только приём — не отправляется: ${localPart}` : ""}`);
      if (toNumber(counts.onlyCloud) > 0) parts.push(`К приёму: ${toNumber(counts.onlyCloud)}`);
      if (toNumber(counts.conflicts) > 0) parts.push(`Расхождений: ${toNumber(counts.conflicts)}`);
      if (toNumber(counts.deletions) > 0) parts.push(`К удалению: ${toNumber(counts.deletions)}`);
      const phrase = skipReasonsText(summary.skipReasons);
      if (phrase !== "") parts.push(`Пропущено: ${phrase}`);
      return `Проверено, ничего не изменено. ${parts.join(". ")}.`;
    }
    if (summary.action === "push") {
      if (toNumber(counts.considered) === 0 && toNumber(counts.pushed) === 0 && toNumber(counts.failures) === 0) {
        return "Всё на месте: отправлять нечего.";
      }
      const details = syncResultDetailLine(summary);
      return `Готово: ${details}${counts.committed === true ? ", коммит создан" : ""}.`;
    }
    if (summary.action === "pull") {
      return `Готово: принято ${toNumber(counts.imported)}${toNumber(counts.updated) > 0 ? `, обновлено ${toNumber(counts.updated)}` : ""}${toNumber(counts.conflicts) > 0 ? `, конфликтов: ${toNumber(counts.conflicts)}` : ""}${toNumber(counts.deleted) > 0 ? `, удалено по отметкам: ${toNumber(counts.deleted)}` : ""}${toNumber(counts.blankSkipped) > 0 ? `, пустых копий не принято: ${toNumber(counts.blankSkipped)}` : ""}.`;
    }
    return `Готово: синхронизировано${message !== "" ? `; ${message}` : ""}.`;
  }
  function syncResultNext(summary) {
    const tone = syncResultTone(summary);
    if (tone === "idle") return "";
    if (tone === "warn") return "Дождитесь окончания текущей операции и повторите.";
    const counts = summary.counts ?? {};
    if (summary.ok !== true) return "Повторите кнопкой «Повторить»; если не помогает — «Проверить» и «Диагностика».";
    if (summary.action === "plan") {
      if (counts.nothingToDo === true) return "Дальше ничего делать не нужно — всё на месте.";
      return `Дальше: «Отправить», если ваши изменения новее, или «Принять», если новее на сервере. ${SYNC_REASON_HINT}`;
    }
    if (summary.action === "push") {
      if (toNumber(counts.considered) === 0 && toNumber(counts.pushed) === 0) return "Отправлять нечего — всё уже на сервере.";
      const hint = toNumber(counts.skipped) > 0 ? ` ${SYNC_REASON_HINT}` : "";
      return `Изменения на сервере: на других устройствах нажмите «Принять».${hint}`;
    }
    if (summary.action === "pull") return "Новые сессии появятся в списке после перезапуска DSH.";
    return "Проверьте состояние зеркала в карточке «План и синхронизация».";
  }

  // src/client/deletion-result.mjs
  var LAYER_LABELS = {
    ledger: "Журнал удалений",
    local: "Локальные сессии",
    mirror: "Git-зеркало",
    primary: "Основное хранилище",
    secondary: "Резервный канал",
    attachments: "Вложения",
    history: "История Git"
  };
  var LAYER_ORDER = ["local", "mirror", "primary", "secondary", "attachments", "history", "ledger"];
  var STATUS_LABELS = {
    done: "готово",
    pending: "не завершено",
    failed: "ошибка",
    skipped: "пропущено",
    queued: "в фоне"
  };
  function layerLabel(key, fallback) {
    const code = String(key ?? "");
    if (typeof fallback === "string" && fallback.trim() !== "") return fallback.trim();
    return LAYER_LABELS[code] ?? (code === "" ? "Слой" : code);
  }
  function layerStatusOf(value) {
    if (typeof value === "string") return STATUS_LABELS[value] !== void 0 ? value : value;
    if (value !== null && typeof value === "object") {
      const status = String(value.status ?? "");
      if (status !== "") return status;
      if (value.ok === false || value.error !== void 0 && value.error !== "") return "failed";
      if (value.pending !== void 0) return "pending";
      if (value.skipped === true) return "skipped";
      return "done";
    }
    return "done";
  }
  function layerStatusLabel(status) {
    return STATUS_LABELS[status] ?? String(status ?? "");
  }
  function layerTone(status) {
    if (status === "done") return "ok";
    if (status === "failed") return "error";
    if (status === "skipped" || status === "queued") return "muted";
    return "warn";
  }
  function normalizeDeletionResult(result) {
    const source = result !== null && typeof result === "object" ? result : {};
    const rawLayers = source.layers !== null && typeof source.layers === "object" ? source.layers : {};
    const keys = Object.keys(rawLayers);
    const ordered = [
      ...LAYER_ORDER.filter((key) => keys.includes(key)),
      ...keys.filter((key) => !LAYER_ORDER.includes(key)).sort()
    ];
    const layers = ordered.map((key) => {
      const value = rawLayers[key];
      const status = layerStatusOf(value);
      const info = value !== null && typeof value === "object" ? value : {};
      const pending = Array.isArray(info.pending) ? info.pending.filter((id) => typeof id === "string" && id !== "") : [];
      const countRaw = Number(info.count ?? info.deleted ?? info.removed ?? 0);
      const error = typeof info.error === "string" && info.error !== "" ? info.error : info.error !== void 0 && info.error !== null && typeof info.error !== "string" ? String(info.error) : "";
      return {
        key,
        label: layerLabel(key, info.label),
        status,
        statusLabel: layerStatusLabel(status),
        tone: layerTone(status),
        count: Number.isFinite(countRaw) ? countRaw : 0,
        pending,
        error
      };
    });
    let overall = String(source.overall ?? "");
    if (!["done", "partial", "failed"].includes(overall)) {
      if (source.ok === false) overall = "failed";
      else if (source.partial === true || layers.some((layer) => layer.status === "failed" || layer.status === "pending")) overall = "partial";
      else overall = "done";
    }
    if (overall === "done" && layers.some((layer) => layer.status === "failed" || layer.status === "pending")) {
      overall = layers.every((layer) => layer.status === "failed") ? "failed" : "partial";
    }
    const jobId = typeof source.jobId === "string" ? source.jobId : "";
    return {
      overall,
      partial: overall === "partial",
      failed: overall === "failed",
      done: overall === "done",
      alreadyDeleted: source.alreadyDeleted === true,
      jobId,
      layers,
      message: typeof source.message === "string" ? source.message : ""
    };
  }
  function deletionOutcomeTitle(normalized) {
    if (normalized?.alreadyDeleted === true) return "Уже удалено";
    if (normalized?.overall === "failed") return "Удалить не удалось";
    if (normalized?.overall === "partial") return "Удаление не завершено";
    return "Удалено навсегда";
  }

  // src/client/sync-card.mjs
  var TABS = [
    { id: "overview", label: "Обзор" },
    { id: "sync", label: "Синхронизация" },
    { id: "sessions", label: "Сессии" },
    { id: "more", label: "Ещё" },
    { id: "danger", label: "Опасная зона" }
  ];
  function formatRetryDelay(value) {
    const ms = Number(value) || 0;
    if (ms <= 0) return "сейчас";
    if (ms < 6e4) return `${Math.max(1, Math.round(ms / 1e3))} с`;
    return `${Math.ceil(ms / 6e4)} мин`;
  }
  function automationStateLine(automation) {
    if (automation === null || automation === void 0 || typeof automation !== "object") return "";
    if (automation.enabled === false || automation.state === "paused") return "Автосинхронизация выключена в настройках.";
    const settings = automation.settings ?? {};
    const parts = [
      `Автосинхронизация: приём раз в ${settings.pullIntervalMinutes ?? 15} мин, отправка при изменениях (не чаще ${settings.pushMinIntervalMinutes ?? 5} мин)`
    ];
    const backoff = automation.backoff ?? {};
    if (automation.state === "running") parts.push("выполняется");
    if (automation.state === "backoff") {
      const attempts = Number(backoff.attempts ?? 0) || 0;
      parts.push(`повтор через ${formatRetryDelay(backoff.retryInMs)}${attempts > 0 ? ` (ошибок подряд: ${attempts})` : ""}`);
    }
    if (automation.state === "error") parts.push("ошибка — повтор не запланирован, нажмите «Повторить»");
    if (automation.lastPushAt) {
      parts.push(`последняя отправка ${new Date(automation.lastPushAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`);
    }
    const error = typeof automation.lastError === "string" ? automation.lastError : "";
    const backoffError = typeof backoff.lastError === "string" ? backoff.lastError : "";
    const shownError = error !== "" ? error : backoffError;
    if (shownError !== "" && (automation.state === "backoff" || automation.state === "error")) {
      parts.push(`ошибка: ${shownError}`);
    }
    return parts.join("; ");
  }
  function makeManualSyncCard({ h, S, Card, useSnapshot, run, runPlan, useState }) {
    const STEPS_HINT = "Синхронизировать — принять изменения с сервера и отправить свои · Отправить — ваши изменения уйдут на сервер · Принять — забрать изменения с сервера · Проверить — только сравнить, ничего не менять.";
    return function ManualSyncCard() {
      const state = useSnapshot();
      const busy = state.busy !== "";
      const result = state.syncResult ?? null;
      const tone = syncResultTone(result);
      const automation = state.data?.automation;
      const automationOn = automation !== null && automation !== void 0 && automation.enabled !== false;
      const trigger = (action) => {
        if (busy) return;
        if (action === "plan") void runPlan();
        else void run(action);
      };
      const retry = () => {
        if (busy || result === null || result === void 0) return;
        if (result.action === "plan") void runPlan();
        else if (typeof result.action === "string" && result.action !== "") void run(result.action);
      };
      const spinner = () => h("span", { className: "dshs-sync-spinner", "aria-hidden": "true" });
      const button = ({ key, label, busyText, hint, primary }) => h(
        "button",
        {
          key,
          type: "button",
          className: primary ? "dshs-btn-primary" : void 0,
          style: primary ? S.primary : S.button,
          disabled: busy,
          title: hint,
          // Доступное имя — видимая подпись кнопки; подсказка остаётся в title.
          "data-action": key,
          onClick: () => trigger(key)
        },
        state.busy === key ? spinner() : null,
        state.busy === key ? busyText : label
      );
      const resultStyle = tone === "error" ? S.error : tone === "ok" ? S.ok : S.note;
      const projectLines = result === null || result === void 0 ? [] : syncProjectLines(result);
      const reasonHint = result !== null && result !== void 0 && (result.action === "plan" || result.action === "push") ? SYNC_REASON_HINT : "";
      return h(
        Card,
        {
          title: "Ручная синхронизация",
          hint: STEPS_HINT,
          meta: automationOn ? h(
            "span",
            {
              // На узком окне подпись уходит в многоточие, а не распирает шапку.
              style: {
                ...S.badge,
                // inline-block (а не inline-flex): только так работает
                // text-overflow:ellipsis, когда шапка узкая.
                display: "inline-block",
                lineHeight: "24px",
                minWidth: 0,
                maxWidth: "100%",
                overflow: "hidden",
                textOverflow: "ellipsis",
                background: "rgba(40,150,80,0.16)",
                color: "var(--dsw-alias-state-success-primary, #2f9e44)"
              },
              title: "Автосинхронизация работает в фоне: приём по расписанию и отправка при изменениях. Кнопки ниже запускают обмен вручную."
            },
            "автосинхронизация включена"
          ) : null
        },
        h(
          "div",
          { className: "dshs-manual-row", style: { ...S.buttons, gap: 8 } },
          button({ key: "sync", label: "Синхронизировать", busyText: "Синхронизация…", hint: "Принять изменения с сервера и отправить свои", primary: true }),
          button({ key: "push", label: "Отправить", busyText: "Отправляю…", hint: "Отправить разрешённые изменения; проект «только принимать» не отправляется" }),
          button({ key: "pull", label: "Принять", busyText: "Принимаю…", hint: "Забрать изменения с сервера" }),
          button({ key: "plan", label: "Проверить", busyText: "Проверяю…", hint: "Проверить, что есть в хранилище: только сравнить локальные сессии с зеркалом, ничего не менять" })
        ),
        result === null || result === void 0 ? null : h(
          "div",
          {
            className: "dshs-manual-result",
            "data-tone": tone,
            "aria-live": "polite",
            style: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8, minWidth: 0 }
          },
          h("span", { style: { ...resultStyle, minWidth: 0 } }, syncResultText(result)),
          ...projectLines.map((line, index) => h(
            "span",
            { key: `project-${index}`, className: "dshs-manual-project", style: { ...S.meta, minWidth: 0, textAlign: "justify", hyphens: "auto" } },
            line
          )),
          reasonHint !== "" ? h("span", { className: "dshs-manual-reason-hint", style: { ...S.meta, minWidth: 0, textAlign: "justify", hyphens: "auto" } }, reasonHint) : null,
          h("span", { style: { ...S.meta, minWidth: 0, textAlign: "justify", hyphens: "auto" } }, syncResultNext(result)),
          tone === "error" ? h(
            "button",
            { type: "button", style: { ...S.buttonSmall, alignSelf: "flex-start" }, disabled: busy, title: "Повторить последнее действие", onClick: retry },
            "Повторить"
          ) : null
        )
      );
    };
  }
  function reserveStatusOf({ secondary, activeBackend, dirty, probe, init } = {}, labels) {
    const entry = (key) => ({
      key,
      label: labels === void 0 || labels === null ? key : labels.labelOf("reserveStatuses", key),
      tone: labels === void 0 || labels === null ? "" : labels.toneOf("reserveStatuses", key)
    });
    const backend = activeBackend ?? secondary?.backend ?? "none";
    if (backend === "none") {
      return { ...entry("off"), hint: "Резерв выключен: сессии хранятся только в основном хранилище." };
    }
    if (dirty === true) {
      return { ...entry("dirty"), hint: "Настройки резерва ещё не сохранены — сначала «Сохранить», потом «Сверить»." };
    }
    const comparing = init?.running === true || secondary?.init?.running === true || secondary?.status?.running === true;
    if (comparing) {
      const progress = init?.progress ?? secondary?.init?.progress ?? secondary?.status?.progress ?? null;
      const done = Number(progress?.filesDone ?? 0);
      const total = Number(progress?.filesTotal ?? 0);
      const dirs = Number(progress?.directoriesDone ?? 0);
      const listing = total === 0 && (progress?.phase === "listing" || progress?.phase === "starting" || dirs > 0);
      return {
        ...entry("comparing"),
        hint: !listing && total > 0 ? `Полная сверка идёт: ${done} из ${total} файлов. Уже скачанное сохраняется — сверку можно отменить.` : dirs > 0 ? `Полная сверка идёт: читаем состав облака, проверено папок: ${dirs}. Уже скачанное сохраняется — сверку можно отменить.` : "Полная сверка идёт: читаем состав облака. Уже скачанное сохраняется — сверку можно отменить."
      };
    }
    const status = secondary?.status;
    const statusFailed = status !== void 0 && status !== null && status.ok === false && status.cancelled !== true && !/needs-compare|cancelled|отмен/i.test(String(status.code ?? ""));
    if (probe !== null && probe !== void 0 && probe.ok === false || statusFailed) {
      const source = probe !== null && probe !== void 0 && probe.ok === false ? probe : status;
      return { ...entry("error"), hint: reserveErrorText(source) };
    }
    if (secondary?.initialized === true) {
      return { ...entry("compared"), hint: "Состав облака сверен: отправка в резерв разрешена." };
    }
    return { ...entry("not-compared"), hint: "Сначала сверка: отправка в резерв заблокирована, пока состав облака не проверен." };
  }
  function reserveErrorText(result) {
    const code = String(result?.code ?? "");
    const message = String(result?.message ?? "");
    const both = `${code} ${message}`;
    const file = typeof result?.file === "string" && result.file !== "" ? result.file : "";
    const withFile = (text) => file === "" ? text : `${text} Файл: ${file}.`;
    if (/secondary\/not-configured/.test(code)) {
      return "Резерв не включён: выберите режим в карточке «Резервный канал» и нажмите «Сохранить».";
    }
    if (/reserve\/unsupported/.test(code) || result?.skipped === true) {
      return "Этот канал не умеет быструю сверку состава. Нажмите «Синхронизировать резерв» — она выполнит полную сверку с загрузкой.";
    }
    if (/reserve\/unauthorized|\b401\b|\b403\b|не принял логин|пароль приложения/i.test(both)) {
      return withFile("Логин или пароль приложения не принят (401/403). Проверьте логин Яндекс.Диска и пароль приложения «Файлы», затем сохраните настройки и повторите сверку.");
    }
    if (/reserve\/timeout|уложилась/i.test(both)) {
      return withFile("Облако не ответило за отведённое время (10–30 с). Проверьте интернет и повторите «Сверить»; для крупного облака используйте «Синхронизировать резерв».");
    }
    if (/Timeout|timeout|истекло/i.test(both)) {
      return withFile("Облако не ответило за отведённое время (файл — 30 с, операция — 15 мин). Проверьте интернет и повторите: уже скачанное не скачивается заново, сверка продолжится с места остановки.");
    }
    if (/TLS|SSL|certificate|schannel|EPROTO|сертификат/i.test(both)) {
      return "Соединение TLS не установлено: проверьте системные сертификаты и время на компьютере, затем повторите сверку.";
    }
    if (/quota|507|недостаточно места|места на диске|переполнен/i.test(both)) {
      return "В облаке закончилось место или превышен лимит запросов. Освободите место на Диске и повторите сверку — скачанное сохранено.";
    }
    if (/cancelled|отменена/i.test(both)) {
      return "Сверка отменена. Уже скачанное сохранено: при следующем запуске скачивание продолжится с места остановки.";
    }
    if (/network|сеть|fetch failed|ECONN|EACCES|ENOTFOUND|оборвалось/i.test(both)) {
      return withFile("Сеть недоступна или соединение оборвалось. Проверьте интернет и повторите: скачивание продолжится с места остановки.");
    }
    return withFile(message || "Сверка резерва не удалась: проверьте настройки канала и повторите.");
  }
  function storageDirtyOf(draft, saved) {
    const current = draft ?? {};
    const stored = saved ?? {};
    const same = (left, right) => String(left ?? "") === String(right ?? "");
    return !(same(current.backend ?? "git", stored.backend ?? "git") && same(current.branch ?? "main", stored.branch ?? "main") && same(current.remote, stored.remote) && same(current.repoDir, stored.repoDir) && same(current.projectPath, stored.projectPath) && same(current.projectId, stored.projectId) && same(current.webdavLogin, stored.webdavLogin) && same(current.webdavPath ?? "dsh-sync", stored.webdavPath ?? "dsh-sync") && same(current.webdavPassword, "") && same(current.yandexPath ?? "dsh-sync", stored.yandexPath ?? "dsh-sync") && same(current.yandexToken, "") && current.pullOnly === true === (stored.pullOnly === true) && current.attachments === true === (stored.attachments === true) && current.useExternal !== false === (stored.useExternal !== false));
  }
  function automationDirtyOf(draft, saved) {
    const current = draft ?? {};
    const stored = saved ?? {};
    return !(Number(clampRetentionDays(current.attachmentsRetentionDays, stored.attachmentsRetentionDays ?? ATTACHMENTS_RETENTION_DEFAULT_DAYS)) === Number(clampRetentionDays(stored.attachmentsRetentionDays ?? ATTACHMENTS_RETENTION_DEFAULT_DAYS)) && Number(clampBlankQuarantineHours(current.blankQuarantineHours, stored.blankQuarantineHours ?? BLANK_QUARANTINE_DEFAULT_HOURS)) === Number(clampBlankQuarantineHours(stored.blankQuarantineHours ?? BLANK_QUARANTINE_DEFAULT_HOURS)) && current.alertsNotify !== false === (stored.alerts?.notify !== false));
  }
  function secondaryDirtyOf(draft, savedConfig) {
    const current = draft ?? {};
    const config = savedConfig ?? {};
    const saved = config.secondary ?? config;
    const same = (left, right) => String(left ?? "") === String(right ?? "");
    const backend = current.secondaryBackend ?? "none";
    if (!same(backend, saved.backend ?? "none")) return true;
    if (backend === "folder") return !same(current.secondaryFolder, saved.folderDir);
    if (backend === "webdav") {
      return !same(current.secondaryLogin, saved.webdavLogin ?? "") || !same(current.secondaryPath ?? "dsh-sync", saved.webdavPath ?? "dsh-sync") || !same(current.secondaryPassword, "");
    }
    if (backend === "git") {
      return !same(current.secondaryRemote, saved.remote ?? "") || !same(current.secondaryPassword, "");
    }
    return false;
  }
  var KNOWN_BACKENDS = ["git", "folder", "webdav", "yandex"];
  function draftFromConfig(config, data) {
    const c = config ?? {};
    const saved = c.secondary ?? {};
    const live = data?.secondary ?? {};
    return {
      // P0: не схлопывать webdav/yandex в git.
      backend: KNOWN_BACKENDS.includes(c.backend) ? c.backend : "git",
      branch: c.branch ?? "main",
      remote: c.remote ?? "",
      repoDir: c.repoDir ?? "",
      projectPath: c.projectPath ?? "",
      projectId: c.projectId ?? "",
      pullOnly: c.pullOnly === true,
      attachments: c.attachments === true,
      attachmentsRetentionDays: clampRetentionDays(c.attachmentsRetentionDays),
      blankQuarantineHours: clampBlankQuarantineHours(c.blankQuarantineHours),
      // A4: уведомления об ошибках синхронизации (default true).
      alertsNotify: c.alerts?.notify !== false,
      autoUpdate: c.autoUpdate === true,
      // Секреты не приходят из /state: поля пустые, флаг — «есть в сейфе».
      yandexToken: "",
      yandexTokenStored: c.yandexTokenStored === true,
      yandexPath: c.yandexPath ?? "dsh-sync",
      webdavLogin: c.webdavLogin ?? "",
      webdavPassword: "",
      webdavPasswordStored: c.webdavPasswordStored === true,
      webdavPath: c.webdavPath ?? "dsh-sync",
      secondaryBackend: saved.backend ?? live.backend ?? "none",
      secondaryRemote: saved.remote ?? "",
      secondaryLogin: saved.webdavLogin ?? "",
      secondaryPassword: "",
      secondaryPasswordStored: saved.passwordStored === true,
      secondaryPath: saved.webdavPath ?? live.webdavPath ?? "dsh-sync",
      secondaryFolder: saved.folderDir ?? live.folderDir ?? "",
      useExternal: c.useExternal !== false
    };
  }
  function clampRetentionDays(value, fallback = ATTACHMENTS_RETENTION_DEFAULT_DAYS) {
    const base = Number.isFinite(Number(fallback)) ? Math.min(ATTACHMENTS_RETENTION_MAX_DAYS, Math.max(0, Math.trunc(Number(fallback)))) : ATTACHMENTS_RETENTION_DEFAULT_DAYS;
    if (value === void 0 || value === null) return base;
    if (typeof value === "string" && value.trim() === "") return base;
    const days = Number(value);
    if (!Number.isFinite(days)) return base;
    return Math.min(ATTACHMENTS_RETENTION_MAX_DAYS, Math.max(0, Math.trunc(days)));
  }
  function clampBlankQuarantineHours(value, fallback = BLANK_QUARANTINE_DEFAULT_HOURS) {
    const base = Number.isFinite(Number(fallback)) ? Math.min(BLANK_QUARANTINE_MAX_HOURS, Math.max(0, Math.trunc(Number(fallback)))) : BLANK_QUARANTINE_DEFAULT_HOURS;
    if (value === void 0 || value === null) return base;
    if (typeof value === "string" && value.trim() === "") return base;
    const hours = Number(value);
    if (!Number.isFinite(hours)) return base;
    return Math.min(BLANK_QUARANTINE_MAX_HOURS, Math.max(0, Math.trunc(hours)));
  }
  function megabytesText(bytes) {
    return `${(Number(bytes ?? 0) / 1024 / 1024).toFixed(1).replace(".", ",")} МБ`;
  }
  function shortReserveFile(rel) {
    const text = String(rel ?? "");
    const parts = text.split("/").filter((part) => part !== "");
    if (parts.length <= 2) return text;
    return `…/${parts.slice(-2).join("/")}`;
  }
  function redactPrivacyAddress(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (text === "") return "";
    try {
      const url = new URL(text);
      if (url.protocol === "http:" || url.protocol === "https:") {
        url.username = "";
        url.password = "";
        url.search = "";
        url.hash = "";
        return url.toString().replace(/\/$/, "");
      }
    } catch {
    }
    return text;
  }
  function privacyFactsOf(data) {
    const cfg = data?.config;
    if (cfg === null || cfg === void 0 || typeof cfg !== "object") {
      return { loading: true, configured: false, primary: "", secondary: "", secondaryConfigured: false, attachments: false, profile: false, workspace: false };
    }
    const backend = cfg.backend ?? "git";
    let primary = "";
    let primaryConfigured = false;
    if (backend === "folder") {
      primary = typeof cfg.repoDir === "string" && cfg.repoDir.trim() !== "" ? `облачная папка: ${cfg.repoDir}` : "";
      primaryConfigured = primary !== "";
    } else if (backend === "webdav") {
      primary = `Яндекс.Диск (WebDAV)${cfg.webdavPath ? ` /${cfg.webdavPath}` : ""}`;
      primaryConfigured = Boolean(cfg.webdavLogin) || cfg.webdavPasswordStored === true;
    } else if (backend === "yandex") {
      primary = `Яндекс.Диск (API)${cfg.yandexPath ? ` /${cfg.yandexPath}` : ""}`;
      primaryConfigured = cfg.yandexTokenStored === true;
    } else {
      const remote = redactPrivacyAddress(cfg.remote);
      primaryConfigured = remote !== "";
      primary = remote !== "" ? `Git: ${remote}` : data?.ready === true && cfg.repoDir ? `локальный Git-репозиторий: ${cfg.repoDir}` : "";
    }
    const secondary = cfg.secondary;
    const secondaryBackend = secondary?.backend ?? "none";
    let secondaryLabel = "";
    if (secondaryBackend === "folder") secondaryLabel = `папка: ${secondary?.folderDir ?? ""}`.trim();
    else if (secondaryBackend === "git") secondaryLabel = `Git: ${redactPrivacyAddress(secondary?.remote) || secondary?.repoDir || ""}`.trim();
    else if (secondaryBackend === "webdav") secondaryLabel = "Яндекс.Диск (WebDAV)";
    else if (secondaryBackend === "yandex") secondaryLabel = "Яндекс.Диск (API)";
    const secondaryConfigured = secondaryBackend !== "none" && secondaryLabel !== "";
    return {
      loading: false,
      configured: primaryConfigured || secondaryConfigured,
      primary,
      secondary: secondaryLabel,
      secondaryConfigured,
      attachments: cfg.attachments === true,
      profile: cfg.profile?.enabled !== false,
      workspace: cfg.workspace?.enabled !== false
    };
  }
  function makeSyncCard({ h, React, S, CollapsedItem, useSnapshot, themeScheme, lastErrorLine, outboxCount, SessionGroupsCounter, ProfileLayerSection, SessionModesSection, SessionRulesPanel, Card, Collapsible, PlanBucket, ReserveStatusBadge, SaveBadge, SaveRow, SectionAccordion, SyncProgress, ConflictsSection, t, publish, refresh, run, runPlan, save, setAutoSync, refreshOnboarding, runOnboardingAction, copyOnboardingCommand, cardHooks, labels }) {
    const ManualSyncCard = makeManualSyncCard({ h, S, Card, useSnapshot, run, runPlan, useState: React.useState });
    function ReserveProgress({ init, status, busy, onCancel }) {
      const progress = init?.progress ?? null;
      const running = init?.running === true || status?.running === true;
      const totals = status?.totals ?? progress?.totals ?? null;
      const failedNow = status?.ok === false && running !== true;
      const report = status?.scope === "secondary-init" || totals !== null;
      if (running !== true && report !== true && failedNow !== true) return null;
      const filesTotal = Number(progress?.filesTotal ?? totals?.files ?? 0);
      const filesDone = Number(progress?.filesDone ?? (totals ? Number(totals.downloaded ?? 0) + Number(totals.skipped ?? 0) : 0));
      const dirsDone = Number(progress?.directoriesDone ?? 0);
      const listing = filesTotal === 0 && (progress?.phase === "listing" || progress?.phase === "starting" || dirsDone > 0);
      const bytesTotal = Number(progress?.bytesTotal ?? totals?.bytes ?? 0);
      const bytesDone = Number(progress?.bytesDone ?? (running === true ? 0 : Number(totals?.bytes ?? 0)));
      const percent = Math.max(0, Math.min(100, Math.round(Number(
        progress?.percent ?? status?.percent ?? (running === true ? 0 : 100)
      ))));
      const phase = String(progress?.phase ?? status?.phase ?? (running === true ? "download" : "done"));
      const phaseLabel = labels.labelOf("reservePhases", phase);
      const currentFile = typeof progress?.currentFile === "string" ? progress.currentFile : "";
      const currentDirectory = typeof progress?.currentDirectory === "string" ? progress.currentDirectory : "";
      const cancelRequested = init?.cancelRequested === true;
      const file = typeof status?.file === "string" ? status.file : "";
      const hint = typeof status?.hint === "string" && status.hint !== "" ? status.hint : "";
      const failText = failedNow ? `${status?.message || "полная сверка резерва не удалась"}${file !== "" ? ` Файл: ${file}.` : ""}${hint !== "" ? ` ${hint}` : ""}` : "";
      const counts = totals !== null ? `скачано: ${Number(totals.downloaded ?? 0)} · пропущено: ${Number(totals.skipped ?? 0)}${Number(totals.failed ?? 0) > 0 ? ` · ошибок: ${Number(totals.failed)}` : ""}` : "";
      return h(
        "div",
        {
          className: "dshs-reserve-progress",
          "data-state": running === true ? "running" : failedNow ? "error" : "done"
        },
        h(
          "div",
          { className: "dshs-reserve-progress-head" },
          h("span", { className: "dshs-reserve-progress-title" }, running === true ? "Полная сверка резерва" : "Сверка резерва завершена"),
          h(
            "span",
            { className: "dshs-reserve-progress-count" },
            running === true && listing ? `проверено папок: ${dirsDone}` : `${filesDone} из ${filesTotal} файлов`
          )
        ),
        h(
          "div",
          {
            className: "dshs-reserve-progress-track",
            role: "progressbar",
            "aria-valuemin": "0",
            "aria-valuemax": "100",
            "aria-valuenow": String(percent),
            "aria-label": "Прогресс полной сверки резерва"
          },
          h("span", { className: "dshs-reserve-progress-fill", style: { width: `${percent}%` } })
        ),
        h(
          "span",
          { className: "dshs-reserve-progress-meta" },
          `${megabytesText(bytesDone)} из ${megabytesText(bytesTotal)} · ${percent}%${phaseLabel !== "" ? ` · ${phaseLabel}` : ""}`
        ),
        running === true && currentFile !== "" ? h("span", { className: "dshs-reserve-progress-file", title: currentFile }, `сейчас: ${shortReserveFile(currentFile)}`) : running === true && currentDirectory !== "" ? h("span", { className: "dshs-reserve-progress-file", title: currentDirectory }, `сейчас: ${shortReserveFile(currentDirectory)}`) : null,
        running !== true && counts !== "" ? h("span", { className: "dshs-reserve-progress-file" }, counts) : null,
        failText !== "" ? h("span", { className: "dshs-reserve-progress-error" }, failText) : null,
        running === true ? h(
          "div",
          { className: "dshs-reserve-progress-actions" },
          h(
            "button",
            {
              type: "button",
              className: "dshs-reserve-cancel",
              style: S.buttonSmall,
              disabled: busy === true && cancelRequested === true,
              title: "Остановить скачивание: уже скачанное останется, следующий запуск продолжит с места остановки",
              onClick: () => {
                if (typeof onCancel === "function") onCancel();
              }
            },
            cancelRequested === true ? "Отмена…" : "Отменить"
          )
        ) : null
      );
    }
    const ONBOARDING_TONE_STYLES = {
      ok: { background: "rgba(47,158,68,0.14)", border: "1px solid rgba(47,158,68,0.45)", color: "var(--dsw-alias-state-success-primary, #2f9e44)" },
      warn: { background: "rgba(247,190,76,0.16)", border: "1px solid rgba(247,190,76,0.5)", color: "var(--dsw-alias-state-warn-primary, #b36b00)" },
      error: { background: "rgba(209,36,47,0.14)", border: "1px solid rgba(209,36,47,0.5)", color: "var(--dsw-alias-state-error-primary, #d1242f)" },
      muted: { background: "rgba(128,128,128,0.14)", border: "1px solid rgba(128,128,128,0.4)", color: "inherit" }
    };
    const stepsWord = (count) => {
      const value = Math.abs(Number(count) || 0) % 100;
      const last = value % 10;
      if (value >= 11 && value <= 14) return "шагов";
      if (last === 1) return "шаг";
      if (last >= 2 && last <= 4) return "шага";
      return "шагов";
    };
    const onboardingToneStyle = (status) => ONBOARDING_TONE_STYLES[labels.toneOf("onboardingStatuses", status) || "muted"] ?? ONBOARDING_TONE_STYLES.muted;
    function OnboardingBadge({ status }) {
      const code = typeof status === "string" && status !== "" ? status : "todo";
      return h("span", {
        className: "dshs-onboarding-badge",
        "data-status": code,
        style: onboardingToneStyle(code)
      }, labels.labelOf("onboardingStatuses", code));
    }
    function OnboardingChip({ open, summary }) {
      const data = summary ?? null;
      const count = Math.max(0, Number(data?.count ?? 0) || 0);
      const ready = data?.ready === true && count === 0;
      const label = ready ? "Всё готово" : count > 0 ? `Это новое устройство? ${count} ${stepsWord(count)}` : "Это новое устройство?";
      const readyTone = ready ? {
        background: "rgba(47,158,68,0.1)",
        border: "1px solid rgba(47,158,68,0.5)",
        color: "var(--dsw-alias-state-success-primary, #2f9e44)"
      } : {};
      return h("button", {
        type: "button",
        className: "dshs-onboarding-chip",
        "data-ready": ready ? "true" : "false",
        "data-count": String(count),
        "aria-expanded": open === true ? "true" : "false",
        title: ready ? "Все шаги нового устройства выполнены" : "Открыть проверку нового устройства",
        // Кнопка — из общей системы (32 px, radius 10, 600/12.5), только
        // компактнее по горизонтали: чип стоит в шапке карточки.
        style: { ...S.buttonSmall, padding: "0 12px", ...readyTone },
        onClick: () => {
          const next = open !== true;
          publish({ onboardingOpen: next, onboardingNotice: "", onboardingError: "" });
          if (next) void refreshOnboarding();
        }
      }, ready ? "✓ " : "", label, open === true ? " ▴" : " ▾");
    }
    function OnboardingActionButton({ action, busy, confirm }) {
      if (action === null || action === void 0) return null;
      const awaiting = action.route === "local-only-migration" && confirm === action.route;
      return h(
        "button",
        {
          type: "button",
          style: S.buttonSmall,
          disabled: busy === true,
          "data-confirm": awaiting ? "true" : "false",
          onClick: () => void runOnboardingAction(action.route)
        },
        awaiting ? "Подтвердить удаление копий" : action.label ?? "Выполнить"
      );
    }
    function OnboardingStep({ step, busy, confirm }) {
      return h(
        "div",
        { className: "dshs-onboarding-step", "data-step": step.id, "data-status": step.status },
        h(OnboardingBadge, { status: step.status }),
        h(
          "div",
          { className: "dshs-onboarding-step-text" },
          h("span", { className: "dshs-onboarding-step-title" }, step.title),
          step.detail ? h("span", { className: "dshs-onboarding-step-detail" }, step.detail) : null
        ),
        h(OnboardingActionButton, { action: step.action, busy, confirm })
      );
    }
    function SandboxBlock({ sandbox }) {
      const value = sandbox ?? {
        status: "unknown",
        label: "Песочница: состояние неизвестно",
        detail: "Версия DSH не отдаёт политику файловой песочницы.",
        allowed: [],
        denied: [],
        approvals: ""
      };
      const allowed = Array.isArray(value.allowed) ? value.allowed : [];
      const denied = Array.isArray(value.denied) ? value.denied : [];
      return h(
        "div",
        { className: "dshs-onboarding-block", "data-status": value.status, "data-sandbox": value.status },
        h("div", { className: "dshs-onboarding-block-title" }, value.label),
        value.detail ? h("div", { className: "dshs-onboarding-step-detail" }, value.detail) : null,
        allowed.length > 0 || denied.length > 0 ? h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 } },
          allowed.length > 0 ? h(
            "div",
            null,
            h("span", { style: S.label }, "Разрешено"),
            h("ul", { className: "dshs-onboarding-list" }, ...allowed.map((item, index) => h("li", { key: `a${index}`, className: "dshs-onboarding-allow" }, item)))
          ) : null,
          denied.length > 0 ? h(
            "div",
            null,
            h("span", { style: S.label }, "Запрещено"),
            h("ul", { className: "dshs-onboarding-list" }, ...denied.map((item, index) => h("li", { key: `d${index}`, className: "dshs-onboarding-deny" }, item)))
          ) : null
        ) : null,
        value.approvals ? h("div", { className: "dshs-onboarding-step-detail" }, value.approvals) : null
      );
    }
    function SecretsBlock({ secrets, busy }) {
      const list = Array.isArray(secrets) ? secrets : [];
      return h(
        "div",
        { className: "dshs-onboarding-block", "data-secrets": String(list.length) },
        h("div", { className: "dshs-onboarding-block-title" }, "Секреты"),
        h("div", { className: "dshs-onboarding-step-detail" }, "Значения хранятся в credential store DSH и в браузер не передаются — здесь только «есть/нет»."),
        ...list.map((secret) => h(
          "div",
          { key: secret.id, className: "dshs-secret-row", "data-secret": secret.id, "data-present": secret.present === true ? "true" : "false" },
          h("span", {
            style: {
              ...S.dot,
              background: secret.present === true ? "var(--dsw-alias-state-success-primary, #2f9e44)" : "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))"
            }
          }),
          h("span", { style: { fontWeight: 600 } }, secret.title),
          h("span", { style: { ...S.meta, overflowWrap: "anywhere" } }, secret.ref),
          h("span", { style: secret.present === true ? S.ok : S.note }, secret.present === true ? "есть" : "нет"),
          h("span", { style: S.hint }, secret.purpose)
        )),
        h(
          "button",
          { type: "button", style: S.buttonSmall, disabled: busy === true, onClick: () => void runOnboardingAction("refresh") },
          busy === true ? "Проверка…" : "Проверить"
        )
      );
    }
    function OnboardingCommands({ commands }) {
      const list = Array.isArray(commands) ? commands : [];
      if (list.length === 0) return null;
      return h(
        "div",
        { className: "dshs-onboarding-block" },
        h("div", { className: "dshs-onboarding-block-title" }, "Git-команды для нового устройства"),
        h("div", { className: "dshs-onboarding-step-detail" }, "Скопируйте и выполните в терминале. Токен в команды не подставляется."),
        h(
          "div",
          { className: "dshs-onboarding-commands" },
          ...list.map((item, index) => h(
            "div",
            { key: `cmd${index}`, className: "dshs-onboarding-command" },
            h("code", null, item.command),
            h(
              "button",
              { type: "button", style: S.buttonSmall, onClick: () => void copyOnboardingCommand(item.command) },
              "Копировать"
            )
          ))
        )
      );
    }
    function OnboardingCard({ data, busy, error, notice, confirm }) {
      const report = data ?? null;
      const steps = Array.isArray(report?.steps) ? report.steps : [];
      const okCount = steps.filter((step) => step.status === "ok").length;
      const counts = report === null ? null : [
        ["fail", report.fail, "ошибок"],
        ["warn", report.warn, "внимание"],
        ["todo", report.todo, "не настроено"]
      ].filter(([, value]) => Number(value ?? 0) > 0);
      return h(
        Card,
        {
          title: "Это новое устройство",
          hint: "Проверка нового компьютера: инструменты, версия DSH, секреты, профиль, синхронизация и рабочие пространства. Значения секретов не показываются — только «есть/нет».",
          meta: h(
            "span",
            { className: "dshs-groups-counter" },
            report === null ? "шаги не загружены" : `готово ${okCount} из ${steps.length}`
          )
        },
        h(
          "div",
          { className: "dshs-onboarding-top", style: S.buttons },
          h(
            "button",
            {
              type: "button",
              className: "dshs-btn-primary",
              style: S.primary,
              disabled: busy === true,
              onClick: () => void runOnboardingAction("refresh")
            },
            busy === true ? "Проверка…" : "Проверить"
          ),
          h(
            "button",
            { type: "button", style: S.buttonSmall, onClick: () => publish({ onboardingOpen: false }) },
            "Свернуть"
          ),
          report !== null ? h("span", { style: S.meta }, `версия DSH: ${report.version?.current || "неизвестна"} (нужна ${report.version?.min ?? "0.2.3-alpha.2"}+)`) : null
        ),
        error ? h("div", { style: S.error }, error) : null,
        notice ? h("div", { style: S.ok }, notice) : null,
        report === null ? h("span", { style: S.hint }, busy === true ? "Собираем шаги нового устройства…" : "Шаги ещё не загружены — нажмите «Проверить».") : h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 } },
          counts !== null && counts.length > 0 ? h(
            "div",
            { style: S.buttons },
            ...counts.map(([status, value, label]) => h(
              "span",
              { key: status, className: "dshs-onboarding-badge", "data-status": status, style: onboardingToneStyle(status) },
              `${label}: ${value}`
            ))
          ) : h("span", { style: S.ok }, report.ready === true ? "Все обязательные шаги выполнены." : "Шаги требуют внимания."),
          h(
            "div",
            { className: "dshs-onboarding-steps", "data-count": String(steps.length) },
            ...steps.map((step) => h(OnboardingStep, { key: step.id, step, busy: busy === true, confirm: confirm ?? "" }))
          ),
          h(SandboxBlock, { sandbox: report.sandbox }),
          h(SecretsBlock, { secrets: report.secrets, busy: busy === true }),
          h(OnboardingCommands, { commands: report.commands }),
          h("span", { style: S.hint }, "Данные собраны на этом устройстве: сеть используется только для проверки репозитория. Секреты читаются как «есть/нет» и в браузер не попадают.")
        )
      );
    }
    function DangerConfirm({ label, onCancel, className, children }) {
      const ref = React.useRef(null);
      React.useEffect(() => {
        const node = ref.current;
        const previous = typeof document !== "undefined" ? document.activeElement : null;
        const selector = 'button:not(:disabled), input:not(:disabled), [href], [tabindex="0"]';
        try {
          const first = node && typeof node.querySelector === "function" ? node.querySelector(selector) : null;
          (first ?? node)?.focus?.({ preventScroll: true });
        } catch {
        }
        const onKeyDown = (event) => {
          if (event.key === "Escape") {
            event.preventDefault?.();
            if (typeof onCancel === "function") onCancel();
            return;
          }
          if (event.key !== "Tab" || !node || typeof node.querySelectorAll !== "function") return;
          const items = [...node.querySelectorAll(selector)].filter((el) => !el.closest?.("[hidden]"));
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
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
          document.removeEventListener("keydown", onKeyDown, true);
          try {
            if (previous && previous.isConnected !== false && typeof previous.focus === "function") {
              previous.focus({ preventScroll: true });
            }
          } catch {
          }
        };
      }, []);
      return h(
        "div",
        {
          ref,
          className: `dshs-danger-confirm${typeof className === "string" && className !== "" ? ` ${className}` : ""}`,
          role: "alertdialog",
          "aria-modal": "true",
          "aria-label": label,
          "aria-live": "assertive",
          tabIndex: -1,
          style: { display: "flex", flexDirection: "column", gap: 8, minWidth: 0, outline: "none" }
        },
        children
      );
    }
    function ArchiveSection() {
      const [exportPath, setExportPath] = React.useState("");
      const [importPath, setImportPath] = React.useState("");
      const [passphrase, setPassphrase] = React.useState("");
      const [busy, setBusy] = React.useState("");
      const [exportNote, setExportNote] = React.useState(null);
      const [importNote, setImportNote] = React.useState(null);
      const [check, setCheck] = React.useState(null);
      const errorText = (error) => error instanceof Error ? error.message : String(error);
      const message = (note) => {
        if (note === null) return null;
        const color = note.tone === "error" ? "var(--dsw-alias-state-error-primary, #d1242f)" : note.tone === "ok" ? "var(--dsw-alias-state-success-primary, #2f9e44)" : void 0;
        return h(
          "div",
          {
            role: note.tone === "error" ? "alert" : "status",
            "aria-live": "polite",
            style: { ...S.note, color, whiteSpace: "pre-wrap", overflowWrap: "anywhere", minWidth: 0 }
          },
          note.text,
          note.sub ? h("span", { style: { ...S.hint, display: "block", overflowWrap: "anywhere" } }, note.sub) : null
        );
      };
      const handleExport = async () => {
        if (busy !== "") return;
        setBusy("export");
        setExportNote(null);
        try {
          const result = await post(ARCHIVE_EXPORT_PATH, { outPath: exportPath.trim(), passphrase }, { timeoutMs: TIMEOUT_RUN_MS });
          if (result?.ok !== true) {
            setExportNote({ tone: "error", text: result?.message || "Не удалось собрать архив." });
            return;
          }
          setExportPath(result.path || exportPath);
          setImportPath(result.path || "");
          setCheck(null);
          setImportNote(null);
          const missing = Number(result.attachmentMissing ?? 0);
          setExportNote({
            tone: "ok",
            text: `Архив готов: ${result.path}`,
            sub: `${result.encrypted === true ? "Архив зашифрован (AES-256-GCM). " : "Архив не зашифрован. "}Сессий: ${result.sessions}, вложений: ${result.attachments}, файлов: ${result.files}, размер: ${formatBytesShort(result.archiveBytes)}${missing > 0 ? `; не найдено вложений: ${missing}` : ""}.`
          });
        } catch (error) {
          setExportNote({ tone: "error", text: errorText(error) });
        } finally {
          setBusy("");
        }
      };
      const handleCheck = async () => {
        if (busy !== "") return;
        const archivePath = importPath.trim();
        if (archivePath === "") {
          setImportNote({ tone: "error", text: "Укажите путь к архиву." });
          return;
        }
        setBusy("check");
        setImportNote(null);
        setCheck(null);
        try {
          const result = await post(ARCHIVE_IMPORT_PATH, { archivePath, apply: false, passphrase }, { timeoutMs: TIMEOUT_RUN_MS });
          if (result?.ok !== true) {
            const problems = Array.isArray(result?.problems) && result.problems.length > 0 ? result.problems.join("\n") : "";
            setImportNote({ tone: "error", text: result?.message || "Архив не прошёл проверку.", sub: problems });
            return;
          }
          setCheck(result);
          const counts = result.manifest?.counts ?? null;
          const parts = [];
          if (counts) parts.push(`В архиве: сессий ${counts.sessions}, вложений ${counts.attachments}, файлов ${counts.files}, размер ${formatBytesShort(counts.bytes)}.`);
          parts.push(`Будет записано файлов: ${result.plannedWrites}; уже существуют и будут пропущены: ${result.skippedExisting}.`);
          const sub = [];
          if (result.workspaceSkipped) sub.push("Текущий workspace.json не будет заменён: версия из архива сохранится рядом как workspace.from-archive.json.");
          if (Number(result.manifest?.missingAttachments ?? 0) > 0) sub.push(`В архиве не хватало вложений: ${result.manifest.missingAttachments}.`);
          setImportNote({ tone: "ok", text: `Проверка пройдена. ${parts.join(" ")}`, sub: sub.join(" ") });
        } catch (error) {
          setImportNote({ tone: "error", text: errorText(error) });
        } finally {
          setBusy("");
        }
      };
      const handleApply = async () => {
        if (busy !== "" || check?.ok !== true || check.applied === true) return;
        setBusy("apply");
        setImportNote(null);
        try {
          const result = await post(ARCHIVE_IMPORT_PATH, { archivePath: importPath.trim(), apply: true, passphrase }, { timeoutMs: TIMEOUT_RUN_MS });
          if (result?.ok !== true) {
            const stopped = Number(result?.written ?? 0);
            setImportNote({
              tone: "error",
              text: result?.message || "Восстановление не выполнено.",
              sub: stopped > 0 ? `Успело записаться файлов: ${stopped}. Проверьте сообщение и при необходимости повторите проверку и восстановление.` : ""
            });
            return;
          }
          setCheck((current) => current ? { ...current, applied: true } : current);
          setPassphrase("");
          const sub = ["Перезапустите DSH, чтобы восстановленные сессии и вложения появились в интерфейсе."];
          if (result.workspaceSkipped) sub.push("Текущий workspace.json не заменён; версия из архива сохранена рядом как workspace.from-archive.json.");
          if (typeof result.workspaceAlternate === "string" && result.workspaceAlternate !== "") sub.push(`Файл из архива: ${result.workspaceAlternate}`);
          setImportNote({
            tone: "ok",
            text: `Восстановление выполнено: записано файлов ${result.written}, пропущено существующих ${result.skippedExisting}.`,
            sub: sub.join(" ")
          });
        } catch (error) {
          setImportNote({ tone: "error", text: errorText(error) });
        } finally {
          setBusy("");
        }
      };
      const fieldStyle = { ...S.input, colorScheme: themeScheme(), width: "100%", boxSizing: "border-box", minWidth: 0 };
      const rowStyle = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end", minWidth: 0 };
      const fieldWrap = S.field;
      const canApply = check?.ok === true && check.applied !== true;
      return h(
        "div",
        { className: "dshs-archive", style: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 } },
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 } },
          h(
            "label",
            { style: fieldWrap },
            h("span", { style: S.label }, "Куда сохранить архив (необязательно)"),
            h("input", {
              className: "dshs-archive-export-path",
              style: fieldStyle,
              type: "text",
              value: exportPath,
              placeholder: "по умолчанию: папка DSH / dsh-sync / exports / dsh-sessions-export-….zip",
              disabled: busy !== "",
              onChange: (event) => setExportPath(event.target.value),
              "aria-label": "Путь для сохранения архива"
            })
          ),
          h(
            "label",
            { style: fieldWrap },
            h("span", { style: S.label }, "Пароль архива (необязательно)"),
            h("input", {
              className: "dshs-archive-passphrase",
              style: fieldStyle,
              type: "password",
              value: passphrase,
              autoComplete: "new-password",
              placeholder: "если задан — ZIP шифруется AES-256-GCM; пароль не сохраняется",
              disabled: busy !== "",
              onChange: (event) => {
                setPassphrase(event.target.value);
                setCheck(null);
                setImportNote(null);
              },
              "aria-label": "Пароль архива (необязательно)"
            })
          ),
          h(
            "div",
            { style: rowStyle },
            h(
              "button",
              {
                type: "button",
                className: "dshs-btn-primary dshs-archive-export",
                style: S.primary,
                disabled: busy !== "",
                onClick: () => void handleExport()
              },
              busy === "export" ? "Собираем архив…" : "Забрать всё"
            ),
            h("span", { style: S.hint }, "Один ZIP: сессии, нужные вложения и профиль. Остановите синхронизацию на время экспорта.")
          ),
          message(exportNote)
        ),
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0, borderTop: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))", paddingTop: 10 } },
          h(
            "label",
            { style: fieldWrap },
            h("span", { style: S.label }, "Путь к архиву для восстановления"),
            h("input", {
              className: "dshs-archive-import-path",
              style: fieldStyle,
              type: "text",
              value: importPath,
              placeholder: "вставьте путь к ZIP; после экспорта он подставится сам",
              disabled: busy !== "",
              onChange: (event) => {
                setImportPath(event.target.value);
                setCheck(null);
                setImportNote(null);
              },
              "aria-label": "Путь к архиву для восстановления"
            })
          ),
          h(
            "div",
            { style: rowStyle },
            h(
              "button",
              {
                type: "button",
                className: "dshs-archive-check",
                style: S.button,
                disabled: busy !== "" || importPath.trim() === "",
                onClick: () => void handleCheck()
              },
              busy === "check" ? "Проверяем архив…" : "Проверить архив"
            ),
            canApply ? h(
              "button",
              {
                type: "button",
                className: "dshs-btn-primary dshs-archive-apply",
                style: S.primary,
                disabled: busy !== "",
                onClick: () => void handleApply()
              },
              busy === "apply" ? "Восстанавливаем…" : "Восстановить"
            ) : null,
            h("span", { style: S.hint }, "Проверка ничего не меняет. Восстановление пишет только отсутствующие файлы в текущий DSH; существующие не перезаписываются.")
          ),
          message(importNote)
        )
      );
    }
    function SyncCard(props) {
      const view = props?.view;
      const state = useSnapshot();
      const data = state.data;
      const [update, setUpdate] = React.useState(cardHooks.update());
      const [updateNote, setUpdateNote] = React.useState("");
      const [probe, setProbe] = React.useState(null);
      const [localTab, setLocalTab] = React.useState("overview");
      const [tabMount] = React.useState(() => ({ current: false }));
      const [secondaryProbe, setSecondaryProbe] = React.useState(null);
      const [draft, setDraft] = React.useState(() => ({ backend: "git", branch: "main", remote: "", repoDir: "", yandexToken: "", yandexPath: "dsh-sync", webdavLogin: "", webdavPassword: "", webdavPath: "dsh-sync", secondaryBackend: "none", secondaryRemote: "", secondaryLogin: "", secondaryPassword: "", secondaryPath: "dsh-sync", secondaryFolder: "", projectPath: "", projectId: "", pullOnly: false, attachments: false, attachmentsRetentionDays: ATTACHMENTS_RETENTION_DEFAULT_DAYS, blankQuarantineHours: BLANK_QUARANTINE_DEFAULT_HOURS, alertsNotify: true, autoUpdate: false, useExternal: true, ...cardHooks.draft() ?? {} }));
      const [touched, setTouched] = React.useState(cardHooks.touched());
      React.useEffect(() => {
        let alive = true;
        fetch(UPDATE_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: "{}"
        }).then((response) => response.json()).then((payload) => {
          if (alive && payload?.ok === true) setUpdate(payload);
        }).catch(() => {
        });
        return () => {
          alive = false;
        };
      }, []);
      const applyUpdate = async () => {
        setUpdateNote("Обновляем…");
        try {
          const response = await fetch(UPDATE_APPLY_PATH, {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: "{}"
          });
          const payload = await response.json();
          setUpdateNote(payload?.ok === true ? "Обновление запущено. Перезапустите DSH." : payload?.message ?? "не удалось запустить обновление");
        } catch (error) {
          setUpdateNote(String(error?.message ?? error));
        }
      };
      React.useEffect(() => {
        void refresh();
      }, []);
      React.useEffect(() => {
        if (!tabMount.current) {
          tabMount.current = true;
          if (state.syncTab) publish({ syncTab: "", syncFocus: "" });
          return void 0;
        }
        if (!state.syncTab || !TABS.some((item) => item.id === state.syncTab)) return void 0;
        setLocalTab(state.syncTab);
        if (!state.syncFocus) return void 0;
        const timer = setTimeout(() => {
          try {
            const node = document.getElementById(state.syncFocus === "conflicts" ? "dshs-sync-conflicts" : "dshs-sync-alert");
            if (node) {
              node.focus?.({ preventScroll: true });
              node.scrollIntoView?.({ block: "nearest" });
            }
          } catch {
          }
          publish({ syncFocus: "" });
        }, 30);
        return () => clearTimeout(timer);
      }, [state.syncTab, state.syncFocus]);
      React.useEffect(() => {
        if (data?.config === void 0 || touched) return;
        setDraft(draftFromConfig(data.config, data));
      }, [data?.config?.remote, data?.config?.branch, data?.config?.backend, data?.config?.projectPath, data?.config?.projectId, data?.config?.pullOnly, data?.config?.attachments, data?.config?.attachmentsRetentionDays, data?.config?.blankQuarantineHours, data?.config?.alerts?.notify, data?.config?.useExternal, data?.config?.webdavLogin, data?.config?.webdavPath, data?.config?.yandexPath, data?.config?.webdavPasswordStored, data?.config?.yandexTokenStored, touched]);
      if (view === "summary") {
        const status2 = data?.status;
        const ready = data?.ready === true;
        const last2 = data?.lastRun;
        return h(
          "span",
          { style: { display: "inline-flex", gap: 8, alignItems: "center", fontSize: 12.5 } },
          h("span", null, t("title")),
          h(
            "span",
            { style: { ...S.badge, background: ready ? "rgba(40,150,80,0.16)" : "rgba(200,140,0,0.16)" } },
            ready ? "готово" : state.loading ? "проверка…" : "не настроено"
          ),
          status2 ? h("span", { style: S.meta }, `${status2.local}/${status2.mirror}`) : null,
          last2 ? h("span", { style: S.meta }, new Date(last2.at).toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit" })) : null,
          update?.status === "behind" ? h("span", { style: { ...S.badge, background: "rgba(200,140,0,0.18)" } }, `обновление: ${shortSha(update.installed)} → ${shortSha(update.latest)}`) : null
        );
      }
      const set = (patch) => {
        setTouched(true);
        setDraft((current) => ({ ...current, ...patch }));
      };
      const createRepo = async () => {
        publish({ busy: "create", notice: "", error: "" });
        try {
          const result = await post(CREATE_REPO_PATH, {});
          if (result?.ok === true) {
            setDraft((current) => ({ ...current, remote: result.remote ?? current.remote }));
            setTouched(true);
            publish({ busy: "", notice: result.message ?? "Репозиторий готов" });
            await run("sync");
          } else {
            publish({ busy: "", error: result?.message ?? "Не удалось создать репозиторий" });
          }
        } catch (error) {
          publish({ busy: "", error: explain(error) });
        }
      };
      const checkYandex = async () => {
        setProbe({ ok: false, text: "Проверяю доступ…" });
        publish({ busy: "yandex", notice: "", error: "" });
        try {
          const result = await post("/api/dsh-sync/yandex-check", {
            backend: draft.backend,
            yandexToken: draft.yandexToken,
            yandexPath: draft.yandexPath,
            webdavLogin: draft.webdavLogin,
            webdavPassword: draft.webdavPassword,
            webdavPath: draft.webdavPath
          });
          if (result?.ok === true) {
            setProbe({ ok: true, text: result.message ?? "Доступ к Диску подтверждён" });
            publish({ busy: "", notice: "", error: "" });
          } else {
            setProbe({ ok: false, text: result?.message ?? "Не удалось войти в Яндекс.Диск" });
            publish({ busy: "", notice: "", error: "" });
          }
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          setProbe({ ok: false, text: text.includes("404") ? "Маршрут проверки недоступен — перезапустите DSH" : text });
          publish({ busy: "", notice: "", error: "" });
        }
      };
      const copyDiagnostics = async () => {
        publish({ busy: "diag", notice: "", error: "" });
        try {
          const result = await post(DIAG_PATH, {});
          if (result?.ok !== true) {
            publish({ busy: "", error: result?.message ?? "Не удалось собрать диагностику" });
            return;
          }
          try {
            await navigator.clipboard.writeText(result.report);
            publish({ busy: "", notice: "Диагностика скопирована в буфер обмена" });
          } catch {
            publish({ busy: "", notice: result.report.slice(0, 4e3) });
          }
        } catch (error) {
          publish({ busy: "", error: explain(error) });
        }
      };
      const compareSecondaryLight = async () => {
        setSecondaryProbe(null);
        publish({ busy: "secondary-probe", notice: "", error: "" });
        try {
          const result = await post(SECONDARY_PROBE_PATH, {});
          setSecondaryProbe(result);
          if (result?.ok === true) {
            publish({ busy: "", notice: result.message || "Лёгкая сверка выполнена: логи не скачивались." });
          } else {
            const hint = typeof result?.hint === "string" && result.hint !== "" ? result.hint : reserveErrorText(result);
            publish({ busy: "", error: hint });
          }
          await refresh();
        } catch (error) {
          publish({ busy: "", error: `Сверка резерва не удалась: ${explain(error)}` });
        }
      };
      const syncSecondaryFull = async () => {
        publish({ busy: "secondary-init", notice: "", error: "" });
        try {
          const result = await post(SECONDARY_INIT_PATH, {});
          if (result?.ok === true && result?.running === true) {
            publish({
              busy: "secondary-init",
              notice: result.message ?? "Полная сверка запущена в фоне — прогресс виден в карточке «Резервный канал»",
              error: ""
            });
            await refresh();
            return;
          }
          if (result?.ok === true) {
            const totals = result?.totals ?? null;
            const report = totals !== null ? `скачано ${Number(totals.downloaded ?? 0)}, пропущено ${Number(totals.skipped ?? 0)}${Number(totals.failed ?? 0) > 0 ? `, ошибок ${Number(totals.failed)}` : ""}` : "";
            publish({ busy: "", notice: result.message ? `${result.message}${report !== "" ? ` (${report})` : ""}` : "Резерв синхронизирован" });
          } else if (result?.cancelled === true || result?.code === "cancelled") {
            publish({ busy: "", notice: result?.message ?? "Сверка отменена — уже скачанное сохранено.", error: "" });
          } else {
            const hint = typeof result?.hint === "string" && result.hint !== "" ? result.hint : reserveErrorText(result);
            publish({ busy: "", error: hint || (result?.message ?? "Синхронизация резерва не удалась") });
          }
          await refresh();
        } catch (error) {
          publish({ busy: "", error: `Синхронизация резерва не удалась: ${explain(error)}` });
        }
      };
      const cancelSecondaryFull = async () => {
        try {
          const result = await post(SECONDARY_INIT_CANCEL_PATH, {});
          publish({
            notice: result?.message ?? (result?.ok === true ? "Отмена запрошена" : "Сверка уже завершена"),
            error: ""
          });
          await refresh();
        } catch (error) {
          publish({ error: `Не удалось отменить сверку: ${explain(error)}` });
        }
      };
      React.useEffect(() => {
        if (state.busy !== "secondary-init") return void 0;
        const timer = setInterval(() => {
          void refresh();
        }, 2e3);
        return () => clearInterval(timer);
      }, [state.busy]);
      const [confirmDeletions, setConfirmDeletions] = React.useState(false);
      const [confirmDuplicates, setConfirmDuplicates] = React.useState(false);
      const [confirmBlanks, setConfirmBlanks] = React.useState(false);
      const [confirmGc, setConfirmGc] = React.useState(false);
      const checkPlan = async () => {
        await runPlan();
      };
      const planDeletionIds = () => (Array.isArray(plan?.deletions) ? plan.deletions : []).map((item) => typeof item?.id === "string" ? item.id : "").filter((id) => id !== "");
      const runDeletion = async (kind, options = {}) => {
        const configs = {
          plan: { busy: "prune", path: PRUNE_PATH, error: "Не удалось удалить сессии" },
          duplicates: { busy: "duplicates-quarantine", path: DUPLICATES_QUARANTINE_PATH, error: "Не удалось удалить дубли" },
          blank: { busy: "blank-quarantine", path: BLANK_QUARANTINE_PATH, error: "Не удалось удалить пустые сессии" },
          gc: { busy: "gc", path: GC_PATH, error: "Не удалось убрать старые бэкапы" }
        };
        const cfg = configs[kind];
        if (cfg === void 0) return;
        const ids = Array.isArray(options.ids) ? options.ids.filter((id) => typeof id === "string" && id !== "") : [];
        const jobId = typeof options.jobId === "string" ? options.jobId : "";
        const body = { confirm: true, ...jobId !== "" ? { jobId } : {} };
        if (kind === "plan" || kind === "duplicates") {
          if (ids.length > 0) body.ids = ids;
        }
        if (kind === "blank") body.manual = true;
        publish({
          busy: cfg.busy,
          planError: kind === "plan" ? "" : state.planError,
          planNote: "",
          duplicatesError: kind === "duplicates" ? "" : state.duplicatesError,
          duplicatesNote: "",
          deletionResult: null,
          deletionError: "",
          deletionKind: kind,
          deletionIds: ids,
          deletionJobId: jobId
        });
        try {
          const result = await post(cfg.path, body);
          const normalized = normalizeDeletionResult(result);
          if (result?.ok === false) {
            publish({
              busy: "",
              deletionKind: kind,
              deletionIds: ids,
              deletionJobId: result?.jobId ?? jobId,
              deletionResult: normalized,
              deletionError: result?.message ?? cfg.error,
              planError: kind === "plan" ? result?.message ?? cfg.error : state.planError,
              duplicatesError: kind === "duplicates" ? result?.message ?? cfg.error : state.duplicatesError
            });
            return;
          }
          const done = normalized.overall === "done" || normalized.alreadyDeleted === true;
          publish({
            busy: "",
            deletionKind: kind,
            deletionIds: ids,
            deletionJobId: result?.jobId ?? jobId,
            deletionResult: normalized,
            deletionError: "",
            notice: done ? result?.message || (kind === "gc" ? "Старые бэкапы и кэши убраны" : kind === "duplicates" ? "Лишние копии удалены навсегда" : kind === "blank" ? "Пустые сессии удалены навсегда" : "Сессии удалены навсегда") : "",
            ...kind === "plan" && done ? { plan: null } : {},
            ...kind === "duplicates" && done ? { duplicates: null, duplicatesNote: result?.message ?? "" } : {},
            ...kind === "blank" && done ? { notice: result?.message || "Пустые сессии удалены" } : {}
          });
          await refresh();
          if ((kind === "plan" || kind === "duplicates") && done) await checkPlan();
        } catch (error) {
          const message = `${cfg.error}: ${explain(error)}`;
          publish({
            busy: "",
            deletionKind: kind,
            deletionIds: ids,
            deletionJobId: jobId,
            deletionResult: null,
            deletionError: message,
            ...kind === "plan" ? { planError: message } : {},
            ...kind === "duplicates" ? { duplicatesError: message } : {}
          });
        }
      };
      const retryDeletion = async () => {
        const kind = state.deletionKind;
        if (!["plan", "duplicates", "blank", "gc"].includes(kind)) return;
        await runDeletion(kind, {
          ids: Array.isArray(state.deletionIds) ? state.deletionIds : [],
          jobId: state.deletionJobId ?? ""
        });
      };
      const applyPlanDeletions = async () => {
        setConfirmDeletions(false);
        await runDeletion("plan", { ids: planDeletionIds() });
      };
      const findDuplicates = async () => {
        setConfirmDuplicates(false);
        publish({ busy: "duplicates", duplicatesError: "", duplicatesNote: "" });
        try {
          const result = await post(DUPLICATES_PATH, {});
          if (result?.ok === true) {
            publish({ busy: "", duplicates: result, duplicatesNote: result.message ?? "" });
          } else {
            publish({ busy: "", duplicatesError: result?.message ?? "Не удалось найти дубли" });
          }
        } catch (error) {
          publish({ busy: "", duplicatesError: `Поиск дублей не удался: ${explain(error)}` });
        }
      };
      const duplicateLoserIds = () => {
        const ids = [];
        for (const group of Array.isArray(state.duplicates?.groups) ? state.duplicates.groups : []) {
          for (const id of group.supersededIds ?? []) {
            if (typeof id === "string" && id !== "" && !ids.includes(id)) ids.push(id);
          }
        }
        return ids;
      };
      const applyDuplicateQuarantine = async () => {
        setConfirmDuplicates(false);
        await runDeletion("duplicates", { ids: duplicateLoserIds() });
      };
      const removeBlanks = async () => {
        setConfirmBlanks(false);
        await runDeletion("blank", {});
      };
      const checks = data?.checks ?? [];
      const busy = state.busy !== "";
      const gc = data?.gc ?? null;
      const gcConfigSaved = data?.config?.gc ?? {};
      const gcEnabled = gc?.enabled !== false && gcConfigSaved.enabled !== false;
      const gcCount = Number(gc?.candidates ?? 0) || 0;
      const gcBytes = Number(gc?.bytes ?? 0) || 0;
      const gcActiveDays = [
        Number(gc?.groups?.backups?.days ?? gc?.backupDays ?? 0),
        Number(gc?.groups?.deleted?.days ?? gc?.quarantineDays ?? 0)
      ].filter((days) => days > 0);
      const gcMinDays = gcActiveDays.length === 0 ? 0 : Math.min(...gcActiveDays);
      const gcSize = formatBytesShort(gcBytes);
      const gcText = !gcEnabled ? "Уборка старых бэкапов и кэшей выключена (gc.enabled: false в настройках синхронизации)." : gc === null ? "Сколько старых бэкапов можно убрать — пока неизвестно: обновите состояние." : gcCount > 0 ? `К уборке: ${gcCount} каталог(ов), ${gcSize || "0 Б"}${gcMinDays > 0 ? `; старше ${gcMinDays} дн.` : ""}` : "Старых бэкапов и безопасных кэшей нет.";
      const blankInfo = data?.status?.blank ?? null;
      const blankCount = Number(blankInfo?.count ?? 0) || 0;
      const blankHours = Number(blankInfo?.hours ?? BLANK_QUARANTINE_DEFAULT_HOURS);
      const plan = state.plan;
      const planSummary = plan === null || plan === void 0 ? null : summarizePlan(plan);
      const planProjectLines = planSummary === null ? [] : syncProjectLines(planSummary);
      const planAllReasons = plan === null || plan === void 0 ? [] : skipReasonsOf(plan.skipReasons);
      const planReasonPhrase = planSummary === null ? "" : skipReasonsText(skipReasonsOf(plan?.skipReasons).filter((reason) => reason.code !== "same" && reason.code !== "duplicate"));
      const planPullOnlyReason = planAllReasons.find((reason) => reason.code === "pullOnly");
      const planLocalReasons = planAllReasons.filter((reason) => reason.code === "local" || reason.code === "parentMissing");
      const planSummaryLine = planSummary === null ? "" : planSummary.counts.nothingToDo ? "Всё на месте: отправлять и принимать нечего." : `К отправке: ${planSummary.counts.toPush}` + (planSummary.counts.pullOnlyLocal > 0 ? ` · только приём — не отправляется: ${planSummary.counts.pullOnlyLocal}` : "") + (planSummary.counts.onlyCloud > 0 ? ` · к приёму: ${planSummary.counts.onlyCloud}` : "") + (planReasonPhrase !== "" ? ` · пропущено ${planReasonPhrase}` : "");
      const onlyLocalReasonNote = planPullOnlyReason === void 0 ? void 0 : `не отправляется ${planPullOnlyReason.count} (${planPullOnlyReason.label})`;
      const duplicates = state.duplicates;
      const duplicateGroups = Array.isArray(duplicates?.groups) ? duplicates.groups : [];
      const status = data?.status;
      const last = data?.lastRun;
      const lastPushReasons = skipReasonsOf(last?.push?.skipReasons ?? last?.skipReasons).filter((reason) => reason.code !== "same" && reason.code !== "duplicate");
      const lastPushPushed = Number(last?.push?.pushed ?? 0) || 0;
      const lastPushConsidered = Number(last?.push?.considered ?? 0) || 0;
      const lastPushUnsent = Number(last?.push?.unsent ?? 0) || 0;
      const lastPushPullOnly = lastPushReasons.filter((reason) => reason.code === "pullOnly");
      const lastPushOnlyPullOnly = lastPushPullOnly.length > 0 && lastPushReasons.every((reason) => reason.code === "pullOnly");
      const lastPushLine = lastPushConsidered > 0 || lastPushUnsent > 0 ? `Отправлено ${lastPushPushed}${lastPushConsidered > 0 ? ` из ${lastPushConsidered}` : ""}` + (lastPushUnsent > 0 ? lastPushOnlyPullOnly ? ` · ${lastPushUnsent} не отправлено: проект только на приём — защита чужой машины` : ` · не отправлено ${skipReasonsText(lastPushReasons) || lastPushUnsent}` : "") : "";
      const lastError = lastErrorLine(data);
      const queued = outboxCount(data);
      const external = data?.external;
      const mode = data?.mode;
      const secondary = data?.secondary;
      const savedSecondary = data?.config?.secondary ?? {};
      const activeSecondaryBackend = touched ? draft.secondaryBackend : savedSecondary.backend ?? draft.secondaryBackend;
      const activeSecondaryFolder = touched ? draft.secondaryFolder : savedSecondary.folderDir ?? draft.secondaryFolder;
      const activeSecondaryLogin = touched ? draft.secondaryLogin : savedSecondary.webdavLogin ?? draft.secondaryLogin;
      const activeSecondaryPath = touched ? draft.secondaryPath : savedSecondary.webdavPath ?? draft.secondaryPath;
      const activeSecondaryRemote = touched ? draft.secondaryRemote : savedSecondary.remote ?? draft.secondaryRemote;
      const savedConfig = data?.config ?? {};
      const secondaryDirty = touched && secondaryDirtyOf(draft, savedConfig);
      const storageDirty = touched && storageDirtyOf(draft, savedConfig);
      const automationDirty = touched && automationDirtyOf(draft, savedConfig);
      const openConflicts = Number(data?.conflicts?.open ?? 0) || 0;
      const configuredProjects = Array.isArray(savedConfig.projects) ? savedConfig.projects : [];
      const pullOnlyChecked = touched ? draft.pullOnly === true : savedConfig.pullOnly === true;
      const alertsNotifyChecked = touched ? draft.alertsNotify !== false : savedConfig.alerts?.notify !== false;
      const reserveState = reserveStatusOf({
        secondary,
        activeBackend: activeSecondaryBackend,
        dirty: secondaryDirty,
        probe: secondaryProbe,
        init: secondary?.init
      }, labels);
      const saveCard = async () => {
        if (data === null) {
          publish({ error: "Настройки ещё загружаются — подождите пару секунд." });
          return;
        }
        const payload = {
          ...draft,
          attachmentsRetentionDays: clampRetentionDays(draft.attachmentsRetentionDays),
          blankQuarantineHours: clampBlankQuarantineHours(draft.blankQuarantineHours)
        };
        if (String(payload.backend ?? "") === String(savedConfig?.backend ?? "git")) delete payload.backend;
        delete payload.webdavPasswordStored;
        delete payload.yandexTokenStored;
        delete payload.secondaryPasswordStored;
        const ok = await save(payload);
        if (ok) {
          setTouched(false);
          setDraft((current) => ({ ...current, webdavPassword: "", yandexToken: "", secondaryPassword: "" }));
        }
      };
      const cleanupBackups = async () => {
        if (busy) return;
        if (!confirmGc) {
          setConfirmGc(true);
          return;
        }
        setConfirmGc(false);
        await runDeletion("gc", {});
      };
      const activeTab = state.syncTab && TABS.some((item) => item.id === state.syncTab) ? state.syncTab : localTab;
      const selectTab = (id) => {
        if (!TABS.some((item) => item.id === id)) return;
        setLocalTab(id);
        publish({ syncTab: id, syncFocus: "" });
      };
      const onTabKeyDown = (event, index) => {
        const key = event?.key;
        let next = -1;
        if (key === "ArrowRight") next = (index + 1) % TABS.length;
        else if (key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
        else if (key === "Home") next = 0;
        else if (key === "End") next = TABS.length - 1;
        if (next < 0) return;
        event.preventDefault?.();
        selectTab(TABS[next].id);
        try {
          document.getElementById(`dshs-tab-${TABS[next].id}`)?.focus?.();
        } catch {
        }
      };
      const panelStyle = { display: "flex", flexDirection: "column", gap: 16, minWidth: 0 };
      const panelProps = (id) => ({
        id: `dshs-panel-${id}`,
        role: "tabpanel",
        "aria-labelledby": `dshs-tab-${id}`,
        hidden: activeTab !== id,
        tabIndex: 0,
        className: `dshs-tabpanel dshs-tabpanel-${id}`,
        style: activeTab === id ? panelStyle : { ...panelStyle, display: "none" }
      });
      const syncReady = data?.ready === true;
      const syncLastFailed = last?.ok === false;
      const syncTone = data === null || data === void 0 ? "idle" : syncLastFailed ? "error" : syncReady ? "ok" : "warn";
      const syncToneColor = syncTone === "ok" ? "var(--dsw-alias-state-success-primary, #2f9e44)" : syncTone === "error" ? "var(--dsw-alias-state-error-primary, #d1242f)" : syncTone === "warn" ? "var(--dsw-alias-state-warn-primary, #e8590c)" : "rgba(128,128,128,0.65)";
      const syncStatusTitle = data === null || data === void 0 ? state.loading !== false ? "Загрузка состояния…" : "Состояние недоступно" : syncLastFailed ? "Ошибка синхронизации" : syncReady ? "Синхронизация настроена" : "Синхронизация не настроена";
      const syncStatusLine = last ? `Последняя синхронизация: ${new Date(last.at).toLocaleString("ru-RU")} — ${last.ok === false ? "ошибка" : "успешно"}${last.message ? `: ${last.message}` : ""}` : "Синхронизация ещё не запускалась.";
      const metrics = data?.metrics;
      const metricsAlert = metrics?.alert ?? metrics?.pendingAlert ?? null;
      const privacy = privacyFactsOf(data);
      const attention = [];
      if (update?.status === "behind") {
        attention.push({ key: "update", text: `Доступно обновление плагина${update.version ? ` ${update.version}` : ""} — установите его в разделе «Ещё».`, tab: "more", action: "Открыть «Ещё»" });
      }
      if (checks.some((check) => !check.ok)) {
        attention.push({ key: "checks", text: `Проверка окружения: не пройдено проверок — ${checks.filter((check) => !check.ok).length}.`, tab: "more", action: "Открыть «Ещё»" });
      }
      if (Number(data?.onboarding?.count ?? 0) > 0) {
        attention.push({ key: "onboarding", text: `Новое устройство: осталось шагов — ${Number(data.onboarding.count)}.`, tab: "sessions", action: "Открыть «Сессии»" });
      }
      if (gcEnabled && gcCount > 0) {
        attention.push({ key: "gc", text: `Можно убрать старые бэкапы и кэши: ${gcCount} каталог(ов), ${gcSize || "0 Б"}.`, tab: "danger", action: "Открыть «Опасную зону»" });
      }
      return h(
        "div",
        { className: "dshs-card dshs-sync-sections", style: S.sections },
        // Итог последнего действия и ошибки — над вкладками, чтобы их было
        // видно сразу после нажатия кнопки.
        state.notice ? h("div", { style: S.ok }, state.notice) : null,
        state.error ? h("div", { style: S.error }, state.error) : null,
        // Совместимость со старыми якорями/тестами: прежние заголовки
        // аккордеонов остаются в DOM скрытыми, но не видны и не читаются
        // скринридером (реальные разделы теперь — вкладки).
        h(
          "div",
          { className: "dshs-legacy-headings", hidden: true, "aria-hidden": "true", style: { display: "none" } },
          h("h2", null, "Дополнительно"),
          h("h2", null, "Опасная зона")
        ),
        // Шапка вкладок: role=tablist, стрелки ←/→, Home/End.
        h(
          "div",
          { className: "dshs-tabs", role: "tablist", "aria-label": "Разделы синхронизации", style: S.tabs },
          ...TABS.map((item, index) => {
            const selected = activeTab === item.id;
            const danger = item.id === "danger";
            return h(
              "button",
              {
                key: item.id,
                id: `dshs-tab-${item.id}`,
                type: "button",
                role: "tab",
                "aria-selected": selected ? "true" : "false",
                "aria-controls": `dshs-panel-${item.id}`,
                tabIndex: selected ? 0 : -1,
                "data-tab": item.id,
                className: `dshs-tab${danger ? " dshs-tab-danger" : ""}${selected ? " dshs-tab-active" : ""}`,
                style: selected ? { ...S.tab, ...S.tabActive, ...danger ? S.tabDangerActive : {} } : { ...S.tab, ...danger ? S.tabDanger : {} },
                onClick: () => selectTab(item.id),
                onKeyDown: (event) => onTabKeyDown(event, index)
              },
              item.label
            );
          })
        ),
        // --- 1. «Обзор»: статус, ручные действия, конфликты, внимание -------
        h(
          "div",
          panelProps("overview"),
          h(
            "section",
            {
              id: "dshs-sync-status",
              tabIndex: -1,
              className: "dshs-sync-status dshs-sync-card",
              "aria-label": "Состояние синхронизации",
              style: { ...S.card, gap: 10 }
            },
            h(
              "div",
              { style: S.cardHead },
              h("span", { style: S.accent }),
              h("h2", { style: S.cardTitle }, "Состояние синхронизации")
            ),
            h(
              "div",
              { className: "dshs-sync-status-row", style: S.statusRow, role: "status", "aria-live": "polite" },
              h("span", { "aria-hidden": "true", style: { width: 12, height: 12, borderRadius: 6, background: syncToneColor, flex: "0 0 auto" } }),
              h("span", { style: { fontWeight: 600, minWidth: 0 } }, syncStatusTitle)
            ),
            h("span", { className: "dshs-sync-status-line", style: syncLastFailed ? S.error : last ? S.hint : S.hint }, syncStatusLine),
            h(SyncProgress, { data }),
            queued > 0 ? h("span", { style: S.note, "data-outbox": String(queued) }, `в очереди: ${queued}`) : null,
            data?.pending ? h("span", { style: S.note }, "Есть неотправленные изменения — они уйдут при следующей отправке (не чаще раза в 5 минут) или по кнопке.") : null,
            lastError !== "" ? h("span", { style: S.note }, lastError) : null,
            h(
              "div",
              { style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
              h(
                "label",
                { style: { display: "inline-flex", alignItems: "center", gap: "7px", cursor: state.busy === "autoSync" ? "wait" : "pointer", fontSize: "12px", fontWeight: 600 } },
                h("input", {
                  type: "checkbox",
                  role: "switch",
                  "aria-label": "Автосинхронизация",
                  checked: data?.automation ? data.automation.enabled !== false && data.automation.state !== "paused" : data?.settings?.enabled !== false,
                  disabled: state.busy === "autoSync",
                  onChange: (event) => {
                    if (typeof setAutoSync === "function") void setAutoSync(event.target.checked === true);
                  },
                  style: { width: "16px", height: "16px", accentColor: "var(--dsw-alias-brand-primary, #4f8ef7)", cursor: "inherit" }
                }),
                state.busy === "autoSync" ? "Сохраняем настройку…" : "Автосинхронизация"
              ),
              h(
                "span",
                { style: S.hint, className: "dshs-autosync-line" },
                data?.automation ? automationStateLine(data.automation) : "Автосинхронизация: приём при старте и раз в 15 минут, отправка при изменениях."
              )
            ),
            metricsAlert ? h(
              "span",
              {
                id: "dshs-sync-alert",
                tabIndex: -1,
                className: "dshs-sync-alert",
                style: { ...S.hint, color: "var(--dsw-alias-state-warn-primary, #e8590c)" },
                title: `${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ""}`
              },
              `${t("metricsAlert")}: ${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ""}`
            ) : null,
            metrics?.line ? h("span", { className: "dshs-sync-metrics", style: S.hint }, metrics.line) : null
          ),
          // --- 0. «Ручная синхронизация»: ручные действия вверху панели ----
          // Пользователь не находил кнопки в карточке «План и синхронизация»
          // ниже настроек, поэтому ручной обмен стоит первым.
          h(ManualSyncCard, null),
          privacy.loading ? null : h(
            "section",
            {
              id: "dshs-sync-privacy",
              className: "dshs-privacy-note dshs-sync-card",
              "aria-label": "Куда уходят данные",
              "data-privacy-configured": privacy.configured ? "true" : "false",
              style: {
                ...S.card,
                gap: 8,
                ...privacy.configured ? { borderColor: "rgba(200,140,0,0.32)" } : {}
              }
            },
            h(
              "div",
              { style: { ...S.cardHead, flexWrap: "wrap", gap: 8 } },
              h("span", { style: S.accent }),
              h("h2", { style: S.cardTitle }, "Куда уходят данные"),
              privacy.configured ? h("span", { style: { ...S.badge, background: "rgba(200,140,0,0.16)", color: "var(--dsw-alias-state-warn-primary, #b35c00)" } }, "без шифрования") : null
            ),
            privacy.configured ? [
              h("span", { key: "primary", className: "dshs-privacy-primary", style: S.note }, `Основное хранилище — ${privacy.primary || "не задано"}`),
              h("span", { key: "secondary", style: S.note }, privacy.secondaryConfigured ? `Резервная копия — ${privacy.secondary}` : "Резервная копия не настроена."),
              h(
                "span",
                { key: "layers", style: S.hint },
                `Передаются сообщения сессий; вложения — ${privacy.attachments ? "включены" : "выключены"}; настройки профиля — ${privacy.profile ? "включены" : "выключены"}; привязка к рабочим пространствам — ${privacy.workspace ? "включена" : "выключена"}.`
              ),
              h("span", { key: "secrets", style: S.hint }, "Пароли, OAuth-токены, пароль приложения и credential store плагин не синхронизирует."),
              h(
                "span",
                { key: "warning", className: "dshs-privacy-warning", style: { ...S.hint, color: "var(--dsw-alias-state-warn-primary, #b35c00)" } },
                "Сессии и вложения лежат в хранилище без шифрования плагина — используйте приватный репозиторий или папку; для чувствительных сессий выбирайте режим «только локально». Экспортный ZIP можно зашифровать паролем в «Ещё» → «Архив и восстановление»: это защищает архив, но не зеркало."
              )
            ] : h("span", { style: S.note }, "Синхронизация не настроена — данные никуда не отправляются. Локальный экспорт архива работает без неё."),
            h("span", { key: "audit", style: S.hint }, "Проверить зеркало на секреты: dsh-sync privacy")
          ),
          openConflicts > 0 ? h("div", { id: "dshs-sync-conflicts", tabIndex: -1, style: { minWidth: 0 } }, h(ConflictsSection, { conflicts: data?.conflicts ?? null })) : null,
          attention.length > 0 ? h(
            "section",
            { className: "dshs-attention", "aria-label": "Требует внимания", style: { ...S.card, gap: 10, borderColor: "rgba(232,89,12,0.4)" } },
            h(
              "div",
              { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 } },
              h("span", { style: S.accent }),
              h("h2", { style: { ...S.cardTitle, margin: 0 } }, "Требует внимания")
            ),
            ...attention.map((item) => h(
              "div",
              { key: item.key, className: "dshs-attention-row", style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 } },
              h("span", { style: { ...S.hint, flex: "1 1 200px", minWidth: 0, textAlign: "justify", hyphens: "auto" } }, item.text),
              h("button", { type: "button", style: S.buttonSmall, onClick: () => selectTab(item.tab) }, item.action)
            ))
          ) : null
        ),
        // --- 2. «Синхронизация»: хранилище, действия, резерв, план, автоматизация
        h(
          "div",
          panelProps("sync"),
          // Действия «Создать репозиторий» и «Диагностика» — ровно две кнопки.
          // --- 1. «Хранилище»: бэкенд, адрес/папка, ветка, проект ---------
          // Поля и «Сохранить» рядом: не нужно искать общую кнопку внизу.
          h(
            Card,
            {
              title: "Хранилище",
              hint: "Хранилище с копией сессий и проект, который синхронизируется с этого компьютера. «Сохранить» применяет поля карточки.",
              meta: h(SaveBadge, { dirty: storageDirty })
            },
            h(
              "label",
              { style: S.field },
              h("span", { style: S.label }, "Тип хранилища"),
              h(
                "select",
                {
                  style: { ...S.input, colorScheme: themeScheme() },
                  value: draft.backend,
                  onChange: (event) => set({ backend: event.target.value })
                },
                h("option", { value: "git" }, "Git-репозиторий (GitHub, GitLab)"),
                h("option", { value: "folder" }, "Папка облачного диска (клиент Яндекс.Диска, OneDrive)"),
                h("option", { value: "webdav" }, "Яндекс.Диск (WebDAV, пароль приложения)"),
                h("option", { value: "yandex" }, "Яндекс.Диск через API (OAuth-токен)")
              )
            ),
            draft.backend === "folder" ? h(
              "div",
              { style: S.field },
              h("span", { style: S.label }, "Папка Яндекс.Диска"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.repoDir,
                placeholder: data?.suggestedFolder || "C:\\Users\\me\\YandexDisk\\dsh-sync",
                onChange: (event) => set({ repoDir: event.target.value })
              }),
              h(
                "span",
                { style: S.hint },
                "Установите клиент Яндекс.Диска и выберите папку внутри него — синхронизацией займётся сам клиент, git и токены не нужны."
              ),
              data?.suggestedFolder && draft.repoDir === "" ? h(
                "button",
                {
                  type: "button",
                  style: S.button,
                  onClick: () => set({ repoDir: data.suggestedFolder })
                },
                `Подставить ${data.suggestedFolder}`
              ) : null
            ) : draft.backend === "webdav" ? h(
              "div",
              { style: S.field },
              h("span", { style: S.label }, "Логин Яндекс.Диска"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.webdavLogin,
                placeholder: "narzik",
                onChange: (event) => set({ webdavLogin: event.target.value })
              }),
              h("span", { style: S.label }, "Пароль приложения"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                type: "password",
                value: draft.webdavPassword,
                placeholder: "xxxx xxxx xxxx xxxx",
                onChange: (event) => set({ webdavPassword: event.target.value })
              }),
              draft.webdavPasswordStored ? h("span", { style: S.hint }, "Пароль сохранён в хранилище секретов — оставьте поле пустым, чтобы не менять.") : null,
              h("span", { style: { fontSize: 11, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))" } }, "Пароль приложения: Яндекс ID → Безопасность → Пароли приложений → создать для «Файлы»."),
              h("span", { style: S.label }, "Папка на Диске"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.webdavPath,
                placeholder: "dsh-sync",
                onChange: (event) => set({ webdavPath: event.target.value })
              }),
              h(
                "button",
                { type: "button", style: S.button, disabled: busy, onClick: () => void checkYandex() },
                state.busy === "yandex" ? "Проверка…" : "Проверить доступ"
              ),
              probe ? h(
                "span",
                { style: { fontSize: 12, color: probe.ok ? "var(--dsw-alias-state-success-primary, #2f9e44)" : "var(--dsw-alias-state-error-primary, #d1242f)" } },
                probe.text
              ) : null
            ) : draft.backend === "yandex" ? h(
              "div",
              { style: S.field },
              h("span", { style: S.label }, "OAuth-токен Яндекс.Диска"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                type: "password",
                value: draft.yandexToken,
                placeholder: "y0_AgAAAA…",
                onChange: (event) => set({ yandexToken: event.target.value })
              }),
              draft.yandexTokenStored ? h("span", { style: S.hint }, "Токен сохранён в хранилище секретов — оставьте поле пустым, чтобы не менять.") : null,
              h("span", { style: { fontSize: 11, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))" } }, "OAuth-токен выдаётся приложению с доступом к диску: oauth.yandex.ru → «Создать приложение» → права на файлы."),
              h("span", { style: S.label }, "Папка на Диске"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.yandexPath,
                placeholder: "dsh-sync",
                onChange: (event) => set({ yandexPath: event.target.value })
              }),
              h(
                "button",
                { type: "button", style: S.button, disabled: busy, onClick: () => void checkYandex() },
                state.busy === "yandex" ? "Проверка…" : "Проверить доступ"
              ),
              probe ? h(
                "span",
                { style: { fontSize: 12, color: probe.ok ? "var(--dsw-alias-state-success-primary, #2f9e44)" : "var(--dsw-alias-state-error-primary, #d1242f)" } },
                probe.text
              ) : null
            ) : h(
              "label",
              { style: S.field },
              h("span", { style: S.label }, "Адрес репозитория с сессиями (приватный)"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.remote,
                placeholder: "https://github.com/user/dsh-sessions.git",
                onChange: (event) => set({ remote: event.target.value })
              })
            ),
            h(
              "label",
              { style: S.field },
              h("span", { style: S.label }, "Путь к проекту на этом компьютере"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.projectPath,
                placeholder: "C:\\work\\my-project",
                onChange: (event) => set({ projectPath: event.target.value })
              })
            ),
            h(
              "label",
              { style: S.field },
              h("span", { style: S.label }, "Идентификатор проекта (одинаковый на всех устройствах)"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.projectId,
                placeholder: "harness",
                onChange: (event) => set({ projectId: event.target.value })
              })
            ),
            // P0-3: проект может быть «только приём» — второе зеркало того же
            // локального пути, из которого сессии принимаются, но не отправляются.
            h(
              "label",
              { style: S.checkboxRow, title: "Проект только принимается: push в него не отправляет сессии с этого устройства." },
              h("input", {
                type: "checkbox",
                checked: pullOnlyChecked,
                onChange: (event) => set({ pullOnly: event.target.checked })
              }),
              h("span", null, "Только принимать (pull-only)")
            ),
            configuredProjects.length > 0 ? h(
              "div",
              { style: { ...S.field, gap: 6 } },
              h("span", { style: S.label }, "Проекты в настройках"),
              ...configuredProjects.map((project) => h(
                "div",
                { key: project.id, style: { ...S.row, justifyContent: "space-between", gap: 8 } },
                h("span", { style: { fontSize: 12.5 } }, `${project.id} → ${project.path || "(путь не задан)"}`),
                project.pullOnly === true ? h("span", { style: S.badge }, "только приём") : null
              ))
            ) : null,
            draft.backend === "git" ? h(
              "label",
              { style: S.field },
              h("span", { style: S.label }, "Ветка репозитория"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: draft.branch,
                placeholder: "main",
                onChange: (event) => set({ branch: event.target.value })
              })
            ) : null,
            h(
              "label",
              { style: S.checkboxRow },
              h("input", {
                type: "checkbox",
                checked: draft.attachments,
                onChange: (event) => set({ attachments: event.target.checked })
              }),
              h("span", null, "Синхронизировать вложения (картинки и файлы из чата)")
            ),
            h(SaveRow, {
              dirty: storageDirty,
              busy,
              busyText: "Сохранение…",
              onSave: saveCard,
              note: storageDirty ? "Поля изменены — нажмите «Сохранить»." : "Все изменения сохранены."
            })
          ),
          h(
            "div",
            { className: "dshs-sync-actions", style: S.actions },
            h(
              "div",
              { style: S.actionsText },
              h("span", { style: S.label }, "Действия")
            ),
            h(
              "div",
              { style: S.buttons },
              h(
                "button",
                {
                  type: "button",
                  style: S.button,
                  disabled: busy,
                  title: "Создать приватный репозиторий dsh-sessions в вашем аккаунте GitHub",
                  onClick: () => void createRepo()
                },
                state.busy === "create" ? "Создание…" : "Создать репозиторий"
              ),
              h(
                "button",
                {
                  type: "button",
                  style: S.button,
                  disabled: busy,
                  title: "Собрать отчёт о состоянии и скопировать в буфер обмена",
                  onClick: () => void copyDiagnostics()
                },
                state.busy === "diag" ? "Сбор…" : "Диагностика"
              )
            )
          ),
          h(
            "span",
            { style: S.hint },
            "Репозиторий создаётся приватным через токен GitHub из хранилища DSH."
          ),
          // --- 4. «Резервный канал»: выбор режима, поля, сверка -----------
          h(
            Card,
            {
              title: "Резервный канал",
              hint: "Второе место для копии сессий. Папка облачного клиента (OneDrive, Яндекс.Диск, Syncthing) — рекомендуемый вариант: без сети, паролей и токенов.",
              meta: h(
                "div",
                { className: "dshs-reserve-card-meta", style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0, justifyContent: "flex-end" } },
                h(SaveBadge, { dirty: secondaryDirty }),
                h(ReserveStatusBadge, { state: reserveState })
              )
            },
            h(
              "div",
              { className: "dshs-reserve-modes", style: S.buttons },
              ...[
                { value: "folder", label: "Папка облака (рекомендуется)" },
                { value: "webdav", label: "WebDAV" },
                { value: "git", label: "Git" },
                { value: "none", label: "Не дублировать" }
              ].map((option) => {
                const active = activeSecondaryBackend === option.value;
                const choose = () => {
                  const patch = { secondaryBackend: option.value };
                  if (option.value === "folder" && activeSecondaryFolder === "") {
                    patch.secondaryFolder = data?.suggestedSecondaryFolder ?? data?.secondary?.folderDir ?? "";
                  }
                  set(patch);
                };
                return h(
                  "button",
                  {
                    key: option.value,
                    type: "button",
                    className: active ? "dshs-btn-primary" : void 0,
                    style: active ? { ...S.primary, height: 32 } : S.buttonSmall,
                    "aria-pressed": active ? "true" : "false",
                    disabled: busy,
                    onClick: choose
                  },
                  option.label
                );
              })
            ),
            activeSecondaryBackend === "none" ? h("span", { style: S.hint }, "Резерв выключен: сессии дублируются только в основное хранилище. Основная синхронизация работает как обычно.") : null,
            activeSecondaryBackend === "folder" ? h(
              "div",
              { style: S.field },
              h("span", { style: S.label }, "Папка облака для резерва"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: activeSecondaryFolder,
                placeholder: data?.suggestedSecondaryFolder || "C:\\Users\\me\\OneDrive\\dsh-sync-backup",
                onChange: (event) => set({ secondaryFolder: event.target.value })
              }),
              h(
                "span",
                { style: S.hint },
                "Отдельная папка внутри папки облачного диска: клиент сам разнесёт её на другие компьютеры. Не указывайте ту же папку, что основное хранилище."
              ),
              data?.suggestedSecondaryFolder && activeSecondaryFolder === "" ? h(
                "button",
                { type: "button", style: S.button, onClick: () => set({ secondaryFolder: data.suggestedSecondaryFolder }) },
                `Подставить ${data.suggestedSecondaryFolder}`
              ) : null
            ) : activeSecondaryBackend === "webdav" ? h(
              "div",
              { style: S.field },
              h("span", { style: S.label }, "Логин Яндекса для резерва"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: activeSecondaryLogin,
                placeholder: "логин Яндекса",
                onChange: (event) => set({ secondaryLogin: event.target.value })
              }),
              h("span", { style: S.label }, "Пароль приложения"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                type: "password",
                value: draft.secondaryPassword,
                placeholder: data?.secondaryPasswordStored === true ? "пароль сохранён в хранилище" : "пароль приложения",
                onChange: (event) => set({ secondaryPassword: event.target.value })
              }),
              h("span", { style: S.label }, "Папка на Диске"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: activeSecondaryPath,
                placeholder: "dsh-sync-backup",
                onChange: (event) => set({ secondaryPath: event.target.value })
              })
            ) : activeSecondaryBackend === "git" ? h(
              "label",
              { style: S.field },
              h("span", { style: S.label }, "Адрес репозитория резерва"),
              h("input", {
                style: { ...S.input, colorScheme: themeScheme() },
                value: activeSecondaryRemote,
                placeholder: "https://github.com/user/dsh-sessions-backup.git",
                onChange: (event) => set({ secondaryRemote: event.target.value })
              })
            ) : null,
            // Статус сверки и последней выгрузки.
            secondary?.enabled === true ? h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 } },
              h(
                "span",
                { style: secondary.initialized ? S.ok : S.note },
                secondary.initialized ? `Сверено: локально ${secondary.compare?.local ?? 0}, в облаке ${secondary.compare?.cloud ?? 0}, расходятся ${secondary.compare?.differ ?? 0}` + (Number(secondary.files ?? 0) > 0 ? `; файлов ${secondary.files} (${megabytesText(secondary.bytes ?? 0)})` : "") + ((secondary.pulled?.imported ?? 0) > 0 ? `; принято из облака: ${secondary.pulled.imported}` : "") : "Сначала сверка: отправка в резерв заблокирована, пока состав облака не проверен."
              ),
              secondary.initializedAt ? h("span", { style: S.meta }, `последняя сверка: ${new Date(secondary.initializedAt).toLocaleString("ru-RU")}`) : null,
              secondary.lastPushAt ? h(
                "span",
                { style: secondary.lastPushOk === false ? S.error : S.meta },
                secondary.lastPushOk === false ? `последняя выгрузка не удалась: ${secondary.lastPushMessage || "ошибка"}` : `последняя выгрузка: ${new Date(secondary.lastPushAt).toLocaleString("ru-RU")} — отправлено ${secondary.lastPushUploaded ?? 0}`
              ) : h("span", { style: S.meta }, "выгрузка в резерв ещё не выполнялась"),
              secondary.backend === "folder" && secondary.folderDir ? h("span", { style: S.meta }, `папка облака: ${secondary.folderDir}`) : null,
              secondary?.status?.ok === false && secondary.status.cancelled !== true && secondary.status.message ? h("span", { style: S.error }, reserveErrorText(secondary.status)) : null
            ) : null,
            secondaryDirty && secondary?.enabled === true ? h("span", { style: S.note }, "Настройки резерва ещё не сохранены — сначала «Сохранить», потом «Сверить».") : null,
            reserveState.hint !== "" && reserveState.key === "error" ? h("span", { style: S.error }, reserveState.hint) : null,
            // Результат лёгкой сверки: сравнивались только состав и манифест.
            secondaryProbe !== null && secondaryProbe !== void 0 ? h(
              "div",
              { className: "dshs-reserve-probe" },
              h(
                "span",
                { style: secondaryProbe.ok === true ? S.ok : S.error },
                secondaryProbe.ok === true ? `Лёгкая сверка выполнена за ${Math.max(1, Math.round(Number(secondaryProbe.durationMs ?? 0) / 1e3))} с: локально ${secondaryProbe.local?.count ?? 0}, в облаке ${secondaryProbe.cloud?.count ?? 0}, только локально ${secondaryProbe.onlyLocal ?? 0}, только в облаке ${secondaryProbe.onlyCloud ?? 0}, расходятся ${secondaryProbe.differ ?? 0}.` : secondaryProbe.hint || reserveErrorText(secondaryProbe)
              ),
              secondaryProbe.ok === true ? h("span", { style: S.meta }, "Файлы не скачивались: сравнивались только состав облака и список файлов профиля.") : secondaryProbe.code ? h("span", { style: S.meta }, `код: ${secondaryProbe.code}`) : null
            ) : null,
            // «Сохранить» рядом с полями резерва.
            h(SaveRow, {
              dirty: secondaryDirty,
              busy,
              busyText: "Сохранение…",
              onSave: saveCard,
              note: secondaryDirty ? "Поля изменены — нажмите «Сохранить»." : "Настройки резерва сохранены."
            }),
            // Две разные сверки: лёгкая «Сверить» и полная «Синхронизировать резерв».
            h(
              "div",
              { style: S.buttons },
              h(
                "button",
                {
                  type: "button",
                  className: "dshs-btn-primary",
                  style: S.primary,
                  disabled: busy || secondary?.enabled !== true || secondaryDirty,
                  title: secondaryDirty ? "Сначала сохраните настройки резерва" : "Проверить, что есть в резерве: сравнить состав облака с локальными сессиями без скачивания файлов (10–30 с). Подробнее: PROPFIND корня и profile/manifest.json.",
                  onClick: () => void compareSecondaryLight()
                },
                state.busy === "secondary-probe" ? "Сверка…" : "Сверить"
              ),
              h(
                "button",
                {
                  type: "button",
                  style: S.button,
                  disabled: busy || secondary?.enabled !== true || secondaryDirty,
                  title: "Полная сверка: принять данные из облака и разрешить выгрузку",
                  onClick: () => void syncSecondaryFull()
                },
                state.busy === "secondary-init" ? "Синхронизация…" : "Синхронизировать резерв"
              )
            ),
            // Прогресс и отчёт полной сверки: полоса «N из M файлов, X из Y МБ»,
            // текущий файл, «Отменить» во время работы и итог после неё.
            secondary?.enabled === true ? h(ReserveProgress, {
              init: secondary?.init,
              status: secondary?.status,
              busy,
              onCancel: () => void cancelSecondaryFull()
            }) : null,
            h(
              "span",
              {
                style: S.hint,
                title: "«Сверить» — проверить, что есть в резерве, без скачивания файлов (10–30 с): только состав облака (PROPFIND корня и profile/manifest.json). «Синхронизировать резерв» — полная сверка с загрузкой: сначала принимает данные из облака, потом разрешает выгрузку; скачивание резюмируемое, кнопка «Отменить»."
              },
              "«Сверить» — проверить, что есть в резерве, без скачивания файлов (10–30 с). «Синхронизировать резерв» — полная сверка с загрузкой, продолжается с места остановки."
            )
          ),
          // --- 2b. «План и синхронизация»: состояние и «Проверить» -----------
          h(
            Card,
            {
              title: "План и синхронизация",
              hint: "Состояние зеркала и проверка плана: «Проверить» только читает — ничего не изменяется."
            },
            status ? h(
              "span",
              { style: S.hint },
              `Сессий локально: ${status.local}, в зеркале: ${status.mirror}. Только локально: ${status.onlyLocal}, только в зеркале: ${status.onlyMirror}.` + ((status.subagents ?? 0) > 0 ? ` Субагентов: ${status.subagents}, доступны ${status.subagentsAvailable ?? 0}.` : "") + ((status.blank?.count ?? 0) > 0 ? ` Пустых: ${status.blank.count} — в облако не отправляются` + ((status.blank.hours ?? 24) > 0 ? `, автоудаление через ${status.blank.hours} ч.` : "; автоудаление выключено.") : "")
            ) : h("span", { style: S.hint }, state.loading ? "Читаем состояние…" : "Состояние пока неизвестно — обновите страницу."),
            h(
              "div",
              { style: { display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12, color: "var(--dsw-alias-label-secondary, inherit)" } },
              h("span", { style: S.row }, h("span", { style: { ...S.dot, background: "var(--dsw-alias-state-success-primary, #2f9e44)" } }), "синхронизировано"),
              h("span", { style: S.row }, h("span", { style: { ...S.dot, background: "var(--dsw-alias-state-warn-primary, #e8590c)" } }), "есть изменения"),
              h("span", { style: S.row }, h("span", { style: { ...S.dot, background: "var(--dsw-alias-state-error-primary, #d1242f)" } }), "не отправлялось")
            ),
            h(SyncProgress, { data }),
            queued > 0 ? h("span", { style: S.note, "data-outbox": String(queued) }, `в очереди: ${queued}`) : null,
            data?.pending ? h("span", { style: S.note }, "Есть неотправленные изменения — они уйдут при следующей отправке (не чаще раза в 5 минут) или по кнопке.") : null,
            status && status.local === 0 && status.mirror > 0 ? h(
              "span",
              { style: S.note },
              "На этом устройстве пока нет локальных сессий — они появятся после первой отправки или скачивания из зеркала."
            ) : null,
            last ? h(
              "span",
              { style: last.ok ? S.ok : S.error },
              `${new Date(last.at).toLocaleString("ru-RU")} — ${last.ok ? "успешно" : "ошибка"}: ${last.message}`
            ) : h("span", { style: S.hint }, "Ещё не запускалось."),
            lastPushLine !== "" ? h("span", { className: "dshs-last-push", style: S.note }, `${lastPushLine}.`) : null,
            (last?.removed ?? 0) > 0 ? h(
              "span",
              { style: S.note },
              `Удалено: ${last.removed} — ${last.removedReason !== void 0 && last.removedReason !== "" ? last.removedReason : "причина не указана"}.`
            ) : null,
            lastError !== "" ? h("span", { style: S.note }, lastError) : null,
            (last?.childrenQuarantined ?? 0) > 0 ? h("span", { style: S.note }, `Вместе с родителями удалено субагентов: ${last.childrenQuarantined}.`) : null,
            (Array.isArray(last?.childrenMissing) ? last.childrenMissing.length : 0) > 0 ? h("span", { style: S.note }, `Субагентов нет локально: ${last.childrenMissing.length} — их копии в зеркале защищены от удаления.`) : null,
            (last?.skippedLocal ?? 0) > 0 ? h(
              "span",
              { style: S.note },
              `Локальных сессий пропущено: ${last.skippedLocal}` + ((last?.localMirrorProtected ?? 0) > 0 ? ` (копий в зеркале защищено: ${last.localMirrorProtected})` : "") + "."
            ) : null,
            (last?.duplicatesSkipped ?? 0) > 0 ? h(
              "span",
              { style: S.note },
              `Копий-дублей при импорте пропущено: ${last.duplicatesSkipped} — такая сессия уже была локально.`
            ) : null,
            (last?.skippedDeletions?.removed ?? last?.requireConfirmation?.removed ?? 0) > 0 ? h(
              "span",
              { style: S.note },
              `Удалений ждёт подтверждения: ${last?.skippedDeletions?.removed ?? last.requireConfirmation.removed} — ничего не удалено. Нажмите «Проверить», затем «Применить удаления» на вкладке «Опасная зона».`
            ) : null,
            (data?.history?.length ?? 0) > 0 ? h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 2 } },
              h("span", { style: S.label }, "Последние запуски"),
              ...data.history.slice(-3).reverse().map((entry, index) => {
                const origin = describeHistoryProvenance(entry.provenance);
                return h(
                  "span",
                  { key: `h${index}`, style: entry.ok ? S.meta : S.error },
                  `${new Date(entry.at).toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })} — ${entry.ok ? "ok" : "ошибка"}: ${entry.message}${(entry.skippedLocal ?? 0) > 0 ? ` · локальных пропущено: ${entry.skippedLocal}` : ""}${origin === "" ? "" : ` · ${origin}`}`
                );
              })
            ) : null,
            h("span", { style: S.hint }, "После приёма новых сессий перезапустите DSH — список обновляется при старте."),
            data?.automation ? h(
              "span",
              { style: data.automation.state === "backoff" || data.automation.state === "error" || data.automation.lastError ? S.error : S.hint },
              automationStateLine(data.automation)
            ) : null,
            h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 } },
              h(
                "div",
                { style: S.buttons },
                plan !== null && plan !== void 0 ? h(
                  "button",
                  {
                    type: "button",
                    className: "dshs-btn-primary",
                    style: S.primary,
                    disabled: busy,
                    title: "Проверить ещё раз: только сравнить локальные сессии с зеркалом, ничего не менять",
                    onClick: () => void checkPlan()
                  },
                  state.busy === "plan" ? "Проверяю…" : "Проверить снова"
                ) : null,
                h(
                  "button",
                  {
                    type: "button",
                    style: S.button,
                    disabled: busy,
                    title: "Найти копии одной сессии с разными id: локально и в зеркале",
                    onClick: () => void findDuplicates()
                  },
                  state.busy === "duplicates" ? "Ищу дубли…" : "Найти дубли"
                ),
                plan !== null && plan !== void 0 ? h("span", { style: S.meta }, `Проверено: ${new Date(plan.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`) : null,
                duplicates !== null && duplicates !== void 0 ? h("span", { style: S.meta }, `Дублей: ${duplicates.duplicates ?? 0} · групп: ${duplicates.count ?? 0}`) : null
              ),
              state.planError ? h("div", { style: S.error }, state.planError) : null,
              state.duplicatesError ? h("div", { style: S.error }, state.duplicatesError) : null,
              plan === null || plan === void 0 ? h(
                "span",
                {
                  style: S.hint,
                  title: "Сравнение идёт с копией зеркала на этом компьютере: сеть не используется, журнал запусков не меняется."
                },
                "Сравнение локальных сессий с зеркалом; ничего не изменяется. Удаления выполняются только кнопкой «Применить удаления» в «Опасной зоне»."
              ) : h(
                Collapsible,
                {
                  key: `plan-${plan.at ?? ""}`,
                  title: "Результат проверки",
                  summary: "ничего не изменено",
                  badge: (plan.deletionCount ?? 0) > 0 ? String(plan.deletionCount) : void 0,
                  defaultOpen: true,
                  className: "dshs-plan-result"
                },
                h(
                  "div",
                  { style: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 } },
                  h("span", { style: S.ok }, state.planNote || "Проверка выполнена: ничего не изменено."),
                  ...plan.warnings?.length > 0 ? [h("div", { key: "warnings", style: S.error }, ...plan.warnings.map((warning, index) => h("div", { key: `w${index}` }, `Внимание: ${warning}`)))] : [],
                  // Задача 45: общий итог без пугающих сумм и разбивка по
                  // проектам: «к отправке N» / «только приём — не отправляется M».
                  h(
                    "div",
                    { className: "dshs-plan-summary", style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 } },
                    h("span", { style: { ...S.meta, minWidth: 0, textAlign: "justify", hyphens: "auto" } }, planSummaryLine),
                    ...planProjectLines.map((line, index) => h(
                      "span",
                      { key: `plan-project-${index}`, className: "dshs-plan-project", style: { ...S.hint, minWidth: 0, textAlign: "justify", hyphens: "auto" } },
                      line
                    )),
                    h(
                      "span",
                      { className: "dshs-plan-reason-hint", style: { ...S.hint, minWidth: 0, textAlign: "justify", hyphens: "auto" } },
                      SYNC_REASON_HINT
                    )
                  ),
                  h(
                    "div",
                    { style: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 } },
                    h(PlanBucket, { label: "Только локально", count: plan.counts?.onlyLocal ?? 0, bytes: plan.sizes?.onlyLocal ?? 0, items: plan.buckets?.onlyLocal ?? [], note: onlyLocalReasonNote }),
                    h(PlanBucket, { label: "Только в зеркале", count: plan.counts?.onlyCloud ?? 0, bytes: plan.sizes?.onlyCloud ?? 0, items: plan.buckets?.onlyCloud ?? [] }),
                    h(PlanBucket, { label: "Совпадают", count: plan.counts?.same ?? 0, bytes: plan.sizes?.same ?? 0, items: plan.buckets?.same ?? [] }),
                    h(PlanBucket, { label: "Локально новее", count: plan.counts?.localAhead ?? 0, bytes: plan.sizes?.localAhead ?? 0, items: plan.buckets?.localAhead ?? [] }),
                    h(PlanBucket, { label: "В зеркале новее", count: plan.counts?.cloudAhead ?? 0, bytes: plan.sizes?.cloudAhead ?? 0, items: plan.buckets?.cloudAhead ?? [] }),
                    h(PlanBucket, { label: "Расхождения", count: plan.counts?.conflicts ?? 0, bytes: plan.sizes?.conflicts ?? 0, items: plan.buckets?.conflicts ?? [] }),
                    h(PlanBucket, { label: "Дубли", count: plan.counts?.duplicates ?? 0, bytes: plan.sizes?.duplicates ?? 0, items: plan.buckets?.duplicates ?? [] })
                  ),
                  (plan.duplicates?.groups?.length ?? 0) > 0 ? h(
                    Collapsible,
                    {
                      title: "Группы дублей",
                      summary: "основные копии помечены «=»",
                      badge: String(plan.duplicates.count ?? 0),
                      defaultOpen: false
                    },
                    h(
                      "div",
                      { className: "dshs-duplicates-groups" },
                      ...(plan.duplicates.groups ?? []).slice(0, 20).map((group, index) => h(
                        "div",
                        { key: `pg${index}`, className: "dshs-duplicates-group" },
                        h(
                          "span",
                          { className: "dshs-duplicates-head" },
                          h("span", { style: { fontSize: 11.5, fontWeight: 600 } }, `Основная копия: ${group.canonicalId}${(group.children ?? 0) > 0 ? ` · детей: ${group.children}` : ""}`),
                          h("span", { style: S.meta }, group.match === "contentHash" ? "по содержимому" : "по событиям и размеру")
                        ),
                        ...(group.sessions ?? []).filter((session) => session.canonical !== true).map((session) => h(
                          "span",
                          { key: session.id, style: { fontSize: 11.5, opacity: 0.8, overflowWrap: "anywhere" } },
                          `− ${session.id}${session.side !== void 0 && session.side !== "" ? ` [${session.side === "both" ? "локально и в зеркале" : session.side === "mirror" ? "в зеркале" : session.side === "local" ? "локально" : "удалена"}]` : ""}`
                        ))
                      )),
                      (plan.duplicates?.groups?.length ?? 0) > 20 ? h("span", { style: { fontSize: 11, opacity: 0.6 } }, `… ещё групп: ${plan.duplicates.groups.length - 20}`) : null
                    )
                  ) : null,
                  duplicates !== null && duplicates !== void 0 ? h(
                    "div",
                    { className: "dshs-duplicates-card" },
                    h(
                      "span",
                      { style: (duplicates.duplicates ?? 0) > 0 ? S.note : S.ok },
                      duplicates.duplicates > 0 ? `Найдено лишних копий: ${duplicates.duplicates} (групп: ${duplicates.count}). Каноническая копия каждой группы останется.` : duplicates.message ?? "Дублей нет: копий одной сессии с разными id не найдено."
                    ),
                    duplicateGroups.length > 0 ? h(
                      "div",
                      { className: "dshs-duplicates-groups" },
                      ...duplicateGroups.slice(0, 20).map((group, index) => h(
                        "div",
                        { key: `dg${index}`, className: "dshs-duplicates-group" },
                        h(
                          "span",
                          { className: "dshs-duplicates-head" },
                          h("span", { style: { fontSize: 11.5, fontWeight: 600 } }, `Основная копия: ${group.canonicalId}${(group.children ?? 0) > 0 ? ` · детей: ${group.children}` : ""}`),
                          h("span", { style: S.meta }, `лишних: ${(group.supersededIds ?? []).length}`)
                        ),
                        ...(group.sessions ?? []).map((session) => h(
                          "span",
                          { key: session.id, style: { fontSize: 11.5, opacity: session.canonical === true ? 0.95 : 0.75, overflowWrap: "anywhere" } },
                          `${session.canonical === true ? "= основная" : "− лишняя"} ${session.id}`
                        ))
                      )),
                      duplicateGroups.length > 20 ? h("span", { style: { fontSize: 11, opacity: 0.6 } }, `… ещё групп: ${duplicateGroups.length - 20}`) : null
                    ) : null,
                    h("span", { style: S.hint }, "Удалить лишние копии навсегда можно в «Опасной зоне»: основная копия каждой группы останется.")
                  ) : null,
                  (plan.localSkipped ?? 0) > 0 ? h(
                    "span",
                    { style: S.note },
                    `Локальных сессий не участвует в обмене: ${plan.localSkipped}` + (planLocalReasons.length > 0 ? ` (${planLocalReasons.map((reason) => `${reason.label}: ${reason.count}`).join("; ")})` : " (режим «локальная»)") + "."
                  ) : null
                )
              )
            )
          ),
          // --- 2a. «Автоматизация и вложения»: retention/пустые/GC/уведомления
          h(
            Card,
            {
              title: "Автоматизация и вложения",
              hint: "Вложения, пустые сессии, уведомления и уборка старых бэкапов. «Сохранить» применяет поля карточки.",
              meta: h(SaveBadge, { dirty: automationDirty })
            },
            // §5.4: сколько дней вложения хранятся в облаке. 0 — не хранить:
            // в зеркало они не уходят, локальные копии остаются.
            h(
              "label",
              { style: S.field, title: "Сколько дней вложения остаются в облачной копии. 0 — не хранить в облаке (локальные файлы остаются)." },
              h("span", { style: S.label }, "Хранить вложения в облаке (дней)"),
              h("input", {
                style: { ...S.input, maxWidth: 160, colorScheme: themeScheme() },
                type: "number",
                inputMode: "numeric",
                min: 0,
                max: ATTACHMENTS_RETENTION_MAX_DAYS,
                step: 1,
                title: "От 0 до 3650 дней. 0 — не хранить вложения в облаке, 30 — значение по умолчанию.",
                value: draft.attachmentsRetentionDays,
                onChange: (event) => set({ attachmentsRetentionDays: clampRetentionDays(event.target.value) })
              }),
              h(
                "span",
                { style: { fontSize: 11, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))" } },
                "0 — не хранить в облаке; локальные копии остаются. Максимум 3650 дней."
              )
            ),
            // P1-4: пустые сессии (только заголовок, без названия) не уходят в
            // облако; локальная копия через N часов удаляется безвозвратно.
            h(
              "label",
              { style: S.field, title: "Пустые сессии — только заголовок лога, без названия и переписки. Через N часов локальная копия удаляется безвозвратно. 0 — не удалять автоматически." },
              h("span", { style: S.label }, "Убирать пустые сессии через (часов)"),
              h("input", {
                style: { ...S.input, maxWidth: 160, colorScheme: themeScheme() },
                type: "number",
                inputMode: "numeric",
                min: 0,
                max: BLANK_QUARANTINE_MAX_HOURS,
                step: 1,
                title: "От 0 до 8760 часов. 0 — автоудаление пустых сессий выключено, 24 — значение по умолчанию.",
                value: draft.blankQuarantineHours,
                onChange: (event) => set({ blankQuarantineHours: clampBlankQuarantineHours(event.target.value) })
              }),
              h(
                "span",
                { style: { fontSize: 11, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))" } },
                "Пустые в облако не отправляются; 0 — не удалять автоматически. Кнопка «Убрать пустые сейчас» в «Опасной зоне» работает всегда."
              )
            ),
            // A4: записанный алерт синхронизации дублируется в общий канал
            // dsh-notify (плагин «Уведомления»). Один алерт — одно уведомление.
            h(
              "label",
              {
                style: S.checkboxRow,
                title: "При серии ошибок синхронизации показать уведомление через плагин «Уведомления» (dsh-notify). Один алерт — одно уведомление, не чаще раза в 6 часов."
              },
              h("input", {
                type: "checkbox",
                checked: alertsNotifyChecked,
                onChange: (event) => set({ alertsNotify: event.target.checked })
              }),
              h("span", null, "Уведомлять об ошибках синхронизации")
            ),
            h(
              "span",
              { style: { fontSize: 11, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))" } },
              "Через dsh-notify: «DSH: ошибка синхронизации» с видом ошибки и советом. Нужен установленный dsh-notify."
            ),
            h(
              "div",
              { style: S.row },
              h("span", { style: { ...S.dot, background: "var(--dsw-alias-state-success-primary, #2f9e44)" } }),
              h("span", null, data?.config?.autoUpdate === true ? "Автообновление включено: проверка раз в 6 часов, установка — автоматически." : "Автообновление выключено: новые версии ставит пользователь вручную.")
            ),
            h(SaveRow, {
              dirty: automationDirty,
              busy,
              busyText: "Сохранение…",
              onSave: saveCard,
              note: automationDirty ? "Поля изменены — нажмите «Сохранить»." : "Все изменения сохранены."
            })
          )
        ),
        // --- 3. «Сессии»: режимы, правила и онбординг нового устройства ----
        h(
          "div",
          panelProps("sessions"),
          // --- 3. «Сессии и режим»: группы, поиск, локальные/облачные -----
          h(
            Card,
            {
              title: "Сессии и режим",
              hint: "Локальная сессия остаётся только на этом устройстве: не отправляется, не принимается и не удаляется отметкой с другого компьютера.",
              meta: h(
                "div",
                { className: "dshs-sessions-card-meta", style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0, justifyContent: "flex-end" } },
                // M4: чип «Это новое устройство? N шагов» открывает карточку.
                h(OnboardingChip, { open: state.onboardingOpen === true, summary: data?.onboarding }),
                h(SessionGroupsCounter, null)
              )
            },
            h(SessionModesSection, null),
            // M6: карточка «Правила» — внутри «Сессии и режим», чтобы четыре
            // основные карточки страницы остались как в M3.
            h(SessionRulesPanel, null)
          ),
          // --- 3b. «Это новое устройство»: онбординг нового компьютера ------
          // Открывается чипом в шапке карточки «Сессии и режим»; шаги и блоки
          // «Песочница и доступы»/«Секреты» приносит GET /onboarding.
          state.onboardingOpen === true ? h(OnboardingCard, {
            data: state.onboarding,
            busy: state.onboardingBusy === true,
            error: state.onboardingError ?? "",
            notice: state.onboardingNotice ?? "",
            confirm: state.onboardingConfirm ?? ""
          }) : null
        ),
        // --- 4. «Ещё»: профиль, окружение, обслуживание, внешний плагин -----
        h(
          "div",
          panelProps("more"),
          h(
            Card,
            {
              title: "Профиль",
              hint: "Оформление, язык, плагины, настройки, история расходов и задачи переезжают на другое устройство. Сначала показываем план приёма, применяем — по кнопке."
            },
            h(ProfileLayerSection, null)
          ),
          h(
            Card,
            {
              title: t("sectionChecks"),
              hint: "Зелёная точка — проверка пройдена, красная — нужна настройка."
            },
            checks.length === 0 ? h("span", { style: S.hint }, state.loading ? "Проверка…" : "Не удалось получить данные от host-части.") : null,
            ...checks.map(
              (check) => h(
                "div",
                { key: check.id, style: S.row },
                h("span", {
                  style: {
                    ...S.dot,
                    background: check.ok ? "var(--dsw-alias-state-success-primary, #2f9e44)" : "var(--dsw-alias-state-error-primary, #d1242f)"
                  }
                }),
                h("span", { style: { minWidth: 150 } }, check.title),
                h("span", { style: S.meta }, check.detail)
              )
            ),
            checks.some((check) => !check.ok) ? h("span", { style: S.note }, checks.filter((check) => !check.ok).map((check) => check.hint).join(" ")) : null
          ),
          h(
            Card,
            { title: t("sectionMaintenance"), hint: "Проверка версии плагина и служебные действия." },
            update?.status === "behind" ? h("span", { style: { ...S.label, fontWeight: 600 } }, `${t("title")}: доступно обновление`) : null,
            h(
              "span",
              { style: S.hint },
              update === null ? "Проверяем версию…" : update.status === "behind" ? `плагин «${t("title")}»: ${update.version ? `v${update.version} ` : ""}${shortSha(update.installed)} → ${shortSha(update.latest)} — установится автоматически.` : typeof update.description === "string" && update.description !== "" ? update.description : update.status === "local" ? "Локальная установка — автообновление не применяется; свежий код уже на месте." : update.status === "current" ? `Актуально (${shortSha(update.installed)})` : update.detail !== void 0 && update.detail !== "" ? `Проверка не удалась: ${update.detail}` : "Состояние неизвестно"
            ),
            update?.status === "behind" ? h(
              "div",
              { style: S.cardActions },
              h("button", { type: "button", style: S.button, onClick: () => void applyUpdate() }, "Обновить")
            ) : null,
            updateNote !== "" ? h("span", { style: S.note }, updateNote) : null,
            h("span", { style: S.hint }, "Проверка обновлений идёт раз в 6 часов; установленная версия применяется при следующем запуске DSH.")
          ),
          h(
            Card,
            {
              title: "Архив и восстановление",
              hint: "«Забрать всё» собирает сессии, вложения и профиль в один ZIP. Восстановление сначала проверяет архив и показывает план, затем по отдельной кнопке пишет только отсутствующие файлы; существующие не перезаписываются."
            },
            h(ArchiveSection, null)
          ),
          // --- служебные карточки идут внутри «Дополнительно» ---------------
          external?.found ? h(
            Card,
            {
              title: t("sectionExternal"),
              meta: h(SaveBadge, { dirty: storageDirty })
            },
            h(
              "span",
              { style: S.hint },
              external.callable ? `Найден «${external.name}» с программным интерфейсом — синхронизация выполняется через него.` : `Найден «${external.name}»${external.configured ? " (настроен)" : ""}, но он не публикует интерфейс для вызова. Используется встроенный движок; чтобы плагины не мешали друг другу, оставьте активным один.`
            ),
            external.callable ? h(
              "label",
              { style: S.checkboxRow },
              h("input", {
                type: "checkbox",
                checked: draft.useExternal,
                onChange: (event) => set({ useExternal: event.target.checked })
              }),
              h("span", null, "Предпочитать внешний плагин, пока он доступен")
            ) : null,
            mode === "external" ? h("span", { style: S.ok }, "Активен режим: через внешний плагин") : null,
            // «Предпочитать внешний плагин» сохраняется тем же полным
            // payload, что и «Хранилище»; без своей кнопки изменение
            // оставалось бы несохранённым.
            h(SaveRow, {
              dirty: storageDirty,
              busy,
              busyText: "Сохранение…",
              onSave: saveCard,
              note: storageDirty ? "Поля изменены — нажмите «Сохранить»." : "Все изменения сохранены."
            })
          ) : null
        ),
        // --- 5. «Опасная зона»: только безвозвратное удаление ----------------
        h(
          "div",
          { ...panelProps("danger"), className: "dshs-tabpanel dshs-tabpanel-danger dshs-danger-panel" },
          h(
            "div",
            {
              className: "dshs-danger-warning",
              role: "note",
              style: { ...S.card, gap: 8, borderColor: "color-mix(in srgb, var(--dsw-alias-state-error-primary, #d1242f) 40%, transparent)" }
            },
            h("div", { style: S.cardHead }, h("span", { style: S.accent }), h("h2", { style: S.cardTitle }, "Удаление безвозвратное")),
            h(
              "span",
              { style: { ...S.hint, minWidth: 0, textAlign: "justify", hyphens: "auto" } },
              "Отменить удаление или восстановить сессии нельзя. Сессия удаляется сразу и навсегда — на этом устройстве, в зеркале, резервном канале и вложениях. В истории Git могут остаться старые коммиты с прежними версиями, но в рабочей ветке и на устройствах сессии исчезнут."
            )
          ),
          state.deletionResult !== null && state.deletionResult !== void 0 || state.deletionError ? (() => {
            const outcome = state.deletionResult ?? null;
            const layers = Array.isArray(outcome?.layers) ? outcome.layers : [];
            const overall = outcome?.overall ?? "failed";
            const color = overall === "done" ? "var(--dsw-alias-state-success-primary, #2f9e44)" : overall === "failed" ? "var(--dsw-alias-state-error-primary, #d1242f)" : "var(--dsw-alias-state-warn-primary, #e8590c)";
            return h(
              "section",
              {
                className: "dshs-deletion-result",
                "data-overall": overall,
                role: "status",
                "aria-live": "polite",
                "aria-label": "Итог удаления",
                style: { ...S.card, gap: 8, borderColor: color }
              },
              h(
                "div",
                { style: S.cardHead },
                h("span", { style: { ...S.accent, background: color } }),
                h("h2", { style: { ...S.cardTitle, margin: 0 } }, outcome !== null ? deletionOutcomeTitle(outcome) : "Удаление не удалось")
              ),
              state.deletionError ? h("span", { style: S.error, role: "alert" }, state.deletionError) : null,
              outcome?.alreadyDeleted === true ? h("span", { style: S.hint }, "Эти сессии уже удалены — повторять нечего.") : null,
              outcome?.overall === "partial" ? h("span", { style: S.note }, "Удаление не завершено на всех слоях. Нажмите «Повторить» — будет продолжено с того же места.") : null,
              outcome?.jobId ? h("span", { style: S.meta }, `Задание: ${outcome.jobId}`) : null,
              ...layers.map((layer) => h(
                "div",
                {
                  key: layer.key,
                  className: "dshs-deletion-layer",
                  "data-layer": layer.key,
                  "data-status": layer.status,
                  style: { display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", minWidth: 0, fontSize: 12 }
                },
                h("span", { "aria-hidden": "true", style: { fontWeight: 700 } }, layer.tone === "ok" ? "✓" : layer.tone === "error" ? "✕" : layer.tone === "warn" ? "!" : "–"),
                h("span", { style: { fontWeight: 600, minWidth: 0 } }, layer.label),
                h(
                  "span",
                  { style: S.meta },
                  `${layer.statusLabel !== "" ? layer.statusLabel : layerStatusLabel(layer.status)}${layer.count > 0 ? ` · ${layer.count}` : ""}${layer.pending.length > 0 ? ` · ещё ${layer.pending.length}` : ""}`
                ),
                layer.error !== "" ? h("span", { style: { ...S.error, minWidth: 0, overflowWrap: "anywhere" } }, layer.error) : null
              )),
              overall !== "done" || state.deletionError ? h(
                "div",
                { style: S.buttons },
                h(
                  "button",
                  {
                    type: "button",
                    style: S.danger,
                    disabled: busy,
                    title: "Повторить удаление тем же вызовом с теми же сессиями",
                    onClick: () => void retryDeletion()
                  },
                  busy ? "Повторяю…" : "Повторить"
                )
              ) : null
            );
          })() : null,
          h(
            Card,
            {
              title: "Удалить сессии по плану",
              hint: "Безвозвратное удаление сессий, которые план предлагает убрать из зеркала. Сначала постройте план кнопкой «Проверить» на вкладке «Синхронизация».",
              meta: plan !== null && plan !== void 0 && (plan.deletionCount ?? 0) > 0 ? h("span", { style: { ...S.badge, background: "rgba(209,36,47,0.16)" } }, String(plan.deletionCount)) : null
            },
            plan === null || plan === void 0 ? h("span", { style: S.hint }, "План ещё не построен: нажмите «Проверить» на вкладке «Синхронизация», затем вернитесь сюда.") : (plan.deletionCount ?? 0) <= 0 ? h("span", { style: { fontSize: 12, opacity: 0.75 } }, "Удалять нечего: в плане нет сессий к удалению.") : h(
              "div",
              { className: "dshs-danger-block" },
              h("span", { style: S.note }, `Было бы удалено из зеркала: ${plan.deletionCount}. Это только список — до подтверждения ничего не удаляется.`),
              (plan.requireConfirmation?.subagents ?? 0) > 0 ? h("span", { style: S.note }, `Вместе с родителем будут удалены субагенты: ${plan.requireConfirmation.subagents}. Восстановить их будет нельзя.`) : null,
              plan.requireConfirmation?.overCount === true ? h("span", { style: S.note }, `Больше ${plan.requireConfirmation.maxCount ?? 5} сессий: убедитесь, что это не сбой доступа к диску.`) : null,
              h(
                CollapsedItem,
                {
                  title: "Удаления",
                  summary: `${plan.deletionCount} · безвозвратно`,
                  badge: String(plan.deletionCount)
                },
                h(
                  "div",
                  { style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0, maxHeight: 200, overflowY: "auto", overscrollBehavior: "contain" } },
                  ...(plan.deletions ?? []).slice(0, 50).map((item) => h(
                    "span",
                    {
                      key: item.id,
                      title: String(item.shortId ?? shortSessionId(item.id)),
                      style: { fontSize: 11.5, overflowWrap: "anywhere" }
                    },
                    `${item.title !== void 0 && item.title !== "" ? item.title : "Без названия"} (${item.humanReason ?? item.reason})`
                  )),
                  (plan.deletions?.length ?? 0) > 50 ? h("span", { style: { fontSize: 11, opacity: 0.6 } }, `… ещё ${plan.deletions.length - 50}`) : null
                )
              ),
              confirmDeletions ? h(
                DangerConfirm,
                { label: "Подтверждение безвозвратного удаления", onCancel: () => setConfirmDeletions(false) },
                h("span", { style: S.error }, `Удалить ${plan.deletionCount} сессий навсегда? Сессии исчезнут на этом устройстве, в зеркале, резервном канале и вложениях. Восстановить их будет нельзя.`),
                h("span", { style: S.hint }, "В истории Git могут остаться старые коммиты с прежними версиями, но из рабочей ветки они исчезнут."),
                h(
                  "div",
                  { style: S.buttons },
                  h(
                    "button",
                    { type: "button", style: S.danger, disabled: busy || planDeletionIds().length === 0, "data-action": "prune-confirm", onClick: () => void applyPlanDeletions() },
                    state.busy === "prune" ? "Удаляю…" : `Удалить навсегда (${plan.deletionCount})`
                  ),
                  h("button", { type: "button", style: S.button, disabled: busy, onClick: () => setConfirmDeletions(false) }, "Отмена")
                )
              ) : h(
                "div",
                { style: S.buttons },
                h(
                  "button",
                  {
                    type: "button",
                    style: S.danger,
                    disabled: busy || planDeletionIds().length === 0,
                    "data-action": "prune",
                    title: "Удалить эти сессии из зеркала и всех копий безвозвратно; восстановить их будет нельзя",
                    onClick: () => setConfirmDeletions(true)
                  },
                  `Применить удаления (${plan.deletionCount})`
                )
              )
            )
          ),
          h(
            Card,
            {
              title: "Удалить дубли",
              hint: "Лишние копии одной и той же сессии с разными id. Основная копия каждой группы остаётся; лишние копии удаляются безвозвратно.",
              meta: duplicateGroups.length > 0 ? h("span", { style: { ...S.badge, background: "rgba(209,36,47,0.16)" } }, String(duplicates.duplicates ?? duplicateLoserIds().length)) : null
            },
            duplicateGroups.length === 0 ? h("span", { style: S.hint }, "Дублей не найдено. Нажмите «Найти дубли» на вкладке «Синхронизация».") : confirmDuplicates ? h(
              DangerConfirm,
              { label: "Подтверждение удаления дублей", onCancel: () => setConfirmDuplicates(false), className: "dshs-duplicates-actions" },
              h("span", { style: S.error }, `Удалить ${duplicates.duplicates ?? duplicateLoserIds().length} лишних копий навсегда? Основные копии останутся. Восстановить лишние копии будет нельзя.`),
              h(
                "button",
                {
                  type: "button",
                  style: S.danger,
                  disabled: busy,
                  "data-action": "duplicates-confirm",
                  onClick: () => void applyDuplicateQuarantine()
                },
                state.busy === "duplicates-quarantine" ? "Удаляю…" : `Удалить дубли навсегда (${duplicates.duplicates ?? duplicateLoserIds().length})`
              ),
              h("button", { type: "button", style: S.button, disabled: busy, onClick: () => setConfirmDuplicates(false) }, "Отмена")
            ) : h(
              "div",
              { className: "dshs-duplicates-actions" },
              h(
                "button",
                {
                  type: "button",
                  style: S.danger,
                  disabled: busy || duplicateLoserIds().length === 0,
                  "data-action": "duplicates",
                  title: "Удалить лишние копии навсегда; основные копии останутся",
                  onClick: () => setConfirmDuplicates(true)
                },
                `Удалить дубли навсегда (${duplicates.duplicates ?? duplicateLoserIds().length})`
              ),
              h("span", { style: S.hint }, "Будут удалены только лишние копии: основная копия каждой группы останется. Отменить удаление будет нельзя.")
            )
          ),
          h(
            Card,
            {
              title: "Удалить пустые сессии",
              hint: "Пустые сессии — только заголовок лога, без названия и переписки. Удаляются безвозвратно; непустые, активные и защищённые правилами не трогаются.",
              meta: blankCount > 0 ? h("span", { style: { ...S.badge, background: "rgba(209,36,47,0.16)" } }, String(blankCount)) : null
            },
            h(
              "div",
              {
                className: "dshs-blank-line",
                "data-blank-count": String(blankCount),
                style: { display: "flex", flexDirection: "column", gap: 8, minWidth: 0, fontSize: 12 }
              },
              h(
                "span",
                { style: { minWidth: 0, textAlign: "justify", hyphens: "auto" } },
                blankInfo === null ? "Сколько пустых сессий — пока неизвестно: обновите состояние." : blankCount > 0 ? `Пустых сессий: ${blankCount}${blankHours > 0 ? `; автоудаление через ${blankHours} ч` : " — автоудаление выключено"}` : `Пустых сессий нет${blankHours === 0 ? " — автоудаление выключено" : ""}`
              ),
              confirmBlanks ? h(
                DangerConfirm,
                { label: "Подтверждение удаления пустых сессий", onCancel: () => setConfirmBlanks(false) },
                h("span", { style: S.error }, `Удалить ${blankCount} пустых сессий навсегда? Восстановить их будет нельзя.`),
                h(
                  "div",
                  { style: S.buttons },
                  h(
                    "button",
                    { type: "button", style: S.danger, disabled: busy || blankCount === 0, "data-action": "blank-quarantine-confirm", onClick: () => void removeBlanks() },
                    state.busy === "blank-quarantine" ? "Удаляю…" : `Да, удалить навсегда (${blankCount})`
                  ),
                  h("button", { type: "button", style: S.button, disabled: busy, onClick: () => setConfirmBlanks(false) }, "Отмена")
                )
              ) : h(
                "div",
                { style: S.buttons },
                h(
                  "button",
                  {
                    type: "button",
                    style: S.danger,
                    className: "dshs-btn-small",
                    disabled: busy || blankCount === 0,
                    title: "Удалить пустые сессии безвозвратно. Потребует подтверждения; непустые, активные и явно защищённые не трогаются. Запись убирается и из workspace.",
                    "data-action": "blank-quarantine",
                    onClick: () => setConfirmBlanks(true)
                  },
                  `Убрать пустые сейчас`
                )
              )
            )
          ),
          h(
            Card,
            {
              title: "Убрать старые бэкапы и кэши",
              hint: "Удаляет только безопасные старые бэкапы и кэши старше срока. Сессии, зеркало, настройки и вложения не трогаются.",
              meta: gcCount > 0 ? h("span", { style: { ...S.badge, background: "rgba(209,36,47,0.16)" } }, String(gcCount)) : null
            },
            h(
              "div",
              { style: { ...S.field, gap: 6 } },
              h(
                "span",
                { style: S.hint, className: "dshs-gc-line", "data-gc-count": String(gcCount), "data-gc-bytes": String(gcBytes) },
                gcText
              ),
              confirmGc ? h(
                DangerConfirm,
                { label: "Подтверждение уборки старых бэкапов", onCancel: () => setConfirmGc(false) },
                h("span", { style: S.note }, `Убрать ${gcCount} каталог(ов) старых бэкапов и кэшей? Сессии и зеркало не пострадают.`),
                h(
                  "div",
                  { style: S.buttons },
                  h(
                    "button",
                    { type: "button", style: S.danger, disabled: busy || gcCount === 0, "data-action": "gc-confirm", onClick: () => void cleanupBackups() },
                    state.busy === "gc" ? "Убираю…" : "Да, убрать"
                  ),
                  h("button", { type: "button", style: S.button, disabled: busy, onClick: () => setConfirmGc(false) }, "Отмена")
                )
              ) : h(
                "div",
                { style: S.buttons },
                h(
                  "button",
                  {
                    type: "button",
                    style: S.button,
                    disabled: busy || !gcEnabled || gcCount === 0,
                    title: "Убрать безопасные старые бэкапы и кэши старше срока. Потребует подтверждения; сессии, зеркало и важные json не трогаются.",
                    "aria-label": "Убрать старые бэкапы",
                    "data-action": "gc",
                    onClick: () => void cleanupBackups()
                  },
                  state.busy === "gc" ? "Убираю…" : "Убрать старые бэкапы"
                )
              )
            )
          )
        )
      );
    }
    function SyncFooterRow() {
      const state = useSnapshot();
      const data = state.data;
      const ready = data !== null && data !== void 0;
      const pending = ready && data.pending === true;
      const backup = ready ? data.backup : void 0;
      const percent = backup?.percent;
      const done = typeof percent === "number" && percent >= 100;
      const dot = !ready ? "rgba(128,128,128,0.6)" : pending ? "#e8590c" : "#2f9e44";
      const label = !ready ? "Синхронизация…" : pending ? "Есть изменения" : "Синхронизировано";
      const text = typeof percent === "number" && !done ? `Резерв ${percent}%` : label;
      return h(
        "div",
        {
          id: "dsh-sync-footer-row",
          title: backup ? `Резервная копия: ${percent}% (${backup.doneFiles} из ${backup.totalFiles} файлов)` : "Синхронизация сессий",
          style: {
            display: "flex",
            alignItems: "center",
            gap: 8,
            height: 32,
            width: 136,
            minWidth: 136,
            maxWidth: 136,
            flex: "0 1 136px",
            padding: "0 10px",
            margin: "0 2px",
            border: "1px solid var(--dsw-alias-border-l2)",
            borderRadius: 8,
            background: "color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)",
            boxSizing: "border-box",
            fontSize: 12.5,
            fontWeight: 700,
            lineHeight: 1,
            color: "inherit",
            whiteSpace: "nowrap",
            overflow: "hidden"
          }
        },
        h("span", {
          style: {
            width: 7,
            height: 7,
            borderRadius: 4,
            background: dot,
            flex: "0 0 auto"
          }
        }),
        h("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } }, text)
      );
    }
    return {
      SyncCard,
      SyncFooterRow,
      ReserveProgress,
      megabytesText,
      shortReserveFile
    };
  }

  // src/client/notify.mjs
  var NOTIFY_PUSH_ROUTE = "/api/dsh-notify/push";
  var SYNC_ALERT_SOURCE = "dsh-sessions";
  var SYNC_ALERT_TITLE = "DSH: ошибка синхронизации";
  var SYNC_ALERT_DEDUPE_PREFIX = "dsh-sync-alert:";
  var SYNC_ALERT_MESSAGE_MAX = 600;
  var SYNC_ALERT_TITLE_MAX = 160;
  var pushedAlerts = /* @__PURE__ */ new Set();
  function resetAlertPushMemory() {
    pushedAlerts.clear();
  }
  function textOf(value) {
    return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  }
  function clip(value, max) {
    const text = textOf(value);
    if (text === "") return "";
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }
  function alertPushPayload(alert) {
    if (alert === null || alert === void 0 || typeof alert !== "object" || Array.isArray(alert)) return null;
    const at = textOf(alert.at);
    if (at === "") return null;
    const kind = clip(alert.errorKind, 40) || clip(alert.reason, 40) || "unknown";
    const detail = clip(alert.message, 400);
    const hint = clip(alert.hint, 300);
    const head = detail === "" ? kind : `${kind}: ${detail}`;
    const message = (hint === "" ? head : `${head}. ${hint}`).slice(0, SYNC_ALERT_MESSAGE_MAX);
    return {
      source: SYNC_ALERT_SOURCE,
      tone: "error",
      title: clip(SYNC_ALERT_TITLE, SYNC_ALERT_TITLE_MAX),
      message,
      dedupeKey: `${SYNC_ALERT_DEDUPE_PREFIX}${at}`,
      actions: [{ type: "reload", label: "Перезагрузить" }]
    };
  }
  async function pushSyncAlert(state) {
    if (state === null || state === void 0 || typeof state !== "object") {
      return { sent: false, reason: "no-state" };
    }
    if (state.ok === false) return { sent: false, reason: "state-error" };
    const alerts = state.config?.alerts;
    if (alerts?.enabled === false) return { sent: false, reason: "alerts-disabled" };
    if (alerts?.notify === false) return { sent: false, reason: "notify-disabled" };
    const alert = state.metrics?.alert;
    if (alert === null || alert === void 0) return { sent: false, reason: "no-alert" };
    const payload = alertPushPayload(alert);
    if (payload === null) return { sent: false, reason: "no-at" };
    if (pushedAlerts.has(payload.dedupeKey)) return { sent: false, reason: "duplicate" };
    try {
      const response = await fetch(NOTIFY_PUSH_ROUTE, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (response?.ok !== true) {
        return { sent: false, reason: `http-${response?.status ?? 0}` };
      }
      pushedAlerts.add(payload.dedupeKey);
      return { sent: true, reason: "ok" };
    } catch {
      return { sent: false, reason: "unavailable" };
    }
  }

  // src/client/icons.mjs
  function makeIcons(h) {
    function CloudModeIcon({ size = 14 }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          "aria-hidden": "true",
          focusable: "false",
          style: { flex: "0 0 auto" }
        },
        h("path", {
          d: "M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.2 4.5 4.5 0 0 0 7 18Z",
          stroke: "currentColor",
          strokeWidth: 1.6,
          strokeLinecap: "round",
          strokeLinejoin: "round"
        })
      );
    }
    function LocalModeIcon({ size = 14 }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          "aria-hidden": "true",
          focusable: "false",
          style: { flex: "0 0 auto" }
        },
        h("rect", {
          x: 4,
          y: 5,
          width: 16,
          height: 12,
          rx: 2,
          stroke: "currentColor",
          strokeWidth: 1.6
        }),
        h("path", { d: "M9 20h6", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" })
      );
    }
    function ShieldIcon({ size = 14, protectedByRule = true }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          "aria-hidden": "true",
          focusable: "false",
          style: { flex: "0 0 auto" }
        },
        h("path", {
          d: "M12 3.2 5.5 5.9v5.2c0 3.9 2.7 6.9 6.5 8.7 3.8-1.8 6.5-4.8 6.5-8.7V5.9L12 3.2Z",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinejoin: "round"
        }),
        protectedByRule === true ? h("path", {
          d: "m9.2 11.6 2 2 3.7-4",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round"
        }) : null
      );
    }
    function TrashIcon({ size = 14 }) {
      return h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: size,
          height: size,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
          focusable: false,
          style: { display: "block" }
        },
        h("path", { key: "lid", d: "M4 7h16" }),
        h("path", { key: "handle", d: "M9.5 4h5" }),
        h("path", { key: "body", d: "M6.5 7l.9 12.1a1 1 0 0 0 1 .9h7.2a1 1 0 0 0 1-.9L17.5 7" }),
        h("path", { key: "ribs", d: "M10 11v5.5M14 11v5.5" })
      );
    }
    function CloseIcon({ size = 14 }) {
      return h("svg", {
        viewBox: "0 0 24 24",
        width: size,
        height: size,
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.7,
        strokeLinecap: "round",
        "aria-hidden": true,
        focusable: false,
        style: { display: "block" }
      }, h("path", { d: "M6 6l12 12M18 6L6 18" }));
    }
    function WarningIcon({ size = 18 }) {
      return h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: size,
          height: size,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
          focusable: false,
          style: { display: "block", flex: "none" }
        },
        h("path", { key: "shape", d: "M12 3.6l9 15.8H3z" }),
        h("path", { key: "stem", d: "M12 9.5v4.4" }),
        h("path", { key: "dot", d: "M12 16.8h.01" })
      );
    }
    return { CloudModeIcon, LocalModeIcon, ShieldIcon, TrashIcon, CloseIcon, WarningIcon };
  }

  // src/client/primitives.mjs
  function makePrimitives({ h, createPortal, React, prefix, CloseIcon }) {
    function ToggleIcon({ open, onClick }) {
      return h(
        "button",
        {
          type: "button",
          onClick,
          title: open ? "Свернуть" : "Открыть",
          "aria-label": open ? "Свернуть" : "Открыть",
          "aria-expanded": open ? "true" : "false",
          style: {
            position: "absolute",
            // Свёрнутая карточка: по центру по вертикали. Развёрнутая: в углу.
            top: open ? 8 : "50%",
            transform: open ? "none" : "translateY(-50%)",
            right: 8,
            zIndex: 2,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: 32,
            height: 32,
            padding: 0,
            borderRadius: 10,
            border: "1px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.32))",
            background: "transparent",
            color: "var(--dsw-alias-label-primary, inherit)",
            cursor: "pointer"
          }
        },
        h(
          "svg",
          {
            width: 16,
            height: 16,
            viewBox: "0 0 24 24",
            fill: "none",
            "aria-hidden": "true",
            focusable: "false",
            style: { transform: open ? "rotate(180deg)" : "none", transition: "transform .15s ease" }
          },
          h("path", {
            d: "M6 15l6-6 6 6",
            stroke: "currentColor",
            strokeWidth: 2,
            strokeLinecap: "round",
            strokeLinejoin: "round"
          })
        )
      );
    }
    function CollapsedItem({ title, summary, badge, children }) {
      const [open, setOpen] = React.useState(false);
      return h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: 8,
            position: "relative",
            padding: "10px 44px 12px 12px",
            borderRadius: 10,
            border: "1px solid rgba(128,128,128,0.28)",
            background: "rgba(128,128,128,0.07)",
            boxSizing: "border-box"
          }
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 10 } },
          h("span", { style: { fontSize: 13, fontWeight: 600, flex: "0 0 auto" } }, title),
          badge !== void 0 && badge !== "" ? h(
            "span",
            {
              style: {
                fontSize: 10.5,
                padding: "1px 7px",
                borderRadius: 8,
                background: "rgba(106,139,208,0.22)",
                opacity: 0.9,
                flex: "0 0 auto"
              }
            },
            badge
          ) : null,
          h(
            "span",
            {
              style: {
                flex: 1,
                fontSize: 11.5,
                opacity: 0.6,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap"
              }
            },
            summary ?? ""
          ),
          h(ToggleIcon, { open, onClick: () => setOpen(!open) })
        ),
        open ? h(
          "div",
          {
            style: {
              display: "flex",
              flexDirection: "column",
              gap: 10,
              paddingTop: 10,
              marginTop: 2,
              borderTop: "1px solid rgba(128,128,128,0.24)"
            }
          },
          children
        ) : null
      );
    }
    function Modal({ open, onClose, closeLabel, title, description, footer, children, busy, role }) {
      const dialogRef = React.useRef(null);
      React.useEffect(() => {
        if (!open) return void 0;
        const node = dialogRef.current;
        const previous = document.activeElement;
        const focusableSelector = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]';
        const focusTarget = node !== null ? node.querySelector("[data-modal-autofocus]") ?? node.querySelector(focusableSelector) ?? node : null;
        if (focusTarget !== null && typeof focusTarget.focus === "function") {
          focusTarget.focus({ preventScroll: true });
        }
        const onKeyDown = (event) => {
          if (event.key === "Escape" && !event.shiftKey) {
            event.preventDefault();
            onClose();
            return;
          }
          if (event.key !== "Tab" || node === null) return;
          const items = [...node.querySelectorAll(focusableSelector)].filter((element) => !element.closest("[inert], [hidden]"));
          if (items.length === 0) {
            event.preventDefault();
            node.focus({ preventScroll: true });
            return;
          }
          const first = items[0];
          const last = items[items.length - 1];
          const active = document.activeElement;
          const leavingStart = event.shiftKey && (active === first || active === node);
          const leavingEnd = !event.shiftKey && active === last;
          if (leavingStart || leavingEnd) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus({ preventScroll: true });
          }
        };
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
          document.removeEventListener("keydown", onKeyDown, true);
          if (previous instanceof HTMLElement && previous.isConnected) {
            previous.focus({ preventScroll: true });
          }
        };
      }, [open]);
      if (!open) return null;
      return createPortal(h("div", { className: `${prefix}-root`, role: "presentation" }, [
        h("div", {
          key: "mask",
          className: `${prefix}-mask`,
          "aria-hidden": true,
          onClick: busy ? void 0 : onClose
        }),
        h("div", {
          key: "dialog",
          ref: dialogRef,
          tabIndex: -1,
          className: `${prefix}-dialog`,
          role: typeof role === "string" && role !== "" ? role : "dialog",
          "aria-modal": "true",
          "aria-label": title
        }, [
          h("div", { key: "content", className: `${prefix}-content` }, [
            h("div", { key: "header", className: `${prefix}-header` }, [
              h("h2", { key: "title", className: `${prefix}-title` }, title),
              h("button", {
                key: "close",
                type: "button",
                className: `${prefix}-close`,
                "aria-label": closeLabel,
                disabled: busy === true,
                onClick: onClose
              }, h(CloseIcon, { size: 14 }))
            ]),
            description !== void 0 && description !== "" ? h("p", {
              key: "description",
              className: `${prefix}-description`
            }, description) : null,
            children !== void 0 && children !== null ? h("div", {
              key: "body",
              className: `${prefix}-body`
            }, children) : null
          ]),
          footer !== void 0 && footer !== null ? h("div", {
            key: "footer",
            className: `${prefix}-footer`
          }, footer) : null
        ])
      ]), document.body);
    }
    function Button({ variant, danger, onClick, disabled, children }) {
      const classes = [`${prefix}-button`];
      if (variant === "primary") classes.push(`${prefix}-button-primary`);
      else classes.push(`${prefix}-button-outline`);
      if (danger === true) classes.push(`${prefix}-button-delete`);
      return h("button", {
        type: "button",
        className: classes.join(" "),
        disabled: disabled === true,
        onClick
      }, children);
    }
    function RelatedList({ rows, open, onToggle, t }) {
      return h("details", {
        className: `${prefix}-details`,
        open,
        onToggle: (event) => onToggle(event.currentTarget.open)
      }, [
        h(
          "summary",
          { key: "summary", className: `${prefix}-summary` },
          t("related.show", { count: String(rows.length) })
        ),
        h("div", { key: "list", className: `${prefix}-list` }, rows.map((row) => h("div", {
          key: row.sessionId,
          className: `${prefix}-row`
        }, [
          h("span", { key: "title", className: `${prefix}-row-title` }, row.title === "" ? t("related.untitled") : row.title),
          h("span", { key: "meta", className: `${prefix}-row-meta` }, [
            row.relation === "parent" ? t("related.parent") : t("related.child"),
            row.running === true ? t("related.running") : null
          ].filter(Boolean).join(" · "))
        ])))
      ]);
    }
    function FilesList({ files, open, onToggle, t }) {
      return h("details", {
        className: `${prefix}-details`,
        open,
        onToggle: (event) => onToggle(event.currentTarget.open)
      }, [
        h(
          "summary",
          { key: "summary", className: `${prefix}-summary` },
          t("files.show", { count: String(files.length) })
        ),
        h("div", { key: "list", className: `${prefix}-list` }, files.map((file) => h("div", {
          key: file.relative,
          className: `${prefix}-path`
        }, file.relative)))
      ]);
    }
    return { ToggleIcon, CollapsedItem, Button, Modal, RelatedList, FilesList };
  }

  // src/client/store.mjs
  var INITIAL_SNAPSHOT = Object.freeze({
    loading: true,
    data: null,
    error: "",
    busy: "",
    // Ручной обмен ждёт ответа: в подвале доступна кнопка «Отменить».
    runCanCancel: false,
    notice: "",
    // Компактная сводка последнего ручного действия (plan/push/pull): её
    // показывают карточка «Ручная синхронизация» и кнопки в подвале панели.
    syncResult: null,
    plan: null,
    planError: "",
    planNote: "",
    onboarding: null,
    onboardingOpen: false,
    onboardingBusy: false,
    onboardingError: "",
    onboardingNotice: "",
    onboardingConfirm: ""
  });
  function makeStore({ React }) {
    const listeners = /* @__PURE__ */ new Set();
    let snapshot = { ...INITIAL_SNAPSHOT };
    const getSnapshot = () => snapshot;
    const publish = (next) => {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    };
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const useSnapshot = () => {
      const [, force] = React.useReducer((n) => n + 1, 0);
      React.useEffect(() => {
        listeners.add(force);
        return () => listeners.delete(force);
      }, []);
      return snapshot;
    };
    return { listeners, getSnapshot, publish, notify, useSnapshot };
  }

  // src/client/labels.mjs
  var EMPTY = Object.freeze({});
  function makeLabels({ getSnapshot }) {
    const dictionaries = () => {
      const data = typeof getSnapshot === "function" ? getSnapshot()?.data : void 0;
      const labels = data?.labels;
      return labels !== null && typeof labels === "object" ? labels : EMPTY;
    };
    const entryOf = (group, code) => {
      const key = typeof code === "string" ? code : "";
      if (key === "") return void 0;
      const dictionary = dictionaries()[group];
      if (dictionary === null || typeof dictionary !== "object") return void 0;
      const entry = dictionary[key];
      if (typeof entry === "string") return { label: entry };
      return entry !== null && typeof entry === "object" ? entry : void 0;
    };
    const labelOf = (group, code, fallback = "") => {
      const entry = entryOf(group, code);
      if (typeof entry?.label === "string" && entry.label !== "") return entry.label;
      const key = typeof code === "string" ? code : "";
      return key !== "" ? key : fallback;
    };
    const labelOr = (group, code, fallback = "") => {
      const entry = entryOf(group, code);
      return typeof entry?.label === "string" && entry.label !== "" ? entry.label : fallback;
    };
    const toneOf = (group, code) => {
      const tone = entryOf(group, code)?.tone;
      return typeof tone === "string" ? tone : "";
    };
    const hintOf = (group, code) => {
      const hint = entryOf(group, code)?.hint;
      return typeof hint === "string" ? hint : "";
    };
    const templateOf = (group, code, params = {}, fallback = "") => {
      const template = labelOf(group, code, fallback);
      return String(template).replace(/\{(\w+)\}/g, (match, name) => params[name] === void 0 ? match : String(params[name]));
    };
    return { dictionaries, entryOf, labelOf, labelOr, toneOf, hintOf, templateOf };
  }

  // src/client/sessions.mjs
  var INDICATOR_TIP_MAX_WIDTH = 220;
  var INDICATOR_TIP_PAD = 8;
  function indicatorPanelBounds(el) {
    if (el === null || el === void 0 || typeof el !== "object") return null;
    const doc = typeof document !== "undefined" && document !== null ? document : void 0;
    const viewportWidth = typeof window !== "undefined" ? Number(window.innerWidth) || 0 : 0;
    let node = el.parentElement ?? null;
    let narrowFallback = null;
    let steps = 0;
    while (node && node !== doc?.body && node !== doc?.documentElement && steps < 40) {
      steps += 1;
      const rect = typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null;
      if (rect !== null && rect !== void 0 && Number(rect.width) > 0) {
        const style = typeof window !== "undefined" && typeof window.getComputedStyle === "function" ? window.getComputedStyle(node) : null;
        const overflow = `${style?.overflowY ?? ""} ${style?.overflow ?? ""}`;
        const scrolls = /auto|scroll|hidden|clip/.test(overflow);
        const narrow = Number(rect.width) <= 420 || viewportWidth > 0 && Number(rect.width) < viewportWidth / 2;
        if (scrolls && narrow) return rect;
        if (narrow && narrowFallback === null) narrowFallback = rect;
      }
      node = node.parentElement ?? null;
    }
    return narrowFallback;
  }
  function viewportBounds() {
    const width = typeof window !== "undefined" ? Number(window.innerWidth) || 0 : 0;
    const height = typeof window !== "undefined" ? Number(window.innerHeight) || 0 : 0;
    return { left: 0, top: 0, width, height, right: width, bottom: height };
  }
  function computeIndicatorTipBox({ anchor, panel, viewport, height, maxWidth = INDICATOR_TIP_MAX_WIDTH, pad = INDICATOR_TIP_PAD } = {}) {
    const frame = panel ?? viewport ?? { left: 0, top: 0, width: 0, height: 0 };
    const left0 = Number(frame.left) || 0;
    const top0 = Number(frame.top) || 0;
    const width0 = Number(frame.width) || Math.max(0, (Number(frame.right) || 0) - left0);
    const height0 = Number(frame.height) || Math.max(0, (Number(frame.bottom) || 0) - top0);
    const frameRight = Number.isFinite(Number(frame.right)) ? Number(frame.right) : left0 + width0;
    const frameBottom = Number.isFinite(Number(frame.bottom)) ? Number(frame.bottom) : top0 + height0;
    const width = Math.round(Math.max(60, Math.min(maxWidth, width0 - pad * 2)));
    const tipHeight = Math.max(0, Number(height) || 0);
    const minLeft = left0 + pad;
    const maxLeft = Math.max(minLeft, frameRight - width - pad);
    let left = (Number(anchor?.right) || 0) + pad;
    if (left > maxLeft) left = (Number(anchor?.left) || 0) - width - pad;
    left = Math.min(Math.max(left, minLeft), maxLeft);
    const minTop = top0 + pad / 2;
    const maxTop = Math.max(minTop, frameBottom - tipHeight - pad / 2);
    let top = (Number(anchor?.top) || 0) + (Number(anchor?.height) || 0) / 2 - tipHeight / 2;
    top = Math.min(Math.max(top, minTop), maxTop);
    return { left: Math.round(left), top: Math.round(top), width };
  }
  function placeIndicatorTip(el) {
    const tip = el?.querySelector?.(".dshs-ind-tip");
    if (!tip) return null;
    const anchor = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    if (anchor === null || anchor === void 0) return null;
    const view = viewportBounds();
    const panel = indicatorPanelBounds(el);
    const widthProbe = computeIndicatorTipBox({ anchor, panel, viewport: view, height: 0 });
    if (tip.style) {
      tip.style.width = `${widthProbe.width}px`;
      tip.style.maxWidth = `${widthProbe.width}px`;
    }
    const height = Number(tip.offsetHeight) || 42;
    const box = computeIndicatorTipBox({ anchor, panel, viewport: view, height });
    if (tip.style) {
      tip.style.left = `${box.left}px`;
      tip.style.top = `${box.top}px`;
      tip.style.width = `${box.width}px`;
      tip.style.maxWidth = `${box.width}px`;
    }
    return box;
  }
  function makeSessions({ h, React, labels }) {
    const SESSIONS_PATH = "/api/dsh-sync/sessions";
    const sessionStates = { data: {}, at: 0, listeners: /* @__PURE__ */ new Set() };
    async function refreshSessionStates(force) {
      if (!force && Date.now() - sessionStates.at < 2e4) return;
      try {
        const result = await post(SESSIONS_PATH, {});
        sessionStates.data = result ?? null;
        sessionStates.at = Date.now();
        for (const listener of sessionStates.listeners) listener();
      } catch {
      }
    }
    function useSessionStates() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        sessionStates.listeners.add(listener);
        void refreshSessionStates(false);
        return () => sessionStates.listeners.delete(listener);
      }, []);
      return sessionStates.data;
    }
    let sessionStatesAskedAt = 0;
    let sessionStatesAsking = false;
    function requestSessionStatesRefresh() {
      if (sessionStatesAsking) return;
      const now = Date.now();
      if (now - sessionStatesAskedAt < 3e3) return;
      sessionStatesAskedAt = now;
      sessionStatesAsking = true;
      void refreshSessionStates(true).finally(() => {
        sessionStatesAsking = false;
      });
    }
    const BADGE_TONE_COLORS = {
      ok: "var(--dsw-alias-state-success-primary, #2f9e44)",
      warn: "#e8590c",
      error: "var(--dsw-alias-state-error-primary, #d1242f)",
      muted: "rgba(128,128,128,0.85)",
      owner: "#7048e8",
      info: "#4882FF"
    };
    function badgeOf(code) {
      const tone = labels.toneOf("badges", code);
      return {
        color: BADGE_TONE_COLORS[tone] ?? BADGE_TONE_COLORS.muted,
        title: labels.labelOf("badges", code)
      };
    }
    function sessionLabel(session) {
      const id = String(session?.id ?? "").replace(/^session-/, "");
      const folder = String(session?.path ?? "").split(/[\\/]+/).filter(Boolean).pop() ?? "";
      const title = String(session?.title ?? "").replace(/\s+/g, " ").trim();
      const given = String(session?.shortId ?? "").replace(/\s+/g, " ").trim();
      const shortId = given !== "" ? given : id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
      const display = title === "" ? labels.labelOr("sessionTitles", "untitled", "Без названия") : title.slice(0, 80);
      return { id: display, title: display, shortId, folder };
    }
    function sessionGroupSummary(sessions = [], groups = void 0) {
      const list = Array.isArray(sessions) ? sessions : [];
      const subagentsCount = list.filter((session) => String(session?.parentSession ?? "") !== "").length;
      const orphanCount = list.filter((session) => session?.orphan === true).length;
      const derived = /* @__PURE__ */ new Set();
      for (const session of list) {
        if (session === null || typeof session !== "object") continue;
        const groupId = String(session.groupId ?? "").trim();
        const childrenCount = Number(session.childrenCount ?? 0) || 0;
        const groupSize = Number(session.groupSize ?? 1) || 1;
        if (groupId !== "" && (childrenCount > 0 || groupSize > 1)) derived.add(groupId);
      }
      const pick = (value, fallback) => {
        const number = Number(value);
        return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
      };
      const count = pick(groups?.count, derived.size);
      const subagents = pick(groups?.subagents, subagentsCount);
      const orphans = pick(groups?.orphans, orphanCount);
      const line = `групп: ${count}, субагентов: ${subagents}${orphans > 0 ? `, сирот: ${orphans}` : ""}`;
      return { groups: count, subagents, orphans, line };
    }
    function sessionGroupRows(sessions = [], expanded = void 0) {
      const list = (Array.isArray(sessions) ? sessions : []).filter((session) => session !== null && typeof session === "object");
      const byId = /* @__PURE__ */ new Map();
      for (const session of list) {
        const id = String(session.id ?? "");
        if (id !== "" && !byId.has(id)) byId.set(id, session);
      }
      const childrenOf = /* @__PURE__ */ new Map();
      for (const session of list) {
        const parent = String(session.parentSession ?? "").trim();
        if (parent === "" || !byId.has(parent) || parent === String(session.id ?? "")) continue;
        if (!childrenOf.has(parent)) childrenOf.set(parent, []);
        const kids = childrenOf.get(parent);
        if (!kids.includes(session.id)) kids.push(session.id);
      }
      const isOpen = (id) => expanded instanceof Set ? expanded.has(id) : Boolean(expanded?.[id]);
      const rows = [];
      const emitted = /* @__PURE__ */ new Set();
      const hidden = /* @__PURE__ */ new Set();
      const markHidden = (id) => {
        for (const childId of childrenOf.get(id) ?? []) {
          if (hidden.has(childId)) continue;
          hidden.add(childId);
          markHidden(childId);
        }
      };
      const emit = (session, depth) => {
        if (emitted.has(session.id)) return;
        emitted.add(session.id);
        const children = childrenOf.get(session.id) ?? [];
        const open = children.length > 0 && isOpen(session.id);
        rows.push({ session, depth, children, expanded: open, isParent: children.length > 0 });
        if (!open) {
          for (const childId of children) {
            hidden.add(childId);
            markHidden(childId);
          }
          return;
        }
        for (const childId of children) {
          const child = byId.get(childId);
          if (child !== void 0) emit(child, depth + 1);
        }
      };
      for (const session of list) {
        const parent = String(session.parentSession ?? "").trim();
        if (parent !== "" && byId.has(parent) && parent !== String(session.id ?? "")) continue;
        emit(session, 0);
      }
      for (const session of list) {
        if (emitted.has(session.id) || hidden.has(session.id)) continue;
        emit(session, 0);
      }
      return rows;
    }
    function SessionGroupsCounter() {
      const data = useSessionStates();
      const summary = sessionGroupSummary(data?.sessions ?? [], data?.groups);
      return h("span", {
        className: "dshs-groups-counter",
        title: "Группы «родитель + субагенты»: семьи и субагенты в них",
        "data-groups": String(summary.groups),
        "data-subagents": String(summary.subagents),
        "data-orphans": String(summary.orphans)
      }, summary.line);
    }
    const INDICATOR_COLORS = {
      brandFrom: "#6EE2FF",
      brandTo: "#4882FF",
      amber: "#F7BE4C",
      red: "#EC6064",
      gray: "#7E8694"
    };
    const INDICATOR_STATES = {
      synced: { kind: "cloud", percent: 100, fill: "gradient", color: INDICATOR_COLORS.brandTo, glow: true, short: "синхронизирована", badge: "synced" },
      pending: { kind: "cloud", percent: 55, fill: "amber", color: INDICATOR_COLORS.amber, short: "ждёт отправки", badge: "pending" },
      exchanging: { kind: "cloud", percent: 70, fill: "gradient", color: INDICATOR_COLORS.brandTo, dot: "run", short: "идёт обмен", badge: "exchanging" },
      conflict: { kind: "cloud", percent: 100, fill: "red", color: INDICATOR_COLORS.red, breathe: true, bang: true, short: "конфликт", badge: "conflict" },
      offline: { kind: "cloud", percent: 25, fill: "gray", color: INDICATOR_COLORS.gray, crossed: true, short: "нет связи", badge: "offline" },
      local: { kind: "monitor", percent: 0, color: INDICATOR_COLORS.gray, short: "только здесь", badge: "local" }
    };
    function indicatorTitleOf(code) {
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      return labels.labelOf("badges", spec.badge ?? code);
    }
    function indicatorStateOf(session, data) {
      if (session === null || session === void 0) return "pending";
      if (session.mode === "local") return "local";
      if (session.badge === "conflict") return "conflict";
      if (data?.syncing === true) return "exchanging";
      if (session.badge === "offline") return "offline";
      if (session.badge === "synced") return "synced";
      return "pending";
    }
    function outboxCount(data) {
      const candidates = [
        data?.outboxCount,
        data?.outbox?.count,
        data?.lastRun?.outbox?.count,
        data?.lastRun?.outbox
      ];
      for (const raw of candidates) {
        const value = typeof raw === "object" && raw !== null ? Number(raw.count) : Number(raw);
        if (Number.isFinite(value) && value > 0) return Math.trunc(value);
      }
      return 0;
    }
    function lastErrorLine(data) {
      const summary = data?.summary;
      const last = data?.lastRun;
      const errorKind = String(summary?.errorKind ?? last?.errorKind ?? "").trim();
      const raw = summary?.failures ?? last?.failures;
      const failures = Array.isArray(raw) ? raw.length : Math.max(0, Math.trunc(Number(raw)) || 0);
      if (errorKind === "" && failures === 0) return "";
      const parts = [];
      if (errorKind !== "") parts.push(`последняя ошибка: ${errorKind}`);
      if (failures > 0) parts.push(`неудач: ${failures}`);
      return parts.join(", ");
    }
    function indicatorTip(session, data) {
      const code = indicatorStateOf(session, data);
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      const badge = badgeOf(session?.badge);
      const modeLabel = labels.labelOf("modes", session?.mode === "local" ? "local" : "cloud");
      const stateTitle = indicatorTitleOf(code);
      const sameState = session?.badge === spec.badge;
      const stateLabel = sameState || session?.badge === void 0 ? stateTitle !== "" ? stateTitle : badge.title : `${stateTitle} (${badge.title})`;
      const size = formatBytesShort(session?.bytes);
      let sync = "ещё не синхронизировалась";
      if (session?.mode === "local") sync = "синхронизация отключена, данные только здесь";
      else if (session?.syncedAt) sync = `последняя синхронизация ${formatMoment(session.syncedAt)}`;
      const parts = [`${modeLabel} сессия`, stateLabel, sync];
      const origin = describeProvenance(session?.provenance);
      if (origin !== "") parts.push(origin);
      if (size !== "") parts.push(`размер ${size}`);
      if (session?.mode === "local" && session?.cloudCopy === true) parts.push("в облаке есть копия");
      return parts.join(" · ");
    }
    function indicatorTipId(session) {
      const raw = String(session?.id ?? "session").replace(/[^A-Za-z0-9_-]+/g, "-");
      return `dshs-ind-tip-${raw}`;
    }
    function shortIndicatorMoment(value) {
      const moment = formatMoment(value);
      if (moment === "—" || moment === "") return "";
      const [date, time] = moment.split(" ");
      if (!time) return date;
      const now = /* @__PURE__ */ new Date();
      const pad = (number) => String(number).padStart(2, "0");
      const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      return date === today ? time : `${date.slice(8, 10)}.${date.slice(5, 7)}`;
    }
    function indicatorTipLines(session, data) {
      const code = indicatorStateOf(session, data);
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      const modeLabel = labels.labelOf("modes", session?.mode === "local" ? "local" : "cloud");
      const shortTitle = String(spec.short ?? "").trim();
      const first = [modeLabel, shortTitle].filter((part) => part !== "").join(" · ");
      const parts = [];
      const moment = shortIndicatorMoment(session?.syncedAt);
      if (moment !== "") parts.push(moment);
      else if (code !== "local") parts.push("ещё не синхронизировалась");
      const size = formatBytesShort(session?.bytes);
      if (size !== "") parts.push(size);
      const second = parts.join(" · ");
      const lines = second === "" ? [first] : [first, second];
      const origin = describeProvenance(session?.provenance);
      if (origin !== "") lines.splice(1, 0, origin);
      return lines;
    }
    function syncCloudShape(session, spec, code) {
      const percent = Math.max(0, Math.min(100, Number(spec.percent) || 0));
      const rawId = String(session?.id ?? "session").replace(/[^A-Za-z0-9_-]+/g, "");
      const fillId = `dshs-ind-fill-${rawId}`;
      const clipId = `dshs-ind-clip-${rawId}`;
      const fill = spec.fill === "gradient" ? `url(#${fillId})` : spec.fill === "amber" ? INDICATOR_COLORS.amber : spec.fill === "red" ? INDICATOR_COLORS.red : INDICATOR_COLORS.gray;
      return h(
        "svg",
        {
          width: 20,
          height: 14,
          viewBox: "0 0 20 14",
          "aria-hidden": "true",
          focusable: "false"
        },
        h(
          "defs",
          { key: "defs" },
          h(
            "linearGradient",
            { id: fillId, x1: "0", y1: "0", x2: "1", y2: "1" },
            h("stop", { offset: "0", stopColor: INDICATOR_COLORS.brandFrom }),
            h("stop", { offset: "1", stopColor: INDICATOR_COLORS.brandTo })
          ),
          h("clipPath", { id: clipId }, h("rect", { x: 0, y: 0, width: percent / 100 * 20, height: 14 }))
        ),
        h(
          "g",
          {
            key: "shape",
            fill,
            "clip-path": `url(#${clipId})`,
            opacity: code === "offline" ? 0.9 : 1
          },
          h("circle", { key: "l", cx: 5.5, cy: 7, r: 3.1 }),
          h("circle", { key: "c", cx: 9.9, cy: 4.6, r: 3.9 }),
          h("circle", { key: "r", cx: 14.2, cy: 6.7, r: 2.8 }),
          h("rect", { key: "base", x: 2.6, y: 7.9, width: 13.7, height: 2.9, rx: 1.5 })
        ),
        spec.crossed === true ? h("path", {
          key: "cross",
          d: "M3.5 1.1 16.5 10.3",
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5,
          strokeLinecap: "round"
        }) : null,
        spec.crossed === true ? h("path", {
          key: "cross2",
          d: "M16.5 1.1 3.5 10.3",
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5,
          strokeLinecap: "round"
        }) : null
      );
    }
    function syncMonitorShape() {
      return h(
        "svg",
        {
          width: 20,
          height: 14,
          viewBox: "0 0 20 14",
          "aria-hidden": "true",
          focusable: "false"
        },
        h("rect", {
          key: "screen",
          x: 2,
          y: 1.2,
          width: 16,
          height: 7.6,
          rx: 1.5,
          fill: "none",
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5
        }),
        h("path", {
          key: "stand",
          d: "M7.4 10.6h5.2",
          stroke: INDICATOR_COLORS.gray,
          strokeWidth: 1.5,
          strokeLinecap: "round"
        })
      );
    }
    function SessionSyncIndicator({ sessionId, session: providedSession }) {
      const data = useSessionStates();
      const found = providedSession ?? (data?.sessions ?? []).find((item) => item.id === sessionId);
      const known = found !== void 0 && found !== null;
      const session = known ? found : { id: String(sessionId ?? ""), mode: "cloud", badge: "never" };
      React.useEffect(() => {
        requestSessionStatesRefresh();
      }, [sessionId, known]);
      const code = indicatorStateOf(session, data);
      const spec = INDICATOR_STATES[code] ?? INDICATOR_STATES.pending;
      const tip = indicatorTip(session, data);
      const lines = indicatorTipLines(session, data);
      const tipId = indicatorTipId(session);
      return h(
        "span",
        {
          className: "dshs-ind",
          "data-state": code,
          role: "img",
          tabIndex: 0,
          onMouseEnter: (event) => placeIndicatorTip(event.currentTarget),
          onFocus: (event) => placeIndicatorTip(event.currentTarget),
          "aria-label": tip,
          "aria-describedby": tipId
        },
        h(
          "span",
          { key: "shape", className: "dshs-ind-cloud", "aria-hidden": "true" },
          spec.kind === "monitor" ? syncMonitorShape() : syncCloudShape(session, spec, code),
          spec.bang === true ? h("span", { key: "bang", className: "dshs-ind-bang", "aria-hidden": "true" }, "!") : null
        ),
        h(
          "span",
          { key: "bar", className: "dshs-ind-bar", "aria-hidden": "true" },
          h("span", {
            className: `dshs-ind-bar-fill dshs-ind-bar-fill-${code}`,
            style: { width: `${spec.percent}%` }
          }),
          spec.dot === "run" ? h("span", { key: "run", className: "dshs-ind-run" }) : null
        ),
        h(
          "span",
          { key: "tip", id: tipId, className: "dshs-ind-tip", role: "tooltip" },
          lines.map((line, index) => h("span", {
            key: `line-${index}`,
            className: "dshs-ind-tip-line"
          }, line))
        )
      );
    }
    function SyncDot(props) {
      return h(SessionSyncIndicator, { sessionId: props?.sessionId });
    }
    return {
      sessionStates,
      refreshSessionStates,
      useSessionStates,
      requestSessionStatesRefresh,
      badgeOf,
      sessionLabel,
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      INDICATOR_COLORS,
      INDICATOR_STATES,
      indicatorTitleOf,
      indicatorStateOf,
      outboxCount,
      lastErrorLine,
      indicatorTip,
      indicatorTipLines,
      indicatorTipId,
      shortIndicatorMoment,
      placeIndicatorTip,
      indicatorPanelBounds,
      computeIndicatorTipBox,
      SessionSyncIndicator,
      SyncDot
    };
  }

  // src/client/profile.mjs
  var LOCAL_ONLY_BROWSER_KEYS = Object.freeze(["panelVisibility"]);
  var PANEL_LOCAL_ONLY_NOTICE = "состав панели не синхронизируется (свойство устройства)";
  function formatScheduleProtectionLine(protection) {
    if (protection === null || typeof protection !== "object" || protection.unknown === true) return "";
    const before = protection.before ?? {};
    const after = protection.after ?? {};
    const lost = Number(protection.lostActive ?? 0) || 0;
    const restored = Number(protection.restored ?? 0) || 0;
    const suffix = lost > 0 ? `; потеряно активных ${lost}, восстановлено ${restored}` : "";
    return `задачи: до ${before.total ?? 0} (активных ${before.active ?? 0}) → после ${after.total ?? 0} (активных ${after.active ?? 0})${suffix}`;
  }
  function scheduleProtectionWarning(protection) {
    if (protection === null || typeof protection !== "object") return "";
    const lost = Number(protection.lostActive ?? 0) || 0;
    if (lost === 0) {
      const problems = Array.isArray(protection.warnings) ? protection.warnings.filter((text) => typeof text === "string" && text !== "") : [];
      return protection.unknown === true && problems.length > 0 ? problems.join(" ") : "";
    }
    const restored = Number(protection.restored ?? 0) || 0;
    const backup = typeof protection.backup === "string" && protection.backup !== "" ? ` Бэкап: ${protection.backup.split(/[\\/]/).pop()}.` : "";
    return `Задачи планировщика: потеряно активных ${lost}, восстановлено ${restored}${restored < lost ? " — проверьте задачи вручную" : ""}.${backup}`;
  }
  function makeProfile({ h, React, S, refreshSessionStates }) {
    function ProfileLayerSection() {
      const [state, setState] = React.useState(null);
      const [note, setNote] = React.useState("");
      const [busy, setBusy] = React.useState("");
      const load = async () => {
        try {
          const result = await post(PROFILE_PATH, { action: "status" });
          setState(result);
        } catch (error) {
          setNote(`Статус профиля не получен: ${explain(error)}`);
        }
      };
      React.useEffect(() => {
        void load();
      }, []);
      const attachWorkspace = async (hint) => {
        setBusy("attach");
        setNote("");
        try {
          const result = await post(PROFILE_PATH, {
            action: "attach-workspace",
            projectId: hint.projectId ?? "",
            path: hint.path,
            sessionIds: hint.sessionIds ?? []
          });
          await load();
          await refreshSessionStates(true);
          setNote(`Привязано сессий: ${result?.attached ?? 0}.`);
        } catch (error) {
          setNote(`Не удалось привязать: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const applyPlan = async () => {
        setBusy("apply");
        setNote("");
        try {
          const result = await post(PROFILE_APPLY_PATH, { action: "apply" });
          await load();
          if (result?.ok === true) {
            const skipped = (result.skipped ?? []).length;
            const protection = result?.scheduleProtection ?? null;
            const protectionLine = protection === null ? "" : ` ${formatScheduleProtectionLine(protection)}.`;
            const lostLine = protection !== null && (Number(protection.lostActive ?? 0) || 0) > 0 ? ` ${scheduleProtectionWarning(protection)}` : "";
            setNote(`Применено файлов: ${result.applied ?? 0}${(result.conflicts ?? 0) > 0 ? `, конфликтов: ${result.conflicts}` : ""}${skipped > 0 ? `; пропущено: ${skipped}` : ""}.${protectionLine}${lostLine} Резервная копия каждого файла лежит рядом с ним (суффикс .before-sync-).`);
          } else {
            setNote(result?.message || "Применение не удалось.");
          }
        } catch (error) {
          setNote(`Не удалось применить план: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const refreshPlan = async () => {
        setBusy("plan");
        setNote("");
        try {
          const result = await post(PROFILE_APPLY_PATH, { action: "plan" });
          await load();
          setNote(result?.pending === true ? `План обновлён: файлов к применению ${result.plan?.files ?? 0}.` : "Применять нечего: профиль совпадает с зеркалом.");
        } catch (error) {
          setNote(`Не удалось обновить план: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const discardPlan = async () => {
        setBusy("discard");
        setNote("");
        try {
          await post(PROFILE_APPLY_PATH, { action: "discard" });
          await load();
          setNote("План отменён: локальные файлы не менялись.");
        } catch (error) {
          setNote(`Не удалось отменить план: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const toggleAutoApply = async (enabled) => {
        setBusy("auto");
        setNote("");
        try {
          const result = await post(PROFILE_PATH, { action: "auto-apply", enabled });
          await load();
          setNote(result?.autoApply === true ? "Авто-применение включено: план применится сам, только если конфликтов нет." : "Авто-применение выключено: план применяется кнопкой «Применить».");
        } catch (error) {
          setNote(`Не удалось изменить режим: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const profile = state?.profile ?? null;
      const workspace = state?.workspace ?? null;
      const journal = state?.journal ?? [];
      const plan = profile?.plan ?? null;
      const lastApply = profile?.lastApply ?? null;
      const scheduleProtection = lastApply?.scheduleProtection ?? null;
      const scheduleLine = scheduleProtection === null ? "" : formatScheduleProtectionLine(scheduleProtection);
      const scheduleWarning = scheduleProtection === null ? "" : scheduleProtectionWarning(scheduleProtection);
      const canApply = busy === "" && plan?.present === true && (plan.files ?? 0) > 0;
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 } },
        profile === null ? h("span", { style: S.hint }, "Загрузка состояния профиля…") : h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 } },
          h(
            "div",
            { style: S.row },
            h("span", {
              style: { ...S.dot, background: profile.available ? "var(--dsw-alias-state-success-primary, #2f9e44)" : "rgba(128,128,128,0.6)" }
            }),
            h("span", { style: { fontWeight: 600 } }, profile.available ? "Профиль найден" : "Профиль не найден"),
            h("span", { style: S.meta }, profile.profileDir || "каталог профиля не определён")
          ),
          profile.available ? h(
            "span",
            { style: S.meta },
            `Патч: ${(profile.patch?.entries ?? []).join(", ") || "без безопасных записей"} · включено плагинов: ${profile.bundles?.count ?? 0} · настроек плагинов: ${(profile.settings ?? []).length}`
          ) : null,
          profile.available ? h(
            "span",
            { style: S.meta, "data-dsh-panel-visibility-note": "device-local" },
            `Состав панели: ${profile.panelVisibility?.note || PANEL_LOCAL_ONLY_NOTICE} — у каждого устройства свой.`
          ) : null,
          profile.available ? h(
            "span",
            { style: S.meta },
            `История расходов: ${profile.extras?.expenses ?? 0} записей · задачи автоматизации: ${profile.extras?.schedule ?? 0} · «Входящие»: настроек ${profile.extras?.inbox ?? 0}`
          ) : null,
          profile.mirror?.present ? h(
            "span",
            { style: S.meta },
            `В зеркале: тема/язык/MCP — ${(profile.mirror.patchEntries ?? []).join(", ") || "нет"} · плагинов ${profile.mirror.bundles ?? 0} · настроек ${(profile.mirror.settings ?? []).length} · расходов ${profile.mirror.expenses ?? 0} · задач ${profile.mirror.schedule ?? 0}`
          ) : h("span", { style: S.hint }, "В зеркале профильного слоя пока нет: он появится после первой отправки с этого устройства или другого."),
          profile.mirror?.manifest?.present ? h(
            "span",
            { style: S.meta },
            `Манифест зеркала: ${formatMoment(profile.mirror.manifest.updatedAt)} · устройство ${profile.mirror.manifest.device || "—"} · файлов ${profile.mirror.manifest.files ?? 0}`
          ) : null,
          (profile.patch?.warnings ?? []).length > 0 ? h("span", { style: S.note }, `Предупреждения: ${profile.patch.warnings.join("; ")}`) : null,
          (profile.conflictCount ?? 0) > 0 ? h("span", { style: S.note }, `Конфликтов в журнале: ${profile.conflictCount}. Локальные настройки при конфликте не затираются.`) : null,
          h("span", { style: S.hint }, "Переносятся только тема/язык/шрифт/MCP, настройки плагинов по белому списку, история расходов, задачи автоматизации и настройки «Входящих». Состав левой панели (скрытые и закреплённые плагины) остаётся на устройстве. Секреты, deviceId/offset/queue и машинные пути не уезжают."),
          // --- план приёма: сначала показываем, потом применяем ------------
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0, marginTop: 4 } },
            h("span", { style: { ...S.row, fontWeight: 600 } }, "План применения"),
            plan?.present === true ? h(
              "span",
              { style: S.meta },
              `Источник: ${plan.source?.device || "неизвестное устройство"} · зеркало обновлено ${formatMoment(plan.source?.updatedAt)} · к применению: ${plan.files ?? 0} файлов, конфликтов: ${plan.conflictCount ?? 0}`
            ) : h(
              "span",
              { style: S.hint },
              profile.autoApply === true ? "Авто-применение включено: при приёме план применится сам, если конфликтов нет." : "Плана нет. При приёме с другого устройства здесь появится список файлов: сначала показываем, потом применяем."
            ),
            plan?.present === true ? h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 3, minWidth: 0 } },
              ...(plan.entries ?? []).slice(-8).map(
                (entry, index) => h(
                  "span",
                  { key: index, style: S.meta },
                  `${entry.file} — ${entry.action === "apply" ? "применить" : entry.action === "conflict" ? "конфликт, локальная копия сохранена" : "без изменений"}${entry.bytes !== void 0 ? ` · ${entry.bytes} Б` : ""}`
                )
              )
            ) : null,
            (plan?.conflicts ?? []).length > 0 ? h(
              "span",
              { style: S.note },
              `Конфликты: ${(plan.conflicts ?? []).map((item) => `${item.file} — ${item.reason}`).join("; ")}`
            ) : null,
            plan?.present === true ? h(
              "div",
              { style: S.cardActions },
              h(
                "button",
                {
                  type: "button",
                  className: "dshs-btn-primary",
                  style: S.primary,
                  disabled: !canApply,
                  onClick: () => void applyPlan()
                },
                busy === "apply" ? "Применяем…" : "Применить"
              ),
              h("button", { type: "button", style: S.buttonSmall, disabled: busy !== "", onClick: () => void refreshPlan() }, "Обновить план"),
              h("button", { type: "button", style: S.buttonSmall, disabled: busy !== "", onClick: () => void discardPlan() }, "Отменить план")
            ) : null,
            h(
              "label",
              { style: { ...S.row, cursor: "pointer" } },
              h("input", {
                type: "checkbox",
                checked: profile.autoApply === true,
                disabled: busy !== "",
                onChange: (event) => void toggleAutoApply(event.target.checked)
              }),
              h("span", { style: S.hint }, "Применять автоматически, если конфликтов нет (по умолчанию — вручную)")
            ),
            lastApply?.present ? h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: 3, minWidth: 0 } },
              h(
                "span",
                { style: S.meta },
                `Последнее применение: ${formatMoment(lastApply.at)} (${lastApply.mode === "auto" ? "авто" : "вручную"}) · файлов ${lastApply.applied ?? 0} · конфликтов ${lastApply.conflicts ?? 0}`
              ),
              scheduleLine !== "" ? h("span", { style: S.meta }, scheduleLine) : null,
              scheduleWarning !== "" ? h("span", { style: S.note }, scheduleWarning) : null
            ) : null
          )
        ),
        workspace !== null ? h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 } },
          h("span", { style: { ...S.row, fontWeight: 600 } }, "Рабочие пространства"),
          h(
            "span",
            { style: S.meta },
            `В зеркале: ${workspace.mirrorWorkspaces ?? 0} · здесь: ${workspace.localWorkspaces ?? 0} · совпало: ${workspace.matched ?? 0} · к привязке: ${workspace.toAttach ?? 0}`
          ),
          (workspace.hints ?? []).map(
            (hint, index) => h(
              "div",
              { key: `${hint.title}-${index}`, className: "dshs-ws-hint" },
              h("span", { style: { fontSize: 12.5, fontWeight: 600 } }, hint.title || "Без названия"),
              h("span", { style: S.meta }, `${hint.path} · сессий: ${(hint.sessionIds ?? []).length}`),
              h(
                "span",
                { style: S.hint },
                hint.projectId !== "" ? `Рабочее пространство с другого устройства: сессии привяжутся к локальному пути проекта «${hint.projectId}».` : "Рабочее пространство с другого устройства, а проект не настроен в плагине: укажите путь в «Подключении» или откройте эту папку в DSH."
              ),
              h(
                "div",
                { style: S.cardActions },
                h(
                  "button",
                  {
                    type: "button",
                    style: S.buttonSmall,
                    disabled: busy !== "" || (hint.sessionIds ?? []).length === 0,
                    onClick: () => void attachWorkspace(hint)
                  },
                  "Привязать"
                )
              )
            )
          ),
          (workspace.hints ?? []).length === 0 ? h("span", { style: S.hint }, "Все рабочие пространства из зеркала нашлись на этом устройстве.") : null
        ) : null,
        journal.length > 0 ? h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 } },
          h("span", { style: { ...S.row, fontWeight: 600 } }, "Журнал конфликтов"),
          journal.slice(-5).map(
            (entry, index) => h(
              "span",
              { key: index, style: S.meta },
              `${entry.file}: ${entry.reason} — ${entry.resolution}`
            )
          )
        ) : null,
        h(
          "div",
          { style: S.cardActions },
          h("button", { type: "button", style: S.buttonSmall, disabled: busy !== "", onClick: () => void load() }, "Обновить состояние")
        ),
        note !== "" ? h("span", { style: S.note }, note) : null
      );
    }
    const BROWSER_SETTING_KEYS = Object.freeze({});
    function readBrowserSettingsSnapshot() {
      const result = {};
      for (const [plugin, keys] of Object.entries(BROWSER_SETTING_KEYS)) {
        const values = {};
        for (const [field, [storageKey, encode]] of Object.entries(keys)) {
          try {
            const raw = localStorage.getItem(storageKey);
            if (raw === null || raw === void 0) continue;
            values[field] = encode === void 0 ? raw : raw === "1" || raw === "true";
          } catch {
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
          if (entry === void 0) {
            if (LOCAL_ONLY_BROWSER_KEYS.includes(field)) ignoredLocalOnly = true;
            continue;
          }
          try {
            localStorage.setItem(entry[0], entry[1](value));
          } catch {
          }
        }
      }
      if (ignoredLocalOnly) console.warn(`[dsh-sync] ${PANEL_LOCAL_ONLY_NOTICE}`);
    }
    function BrowserSettingsBridge() {
      React.useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const current = readBrowserSettingsSnapshot();
            const result = await post(BROWSER_SETTINGS_PATH, { current });
            if (typeof result?.warning === "string" && result.warning !== "") {
              console.warn(`[dsh-sync] ${result.warning}`);
            }
            const pending = result?.pending?.settings ?? {};
            if (alive && pending !== null && typeof pending === "object" && Object.keys(pending).length > 0) {
              applyBrowserSettings(pending);
              await post(BROWSER_SETTINGS_PATH, { current: readBrowserSettingsSnapshot() });
              await post(BROWSER_SETTINGS_PATH, { applied: true });
            }
          } catch {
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

  // src/client/rules.mjs
  function makeRules({ h, React, S, ShieldIcon, createPortal, getSessionSyncMenuItem, labels, useSessionStates }) {
    function portalToBody(node) {
      try {
        return createPortal(node, document.body);
      } catch {
        return node;
      }
    }
    const RULE_PRESET_FIELDS = {
      control: { protect: true, maxMb: 15, forbidFork: true, notifyForeignAppend: true },
      keep: { protect: true },
      archive: { syncMode: "local", protect: true },
      none: {}
    };
    const RULE_PRESET_ORDER = ["control", "keep", "archive", "none"];
    const rulePresetLabel = (name) => labels.labelOf("rulePresets", name);
    const rulePresetHint = (name) => labels.hintOf("rulePresets", name);
    const ruleSourceLabel = (source) => labels.labelOf("ruleSources", source);
    const RULE_FILTERS = [
      ["all", "Все"],
      ["protected", "Защищённые"],
      ["control", "Контрольные"],
      ["archive", "Архив"]
    ];
    const RULES_VERIFY_BUCKETS = [
      ["protected", "Защищены от чистки"],
      ["ownerBlocked", "Только владелец (push пропустит)"],
      ["overLimit", "Переросли лимит"],
      ["localOnly", "Объявлены локальными"],
      ["forbidFork", "Запрещена развилка"],
      ["notify", "Уведомлять о дополнении"]
    ];
    const RULES_REPORT_TTL_MS = 2e4;
    const rulesState = { data: null, at: 0, loading: false, listeners: /* @__PURE__ */ new Set() };
    const rulesVerify = { data: null, at: 0, busy: false, error: "" };
    async function refreshSessionRules(force) {
      if (!force && Date.now() - rulesState.at < RULES_REPORT_TTL_MS) return rulesState.data;
      if (rulesState.loading) return rulesState.data;
      rulesState.loading = true;
      try {
        const report = await get(SESSION_RULES_PATH);
        rulesState.data = report ?? null;
        rulesState.at = Date.now();
        return report;
      } catch {
        return rulesState.data;
      } finally {
        rulesState.loading = false;
        for (const listener of rulesState.listeners) listener();
      }
    }
    function useSessionRules() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        rulesState.listeners.add(listener);
        void refreshSessionRules(false);
        return () => rulesState.listeners.delete(listener);
      }, []);
      return rulesState.data;
    }
    function useRulesVerify() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        rulesState.listeners.add(listener);
        return () => rulesState.listeners.delete(listener);
      }, []);
      return { data: rulesVerify.data, busy: rulesVerify.busy, error: rulesVerify.error };
    }
    async function verifyRules() {
      if (rulesVerify.busy) return rulesVerify.data;
      rulesVerify.busy = true;
      rulesVerify.error = "";
      for (const listener of rulesState.listeners) listener();
      try {
        const report = await get(SESSION_RULES_VERIFY_PATH);
        rulesVerify.data = report ?? null;
        rulesVerify.at = Date.now();
        return report;
      } catch (error) {
        rulesVerify.error = `Проверка правил не удалась: ${explain(error)}`;
        return null;
      } finally {
        rulesVerify.busy = false;
        for (const listener of rulesState.listeners) listener();
      }
    }
    function rulesRowOf(report, sessionId) {
      const rows = Array.isArray(report?.sessions) ? report.sessions : [];
      const wanted = String(sessionId ?? "");
      if (wanted === "") return void 0;
      return rows.find((row) => String(row?.id ?? "") === wanted) ?? rows.find((row) => String(row?.id ?? "").replace(/^session-/, "") === wanted.replace(/^session-/, ""));
    }
    function rulesIdsOf(report, key) {
      const list = report?.lastRun !== null && typeof report?.lastRun === "object" ? report.lastRun[key] : void 0;
      return new Set((Array.isArray(list) ? list : []).map((id) => String(id)));
    }
    function rulesFilterRows(rows, filter) {
      const list = Array.isArray(rows) ? rows : [];
      if (filter === "protected") return list.filter((row) => row?.protect === true);
      if (filter === "control") return list.filter((row) => row?.preset === "control");
      if (filter === "archive") return list.filter((row) => row?.preset === "archive" || row?.syncMode === "local");
      return list;
    }
    function rulesVisibleRows(report) {
      const rows = Array.isArray(report?.sessions) ? report.sessions : [];
      return rows.filter((row) => row?.hasRule === true || row?.overLimit === true || row?.ownerBlocked === true);
    }
    function sessionTitlesOf(states) {
      const titles = /* @__PURE__ */ new Map();
      const sessions = Array.isArray(states?.sessions) ? states.sessions : [];
      for (const session of sessions) {
        const id = String(session?.id ?? "").trim().replace(/^session-/, "");
        const title = String(session?.title ?? "").replace(/\s+/g, " ").trim();
        if (id === "" || title === "") continue;
        titles.set(id, title);
      }
      return titles;
    }
    function rulesRowTitle(row, titles) {
      const id = String(row?.id ?? "").trim().replace(/^session-/, "");
      const live = titles instanceof Map && id !== "" ? titles.get(id) : void 0;
      const title = (live !== void 0 && live !== "" ? live : String(row?.title ?? "")).replace(/\s+/g, " ").trim();
      if (title !== "") return title.slice(0, 80);
      const shortId = String(row?.shortId ?? "").replace(/\s+/g, " ").trim();
      return shortId !== "" ? shortId : "Без названия";
    }
    function ruleOwnerOf(row, deviceId) {
      const owner = String(row?.ownerDevice ?? "").trim();
      const device = String(deviceId ?? "").trim();
      if (owner === "") return { owner: false, self: false };
      return { owner: true, self: device !== "" && owner === device };
    }
    function RuleBadge({ tone = "preset", title = "", children }) {
      return h("span", { className: "dshs-rules-badge", "data-tone": tone, title }, children);
    }
    function SessionRulesPanel() {
      const report = useSessionRules();
      const verify = useRulesVerify();
      const states = typeof useSessionStates === "function" ? useSessionStates() : null;
      const titles = sessionTitlesOf(states);
      const deviceId = typeof report?.deviceId === "string" ? report.deviceId : "";
      const [filter, setFilter] = React.useState("all");
      const [owner, setOwner] = React.useState({ busy: false, plan: null, error: "", notice: "" });
      async function assignOwners(confirm) {
        setOwner((state) => ({ ...state, busy: true, error: "", notice: "" }));
        try {
          const result = await post(OWNER_RULES_PATH, confirm === true ? { confirm: true } : {});
          if (result?.ok === false) throw new Error(result.message || "не удалось назначить владельцев");
          if (confirm === true) {
            setOwner({
              busy: false,
              plan: null,
              error: "",
              notice: `назначено владельцев: ${result.assigned ?? 0}; пропущено чужих: ${result.skippedForeign ?? 0}; неоднозначных: ${result.skippedAmbiguous ?? 0}; уже с владельцем: ${result.alreadyOwned ?? 0}`
            });
            await refreshSessionRules(true);
          } else {
            setOwner({ busy: false, plan: result, error: "", notice: "" });
          }
        } catch (error) {
          setOwner({ busy: false, plan: null, error: `Назначить владельцев не удалось: ${explain(error)}`, notice: "" });
        }
      }
      const rows = rulesVisibleRows(report);
      const filtered = rulesFilterRows(rows, filter);
      const counts = report?.counts !== null && typeof report?.counts === "object" ? report.counts : {};
      const ownerTotal = Number.isFinite(Number(counts.owner)) ? Number(counts.owner) : rows.filter((row) => ruleOwnerOf(row, deviceId).owner).length;
      const ownerForeign = Number.isFinite(Number(counts.ownerBlocked)) ? Number(counts.ownerBlocked) : rows.filter((row) => ruleOwnerOf(row, deviceId).owner && ruleOwnerOf(row, deviceId).self === false).length;
      const foreignIds = rulesIdsOf(report, "foreignChangeIds");
      const messages = Array.isArray(report?.lastRun?.messages) ? report.lastRun.messages.filter((line) => typeof line === "string" && line !== "") : [];
      const verifyData = verify.data;
      const conflicts = Array.isArray(verifyData?.conflicts) ? verifyData.conflicts : [];
      const chips = RULE_FILTERS.map(([key, label]) => {
        const count = rulesFilterRows(rows, key).length;
        return h(
          "button",
          {
            key,
            type: "button",
            className: "dshs-rules-chip",
            "data-filter": key,
            "data-active": filter === key ? "true" : "false",
            "aria-pressed": filter === key ? "true" : "false",
            style: {
              ...S.buttonSmall,
              ...filter === key ? {
                background: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 16%, transparent)",
                borderColor: "var(--dsw-alias-brand-primary, #4a7dcc)"
              } : {}
            },
            onClick: () => setFilter(key)
          },
          `${label} (${count})`
        );
      });
      return h(
        "section",
        { className: "dshs-rules-card", "aria-labelledby": "dshs-rules-title", "data-rules": String(rows.length) },
        h(
          "div",
          { className: "dshs-rules-head" },
          h("span", { className: "dshs-rules-accent", "aria-hidden": "true" }),
          h(
            "h3",
            { id: "dshs-rules-title", className: "dshs-rules-title" },
            h(ShieldIcon, { size: 15 }),
            "Правила"
          ),
          h(
            "span",
            {
              className: "dshs-rules-summary",
              // «Только владелец» — все правила с владельцем: своя сессия тоже
              // под правилом. Чужих считаем отдельно: их push пропустит приём.
              title: ownerForeign > 0 ? `только владелец: ${ownerTotal}; из них чужих (push пропустят): ${ownerForeign}` : "только владелец: отправлять сессию может лишь устройство-владелец"
            },
            `правил: ${counts.sessions ?? 0} · защищено: ${counts.protected ?? 0}${(counts.overLimit ?? 0) > 0 ? ` · лимит: ${counts.overLimit}` : ""}${ownerTotal > 0 ? ` · владелец: ${ownerTotal}` : ""}${ownerForeign > 0 ? ` (чужих: ${ownerForeign})` : ""}`
          ),
          h(
            "button",
            {
              type: "button",
              style: { ...S.buttonSmall, marginLeft: "auto" },
              disabled: owner.busy === true,
              title: "Назначить владельцем это устройство всем локальным сессиям; импортированные с другой машины не трогаются",
              onClick: () => void assignOwners(false)
            },
            owner.busy === true ? "Проверяем…" : "Назначить владельцев"
          ),
          h(
            "button",
            {
              type: "button",
              style: { ...S.buttonSmall },
              disabled: verify.busy === true,
              onClick: () => void verifyRules()
            },
            verify.busy === true ? "Проверяем…" : "Проверить правила"
          )
        ),
        owner.plan !== null && owner.plan !== void 0 ? h(
          "div",
          { className: "dshs-rules-owners" },
          h(
            "span",
            { style: S.label },
            `Назначить владельцев: ${owner.plan.planned ?? 0} сессиям; пропущено чужих: ${owner.plan.skippedForeign ?? 0}; неоднозначных: ${owner.plan.skippedAmbiguous ?? 0}; уже с владельцем: ${owner.plan.alreadyOwned ?? 0}.`
          ),
          h(
            "span",
            { style: S.hint },
            owner.plan.firstSeenUnavailable === true ? "История git зеркала недоступна: создатель не определяется, спорные сессии (своя и чужая копия) не назначаются. Применить можно только к сессиям, где все копии свои." : "Владельцем станет это устройство только для сессий, которые впервые появились в зеркале с локальным путём. Импортированные с другой машины не трогаются: их владельца назначит та машина, правило приедет профилем."
          ),
          h(
            "div",
            { className: "dshs-rules-owners-actions" },
            h("button", { type: "button", style: S.buttonSmall, onClick: () => void assignOwners(true) }, "Подтвердить"),
            h(
              "button",
              {
                type: "button",
                style: S.buttonSmall,
                onClick: () => setOwner({ busy: false, plan: null, error: "", notice: "" })
              },
              "Отмена"
            )
          )
        ) : null,
        owner.notice !== "" ? h("span", { style: S.ok }, owner.notice) : null,
        owner.error !== "" ? h("span", { style: S.error }, owner.error) : null,
        h(
          "span",
          { style: S.hint },
          "Правило защищает сессию от чистки, отправляет её только с устройства-владельца и следит за размером лога. Задаётся в меню сессии «Правила сессии…»."
        ),
        messages.length > 0 ? h(
          "div",
          { className: "dshs-rules-notice" },
          messages.slice(0, 5).map((line, index) => h("span", { key: `notice-${index}` }, line))
        ) : null,
        h("div", { className: "dshs-rules-filters" }, chips),
        filtered.length === 0 ? h(
          "span",
          { style: S.hint },
          rows.length === 0 ? "Правил пока нет: откройте меню сессии и выберите «Правила сессии…»." : "Под фильтр ничего не попало."
        ) : h(
          "div",
          { className: "dshs-rules-list" },
          filtered.map((row) => h(
            "div",
            {
              key: row.id,
              className: "dshs-rules-row",
              "data-source": row.ruleSource ?? "default",
              "data-over-limit": row.overLimit === true ? "true" : void 0,
              title: `${row.shortId || row.id}${row.inheritedFrom ? ` · унаследовано от ${row.inheritedFrom}` : ""}`
            },
            h(
              "span",
              {
                className: "dshs-rules-shield",
                "data-protected": row.protect === true ? "true" : "false",
                title: row.protect === true ? "Сессия защищена правилом" : "Правило без защиты"
              },
              h(ShieldIcon, { size: 15, protectedByRule: row.protect === true })
            ),
            h(
              "span",
              { className: "dshs-rules-row-text" },
              h("span", { className: "dshs-rules-row-title" }, rulesRowTitle(row, titles)),
              h(
                "span",
                { style: S.meta },
                `${row.presetLabel !== "" && row.presetLabel !== void 0 ? `пресет: ${row.presetLabel}` : "своё правило"} · ${ruleSourceLabel(row.ruleSource)}`
              )
            ),
            row.presetLabel !== "" && row.presetLabel !== void 0 ? h(RuleBadge, { key: "preset", tone: "preset" }, row.presetLabel) : null,
            (() => {
              const owner2 = ruleOwnerOf(row, deviceId);
              if (!owner2.owner) return null;
              return h(
                RuleBadge,
                {
                  key: "owner",
                  tone: owner2.self ? "info" : "owner",
                  title: owner2.self ? "владелец: этот компьютер — отправлять сессию может только это устройство" : row.message ?? "правило: только владелец — push с другого устройства пропустит"
                },
                owner2.self ? "владелец: этот компьютер" : "правило: только владелец"
              );
            })(),
            foreignIds.has(String(row.id)) ? h(RuleBadge, { key: "foreign", tone: "warn", title: "Лог изменён другим устройством: изменение не применено" }, "изменено не владельцем") : null,
            row.overLimit === true ? h(
              RuleBadge,
              { key: "limit", tone: "limit", title: row.message ?? "" },
              `лимит: ${formatMbValue(row.mb)}/${formatMbValue(row.maxMb ?? row.limitMb)} МБ`
            ) : null
          ))
        ),
        verify.error !== "" ? h("span", { style: S.error }, verify.error) : null,
        verifyData !== null && verifyData !== void 0 ? h(
          "div",
          { className: "dshs-rules-report" },
          h("span", { style: S.label }, verifyData.note ?? "Проверка ничего не изменила."),
          h(
            "div",
            { className: "dshs-rules-buckets" },
            RULES_VERIFY_BUCKETS.map(([key, label]) => {
              const items = Array.isArray(verifyData.buckets?.[key]) ? verifyData.buckets[key] : [];
              return h(
                "div",
                { key, className: "dshs-rules-bucket", "data-bucket": key },
                h("span", { className: "dshs-rules-bucket-label" }, label),
                h("span", { className: "dshs-rules-bucket-value" }, String(items.length)),
                h("span", { className: "dshs-rules-bucket-items" }, items.slice(0, 3).map((item) => rulesRowTitle(item, titles)).join(", "))
              );
            })
          ),
          conflicts.length > 0 ? h(
            "span",
            { className: "dshs-rules-bucket-items" },
            `конфликтов слияния: ${conflicts.length}. Побеждает правило с более свежим updatedAt; конфликт записан в rules-history.`
          ) : null
        ) : null
      );
    }
    function emptyRuleDraft() {
      return { preset: "", owner: false, protect: false, maxMb: "", forbidFork: false, notify: false, syncMode: "cloud" };
    }
    function draftFromRule(rule, deviceId) {
      if (rule === void 0 || rule === null || rule.hasRule !== true) return emptyRuleDraft();
      const ownerDevice = typeof rule.ownerDevice === "string" ? rule.ownerDevice.trim() : "";
      return {
        preset: typeof rule.preset === "string" ? rule.preset : "",
        // Владелец rules сохраняется как есть (в том числе чужой device):
        // иначе сохранение правила молча снимало бы ownerDevice.
        owner: ownerDevice !== "",
        ownerDevice,
        protect: rule.protect === true,
        maxMb: Number.isFinite(rule.maxMb) ? String(rule.maxMb) : "",
        forbidFork: rule.forbidFork === true,
        notify: rule.notifyForeignAppend === true,
        syncMode: rule.syncMode === "local" ? "local" : "cloud"
      };
    }
    function buildRulePayload({ sessionId, draft, deviceId }) {
      const preset = typeof draft?.preset === "string" && draft.preset !== "" ? draft.preset : "";
      const patch = {
        protect: draft?.protect === true,
        forbidFork: draft?.forbidFork === true,
        notifyForeignAppend: draft?.notify === true,
        syncMode: draft?.syncMode === "local" ? "local" : "cloud"
      };
      if (draft?.owner === true) {
        const explicit = typeof draft?.ownerDevice === "string" ? draft.ownerDevice.trim() : "";
        const target = explicit !== "" ? explicit : typeof deviceId === "string" ? deviceId : "";
        if (target !== "") patch.ownerDevice = target;
      }
      const maxText = String(draft?.maxMb ?? "").replace(",", ".").trim();
      if (maxText !== "") {
        const value = Number.parseFloat(maxText);
        if (Number.isFinite(value) && value > 0) patch.maxMb = value;
      }
      const neutral = preset === "" && patch.protect !== true && patch.forbidFork !== true && patch.notifyForeignAppend !== true && patch.syncMode !== "local" && patch.maxMb === void 0 && patch.ownerDevice === void 0;
      if (neutral) return { id: sessionId, clear: true };
      const payload = { id: sessionId, patch };
      if (preset !== "") payload.preset = preset;
      return payload;
    }
    function SessionRulesDialog({ sessionId, onClose }) {
      const report = useSessionRules();
      const verify = useRulesVerify();
      const states = typeof useSessionStates === "function" ? useSessionStates() : null;
      const titles = sessionTitlesOf(states);
      const deviceId = typeof report?.deviceId === "string" ? report.deviceId : "";
      const rule = rulesRowOf(report, sessionId);
      const ownerRule = ruleOwnerOf(rule, deviceId);
      const liveTitle = titles.get(String(sessionId ?? "").replace(/^session-/, ""));
      const dialogTitle = liveTitle !== void 0 && liveTitle !== "" ? liveTitle : rule !== void 0 && (rule.title !== void 0 && rule.title !== "") ? rulesRowTitle(rule, titles) : "Без названия";
      const [draft, setDraft] = React.useState(() => draftFromRule(rule, deviceId));
      const [touched, setTouched] = React.useState(false);
      const [busy, setBusy] = React.useState("");
      const [error, setError] = React.useState("");
      const [notice, setNotice] = React.useState("");
      React.useEffect(() => {
        void refreshSessionRules(false);
      }, []);
      React.useEffect(() => {
        if (touched) return;
        setDraft(draftFromRule(rule, deviceId));
      }, [rule?.id, rule?.updatedAt, deviceId, touched]);
      const set = (patch) => {
        setTouched(true);
        setDraft((current) => ({ ...current, ...patch }));
      };
      const applyPreset = (name) => {
        const fields = RULE_PRESET_FIELDS[name] ?? {};
        set({
          preset: name === "none" ? "" : name,
          owner: typeof fields.ownerDevice === "string" && fields.ownerDevice !== "",
          ownerDevice: typeof fields.ownerDevice === "string" ? fields.ownerDevice : "",
          protect: fields.protect === true,
          maxMb: Number.isFinite(fields.maxMb) ? String(fields.maxMb) : "",
          forbidFork: fields.forbidFork === true,
          notify: fields.notifyForeignAppend === true,
          syncMode: fields.syncMode === "local" ? "local" : "cloud"
        });
      };
      const save = async () => {
        if (busy !== "") return;
        setBusy("save");
        setError("");
        setNotice("");
        try {
          const result = await post(SESSION_RULES_PATH, buildRulePayload({ sessionId, draft, deviceId }));
          if (result?.ok !== true) {
            setError(result?.message ?? "Правило не сохранено.");
            return;
          }
          setNotice(result.action === "clear" ? "Правило снято: сессия обычная." : "Правило сохранено.");
          const warnings = Array.isArray(result.warnings) ? result.warnings : [];
          if (warnings.length > 0) setError(String(warnings[0]?.message ?? ""));
          await refreshSessionRules(true);
        } catch (saveError) {
          setError(`Правило не сохранено: ${explain(saveError)}`);
        } finally {
          setBusy("");
        }
      };
      const chips = RULE_PRESET_ORDER.map((name) => h(
        "button",
        {
          key: name,
          type: "button",
          className: "dshs-rules-chip",
          "data-preset": name,
          "data-active": (name === "none" ? draft.preset === "" && draft.protect !== true && draft.maxMb === "" : draft.preset === name) ? "true" : "false",
          "aria-pressed": (name === "none" ? draft.preset === "" : draft.preset === name) ? "true" : "false",
          title: rulePresetHint(name),
          style: {
            ...S.buttonSmall,
            ...draft.preset === name || name === "none" && draft.preset === "" && draft.protect !== true && draft.maxMb === "" ? {
              background: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 16%, transparent)",
              borderColor: "var(--dsw-alias-brand-primary, #4a7dcc)"
            } : {}
          },
          onClick: () => applyPreset(name)
        },
        rulePresetLabel(name)
      ));
      const verifyData = verify.data;
      const draftOwnerForeign = draft.owner === true && typeof draft.ownerDevice === "string" && draft.ownerDevice !== "" && draft.ownerDevice !== deviceId;
      return portalToBody(h(
        "div",
        { className: "dshs-rules-layer", role: "dialog", "aria-modal": "true", "aria-label": "Правила сессии" },
        h(
          "div",
          { className: "dshs-rules-dialog" },
          h(
            "div",
            { className: "dshs-rules-dialog-head" },
            h(ShieldIcon, { size: 18, protectedByRule: rule?.protect === true }),
            h("span", { className: "dshs-rules-dialog-title" }, "Правила сессии"),
            h("span", { style: S.meta }, dialogTitle),
            h(
              "button",
              { type: "button", style: { ...S.buttonSmall, marginLeft: "auto" }, onClick: () => typeof onClose === "function" ? onClose() : void 0 },
              "Закрыть"
            )
          ),
          h(
            "span",
            { className: "dshs-rules-dialog-text" },
            "Правило действует на этом и на других устройствах: защищает сессию от чистки, ограничивает отправку владельцем и следит за размером лога. Субагент наследует правило родителя; своё правило сильнее."
          ),
          h("div", { className: "dshs-rules-chips" }, chips),
          h(
            "div",
            { className: "dshs-rules-fields" },
            h(
              "label",
              { className: "dshs-rules-field" },
              h("input", {
                type: "checkbox",
                checked: draft.owner === true,
                onChange: (event) => set(event.target.checked ? { owner: true, ownerDevice: deviceId } : { owner: false, ownerDevice: "" })
              }),
              h("span", null, draftOwnerForeign ? `Владелец — другое устройство (${draft.ownerDevice})` : `Владелец — этот компьютер${deviceId !== "" ? ` (${deviceId})` : ""}: отправлять сессию может только он`),
              draft.owner === true ? draftOwnerForeign ? h("span", { style: S.meta }, `владелец: другое устройство (${draft.ownerDevice}) — push пропустит; сохранение других полей его не изменит`) : h("span", { style: S.meta }, "владелец: этот компьютер — push отсюда разрешён") : ownerRule.owner && ownerRule.self === false ? h("span", { style: S.meta }, `владелец: другое устройство (${String(rule?.ownerDevice ?? "")}) — push пропустит`) : null,
              draftOwnerForeign ? h(
                "button",
                {
                  type: "button",
                  style: S.buttonSmall,
                  title: "Сделать владельцем это устройство: только оно сможет отправлять сессию",
                  onClick: () => set({ owner: true, ownerDevice: deviceId })
                },
                "Назначить владельцем этот компьютер"
              ) : null
            ),
            h(
              "label",
              { className: "dshs-rules-field" },
              h("input", {
                type: "checkbox",
                checked: draft.protect === true,
                onChange: (event) => set({ protect: event.target.checked })
              }),
              h("span", null, "Защита: не удалять из зеркала при чистке")
            ),
            h(
              "label",
              { className: "dshs-rules-field" },
              h("span", null, "Лимит лога, МБ"),
              h("input", {
                type: "number",
                min: "0",
                step: "0.1",
                value: draft.maxMb,
                placeholder: "например, 15",
                style: { ...S.input, height: 36 },
                onChange: (event) => set({ maxMb: event.target.value })
              }),
              h("span", { style: S.meta }, "при превышении — предложение перевести в локальные")
            ),
            h(
              "label",
              { className: "dshs-rules-field" },
              h("input", {
                type: "checkbox",
                checked: draft.forbidFork === true,
                onChange: (event) => set({ forbidFork: event.target.checked })
              }),
              h("span", null, "Запрет развилки: не создавать копию при расхождении")
            ),
            h(
              "label",
              { className: "dshs-rules-field" },
              h("input", {
                type: "checkbox",
                checked: draft.notify === true,
                onChange: (event) => set({ notify: event.target.checked })
              }),
              h("span", null, "Уведомлять, если лог дополнило другое устройство")
            ),
            h(
              "label",
              { className: "dshs-rules-field" },
              h("input", {
                type: "checkbox",
                checked: draft.syncMode === "local",
                onChange: (event) => set({ syncMode: event.target.checked ? "local" : "cloud" })
              }),
              h("span", null, "Только локальная: не отправлять в зеркало (архив)")
            )
          ),
          h(
            "div",
            { className: "dshs-rules-actions" },
            h(
              "button",
              {
                type: "button",
                "data-variant": "primary",
                style: { ...S.primary },
                disabled: busy !== "",
                onClick: () => void save()
              },
              busy === "save" ? "Сохраняем…" : "Сохранить"
            ),
            h(
              "button",
              {
                type: "button",
                style: { ...S.button },
                disabled: verify.busy === true,
                onClick: () => void verifyRules()
              },
              verify.busy === true ? "Проверяем…" : "Проверить правила"
            ),
            busy !== "" ? h("span", { style: S.meta }, "Сохраняем правило…") : null
          ),
          error !== "" ? h("span", { style: S.error }, error) : null,
          notice !== "" ? h("span", { style: S.ok }, notice) : null,
          verify.error !== "" ? h("span", { style: S.error }, verify.error) : null,
          verifyData !== null && verifyData !== void 0 ? h(
            "div",
            { className: "dshs-rules-report" },
            h("span", { style: S.label }, verifyData.note ?? "Проверка ничего не изменила."),
            h(
              "span",
              { className: "dshs-rules-bucket-items" },
              (Array.isArray(verifyData.lines) ? verifyData.lines : []).join(" · ")
            ),
            verifyData.sources !== null && typeof verifyData.sources === "object" ? h(
              "span",
              { className: "dshs-rules-bucket-items" },
              `источник правила — сессия: ${verifyData.sources.session ?? 0}, родитель: ${verifyData.sources.parent ?? 0}, шаблон: ${verifyData.sources.match ?? 0}`
            ) : null
          ) : null
        )
      ));
    }
    const rulesDialog = { sessionId: "", open: false, listeners: /* @__PURE__ */ new Set() };
    function setRulesDialog(next) {
      rulesDialog.sessionId = typeof next?.sessionId === "string" ? next.sessionId : rulesDialog.sessionId;
      rulesDialog.open = next?.open === true;
      for (const listener of rulesDialog.listeners) listener();
    }
    function openRulesDialog(sessionId) {
      setRulesDialog({ sessionId: String(sessionId ?? ""), open: true });
    }
    function closeRulesDialog() {
      setRulesDialog({ open: false });
    }
    function useRulesDialogState() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const listener = () => bump((value) => value + 1);
        rulesDialog.listeners.add(listener);
        return () => rulesDialog.listeners.delete(listener);
      }, []);
      return { sessionId: rulesDialog.sessionId, open: rulesDialog.open };
    }
    function SessionRulesDialogHost() {
      const state = useRulesDialogState();
      if (state.open !== true || state.sessionId === "") return null;
      return h(SessionRulesDialog, { sessionId: state.sessionId, onClose: closeRulesDialog });
    }
    function SessionRulesMenuItem(props) {
      const sessionId = props?.sessionId;
      const [, setMenuOpen] = typeof props?.useMenuOpenState === "function" ? props.useMenuOpenState() : [false, () => {
      }];
      const report = useSessionRules();
      const rule = rulesRowOf(report, sessionId);
      React.useEffect(() => {
        void refreshSessionRules(false);
      }, []);
      const title = rule?.hasRule === true ? `Правило: ${rule.presetLabel || "своё"}` : "Правил пока нет";
      return h("div", { style: { minWidth: 0 } }, [
        h("div", { key: "separator", className: "dshs-menu-separator", role: "separator" }),
        h(
          "button",
          {
            key: "item",
            type: "button",
            role: "menuitem",
            className: "dshs-menu-item",
            title,
            "data-rule": rule?.hasRule === true ? "true" : "false",
            onClick: () => {
              setMenuOpen(false);
              openRulesDialog(sessionId);
            }
          },
          [
            h("span", { key: "icon", className: "dshs-rules-menu-icon" }, h(ShieldIcon, { size: 14, protectedByRule: rule?.protect === true })),
            h("span", { key: "label" }, "Правила сессии…"),
            rule?.hasRule === true ? h("span", { key: "badge", style: { ...S.meta, marginLeft: "auto" } }, rule.presetLabel || "правило") : null
          ]
        )
      ]);
    }
    function SessionMenuItems(props) {
      return h("div", { className: "dshs-session-menu", style: { display: "contents" } }, [
        h(getSessionSyncMenuItem(), { key: "mode", ...props }),
        h(SessionRulesMenuItem, { key: "rules", ...props })
      ]);
    }
    return {
      RULE_PRESET_FIELDS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      RULES_VERIFY_BUCKETS,
      rulePresetLabel,
      rulePresetHint,
      ruleSourceLabel,
      rulesState,
      rulesVerify,
      useSessionRules,
      useRulesVerify,
      refreshSessionRules,
      verifyRules,
      rulesRowOf,
      rulesIdsOf,
      rulesFilterRows,
      rulesVisibleRows,
      rulesRowTitle,
      RuleBadge,
      SessionRulesPanel,
      emptyRuleDraft,
      draftFromRule,
      buildRulePayload,
      SessionRulesDialog,
      setRulesDialog,
      openRulesDialog,
      closeRulesDialog,
      useRulesDialogState,
      SessionRulesDialogHost,
      SessionRulesMenuItem,
      SessionMenuItems
    };
  }

  // src/client/modes.mjs
  var LOCAL_ONLY_CONFIRM_KEY = "dsh-sync.localOnlyConfirmed";
  function makeModes({ h, React, createPortal, S, CloudModeIcon, LocalModeIcon, ShieldIcon, useSessionStates, refreshSessionStates, requestSessionStatesRefresh, SessionSyncIndicator, badgeOf, sessionLabel, sessionGroupSummary, sessionGroupRows, rulesIdsOf, useSessionRules, SessionRulesMenuItem, labels }) {
    function forkTitle(session) {
      const raw = String(session?.forkOf ?? "").trim();
      if (raw === "") return "Форк: копия истории другой сессии; id родителя в логе не записан";
      return "Форк: копия истории другой сессии";
    }
    function SessionSyncMenuItem(props) {
      const sessionId = props.sessionId;
      const [, setMenuOpen] = typeof props.useMenuOpenState === "function" ? props.useMenuOpenState() : [false, () => {
      }];
      const data = useSessionStates();
      const session = (data?.sessions ?? []).find((item) => item.id === sessionId);
      const isLocal = session?.mode === "local";
      const [busy, setBusy] = React.useState(false);
      const [copyConfirm, setCopyConfirm] = React.useState(false);
      const [copyNote, setCopyNote] = React.useState("");
      const toggle = async () => {
        setBusy(true);
        try {
          await post(SESSION_MODE_PATH, { id: sessionId, mode: isLocal ? "cloud" : "local" });
          await refreshSessionStates(true);
          setMenuOpen(false);
        } catch (error) {
          console.error("[dsh-sync] режим сессии не переключён:", error);
        } finally {
          setBusy(false);
        }
      };
      const removeCloudCopy = async () => {
        setBusy(true);
        setCopyNote("");
        try {
          const result = await post(SESSION_CLOUD_COPY_PATH, { id: sessionId, confirm: true });
          setCopyNote(result?.ok === true ? "облачная копия удалена, локальная сессия осталась" : String(result?.message ?? "не удалось удалить копию"));
          await refreshSessionStates(true);
          setCopyConfirm(false);
        } catch (error) {
          setCopyNote(`не удалось удалить копию: ${explain(error)}`);
        } finally {
          setBusy(false);
        }
      };
      return h("div", { style: { minWidth: 0 } }, [
        h("div", { key: "separator", className: "dshs-menu-separator", role: "separator" }),
        h(
          "button",
          {
            key: "item",
            type: "button",
            role: "menuitem",
            className: "dshs-menu-item",
            disabled: busy,
            onClick: () => void toggle()
          },
          [
            h("span", { key: "icon", style: { display: "inline-flex", color: "inherit" } }, isLocal ? h(CloudModeIcon) : h(LocalModeIcon)),
            h("span", { key: "label" }, isLocal ? "Сделать облачной" : "Сделать локальной")
          ]
        ),
        isLocal && session?.cloudCopy === true ? h("div", { key: "cloud-copy", style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 } }, [
          h("div", { key: "sep2", className: "dshs-menu-separator", role: "separator" }),
          copyConfirm ? h("button", {
            key: "confirm",
            type: "button",
            role: "menuitem",
            className: "dshs-menu-item",
            disabled: busy,
            onClick: () => void removeCloudCopy()
          }, [
            h("span", { key: "icon", style: { display: "inline-flex", color: "inherit" } }, h(CloudModeIcon)),
            h("span", { key: "label" }, "Да, удалить копию из облака")
          ]) : h("button", {
            key: "ask",
            type: "button",
            role: "menuitem",
            className: "dshs-menu-item",
            disabled: busy,
            onClick: () => setCopyConfirm(true)
          }, [
            h("span", { key: "icon", style: { display: "inline-flex", color: "inherit" } }, h(CloudModeIcon)),
            h("span", { key: "label" }, "Удалить копию из облака")
          ]),
          h("span", { key: "hint", style: { ...S.meta, padding: "0 10px 4px" } }, "в облаке есть копия, локальная сессия останется"),
          copyNote !== "" ? h("span", { key: "note", style: { ...S.meta, padding: "0 10px 4px" } }, copyNote) : null
        ]) : null
      ]);
    }
    function localOnlyConfirmed() {
      try {
        return globalThis.localStorage?.getItem(LOCAL_ONLY_CONFIRM_KEY) === "1";
      } catch {
        return false;
      }
    }
    function rememberLocalOnlyConfirmed() {
      try {
        globalThis.localStorage?.setItem(LOCAL_ONLY_CONFIRM_KEY, "1");
      } catch {
      }
    }
    function portalToBody(node) {
      try {
        return createPortal(node, document.body);
      } catch {
        return node;
      }
    }
    function LocalOnlyToast({ text, seconds = 10, onUndo, onClose }) {
      const [left, setLeft] = React.useState(seconds);
      React.useEffect(() => {
        const timer = setInterval(() => setLeft((value) => value > 0 ? value - 1 : 0), 1e3);
        return () => clearInterval(timer);
      }, []);
      React.useEffect(() => {
        if (left <= 0 && typeof onClose === "function") onClose();
      }, [left]);
      return h("div", { className: "dshs-mode-toast", role: "status", "aria-live": "polite" }, [
        h("span", { key: "text", className: "dshs-mode-toast-text" }, String(text ?? "")),
        h("span", { key: "left", className: "dshs-mode-toast-left" }, `${left} с`),
        typeof onUndo === "function" ? h("button", { key: "undo", type: "button", title: "Вернуть облачный режим", onClick: () => onUndo() }, "Отменить") : null,
        typeof onClose === "function" ? h("button", { key: "close", type: "button", "aria-label": "Закрыть", onClick: () => onClose() }, "×") : null
      ]);
    }
    function SessionModeMenu({ mode = "cloud", declared = false, busy = false, confirm = false, note = "", onChoose, onConfirm, onCancel, onClose }) {
      const isLocal = mode === "local";
      const close = () => {
        if (typeof onClose === "function") onClose();
      };
      const action = (label, variant, handler, key) => h("button", {
        key,
        type: "button",
        role: "menuitem",
        "data-variant": variant,
        disabled: busy,
        onClick: handler
      }, label);
      const actions = confirm ? [
        action(busy ? "Убираем…" : "Убрать копию из облака", "primary", () => {
          if (typeof onConfirm === "function") onConfirm();
        }, "confirm"),
        action("Отмена", "secondary", () => {
          if (typeof onCancel === "function") onCancel();
        }, "cancel")
      ] : isLocal ? [
        action(busy ? "Отправляем…" : "Сделать облачной", "primary", () => {
          if (typeof onChoose === "function") onChoose("cloud");
        }, "to-cloud"),
        action("Закрыть", "secondary", close, "close")
      ] : [
        action(busy ? "Переключаем…" : "Сделать локальной", "primary", () => {
          if (typeof onChoose === "function") onChoose("local");
        }, "to-local"),
        action("Закрыть", "secondary", close, "close")
      ];
      const menu = h(
        "div",
        {
          className: "dshs-mode-layer",
          role: "presentation",
          onClick: close
        },
        h(
          "div",
          {
            className: "dshs-mode-menu",
            role: "menu",
            "aria-label": "Режим сессии",
            onClick: (event) => event.stopPropagation()
          },
          [
            h("div", { key: "title", className: "dshs-mode-menu-title" }, isLocal ? "Локальная сессия" : "Облачная сессия"),
            h("div", { key: "text", className: "dshs-mode-menu-text" }, isLocal ? "Сессия остаётся только на этом устройстве: не отправляется в облако и не принимается из него. Другие устройства её не увидят." : "Сессия синхронизируется между устройствами: её можно открыть на другом компьютере."),
            isLocal && declared ? h("div", { key: "declared", className: "dshs-mode-menu-warn" }, "Объявление «локальная навсегда» записано в зеркало: другие устройства эту сессию не отправят и не примут.") : null,
            confirm ? h("div", { key: "confirm", className: "dshs-mode-menu-warn" }, "Облачная копия будет удалена безвозвратно, а объявление «локальная навсегда» останется. Снова отправить сессию в облако можно кнопкой «Сделать облачной».") : null,
            h("div", { key: "actions", className: "dshs-mode-menu-actions" }, actions),
            note !== "" ? h("div", { key: "note", className: "dshs-mode-menu-text" }, String(note)) : null
          ]
        )
      );
      return portalToBody(menu);
    }
    function SessionModeToggle(props) {
      const sessionId = String(props?.sessionId ?? "");
      const data = useSessionStates();
      const session = (data?.sessions ?? []).find((item) => item.id === sessionId);
      const mode = session?.mode === "local" ? "local" : "cloud";
      const isLocal = mode === "local";
      const declared = session?.declared === true;
      const [open, setOpen] = React.useState(false);
      const [confirm, setConfirm] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState("");
      const [toast, setToast] = React.useState(null);
      React.useEffect(() => {
        requestSessionStatesRefresh();
      }, [sessionId]);
      const apply = async (target) => {
        setBusy(true);
        setNote("");
        try {
          const result = await post(SESSION_MODE_PATH, {
            id: sessionId,
            mode: target,
            ...target === "cloud" ? { push: true } : {}
          });
          await refreshSessionStates(true);
          setOpen(false);
          setConfirm(false);
          if (target === "local") {
            const removed = Number(result?.localOnly?.removed ?? result?.removed ?? result?.localOnly?.quarantined ?? 0);
            setToast({
              text: removed > 0 ? "Сессия локальная навсегда: облачная копия удалена безвозвратно" : "Сессия локальная навсегда: облачной копии не было",
              undo: true
            });
          } else {
            setToast({ text: "Сессия снова облачная: объявление снято", undo: false });
          }
        } catch (error) {
          setNote(`Не удалось переключить режим: ${explain(error)}`);
        } finally {
          setBusy(false);
        }
      };
      const choose = (target) => {
        if (target === mode) {
          setOpen(false);
          return;
        }
        if (target === "local" && !localOnlyConfirmed()) {
          setConfirm(true);
          setNote("");
          return;
        }
        void apply(target);
      };
      const confirmLocal = () => {
        rememberLocalOnlyConfirmed();
        void apply("local");
      };
      const label = labels.labelOf("modes", isLocal ? "local" : "cloud");
      const title = isLocal ? declared ? `Режим сессии: ${label.toLowerCase()} навсегда` : `Режим сессии: ${label.toLowerCase()}` : `Режим сессии: ${label.toLowerCase()}`;
      return h("span", { style: { display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: 6, minWidth: 0, maxWidth: "100%" } }, [
        h("button", {
          key: "toggle",
          type: "button",
          className: "dshs-mode-toggle",
          "data-mode": mode,
          "aria-haspopup": "menu",
          "aria-expanded": open ? "true" : "false",
          title,
          disabled: busy || sessionId === "",
          onClick: () => {
            setOpen((value) => !value);
            setConfirm(false);
            setNote("");
          }
        }, [
          h("span", { key: "icon", style: { display: "inline-flex", color: "inherit" } }, isLocal ? h(LocalModeIcon, { size: 13 }) : h(CloudModeIcon, { size: 13 })),
          h("span", { key: "label" }, label),
          h("span", { key: "chev", className: "dshs-mode-toggle-chev", "aria-hidden": "true" }, "▾")
        ]),
        open ? h(SessionModeMenu, {
          key: "menu",
          mode,
          declared,
          busy,
          confirm,
          note,
          onChoose: choose,
          onConfirm: confirmLocal,
          onCancel: () => {
            setConfirm(false);
            setNote("");
          },
          onClose: () => {
            setOpen(false);
            setConfirm(false);
          }
        }) : null,
        toast !== null ? h(LocalOnlyToast, {
          key: "toast",
          text: toast.text,
          seconds: 10,
          onUndo: toast.undo === true ? () => {
            setToast(null);
            void apply("cloud");
          } : void 0,
          onClose: () => setToast(null)
        }) : null
      ]);
    }
    function SessionModesSection() {
      const data = useSessionStates();
      const rulesReport = useSessionRules();
      const sessions = data?.sessions ?? [];
      const workspaces = Array.isArray(data?.workspaces) ? data.workspaces : [];
      const [filter, setFilter] = React.useState("all");
      const [selected, setSelected] = React.useState(() => /* @__PURE__ */ new Set());
      const [busy, setBusy] = React.useState("");
      const [workspaceBusy, setWorkspaceBusy] = React.useState("");
      const [cloudConfirm, setCloudConfirm] = React.useState("");
      const [note, setNote] = React.useState("");
      const [migrationConfirm, setMigrationConfirm] = React.useState(false);
      const [expanded, setExpanded] = React.useState(() => /* @__PURE__ */ new Set());
      const [query, setQuery] = React.useState("");
      const [visibleLimit, setVisibleLimit] = React.useState(50);
      const toggleExpanded = (id) => {
        setExpanded((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };
      const localOnlyInfo = data?.localOnly ?? {};
      const migrationCount = Number(localOnlyInfo?.migration?.count ?? 0);
      const declaredCount = Number(localOnlyInfo?.count ?? 0);
      const normalizedQuery = query.trim().toLowerCase();
      const visible = sessions.filter((session) => {
        if (filter === "cloud") return session.mode !== "local";
        if (filter === "local") return session.mode === "local";
        if (filter === "attention") return session.mode !== "local" && session.badge !== "synced";
        return true;
      }).filter((session) => {
        if (normalizedQuery === "") return true;
        const title = String(session.title ?? "").toLowerCase();
        const id = String(session.id ?? "").toLowerCase();
        return title.includes(normalizedQuery) || id.includes(normalizedQuery);
      });
      const rows = sessionGroupRows(visible, expanded);
      const shownRows = rows.slice(0, visibleLimit);
      const groupSummary = sessionGroupSummary(sessions, data?.groups);
      const ruleRows = Array.isArray(rulesReport?.sessions) ? rulesReport.sessions : [];
      const ruleById = new Map(ruleRows.map((row) => [String(row?.id ?? ""), row]));
      const foreignChangedIds = rulesIdsOf(rulesReport, "foreignChangeIds");
      const ownerBlockedIds = rulesIdsOf(rulesReport, "ownerBlockedIds");
      const overLimitRows = ruleRows.filter((row) => row?.overLimit === true);
      const overLimitAsk = overLimitRows.filter((row) => row?.autoLocal !== true);
      const overLimitAuto = overLimitRows.filter((row) => row?.autoLocal === true);
      const toggleSelected = (id) => {
        setSelected((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      };
      const selectVisible = () => {
        setSelected((current) => {
          const next = new Set(current);
          const allSelected = visible.length > 0 && visible.every((session) => next.has(session.id));
          for (const session of visible) {
            if (allSelected) next.delete(session.id);
            else next.add(session.id);
          }
          return next;
        });
      };
      const applyMode = async (mode, ids) => {
        if (ids.length === 0) return;
        setBusy(mode);
        setNote("");
        try {
          const result = await post(SESSION_MODE_PATH, { ids, mode });
          await refreshSessionStates(true);
          setSelected(/* @__PURE__ */ new Set());
          setNote(`Режим изменён: ${result?.changed ?? ids.length}. ${mode === "local" ? "Сессии останутся только на этом устройстве." : "Сессии снова синхронизируются."}`);
        } catch (error) {
          setNote(`Не удалось переключить режим: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const setWorkspaceDefault = async (workspaceId, mode) => {
        setWorkspaceBusy(`ws:${workspaceId}`);
        setNote("");
        try {
          const result = await post(SESSION_MODE_PATH, { workspaceId, mode });
          await refreshSessionStates(true);
          const pinned = Number(result?.pinned ?? 0);
          setNote(`Умолчание пространства: ${mode === "local" ? "локальная" : "облачная"} — для новых сессий${pinned > 0 ? `; у существующих закреплён прежний режим: ${pinned}` : ""}.`);
        } catch (error) {
          setNote(`Не удалось сохранить умолчание: ${explain(error)}`);
        } finally {
          setWorkspaceBusy("");
        }
      };
      const removeCloudCopy = async (sessionId) => {
        setBusy(`copy:${sessionId}`);
        setNote("");
        try {
          const result = await post(SESSION_CLOUD_COPY_PATH, { id: sessionId, confirm: true });
          if (result?.ok === true) {
            setNote(`Облачная копия удалена безвозвратно, локальная сессия осталась.${result.warning ? ` ${result.warning}` : ""}`);
            setCloudConfirm("");
          } else {
            setNote(result?.message ?? "Не удалось удалить облачную копию.");
          }
          await refreshSessionStates(true);
        } catch (error) {
          setNote(`Не удалось удалить копию: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const runMigration = async () => {
        setBusy("migration");
        setNote("");
        try {
          const result = await post(LOCAL_ONLY_MIGRATION_PATH, { confirm: true });
          if (result?.ok === true) {
            setNote(`Облачных копий локальных сессий убрано: ${result.removed ?? 0}. Сессии остались локальными.${result.warning ? ` ${result.warning}` : ""}`);
            setMigrationConfirm(false);
          } else {
            setNote(result?.message ?? "Не удалось убрать облачные копии.");
          }
          await refreshSessionStates(true);
        } catch (error) {
          setNote(`Не удалось убрать облачные копии: ${explain(error)}`);
        } finally {
          setBusy("");
        }
      };
      const counts = sessions.reduce(
        (total, session) => {
          total.all += 1;
          if (session.mode === "local") total.local += 1;
          else total.cloud += 1;
          return total;
        },
        { all: 0, local: 0, cloud: 0 }
      );
      const attention = sessions.filter((session) => session.mode !== "local" && session.badge !== "synced").length;
      const selectedIds = [...selected];
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 10, minWidth: 0 } },
        // Поиск по списку: название или id; сброс возвращает полный список.
        h(
          "div",
          { className: "dshs-sessions-search" },
          h("input", {
            type: "search",
            value: query,
            placeholder: "Поиск по названию или id",
            "aria-label": "Поиск по названию или id",
            style: { ...S.input, height: 32 },
            onChange: (event) => {
              setQuery(event.target.value);
              setVisibleLimit(50);
            }
          }),
          normalizedQuery !== "" ? h(
            "button",
            {
              type: "button",
              style: S.buttonSmall,
              onClick: () => {
                setQuery("");
                setVisibleLimit(50);
              }
            },
            "Сбросить"
          ) : null,
          h("span", { style: S.meta }, normalizedQuery === "" ? `всего: ${rows.length}` : `найдено: ${rows.length}`)
        ),
        h(
          "div",
          { style: { ...S.cardActions, gap: 6 } },
          [
            ["all", `Все (${counts.all})`],
            ["cloud", `Облачные (${counts.cloud})`],
            ["local", `Локальные (${counts.local})`],
            ["attention", `Требуют внимания (${attention})`]
          ].map(
            ([key, label]) => h(
              "button",
              {
                key,
                type: "button",
                className: "dshs-modes-chip",
                "data-active": filter === key ? "true" : "false",
                style: {
                  ...S.buttonSmall,
                  ...filter === key ? {
                    background: "color-mix(in srgb, var(--dsw-alias-brand-primary, #4a7dcc) 16%, transparent)",
                    borderColor: "var(--dsw-alias-brand-primary, #4a7dcc)"
                  } : {}
                },
                onClick: () => {
                  setFilter(key);
                  setVisibleLimit(50);
                }
              },
              label
            )
          )
        ),
        h(
          "div",
          { style: { ...S.cardActions, gap: 6 } },
          h("button", { type: "button", style: S.buttonSmall, onClick: selectVisible, disabled: visible.length === 0 }, selected.size > 0 ? "Снять выбор" : "Выбрать видимые"),
          h(
            "button",
            {
              type: "button",
              style: S.buttonSmall,
              disabled: busy !== "" || selectedIds.length === 0,
              onClick: () => void applyMode("cloud", selectedIds)
            },
            `Сделать облачными (${selectedIds.length})`
          ),
          h(
            "button",
            {
              type: "button",
              style: S.buttonSmall,
              disabled: busy !== "" || selectedIds.length === 0,
              onClick: () => void applyMode("local", selectedIds)
            },
            `Сделать локальными (${selectedIds.length})`
          ),
          data?.attachAvailable === false ? null : h(
            "button",
            {
              type: "button",
              style: S.buttonSmall,
              disabled: busy !== "" || (data?.unattached ?? 0) === 0,
              onClick: async () => {
                setBusy("attach");
                try {
                  const result = await post(PROFILE_PATH, { action: "attach" });
                  await refreshSessionStates(true);
                  setNote(`Привязано к рабочим пространствам: ${(result?.attached ?? 0) + (result?.queued ?? 0)}.`);
                } catch (error) {
                  setNote(`Не удалось привязать: ${explain(error)}`);
                } finally {
                  setBusy("");
                }
              }
            },
            `Привязать непривязанные (${data?.unattached ?? 0})`
          )
        ),
        // «Убрать облачные копии локальных сессий»: миграция «локальная
        // навсегда». Кнопка активна, когда в зеркале ещё лежат копии локальных
        // сессий; подтверждение — второй клик в этом же блоке.
        h(
          "div",
          { className: "dshs-cloud-copy" },
          h("span", { style: S.label }, "Локальные навсегда"),
          h("span", { style: S.hint }, declaredCount > 0 ? `Объявлено локальными навсегда: ${declaredCount}. Объявление записано в зеркало и переживает перезапуск, pull и reset.` : "Сессия, переключённая в локальную, остаётся только на этом устройстве — навсегда, пока её не вернут в облако."),
          h(
            "div",
            { className: "dshs-cloud-copy-actions" },
            migrationConfirm ? [
              h("button", {
                key: "confirm",
                type: "button",
                style: S.danger,
                disabled: busy !== "",
                onClick: () => void runMigration()
              }, `Да, убрать копии (${migrationCount})`),
              h("button", {
                key: "cancel",
                type: "button",
                style: S.buttonSmall,
                disabled: busy !== "",
                onClick: () => setMigrationConfirm(false)
              }, "Отмена")
            ] : h("button", {
              key: "ask",
              type: "button",
              style: S.buttonSmall,
              disabled: busy !== "" || migrationCount === 0,
              onClick: () => setMigrationConfirm(true)
            }, `Убрать облачные копии локальных сессий (${migrationCount})`),
            h("span", { style: S.meta }, migrationCount > 0 ? "эти сессии уже локальные, но копия в облаке ещё есть: удалим её безвозвратно" : "копий локальных сессий в облаке нет")
          )
        ),
        workspaces.length > 0 ? h(
          "div",
          { className: "dshs-ws-defaults" },
          h("span", { style: S.label }, "Режим по умолчанию для рабочих пространств"),
          h("span", { style: S.hint }, "Действует для новых сессий; уже переключённые сессии не меняются."),
          workspaces.map(
            (workspace) => h(
              "div",
              { key: workspace.id, className: "dshs-ws-default-row" },
              h(
                "span",
                { style: S.meta, title: workspace.path ?? "" },
                `${workspace.title || workspace.path || workspace.id} · сессий: ${workspace.sessions ?? 0}`
              ),
              h(
                "select",
                {
                  value: workspace.defaultMode === "local" ? "local" : "cloud",
                  disabled: busy !== "" || workspaceBusy !== "",
                  "aria-label": `Режим по умолчанию для ${workspace.title || workspace.path || workspace.id}`,
                  onChange: (event) => void setWorkspaceDefault(workspace.id, event.target.value),
                  style: { ...S.input, width: "auto", height: 32, flex: "0 0 auto" }
                },
                h("option", { value: "cloud" }, labels.labelOf("modes", "cloud")),
                h("option", { value: "local" }, labels.labelOf("modes", "local"))
              )
            )
          )
        ) : null,
        note !== "" ? h("span", { style: S.note }, note) : null,
        // M6: «Сессия выросла до X МБ — перевести в локальные?». Баннер только
        // там, где правило не включает autoLocal (иначе всё уже сделано само).
        overLimitAsk.length > 0 ? h(
          "div",
          { className: "dshs-rules-grow", role: "status" },
          h(
            "span",
            { className: "dshs-rules-grow-text" },
            `Сессия выросла до ${formatMbValue(overLimitAsk[0]?.mb)} МБ — перевести в локальные?` + (overLimitAsk.length > 1 ? ` (и ещё ${overLimitAsk.length - 1})` : "") + ` Лимит правила — ${formatMbValue(overLimitAsk[0]?.maxMb ?? overLimitAsk[0]?.limitMb)} МБ.`
          ),
          h(
            "button",
            {
              type: "button",
              style: S.buttonSmall,
              disabled: busy !== "",
              "data-action": "rule-make-local",
              onClick: () => void applyMode("local", overLimitAsk.map((row) => row.id))
            },
            "Перевести в локальные"
          )
        ) : null,
        overLimitAuto.length > 0 ? h(
          "span",
          { style: S.hint },
          `Правило autoLocal: переведено в локальные автоматически — ${overLimitAuto.length}. Лимит: ${formatMbValue(overLimitAuto[0]?.maxMb ?? overLimitAuto[0]?.limitMb)} МБ.`
        ) : null,
        rows.length === 0 ? h("span", { style: S.hint }, sessions.length === 0 ? "Сессии появятся здесь после первого запуска синхронизации или настройки проекта." : normalizedQuery !== "" ? "По запросу ничего не найдено." : "Под фильтр ничего не попало.") : h(
          "div",
          { className: "dshs-modes-list" },
          shownRows.map((row) => {
            const session = row.session;
            const badge = badgeOf(session.badge);
            const label = sessionLabel(session);
            const isLocal = session.mode === "local";
            const childrenCount = Number(session.childrenCount ?? row.children.length ?? 0) || 0;
            const missingCount = Number(session.childrenMissingCount ?? 0) || 0;
            const groupSize = Number(session.groupSize ?? 1) || 1;
            const rule = ruleById.get(String(session.id));
            const origin = describeProvenance(session.provenance);
            return h(
              "div",
              {
                key: session.id,
                className: "dshs-modes-row",
                title: `${label.shortId}${groupSize > 1 ? ` · группа: ${groupSize}` : ""}${session.orphan === true ? " · сирота: родитель не найден на этом устройстве" : ""}`,
                "data-subagent": row.depth > 0 ? "true" : void 0,
                "data-depth": String(row.depth),
                "data-orphan": session.orphan === true ? "true" : void 0
              },
              // «+N»: субагенты свёрнуты под родителем, клик раскрывает.
              row.isParent ? h(
                "button",
                {
                  key: "group",
                  type: "button",
                  className: "dshs-group-toggle",
                  "data-open": row.expanded ? "true" : "false",
                  "aria-expanded": row.expanded ? "true" : "false",
                  "aria-label": row.expanded ? `Свернуть субагентов: ${childrenCount}` : `Развернуть субагентов: ${childrenCount}`,
                  title: row.expanded ? `Свернуть субагентов: ${childrenCount}` : `Развернуть субагентов: ${childrenCount}`,
                  onClick: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    toggleExpanded(session.id);
                  }
                },
                `+${childrenCount}`
              ) : null,
              h("input", {
                type: "checkbox",
                checked: selected.has(session.id),
                onChange: () => toggleSelected(session.id),
                "aria-label": `Выбрать сессию «${label.id}»`,
                style: { margin: 0, flex: "0 0 auto", accentColor: "var(--dsw-alias-brand-primary, #4a7dcc)" }
              }),
              // Индикатор по макету: облако/монитор, полоса и подсказка.
              h(SessionSyncIndicator, { key: "ind", sessionId: session.id, session }),
              h(
                "span",
                { style: { display: "flex", flexDirection: "column", gap: 1, minWidth: 0, flex: "1 1 180px" } },
                h("span", { style: { fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, label.id),
                h(
                  "span",
                  { style: { ...S.meta, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                  `${badge.title}${label.folder === "" ? "" : ` · ${label.folder}`}${missingCount > 0 ? ` · в облаке ещё ${missingCount}` : ""}`
                ),
                origin !== "" ? h(
                  "span",
                  {
                    key: "origin",
                    className: "dshs-session-origin",
                    style: { ...S.meta, whiteSpace: "normal", overflowWrap: "anywhere" }
                  },
                  origin
                ) : null,
                // Локальная сессия, у которой в облаке осталась копия:
                // подсказка и отдельное действие с подтверждением.
                isLocal && session.cloudCopy === true ? h(
                  "div",
                  { key: "cloud-copy", className: "dshs-cloud-copy" },
                  h(
                    "span",
                    { style: S.meta },
                    `В облаке есть копия${session.cloudCopyBytes ? ` (${formatBytesShort(session.cloudCopyBytes)})` : ""}, локально отключена — сессия остаётся здесь.`
                  ),
                  cloudConfirm === session.id ? h(
                    "div",
                    { className: "dshs-cloud-copy-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        style: S.buttonSmall,
                        disabled: busy !== "",
                        onClick: (event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          void removeCloudCopy(session.id);
                        }
                      },
                      "Да, удалить копию"
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        style: S.buttonSmall,
                        onClick: (event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setCloudConfirm("");
                        }
                      },
                      "Отмена"
                    )
                  ) : h(
                    "div",
                    { className: "dshs-cloud-copy-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        style: S.buttonSmall,
                        disabled: busy !== "",
                        onClick: (event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setCloudConfirm(session.id);
                        }
                      },
                      "Удалить копию из облака"
                    )
                  )
                ) : null
              ),
              // «сирота»: субагент без родителя на этом устройстве.
              session.orphan === true ? h(
                "span",
                {
                  key: "orphan",
                  className: "dshs-orphan-badge",
                  title: "Родитель этой сессии не найден на этом устройстве: субагент показывается отдельно и защищён от удаления"
                },
                "сирота"
              ) : null,
              // R3: «форк» — ветка-копия истории. Подпись из host-словаря
              // labels.badges.fork; подсказка называет родителя, если DSH
              // записал его id (у нативного форка нового DSH его нет).
              session.isFork === true ? h(
                "span",
                {
                  key: "fork",
                  className: "dshs-fork-badge",
                  title: forkTitle(session),
                  "aria-label": forkTitle(session)
                },
                labels.labelOf("badges", "fork")
              ) : null,
              // M6: щит у сессий с правилом и бейдж превышения лимита.
              rule?.hasRule === true ? h(
                "span",
                {
                  key: "rule-shield",
                  className: "dshs-rules-shield",
                  "data-protected": rule.protect === true ? "true" : "false",
                  title: rule.protect === true ? `Защищена правилом${rule.presetLabel ? `: ${rule.presetLabel}` : ""}${rule.ruleSource === "parent" ? ` (от ${rule.inheritedFrom})` : ""}` : `Правило сессии${rule.presetLabel ? `: ${rule.presetLabel}` : ""}`,
                  "aria-label": rule.protect === true ? "защищена правилом" : "есть правило"
                },
                h(ShieldIcon, { size: 15, protectedByRule: rule.protect === true })
              ) : null,
              rule?.overLimit === true ? h(
                "span",
                { key: "rule-limit", className: "dshs-rules-badge", "data-tone": "limit", title: rule.message ?? "" },
                `лимит: ${formatMbValue(rule.mb)}/${formatMbValue(rule.maxMb ?? rule.limitMb)} МБ`
              ) : null,
              rule?.ownerBlocked === true || ownerBlockedIds.has(String(session.id)) ? h(
                "span",
                {
                  key: "rule-owner",
                  className: "dshs-rules-badge",
                  "data-tone": "owner",
                  title: rule?.ownerDevice ? `Сессия принадлежит ${rule.ownerDevice}: отправляет только владелец` : "правило: только владелец"
                },
                "правило: только владелец"
              ) : null,
              foreignChangedIds.has(String(session.id)) ? h(
                "span",
                {
                  key: "rule-foreign",
                  className: "dshs-rules-badge",
                  "data-tone": "warn",
                  title: "Лог в зеркале изменён другим устройством: изменение не применено молча"
                },
                "изменено не владельцем"
              ) : null,
              h(
                "span",
                {
                  style: {
                    ...S.badge,
                    flex: "0 0 auto",
                    background: isLocal ? "rgba(128,128,128,0.16)" : "rgba(70,130,220,0.16)"
                  }
                },
                labels.labelOf("modes", isLocal ? "local" : "cloud").toLowerCase()
              ),
              h(
                "button",
                {
                  type: "button",
                  style: S.buttonSmall,
                  disabled: busy !== "",
                  onClick: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void applyMode(isLocal ? "cloud" : "local", [session.id]);
                  }
                },
                isLocal ? "В облако" : "Локально"
              )
            );
          })
        ),
        // «Показать ещё»: остальные строки списка, чтобы DOM не разрастался.
        rows.length > shownRows.length ? h(
          "div",
          { className: "dshs-sessions-more" },
          h(
            "button",
            {
              type: "button",
              style: S.buttonSmall,
              onClick: () => setVisibleLimit((value) => value + 50)
            },
            `Показать ещё ${Math.min(50, rows.length - shownRows.length)}`
          ),
          h("span", { style: S.meta }, `показано ${shownRows.length} из ${rows.length}`)
        ) : null,
        // Подсказка под списком: сколько всего групп и как раскрыть субагентов.
        rows.length === 0 ? null : h("span", { style: S.hint }, groupSummary.subagents > 0 ? `${groupSummary.line}. Субагенты свёрнуты под родителем — нажмите «+N», чтобы раскрыть.` : "Сессий с субагентами нет: группы появятся, когда субагент запустится из диалога.")
      );
    }
    return {
      SessionSyncMenuItem,
      SessionModeMenu,
      SessionModeToggle,
      LocalOnlyToast,
      localOnlyConfirmed,
      rememberLocalOnlyConfirmed,
      portalToBody,
      SessionModesSection
    };
  }

  // src/client/delete-plugin.mjs
  function createDeletePlugin(require2) {
    const React = require2("react");
    const { createPortal } = require2("react-dom");
    const h = React.createElement;
    const NS2 = "sessionDelete";
    const INSPECT_PATH = "/api/session-delete/inspect";
    const DELETE_PATH = "/api/session-delete/delete";
    const STATUS_PATH = "/api/session-delete/status";
    const BACKGROUND_STORAGE_KEY = "dsh-session-delete:background:v1";
    const BACKGROUND_POLL_MS = 1500;
    const CONFIRM_WORD = "delete";
    const P = "dshsd";
    const icons = makeIcons(h);
    const primitives = makePrimitives({ h, createPortal, React, prefix: P, CloseIcon: icons.CloseIcon });
    const { Button, Modal, RelatedList, FilesList } = primitives;
    const { TrashIcon, WarningIcon } = icons;
    const en2 = {
      "menu.delete": "Delete session",
      "dialog.title": "Delete session?",
      "dialog.question": "Are you sure you want to delete this session?",
      "dialog.detail": "The conversation history, its projection cache and its workspace entry are removed permanently. Project files on disk are kept unless you choose to delete them in the next step.",
      "dialog.checking": "Checking linked sessions and files…",
      "dialog.confirmTitle": "Confirm deletion",
      "dialog.confirmDetail": 'Session "{title}" will be deleted permanently. This action cannot be undone.',
      "dialog.confirmDetailUntitled": "This session will be deleted permanently. This action cannot be undone.",
      "dialog.typeWord": "Type {word} in the field below, then press Yes.",
      "dialog.placeholder": "delete",
      "dialog.deleting": "Deleting…",
      "dialog.yes": "Yes",
      "dialog.no": "No",
      "dialog.close": "Close",
      "related.title": "Session is linked to other sessions",
      "related.desc": "Linked sessions: {count}. Descendant sessions are deleted with this one.",
      "related.note": "Review the linked sessions before continuing.",
      "related.children": "Subagent sessions will be deleted together with this one: {count}. They cannot be restored.",
      "related.show": "Show the list ({count})",
      "related.parent": "parent session",
      "related.child": "child session",
      "related.running": "running",
      "related.untitled": "Untitled session",
      "files.checkbox": "Also delete the files this session created, without a copy ({count})",
      "files.show": "Show the paths ({count})",
      "files.risk": "The created files will be deleted from disk without a copy and cannot be recovered.",
      "files.protected": "Existing modified files ({count}) are left in place — they are project sources.",
      "session.liveNote": "This session is open right now. It will be closed as part of the deletion.",
      "session.runningNote": "This session is generating a reply. It will be stopped and closed as part of the deletion.",
      "error.active": "The session could not be closed. Try again.",
      "error.notFound": "This session no longer exists.",
      "error.invalid": "The request was rejected.",
      "error.network": "The request failed. Nothing was deleted.",
      "error.generic": "Operation failed: {message}",
      "dialog.warning": "Deletion is permanent: the session disappears from this device, the shared repository and backups, and cannot be restored. Old commits may remain in Git history.",
      "result.partial": "The deletion was not completed everywhere. Check the layers below and press Retry — the remaining copies will be deleted.",
      "result.failed": "The deletion did not finish. Check the layers below and press Retry.",
      "result.title.done": "Deleted permanently",
      "result.title.partial": "Deletion not finished",
      "result.title.failed": "Deletion failed",
      "result.title.already": "Already deleted",
      "result.doneDescription": "Deletion complete. The layers below show what happened.",
      "background.running": "Deleting the session in the background — you can keep working",
      "background.runningTitle": "Deleting “{title}” in the background — you can keep working",
      "background.hint": "The result window will open automatically.",
      "result.retry": "Retry",
      "result.job": "Job: {id}",
      "result.layers": "What happened",
      "result.already": "Already deleted",
      "result.layerStatus.done": "done",
      "result.layerStatus.pending": "not finished",
      "result.layerStatus.failed": "error",
      "result.layerStatus.skipped": "skipped",
      "result.layerStatus.queued": "in background"
    };
    const ru2 = {
      "menu.delete": "Удалить сессию",
      "dialog.title": "Удалить сессию?",
      "dialog.question": "Вы точно хотите удалить данную сессию?",
      "dialog.detail": "История переписки, кэш проекций и запись в списке workspace будут удалены безвозвратно. Файлы проекта на диске останутся, если не отметить их удаление на следующем шаге.",
      "dialog.checking": "Проверка связанных сессий и файлов…",
      "dialog.confirmTitle": "Подтверждение удаления",
      "dialog.confirmDetail": "Сессия «{title}» будет удалена безвозвратно. Это действие нельзя отменить.",
      "dialog.confirmDetailUntitled": "Сессия будет удалена безвозвратно. Это действие нельзя отменить.",
      "dialog.typeWord": "Введите слово {word} в поле ниже и нажмите «Да».",
      "dialog.placeholder": "delete",
      "dialog.deleting": "Удаление…",
      "dialog.yes": "Да",
      "dialog.no": "Нет",
      "dialog.close": "Закрыть",
      "related.title": "Сессия связана с другими",
      "related.desc": "Связанных сессий: {count}. Дочерние сессии будут удалены вместе с этой.",
      "related.note": "Проверьте список связанных сессий, прежде чем продолжать.",
      "related.children": "Вместе с этой сессией будут удалены субагенты: {count}. Восстановить их будет нельзя.",
      "related.show": "Показать список ({count})",
      "related.parent": "родительская сессия",
      "related.child": "дочерняя сессия",
      "related.running": "активна",
      "related.untitled": "Сессия без названия",
      "files.checkbox": "Также удалить файлы, созданные этой сессией, без копии ({count})",
      "files.show": "Показать пути ({count})",
      "files.risk": "Созданные файлы будут удалены с диска без копии — восстановить их будет нельзя.",
      "files.protected": "Изменённые существующие файлы ({count}) не удаляются — это исходники проекта.",
      "session.liveNote": "Сессия открыта прямо сейчас. При удалении она будет закрыта.",
      "session.runningNote": "Сессия сейчас генерирует ответ. При удалении она будет остановлена и закрыта.",
      "error.active": "Не удалось закрыть сессию. Попробуйте ещё раз.",
      "error.notFound": "Сессии уже не существует.",
      "error.invalid": "Запрос отклонён.",
      "error.network": "Не удалось выполнить запрос. Ничего не удалено.",
      "error.generic": "Не удалось выполнить: {message}",
      "dialog.warning": "Удаление необратимо: сессия исчезнет с этого устройства, из общего репозитория и из резервных копий, восстановить её будет нельзя. В истории Git могут остаться старые коммиты.",
      "result.partial": "Удаление выполнено не везде. Проверьте слои ниже и нажмите «Повторить» — оставшиеся копии будут удалены.",
      "result.failed": "Удаление не завершено. Проверьте слои ниже и нажмите «Повторить».",
      "result.title.done": "Удалено навсегда",
      "result.title.partial": "Удаление не завершено",
      "result.title.failed": "Удалить не удалось",
      "result.title.already": "Уже удалено",
      "result.doneDescription": "Удаление завершено. Слои ниже показывают, что именно произошло.",
      "background.running": "Удаление сессии идёт в фоне — можно продолжать работу",
      "background.runningTitle": "Удаление «{title}» идёт в фоне — можно продолжать работу",
      "background.hint": "Окно с результатом откроется автоматически.",
      "result.retry": "Повторить",
      "result.job": "Задание: {id}",
      "result.layers": "Что произошло",
      "result.already": "Уже удалено",
      "result.layerStatus.done": "готово",
      "result.layerStatus.pending": "не завершено",
      "result.layerStatus.failed": "ошибка",
      "result.layerStatus.skipped": "пропущено",
      "result.layerStatus.queued": "в фоне"
    };
    const de = {
      "menu.delete": "Sitzung löschen",
      "dialog.title": "Sitzung löschen?",
      "dialog.question": "Möchten Sie diese Sitzung wirklich löschen?",
      "dialog.detail": "Verlauf, Projektions-Cache und Workspace-Eintrag werden entfernt. Projektdateien auf der Festplatte bleiben erhalten, sofern Sie im nächsten Schritt nicht deren Löschung wählen.",
      "dialog.checking": "Verknüpfte Sitzungen und Dateien werden geprüft…",
      "dialog.confirmTitle": "Löschen bestätigen",
      "dialog.confirmDetail": "Sitzung „{title}“ wird endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.",
      "dialog.confirmDetailUntitled": "Diese Sitzung wird endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.",
      "dialog.typeWord": "Geben Sie {word} im Feld unten ein und drücken Sie dann Ja.",
      "dialog.placeholder": "delete",
      "dialog.deleting": "Wird gelöscht…",
      "dialog.yes": "Ja",
      "dialog.no": "Nein",
      "dialog.close": "Schließen",
      "related.title": "Sitzung ist mit anderen Sitzungen verknüpft",
      "related.desc": "Verknüpfte Sitzungen: {count}. Untergeordnete Sitzungen werden mit dieser gelöscht.",
      "related.note": "Prüfen Sie die verknüpften Sitzungen, bevor Sie fortfahren.",
      "related.children": "Untergeordnete Sitzungen werden mit dieser gelöscht: {count}. Sie können nicht wiederhergestellt werden.",
      "related.show": "Liste anzeigen ({count})",
      "related.parent": "übergeordnete Sitzung",
      "related.child": "untergeordnete Sitzung",
      "related.running": "aktiv",
      "related.untitled": "Unbenannte Sitzung",
      "files.checkbox": "Auch die von dieser Sitzung erstellten Dateien löschen ({count})",
      "files.show": "Pfade anzeigen ({count})",
      "files.risk": "Die erstellten Dateien werden ohne Sicherung von der Festplatte entfernt und können nicht wiederhergestellt werden.",
      "files.protected": "Geänderte vorhandene Dateien ({count}) bleiben erhalten — es sind Projektquellen.",
      "session.liveNote": "Diese Sitzung ist gerade geöffnet. Sie wird beim Löschen geschlossen.",
      "session.runningNote": "Diese Sitzung erzeugt gerade eine Antwort. Sie wird beim Löschen beendet und geschlossen.",
      "error.active": "Die Sitzung konnte nicht geschlossen werden. Versuchen Sie es erneut.",
      "error.notFound": "Diese Sitzung existiert nicht mehr.",
      "error.invalid": "Die Anfrage wurde abgelehnt.",
      "error.network": "Die Anfrage ist fehlgeschlagen. Es wurde nichts gelöscht.",
      "error.generic": "Vorgang fehlgeschlagen: {message}"
    };
    const es = {
      "menu.delete": "Eliminar sesión",
      "dialog.title": "¿Eliminar sesión?",
      "dialog.question": "¿Seguro que quiere eliminar esta sesión?",
      "dialog.detail": "Se eliminarán el historial, la caché de proyecciones y la entrada del espacio de trabajo. Los archivos del proyecto en disco se conservan salvo que elija eliminarlos en el siguiente paso.",
      "dialog.checking": "Comprobando sesiones vinculadas y archivos…",
      "dialog.confirmTitle": "Confirmar eliminación",
      "dialog.confirmDetail": "La sesión «{title}» se eliminará de forma permanente. Esta acción no se puede deshacer.",
      "dialog.confirmDetailUntitled": "Esta sesión se eliminará de forma permanente. Esta acción no se puede deshacer.",
      "dialog.typeWord": "Escriba {word} en el campo y pulse Sí.",
      "dialog.placeholder": "delete",
      "dialog.deleting": "Eliminando…",
      "dialog.yes": "Sí",
      "dialog.no": "No",
      "dialog.close": "Cerrar",
      "related.title": "La sesión está vinculada a otras sesiones",
      "related.desc": "Sesiones vinculadas: {count}. Las sesiones descendientes se eliminarán con esta.",
      "related.note": "Revise las sesiones vinculadas antes de continuar.",
      "related.children": "Las sesiones secundarias se eliminarán junto con esta: {count}. No se podrán recuperar.",
      "related.show": "Mostrar la lista ({count})",
      "related.parent": "sesión principal",
      "related.child": "sesión secundaria",
      "related.running": "activa",
      "related.untitled": "Sesión sin título",
      "files.checkbox": "Eliminar también los archivos creados por esta sesión ({count})",
      "files.show": "Mostrar las rutas ({count})",
      "files.risk": "Los archivos creados se eliminarán del disco sin copia y no se podrán recuperar.",
      "files.protected": "Los archivos existentes modificados ({count}) no se eliminan: son fuentes del proyecto.",
      "session.liveNote": "Esta sesión está abierta ahora mismo. Se cerrará al eliminarla.",
      "session.runningNote": "Esta sesión está generando una respuesta. Se detendrá y se cerrará al eliminarla.",
      "error.active": "No se pudo cerrar la sesión. Inténtelo de nuevo.",
      "error.notFound": "Esta sesión ya no existe.",
      "error.invalid": "La solicitud fue rechazada.",
      "error.network": "La solicitud falló. No se eliminó nada.",
      "error.generic": "La operación falló: {message}"
    };
    const fr = {
      "menu.delete": "Supprimer la session",
      "dialog.title": "Supprimer la session ?",
      "dialog.question": "Voulez-vous vraiment supprimer cette session ?",
      "dialog.detail": "L’historique, le cache de projections et l’entrée d’espace de travail seront supprimés. Les fichiers du projet sur le disque sont conservés, sauf si vous choisissez de les supprimer à l’étape suivante.",
      "dialog.checking": "Vérification des sessions liées et des fichiers…",
      "dialog.confirmTitle": "Confirmer la suppression",
      "dialog.confirmDetail": "La session « {title} » sera définitivement supprimée. Cette action est irréversible.",
      "dialog.confirmDetailUntitled": "Cette session sera définitivement supprimée. Cette action est irréversible.",
      "dialog.typeWord": "Saisissez {word} dans le champ ci-dessous, puis appuyez sur Oui.",
      "dialog.placeholder": "delete",
      "dialog.deleting": "Suppression…",
      "dialog.yes": "Oui",
      "dialog.no": "Non",
      "dialog.close": "Fermer",
      "related.title": "La session est liée à d’autres sessions",
      "related.desc": "Sessions liées : {count}. Les sessions descendantes seront supprimées avec celle-ci.",
      "related.note": "Vérifiez les sessions liées avant de continuer.",
      "related.children": "Les sessions enfants seront supprimées avec celle-ci : {count}. Elles ne pourront pas être récupérées.",
      "related.show": "Afficher la liste ({count})",
      "related.parent": "session parente",
      "related.child": "session enfant",
      "related.running": "en cours",
      "related.untitled": "Session sans titre",
      "files.checkbox": "Supprimer aussi les fichiers créés par cette session ({count})",
      "files.show": "Afficher les chemins ({count})",
      "files.risk": "Les fichiers créés seront supprimés du disque sans copie et ne pourront pas être récupérés.",
      "files.protected": "Les fichiers existants modifiés ({count}) ne sont pas supprimés : ce sont des sources du projet.",
      "session.liveNote": "Cette session est actuellement ouverte. Elle sera fermée lors de la suppression.",
      "session.runningNote": "Cette session génère une réponse. Elle sera arrêtée et fermée lors de la suppression.",
      "error.active": "Impossible de fermer la session. Réessayez.",
      "error.notFound": "Cette session n’existe plus.",
      "error.invalid": "La requête a été refusée.",
      "error.network": "La requête a échoué. Rien n’a été supprimé.",
      "error.generic": "Échec de l’opération : {message}"
    };
    const ja = {
      "menu.delete": "セッションを削除",
      "dialog.title": "セッションを削除しますか？",
      "dialog.question": "このセッションを本当に削除しますか？",
      "dialog.detail": "会話履歴、プロジェクションキャッシュ、ワークスペースの登録を削除します。次の手順で選択しない限り、ディスク上のプロジェクトファイルは残ります。",
      "dialog.checking": "関連するセッションとファイルを確認しています…",
      "dialog.confirmTitle": "削除の確認",
      "dialog.confirmDetail": "セッション「{title}」は完全に削除されます。この操作は元に戻せません。",
      "dialog.confirmDetailUntitled": "このセッションは完全に削除されます。この操作は元に戻せません。",
      "dialog.typeWord": "下の欄に {word} と入力してから「はい」を押してください。",
      "dialog.placeholder": "delete",
      "dialog.deleting": "削除しています…",
      "dialog.yes": "はい",
      "dialog.no": "いいえ",
      "dialog.close": "閉じる",
      "related.title": "セッションは他のセッションと関連しています",
      "related.desc": "関連するセッション: {count}。子セッションも一緒に削除されます。",
      "related.note": "続行する前に関連するセッションを確認してください。",
      "related.children": "このセッションと一緒に子セッションが削除されます: {count}。復元することはできません。",
      "related.show": "一覧を表示 ({count})",
      "related.parent": "親セッション",
      "related.child": "子セッション",
      "related.running": "実行中",
      "related.untitled": "無題のセッション",
      "files.checkbox": "このセッションが作成したファイルも削除する ({count})",
      "files.show": "パスを表示 ({count})",
      "files.risk": "作成されたファイルはコピーなしでディスクから削除され、復元できなくなります。",
      "files.protected": "変更された既存ファイル（{count}）は削除されません。プロジェクトのソースです。",
      "session.liveNote": "このセッションは現在開かれています。削除時に閉じられます。",
      "session.runningNote": "このセッションは応答を生成中です。削除時に停止して閉じます。",
      "error.active": "セッションを閉じられませんでした。もう一度お試しください。",
      "error.notFound": "このセッションはもう存在しません。",
      "error.invalid": "リクエストは拒否されました。",
      "error.network": "リクエストに失敗しました。何も削除されていません。",
      "error.generic": "操作に失敗しました: {message}"
    };
    const pt = {
      "menu.delete": "Excluir sessão",
      "dialog.title": "Excluir sessão?",
      "dialog.question": "Tem certeza de que deseja excluir esta sessão?",
      "dialog.detail": "O histórico, o cache de projeções e o registro no workspace serão removidos. Os arquivos do projeto no disco são mantidos, a menos que você escolha excluí-los na próxima etapa.",
      "dialog.checking": "Verificando sessões vinculadas e arquivos…",
      "dialog.confirmTitle": "Confirmar exclusão",
      "dialog.confirmDetail": "A sessão «{title}» será excluída permanentemente. Esta ação não pode ser desfeita.",
      "dialog.confirmDetailUntitled": "Esta sessão será excluída permanentemente. Esta ação não pode ser desfeita.",
      "dialog.typeWord": "Digite {word} no campo abaixo e pressione Sim.",
      "dialog.placeholder": "delete",
      "dialog.deleting": "Excluindo…",
      "dialog.yes": "Sim",
      "dialog.no": "Não",
      "dialog.close": "Fechar",
      "related.title": "A sessão está vinculada a outras sessões",
      "related.desc": "Sessões vinculadas: {count}. As sessões descendentes serão excluídas junto com esta.",
      "related.note": "Revise as sessões vinculadas antes de continuar.",
      "related.children": "As sessões filhas serão excluídas junto com esta: {count}. Não será possível restaurá-las.",
      "related.show": "Mostrar a lista ({count})",
      "related.parent": "sessão pai",
      "related.child": "sessão filha",
      "related.running": "em execução",
      "related.untitled": "Sessão sem título",
      "files.checkbox": "Excluir também os arquivos criados por esta sessão ({count})",
      "files.show": "Mostrar os caminhos ({count})",
      "files.risk": "Os arquivos criados serão removidos do disco sem cópia e não poderão ser recuperados.",
      "files.protected": "Os arquivos existentes modificados ({count}) não são removidos — são fontes do projeto.",
      "session.liveNote": "Esta sessão está aberta agora. Ela será fechada ao ser excluída.",
      "session.runningNote": "Esta sessão está gerando uma resposta. Ela será interrompida e fechada ao ser excluída.",
      "error.active": "Não foi possível fechar a sessão. Tente novamente.",
      "error.notFound": "Esta sessão não existe mais.",
      "error.invalid": "A solicitação foi recusada.",
      "error.network": "A solicitação falhou. Nada foi excluído.",
      "error.generic": "Falha na operação: {message}"
    };
    const zh = {
      "menu.delete": "删除会话",
      "dialog.title": "删除会话？",
      "dialog.question": "您确定要删除此会话吗？",
      "dialog.detail": "将删除对话历史、投影缓存和工作区记录。除非在下一步选择，磁盘上的项目文件会保留。",
      "dialog.checking": "正在检查关联会话和文件…",
      "dialog.confirmTitle": "确认删除",
      "dialog.confirmDetail": "会话“{title}”将被永久删除。此操作无法撤销。",
      "dialog.confirmDetailUntitled": "此会话将被永久删除。此操作无法撤销。",
      "dialog.typeWord": "在下方输入 {word}，然后点击“是”。",
      "dialog.placeholder": "delete",
      "dialog.deleting": "正在删除…",
      "dialog.yes": "是",
      "dialog.no": "否",
      "dialog.close": "关闭",
      "related.title": "会话与其他会话相关联",
      "related.desc": "关联会话：{count}。子会话也将随之删除。",
      "related.note": "继续前请检查关联会话。",
      "related.children": "将随此会话一起删除子会话: {count}。无法恢复。",
      "related.show": "显示列表（{count}）",
      "related.parent": "父会话",
      "related.child": "子会话",
      "related.running": "运行中",
      "related.untitled": "未命名会话",
      "files.checkbox": "同时删除此会话创建的文件（{count}）",
      "files.show": "显示路径（{count}）",
      "files.risk": "创建的文件将从磁盘删除且不保留副本，无法恢复。",
      "files.protected": "已修改的现有文件（{count}）不会被删除——它们是项目源代码。",
      "session.liveNote": "此会话当前已打开，删除时会被关闭。",
      "session.runningNote": "此会话正在生成回复，删除时会被停止并关闭。",
      "error.active": "无法关闭会话。请重试。",
      "error.notFound": "此会话已不存在。",
      "error.invalid": "请求被拒绝。",
      "error.network": "请求失败，未删除任何内容。",
      "error.generic": "操作失败：{message}"
    };
    const dictionaries = { en: en2, ru: ru2, de, es, fr, ja, pt, zh };
    for (const dictionary of [de, es, fr, ja, pt, zh]) {
      for (const key of Object.keys(en2)) {
        if (key.startsWith("result.") && dictionary[key] === void 0) dictionary[key] = en2[key];
      }
    }
    const CSS = `
.${P}-item-wrap{position:relative}
.${P}-separator{height:.5px;margin:3px 8px;background:var(--dsw-alias-border-l2,#e3e3e6)}
.${P}-item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:none;border-radius:var(--dsw-radius-md,8px);background:transparent;cursor:pointer;font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#16181d);text-align:left}
.${P}-item:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));outline:none}
.${P}-item-danger,.${P}-item-danger .${P}-item-icon{color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-item-icon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;color:var(--dsw-alias-menu-icon,currentColor)}
.${P}-item-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media(hover:hover){
.${P}-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.${P}-item-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(217,45,32,.08))}
}
.${P}-root{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}
.${P}-mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;backdrop-filter:var(--dsw-mask-blur,blur(2px))}
.${P}-mask:after{content:"";position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.35));animation:${P}-enter var(--ds-transition-duration,150ms) var(--ds-ease-in-out,ease)}
.${P}-bg{position:fixed;right:20px;bottom:20px;z-index:1001;box-sizing:border-box;display:flex;flex-direction:column;gap:2px;max-width:min(360px,calc(100vw - 40px));padding:10px 14px;border-radius:12px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.3));background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.24));color:var(--dsw-alias-label-primary,#16181d);font-size:12.5px;line-height:18px;pointer-events:none}
.${P}-bg-text{font-weight:600;overflow-wrap:anywhere}
.${P}-bg-hint{opacity:.72;font-size:11.5px;overflow-wrap:anywhere}
.${P}-dialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(460px,100%);max-height:calc(100dvh - 48px);padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:var(--dsw-elevation-prominent,0 12px 40px rgba(0,0,0,.24));color:var(--dsw-alias-label-primary,#16181d);font:inherit;animation:${P}-enter var(--ds-transition-duration,150ms) var(--ds-ease-in-out,ease)}
.${P}-dialog:focus{outline:none}
.${P}-content{display:flex;flex-direction:column;width:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.${P}-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 14px 12px 24px}
.${P}-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary,#16181d)}
.${P}-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border:1px solid transparent;border-radius:10px;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-close:disabled{opacity:.4;cursor:not-allowed}
.${P}-description{margin:0;padding:0 24px;font-size:14px;line-height:22px;font-weight:400;color:var(--dsw-alias-label-primary,#16181d)}
.${P}-body{display:flex;flex-direction:column;gap:12px;min-width:0;margin-top:20px;padding:0 24px}
.${P}-note{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-warning{display:flex;align-items:flex-start;gap:10px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-warning p{margin:0}
.${P}-warning svg{margin-top:2px;color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding:0 24px}
.${P}-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 14px;border:1px solid var(--dsw-alias-border-l4,#c9ccd4);border-radius:10px;background:transparent;cursor:pointer;font:inherit;font-size:12.5px;font-weight:600;line-height:1;white-space:nowrap;color:var(--dsw-alias-label-primary,#16181d);min-width:0}
.${P}-button:disabled{cursor:not-allowed;opacity:.55}
.${P}-button-outline{background:transparent;border-color:var(--dsw-alias-border-l4,#c9ccd4)}
.${P}-button-primary{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2a6df4) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2a6df4) 18%,transparent);color:var(--dsw-alias-brand-primary,#2a6df4)}
.${P}-button-delete:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d92d20) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d92d20) 16%,transparent);color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-field{box-sizing:border-box;width:100%;height:44px;padding:7px 14px;border:.5px solid var(--dsw-alias-border-l4,#c9ccd4);border-radius:var(--dsw-radius-lg,12px);background:transparent;outline:none;font:inherit;font-size:16px;line-height:22px;color:var(--dsw-alias-label-primary,#16181d)}
.${P}-field::placeholder{color:var(--dsw-alias-label-dimmed,#9aa0ae)}
.${P}-field:focus{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#2a6df4))}
.${P}-field:disabled{color:var(--dsw-alias-label-dimmed,#9aa0ae)}
.${P}-status{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-details{margin-top:2px}
.${P}-summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#5a6070);font-size:13px;line-height:20px}
.${P}-summary:hover{color:var(--dsw-alias-label-primary,#16181d)}
.${P}-list{display:flex;flex-direction:column;gap:4px;max-height:190px;overflow:auto;margin-top:8px;padding:8px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,#f6f7f9);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5a6070)}
.${P}-row{display:flex;flex-direction:column;gap:1px;min-width:0}
.${P}-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary,#16181d);font-size:13px;line-height:18px}
.${P}-row-meta{color:var(--dsw-alias-label-tertiary,#7a8294);font-size:11px;line-height:16px}
.${P}-path{word-break:break-all}
.${P}-check{display:flex;align-items:flex-start;gap:10px;margin-top:2px;color:var(--dsw-alias-label-primary,#16181d);font-size:14px;line-height:22px;cursor:pointer}
.${P}-check input{flex:none;width:16px;height:16px;margin:3px 0 0;accent-color:var(--dsw-alias-button-primary-fill,#2a6df4);cursor:pointer}
.${P}-check input:disabled{cursor:default}
.${P}-layers{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,#f6f7f9);font-size:12.5px;line-height:18px}
.${P}-layer{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;min-width:0}
.${P}-layer-icon{flex:none;font-weight:700}
.${P}-layer[data-status="done"] .${P}-layer-icon{color:var(--dsw-alias-state-success-primary,#2f9e44)}
.${P}-layer[data-status="failed"] .${P}-layer-icon{color:var(--dsw-alias-state-error-primary,#d92d20)}
.${P}-layer[data-status="pending"] .${P}-layer-icon{color:var(--dsw-alias-state-warn-primary,#e8590c)}
.${P}-layer-label{font-weight:600;min-width:0;color:var(--dsw-alias-label-primary,#16181d)}
.${P}-layer-status{color:var(--dsw-alias-label-secondary,#5a6070);font-size:11.5px}
.${P}-layer-error{flex:1 1 100%;min-width:0;color:var(--dsw-alias-state-error-primary,#d92d20);font-size:11.5px;overflow-wrap:anywhere}
@media(hover:hover){
.${P}-button-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2a6df4) 28%,transparent)}
.${P}-button-outline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.${P}-button-delete:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d92d20) 24%,transparent)}
.${P}-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
}
@keyframes ${P}-enter{0%{opacity:0}to{opacity:1}}
@media (max-width:640px){.${P}-footer{padding:0 16px}.${P}-button{flex:1 1 auto;justify-content:center}.${P}-dialog{border-radius:14px}}
@media (max-width:640px){.${P}-bg{right:12px;left:12px;bottom:12px;max-width:none}}
@media(prefers-reduced-motion:reduce){
.${P}-mask:after,.${P}-dialog{animation:none}
}
`;
    let pluginCtx = null;
    let translate = (key) => key;
    let detailState = "не регистрировали";
    function readStoredBackground() {
      try {
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(BACKGROUND_STORAGE_KEY) : null;
        if (raw === null || raw === "") return null;
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object") return null;
        const jobId = typeof parsed.jobId === "string" ? parsed.jobId : "";
        const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : "";
        if (jobId === "" || sessionId === "") return null;
        return {
          jobId,
          sessionId,
          title: typeof parsed.title === "string" ? parsed.title : "",
          deleteFiles: parsed.deleteFiles === true,
          startedAt: Number(parsed.startedAt) || Date.now()
        };
      } catch {
        return null;
      }
    }
    function saveBackground(background) {
      try {
        if (typeof localStorage === "undefined") return;
        if (background === null || background === void 0) localStorage.removeItem(BACKGROUND_STORAGE_KEY);
        else localStorage.setItem(BACKGROUND_STORAGE_KEY, JSON.stringify(background));
      } catch {
      }
    }
    const initialState = {
      open: false,
      step: "confirm",
      target: null,
      info: null,
      draft: "",
      busy: false,
      error: null,
      deleteFiles: false,
      result: null,
      relatedOpen: false,
      filesOpen: false,
      background: null
    };
    let state = { ...initialState, background: readStoredBackground() };
    const listeners = /* @__PURE__ */ new Set();
    let backgroundTimer = null;
    let backgroundPollBusy = false;
    function getState() {
      return state;
    }
    function patch(next) {
      state = { ...state, ...next };
      if (Object.prototype.hasOwnProperty.call(next, "background")) saveBackground(state.background);
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (error) {
          console.error("[session-delete] state listener failed:", error);
        }
      }
    }
    function subscribeState(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
    function usePluginStateSync() {
      return React.useSyncExternalStore(subscribeState, getState, getState);
    }
    function usePluginStateLegacy() {
      const [value, setValue] = React.useState(getState);
      React.useEffect(() => {
        setValue(getState());
        return subscribeState(() => setValue(getState()));
      }, []);
      return value;
    }
    const usePluginState = typeof React.useSyncExternalStore === "function" ? usePluginStateSync : usePluginStateLegacy;
    function openDialog(target) {
      patch({ ...initialState, open: true, target, background: state.background });
    }
    function closeDialog() {
      if (state.busy) return;
      patch({ ...initialState, background: state.background });
    }
    function describeFailure(payload, status) {
      const code = payload !== null && typeof payload === "object" && typeof payload.code === "string" ? payload.code : "";
      if (code === "session/active") return translate("error.active");
      if (code === "session/not-found") return translate("error.notFound");
      if (code === "request/invalid") return translate("error.invalid");
      const message = payload !== null && typeof payload === "object" && typeof payload.message === "string" && payload.message !== "" ? payload.message : `HTTP ${String(status)}`;
      return translate("error.generic", { message });
    }
    async function postJson(endpoint, body, timeoutMs = 12e4) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        const payload = await response.json().catch(() => null);
        return { response, payload };
      } finally {
        clearTimeout(timer);
      }
    }
    function startBackgroundPolling() {
      if (state.background === null || state.background === void 0) return;
      if (backgroundTimer !== null) return;
      backgroundTimer = setInterval(() => {
        void pollBackground();
      }, BACKGROUND_POLL_MS);
      void pollBackground();
    }
    function stopBackgroundPolling() {
      if (backgroundTimer !== null) {
        clearInterval(backgroundTimer);
        backgroundTimer = null;
      }
    }
    async function pollBackground() {
      if (backgroundPollBusy) return;
      const background = state.background;
      if (background === null || background === void 0) {
        stopBackgroundPolling();
        return;
      }
      backgroundPollBusy = true;
      try {
        const { response, payload } = await postJson(STATUS_PATH, { jobId: background.jobId }, 2e4);
        if (state.background === null || state.background.jobId !== background.jobId) return;
        if (response.status === 404) {
          stopBackgroundPolling();
          const message = payload !== null && typeof payload === "object" && typeof payload.message === "string" ? payload.message : "фоновая задача не найдена";
          patch({
            ...initialState,
            open: true,
            step: "word",
            target: { sessionId: background.sessionId, displayTitle: background.title },
            deleteFiles: background.deleteFiles === true,
            draft: "",
            error: translate("error.generic", { message }),
            background: null
          });
          return;
        }
        if (response.ok && payload !== null && typeof payload === "object" && payload.ok === true && payload.status === "running") {
          const stage = typeof payload.stage === "string" ? payload.stage : "";
          if (stage !== "" && stage !== background.stage) {
            patch({ background: { ...background, stage } });
          }
          return;
        }
        if (response.ok && payload !== null && typeof payload === "object" && payload.ok === true && payload.status === "done" && payload.result !== null && typeof payload.result === "object") {
          stopBackgroundPolling();
          refreshSessions();
          const result = payload.result;
          patch({
            ...initialState,
            open: true,
            step: "result",
            target: {
              sessionId: background.sessionId,
              displayTitle: background.title !== "" ? background.title : typeof result.title === "string" ? result.title : ""
            },
            deleteFiles: background.deleteFiles === true,
            result,
            background: null
          });
          return;
        }
        console.warn("[session-delete] status request returned unexpected response:", response.status);
      } catch (error) {
        console.warn("[session-delete] background status check failed:", error);
      } finally {
        backgroundPollBusy = false;
      }
    }
    async function startInspection() {
      const target = state.target;
      if (target === null || state.busy) return;
      patch({ busy: true, error: null });
      try {
        const { response, payload } = await postJson(INSPECT_PATH, { sessionId: target.sessionId });
        if (response.ok && payload !== null && payload.ok === true) {
          const related = Array.isArray(payload.related) ? payload.related : [];
          patch({
            busy: false,
            info: payload,
            step: related.length > 0 ? "related" : "word",
            relatedOpen: false,
            filesOpen: false,
            deleteFiles: false,
            error: null
          });
          return;
        }
        patch({ busy: false, error: describeFailure(payload, response.status) });
      } catch (error) {
        console.error("[session-delete] inspect request failed:", error);
        patch({ busy: false, error: translate("error.network") });
      }
    }
    function newBackgroundJobId() {
      try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
          return `bg-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        }
      } catch {
      }
      return `bg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    async function confirmDelete() {
      const target = state.target;
      if (target === null || state.busy) return;
      const background = {
        jobId: newBackgroundJobId(),
        sessionId: target.sessionId,
        title: typeof target.displayTitle === "string" ? target.displayTitle : "",
        deleteFiles: state.deleteFiles === true,
        startedAt: Date.now()
      };
      patch({ busy: true, error: null, background });
      try {
        const { response, payload } = await postJson(DELETE_PATH, {
          sessionId: target.sessionId,
          confirm: CONFIRM_WORD,
          deleteFiles: state.deleteFiles === true,
          background: true,
          jobId: background.jobId,
          title: background.title
        });
        if (response.ok && payload !== null && typeof payload === "object" && payload.background === true) {
          const accepted = {
            ...background,
            ...typeof payload.jobId === "string" && payload.jobId !== "" ? { jobId: payload.jobId } : {},
            ...typeof payload.stage === "string" && payload.stage !== "" ? { stage: payload.stage } : {}
          };
          patch({ ...initialState, open: false, target: null, background: accepted });
          startBackgroundPolling();
          return;
        }
        const isReport = payload !== null && typeof payload === "object" && (payload.ok === true || payload.layers !== void 0 && payload.layers !== null && typeof payload.overall === "string");
        if (response.ok && isReport) {
          refreshSessions();
          const outcome = normalizeDeletionResult(payload);
          if (outcome.overall === "done") {
            patch({ ...initialState, background: null });
            return;
          }
          patch({ busy: false, step: "result", result: payload, error: null, background: null });
          return;
        }
        refreshSessions();
        patch({ busy: false, background: null, error: describeFailure(payload, response.status) });
      } catch (error) {
        console.error("[session-delete] delete request failed:", error);
        refreshSessions();
        patch({ busy: false, background: null, error: translate("error.network") });
      }
    }
    function refreshSessions() {
      if (pluginCtx === null) return;
      const sessions = pluginCtx.get("sessions");
      if (sessions === void 0 || sessions === null || typeof sessions.refresh !== "function") return;
      try {
        const pending = sessions.refresh();
        if (pending !== void 0 && pending !== null && typeof pending.catch === "function") {
          pending.catch((error) => console.warn("[session-delete] session list refresh failed:", error));
        }
      } catch (error) {
        console.warn("[session-delete] session list refresh failed:", error);
      }
    }
    function SessionDeleteMenuItem(props) {
      const sessionId = props.sessionId;
      const displayTitle = props.displayTitle ?? "";
      const [, setMenuOpen] = props.useMenuOpenState();
      return h("div", { className: `${P}-item-wrap` }, [
        h("div", { key: "separator", className: `${P}-separator`, role: "separator" }),
        h("button", {
          key: "item",
          type: "button",
          role: "menuitem",
          className: `${P}-item ${P}-item-danger`,
          onClick: () => {
            setMenuOpen(false);
            openDialog({ sessionId, displayTitle });
          }
        }, [
          h("span", { key: "icon", className: `${P}-item-icon` }, h(TrashIcon, { size: 14 })),
          h("span", { key: "label", className: `${P}-item-label` }, translate("menu.delete"))
        ])
      ]);
    }
    function SessionDeleteDialog() {
      const current = usePluginState();
      const t = translate;
      if (current.open !== true || current.target === null) {
        if (current.background === null || current.background === void 0) return null;
        const background = current.background;
        return h("div", {
          className: `${P}-bg`,
          role: "status",
          "aria-live": "polite",
          "data-background-job": background.jobId
        }, [
          h(
            "span",
            { key: "text", className: `${P}-bg-text` },
            background.title !== "" ? t("background.runningTitle", { title: background.title }) : t("background.running")
          ),
          h("span", { key: "hint", className: `${P}-bg-hint` }, t("background.hint"))
        ]);
      }
      const target = current.target;
      const info = current.info;
      const related = info !== null && Array.isArray(info.related) ? info.related : [];
      const childrenCount = related.filter((row) => row?.relation === "child").length;
      const files = info !== null && Array.isArray(info.files) ? info.files : [];
      const protectedFiles = info !== null && Array.isArray(info.protectedFiles) ? info.protectedFiles : [];
      const busy = current.busy === true;
      const typed = current.draft.trim().toLowerCase() === CONFIRM_WORD;
      const outcome = current.result !== null && current.result !== void 0 ? normalizeDeletionResult(current.result) : null;
      const errorNode = current.error === null ? null : h("p", { key: "error", className: `${P}-error`, role: "alert" }, current.error);
      const close = () => {
        closeDialog();
      };
      let title;
      let description;
      let body;
      let footer;
      if (current.step === "related") {
        title = t("related.title");
        description = t("related.desc", { count: String(related.length) });
        body = [
          h("p", { key: "note", className: `${P}-note` }, t("related.note")),
          childrenCount > 0 ? h("p", { key: "children", className: `${P}-error` }, t("related.children", { count: String(childrenCount) })) : null,
          h(RelatedList, {
            key: "related",
            rows: related,
            open: current.relatedOpen === true,
            onToggle: (open) => patch({ relatedOpen: open }),
            t
          }),
          errorNode
        ];
        footer = [
          h(Button, { key: "no", variant: "outline", disabled: busy, onClick: close }, t("dialog.no")),
          h(Button, {
            key: "yes",
            variant: "primary",
            disabled: busy,
            onClick: () => patch({ step: "word", error: null })
          }, t("dialog.yes"))
        ];
      } else if (current.step === "result" && outcome !== null) {
        title = outcome.alreadyDeleted === true ? t("result.title.already") : outcome.overall === "failed" ? t("result.title.failed") : outcome.overall === "done" ? t("result.title.done") : t("result.title.partial");
        description = outcome.overall === "failed" ? t("result.failed") : outcome.overall === "done" ? t("result.doneDescription") : t("result.partial");
        body = [
          outcome.jobId !== "" ? h("p", { key: "job", className: `${P}-status`, "data-job-id": outcome.jobId }, t("result.job", { id: outcome.jobId })) : null,
          outcome.message !== "" ? h("p", { key: "message", className: `${P}-status`, "data-message": "" }, outcome.message) : null,
          h(
            "div",
            { key: "layers", className: `${P}-layers`, "data-overall": outcome.overall, "aria-live": "polite" },
            h("p", { className: `${P}-status` }, t("result.layers")),
            ...outcome.layers.map((layer) => h(
              "div",
              {
                key: layer.key,
                className: `${P}-layer`,
                "data-layer": layer.key,
                "data-status": layer.status
              },
              [
                h("span", { key: "icon", className: `${P}-layer-icon`, "aria-hidden": "true" }, layer.tone === "ok" ? "✓" : layer.tone === "error" ? "✕" : layer.tone === "warn" ? "!" : "–"),
                h("span", { key: "label", className: `${P}-layer-label` }, layer.label),
                h(
                  "span",
                  { key: "status", className: `${P}-layer-status` },
                  `${t(`result.layerStatus.${layer.status}`) !== `result.layerStatus.${layer.status}` ? t(`result.layerStatus.${layer.status}`) : layer.statusLabel}${layer.count > 0 ? ` · ${layer.count}` : ""}${layer.pending.length > 0 ? ` · ещё ${layer.pending.length}` : ""}`
                ),
                layer.error !== "" ? h("span", { key: "error", className: `${P}-layer-error` }, layer.error) : null
              ]
            ))
          ),
          errorNode,
          busy ? h("p", { key: "status", className: `${P}-status`, role: "status" }, t("dialog.deleting")) : null
        ];
        footer = outcome.overall === "done" ? [h(Button, { key: "close", variant: "outline", onClick: close }, t("dialog.close"))] : [
          h(Button, { key: "no", variant: "outline", disabled: busy, onClick: close }, t("dialog.no")),
          h(Button, {
            key: "retry",
            variant: "outline",
            danger: true,
            disabled: busy,
            onClick: () => {
              void confirmDelete();
            }
          }, t("result.retry"))
        ];
      } else if (current.step === "word") {
        const sessionTitle = info !== null && info.session !== void 0 && typeof info.session.title === "string" ? info.session.title : "";
        const shownTitle = sessionTitle !== "" ? sessionTitle : target.displayTitle ?? "";
        title = t("dialog.confirmTitle");
        description = shownTitle === "" ? t("dialog.confirmDetailUntitled") : t("dialog.confirmDetail", { title: shownTitle });
        body = [
          h("div", { key: "warning", className: `${P}-warning` }, [
            h(WarningIcon, { key: "icon", size: 18 }),
            h("p", { key: "prompt" }, t("dialog.typeWord", { word: CONFIRM_WORD }))
          ]),
          // «Вместе с N субагентами»: у родителя в подтверждении видно, что
          // удаляется вся группа, а не одна сессия.
          childrenCount > 0 ? h("p", { key: "children", className: `${P}-error`, "data-children": String(childrenCount) }, t("related.children", { count: String(childrenCount) })) : null,
          h("input", {
            key: "field",
            type: "text",
            className: `${P}-field`,
            value: current.draft,
            placeholder: t("dialog.placeholder"),
            autoComplete: "off",
            autoCapitalize: "off",
            autoCorrect: "off",
            spellCheck: false,
            autoFocus: true,
            "data-modal-autofocus": true,
            disabled: busy,
            onChange: (event) => patch({ draft: event.target.value, error: null }),
            onKeyDown: (event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              if (current.draft.trim().toLowerCase() === CONFIRM_WORD && !busy) {
                void confirmDelete();
              }
            }
          }),
          info !== null && info.live === true ? h("p", { key: "live", className: `${P}-note` }, info.running === true ? t("session.runningNote") : t("session.liveNote")) : null,
          h("p", { key: "warning", className: `${P}-error`, role: "note" }, t("dialog.warning")),
          files.length > 0 ? h("label", { key: "check", className: `${P}-check` }, [
            h("input", {
              key: "box",
              type: "checkbox",
              checked: current.deleteFiles === true,
              disabled: busy,
              onChange: (event) => patch({ deleteFiles: event.target.checked })
            }),
            h("span", { key: "text" }, t("files.checkbox", { count: String(files.length) }))
          ]) : null,
          files.length > 0 ? h(FilesList, {
            key: "files",
            files,
            open: current.filesOpen === true,
            onToggle: (open) => patch({ filesOpen: open }),
            t
          }) : null,
          files.length > 0 && current.deleteFiles === true ? h("p", { key: "risk", className: `${P}-note` }, t("files.risk")) : null,
          protectedFiles.length > 0 ? h("p", {
            key: "protected",
            className: `${P}-note`,
            "data-protected-files": String(protectedFiles.length)
          }, t("files.protected", { count: String(protectedFiles.length) })) : null,
          busy ? h("p", { key: "status", className: `${P}-status`, role: "status" }, t("dialog.deleting")) : null,
          errorNode
        ];
        footer = [
          h(Button, { key: "no", variant: "outline", disabled: busy, onClick: close }, t("dialog.no")),
          current.error !== null ? h(Button, {
            key: "retry",
            variant: "outline",
            disabled: busy || !typed,
            onClick: () => {
              void confirmDelete();
            }
          }, t("result.retry")) : null,
          h(Button, {
            key: "yes",
            variant: "outline",
            danger: true,
            disabled: busy || !typed,
            onClick: () => {
              void confirmDelete();
            }
          }, t("dialog.yes"))
        ];
      } else {
        title = t("dialog.title");
        description = t("dialog.question");
        body = [
          h("p", { key: "note", className: `${P}-note` }, t("dialog.detail")),
          busy ? h("p", { key: "status", className: `${P}-status`, role: "status" }, t("dialog.checking")) : null,
          errorNode
        ];
        footer = [
          h(Button, { key: "no", variant: "outline", disabled: busy, onClick: close }, t("dialog.no")),
          h(Button, {
            key: "yes",
            variant: "primary",
            disabled: busy,
            onClick: () => {
              void startInspection();
            }
          }, t("dialog.yes"))
        ];
      }
      return h(Modal, {
        open: true,
        onClose: close,
        closeLabel: t("dialog.close"),
        title,
        description,
        footer,
        busy,
        // Диалог удаления — предупреждающий: role=alertdialog.
        role: "alertdialog"
      }, body);
    }
    function apply(ctx) {
      pluginCtx = ctx;
      translate = ctx.locale.bind(NS2);
      for (const [locale, dictionary] of Object.entries(dictionaries)) {
        ctx.effect(() => ctx.locale.register(NS2, locale, dictionary), `session-delete: ${locale} dictionary`);
      }
      ctx.effect(() => ctx.locale.subscribe(() => patch({})), "session-delete: locale changes");
      ctx.effect(() => {
        const tag = document.createElement("style");
        tag.dataset.plugin = "dsh-session-delete";
        tag.dataset.pluginCss = "dsh-session-delete/client.css";
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => {
          tag.remove();
        };
      }, "session-delete: styles");
      ctx.slots.inject("sidebar.workspaces.session.menu.item", () => ctx.slots.register({
        name: "sidebar.workspaces.session.menu.item",
        id: "session-delete.delete",
        order: 500
      }, SessionDeleteMenuItem));
      ctx.slots.inject("shell.overlay", () => ctx.slots.register({
        name: "shell.overlay",
        id: "session-delete.dialog",
        order: 1e3
      }, SessionDeleteDialog));
      ctx.effect(() => {
        if (state.background !== null && state.background !== void 0) startBackgroundPolling();
        return () => stopBackgroundPolling();
      }, "session-delete: background polling");
    }
    return {
      inject: ["slots", "locale"],
      apply,
      // Крючок для headless-тестов диалога удаления: состояние и подсчёт
      // группы. На живое поведение не влияет.
      __test: {
        getState,
        setState: (next) => patch(next ?? {}),
        resetState: () => patch({ ...initialState }),
        pollBackground,
        stopBackgroundPolling,
        relatedChildren: (related) => Array.isArray(related) ? related.filter((row) => row?.relation === "child").length : 0,
        relatedSummary: (related) => {
          const rows = Array.isArray(related) ? related : [];
          return {
            total: rows.length,
            children: rows.filter((row) => row?.relation === "child").length,
            parents: rows.filter((row) => row?.relation === "parent").length
          };
        }
      }
    };
  }

  // src/client/runtime.mjs
  function makeActions({ publish, store, refreshSessionStates }) {
    let activeRun = null;
    const beginRun = (busy) => {
      const controller = new AbortController();
      activeRun = controller;
      publish({ busy, runCanCancel: true, notice: "", error: "", syncResult: null });
      return controller;
    };
    const endRun = (controller) => {
      if (activeRun === controller) activeRun = null;
      publish({ runCanCancel: false });
    };
    const cancelRun = () => {
      if (activeRun === null) return false;
      const controller = activeRun;
      activeRun = null;
      void post(RUN_CANCEL_PATH, { reason: "кнопка «Отменить»" }, { timeoutMs: 5e3 }).catch(() => {
      });
      controller.abort();
      publish({
        busy: "",
        runCanCancel: false,
        error: "",
        notice: "Ожидание остановлено. Запрос на отмену синхронизации отправлен на сервер.",
        syncResult: null
      });
      return true;
    };
    const refresh = async () => {
      try {
        const data = await post(STATE_PATH, {}, { timeoutMs: TIMEOUT_STATE_MS });
        publish({ data, loading: false, error: data?.ok === false ? String(data.message ?? "") : "" });
        const current = store.getSnapshot();
        const secondaryRunning = data?.secondary?.init?.running === true || data?.secondary?.status?.running === true;
        if (current.busy === "secondary-init" && secondaryRunning !== true) {
          const status = data?.secondary?.status;
          const finishedNotice = typeof status?.message === "string" && status.message !== "" ? status.message : "Полная сверка резерва завершена";
          publish({
            busy: "",
            notice: finishedNotice,
            error: status?.ok === false ? typeof status?.hint === "string" && status.hint !== "" ? status.hint : typeof status?.message === "string" ? status.message : "" : ""
          });
        }
        void pushSyncAlert(data);
      } catch (error) {
        publish({ loading: false, error: `Не удалось получить состояние: ${explain(error)}` });
      }
    };
    const refreshOnboarding = async () => {
      publish({ onboardingBusy: true, onboardingError: "" });
      try {
        const report = await get(ONBOARDING_PATH);
        publish({ onboarding: report ?? null, onboardingBusy: false });
        return report;
      } catch (error) {
        publish({ onboardingBusy: false, onboardingError: `Онбординг не получен: ${explain(error)}` });
        return null;
      }
    };
    const runOnboardingAction = async (routeName) => {
      const action = String(routeName ?? "");
      if (action === "" || action === "refresh") return refreshOnboarding();
      if (action === "local-only-migration" && store.getSnapshot().onboardingConfirm !== action) {
        publish({
          onboardingConfirm: action,
          onboardingBusy: false,
          onboardingError: "",
          onboardingNotice: "Убрать облачные копии локальных сессий? Копии будут удалены безвозвратно, сами сессии останутся локальными. Нажмите кнопку ещё раз для подтверждения."
        });
        return null;
      }
      publish({ onboardingBusy: true, onboardingError: "", onboardingNotice: "", onboardingConfirm: "" });
      try {
        if (action === "profile-apply") {
          const result = await post(PROFILE_APPLY_PATH, { action: "apply" });
          publish({
            onboardingBusy: false,
            onboardingNotice: result?.ok === true ? `Профиль применён: файлов ${result.applied ?? 0}${(result.conflicts ?? 0) > 0 ? `, конфликтов: ${result.conflicts}` : ""}.` : result?.message || "Применение профиля не удалось."
          });
        } else if (action === "local-only-migration") {
          const result = await post(LOCAL_ONLY_MIGRATION_PATH, { confirm: true });
          publish({
            onboardingBusy: false,
            onboardingNotice: result?.ok === true ? `Облачных копий локальных сессий убрано: ${result.removed ?? 0}.` : result?.message ? `Не удалось убрать копии: ${result.message}` : "Не удалось убрать облачные копии."
          });
          await refreshSessionStates(true);
        } else if (action === "sync") {
          const result = await post(RUN_PATH, { action: "sync" }, { timeoutMs: TIMEOUT_RUN_MS });
          publish({
            onboardingBusy: false,
            onboardingNotice: result?.message || (result?.ok === true ? "Синхронизация выполнена." : "Синхронизация не удалась.")
          });
          await refresh();
        } else if (action === "settings") {
          publish({
            onboardingBusy: false,
            onboardingNotice: "Секреты вводятся в настройках DSH (Settings → Plugins) или в credential store. Здесь показывается только «есть/нет», без значений."
          });
          return null;
        } else {
          publish({ onboardingBusy: false, onboardingNotice: `Неизвестное действие: ${action}` });
          return null;
        }
        await refreshOnboarding();
        return null;
      } catch (error) {
        publish({ onboardingBusy: false, onboardingError: `Действие не выполнено: ${explain(error)}` });
        return null;
      }
    };
    const copyOnboardingCommand = async (command) => {
      const text = String(command ?? "");
      if (text === "") return;
      try {
        if (typeof navigator === "undefined" || navigator?.clipboard === void 0) throw new Error("clipboard недоступен");
        await navigator.clipboard.writeText(text);
        publish({ onboardingNotice: "Команда скопирована — вставьте её в терминал." });
      } catch {
        publish({ onboardingNotice: `Не удалось скопировать автоматически. Команда: ${text}` });
      }
    };
    const resolveConflict = async (item, resolution) => {
      const id = String(item?.id ?? "");
      const projectId = String(item?.projectId ?? "");
      const choice = ["local", "remote", "fork"].includes(resolution) ? resolution : "";
      if (id === "" || choice === "") return null;
      publish({ busy: `conflict:${id}`, conflictsNotice: "", conflictsError: "" });
      try {
        const result = await post(CONFLICTS_RESOLVE_PATH, { id, projectId, resolution: choice });
        if (result?.ok === true) {
          publish({
            busy: "",
            conflictsNotice: result.message || "Конфликт разрешён.",
            conflictsError: ""
          });
        } else {
          publish({
            busy: "",
            conflictsNotice: "",
            conflictsError: result?.message ?? "Не удалось разрешить конфликт."
          });
        }
        await refresh();
        await refreshSessionStates(true);
        return result;
      } catch (error) {
        publish({ busy: "", conflictsNotice: "", conflictsError: `Не удалось разрешить конфликт: ${explain(error)}` });
        return null;
      }
    };
    const save = async (draft) => {
      publish({ busy: "save", notice: "", error: "" });
      try {
        const data = await post(CONFIG_PATH, draft);
        publish({ data, busy: "", notice: "Настройки сохранены" });
        return true;
      } catch (error) {
        publish({ busy: "", error: `Не удалось сохранить: ${explain(error)}` });
        return false;
      }
    };
    const setAutoSync = async (enabled) => {
      publish({ busy: "autoSync", notice: "", error: "" });
      try {
        const data = await post(CONFIG_PATH, { autoSyncEnabled: enabled === true });
        publish({
          data,
          busy: "",
          notice: enabled === true ? "Автосинхронизация включена" : "Автосинхронизация выключена",
          error: ""
        });
        return true;
      } catch (error) {
        publish({ busy: "", notice: "", error: `Не удалось переключить автосинхронизацию: ${explain(error)}` });
        return false;
      }
    };
    const run = async (action, extra = {}) => {
      const controller = beginRun(action);
      try {
        const result = await post(RUN_PATH, { action, ...extra }, {
          timeoutMs: TIMEOUT_RUN_MS,
          signal: controller.signal
        });
        const summary = summarizeSync(action, result);
        if (result?.ok === true) {
          publish({ busy: "", notice: result.message || "Готово", syncResult: summary });
        } else {
          publish({ busy: "", error: result?.message ?? "Синхронизация не удалась", syncResult: summary });
        }
        await refresh();
        return result;
      } catch (error) {
        if (error?.code === "request/cancelled") {
          return null;
        }
        const message = `Синхронизация не удалась: ${explain(error)}`;
        publish({
          busy: "",
          error: message,
          syncResult: {
            action: action === "push" || action === "pull" ? action : "sync",
            ok: false,
            at: (/* @__PURE__ */ new Date()).toISOString(),
            skipped: false,
            busy: false,
            message,
            counts: {}
          }
        });
        return null;
      } finally {
        endRun(controller);
      }
    };
    const runPlan = async () => {
      const controller = beginRun("plan");
      publish({ planError: "", planNote: "", syncResult: null });
      try {
        const result = await post(PLAN_PATH, {}, {
          timeoutMs: TIMEOUT_RUN_MS,
          signal: controller.signal
        });
        if (result?.ok === true) {
          publish({
            busy: "",
            plan: result,
            planNote: result.message ?? "Проверка выполнена: ничего не изменено.",
            syncResult: summarizePlan(result)
          });
        } else {
          publish({
            busy: "",
            planError: result?.message ?? "Не удалось построить план",
            syncResult: {
              ...summarizePlan(result),
              ok: false,
              message: result?.message ?? "Не удалось построить план"
            }
          });
        }
        await refresh();
        return result;
      } catch (error) {
        if (error?.code === "request/cancelled") return null;
        const message = `Проверка не удалась: ${explain(error)}`;
        publish({
          busy: "",
          planError: message,
          syncResult: { action: "plan", ok: false, at: (/* @__PURE__ */ new Date()).toISOString(), skipped: false, busy: false, message, counts: {} }
        });
        return null;
      } finally {
        endRun(controller);
      }
    };
    const onboarding = {
      refresh: refreshOnboarding,
      run: runOnboardingAction,
      copy: copyOnboardingCommand
    };
    return {
      refresh,
      refreshOnboarding,
      runOnboardingAction,
      copyOnboardingCommand,
      save,
      setAutoSync,
      run,
      cancelRun,
      runPlan,
      resolveConflict,
      onboarding
    };
  }
  function makeRuntime({ h, React, createPortal, require: require2 }) {
    const icons = makeIcons(h);
    const primitives = makePrimitives({ h, createPortal, React, prefix: "dshsd", CloseIcon: icons.CloseIcon });
    const { ToggleIcon, CollapsedItem } = primitives;
    const { CloudModeIcon, LocalModeIcon, ShieldIcon } = icons;
    const themeScheme = () => {
      try {
        const background = getComputedStyle(document.body).backgroundColor;
        const parts = background.match(/[0-9.]+/g);
        if (parts === null || parts.length < 3) return "dark";
        const [r, g, b] = parts.map(Number);
        return r * 0.299 + g * 0.587 + b * 0.114 > 140 ? "light" : "dark";
      } catch {
        return "dark";
      }
    };
    const applyThemeScheme = () => {
      try {
        document.documentElement.style.colorScheme = themeScheme();
      } catch {
      }
    };
    try {
      applyThemeScheme();
      const observer = new MutationObserver(applyThemeScheme);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "data-color-scheme", "style"] });
    } catch {
    }
    const S = makeStyles(themeScheme);
    const store = makeStore({ React });
    const useSnapshot = store.useSnapshot;
    const labels = makeLabels({ getSnapshot: store.getSnapshot });
    const sessions = makeSessions({ h, React, labels });
    const {
      sessionStates,
      refreshSessionStates,
      useSessionStates,
      requestSessionStatesRefresh,
      badgeOf,
      sessionLabel,
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      INDICATOR_COLORS,
      INDICATOR_STATES,
      indicatorTitleOf,
      indicatorStateOf,
      outboxCount,
      lastErrorLine,
      indicatorTip,
      SessionSyncIndicator,
      SyncDot
    } = sessions;
    const profile = makeProfile({ h, React, S, refreshSessionStates });
    const { ProfileLayerSection, BrowserSettingsBridge } = profile;
    let sessionSyncMenuItem = null;
    const rules = makeRules({
      h,
      React,
      S,
      ShieldIcon,
      createPortal,
      getSessionSyncMenuItem: () => sessionSyncMenuItem,
      labels,
      // Подписи правил резолвят название по id из актуального снимка /sessions:
      // переименование в левой панели меняет подпись без перезаписи правила.
      useSessionStates
    });
    const {
      SessionRulesPanel,
      SessionRulesDialog,
      SessionRulesDialogHost,
      SessionRulesMenuItem,
      SessionMenuItems,
      useSessionRules,
      verifyRules,
      rulesState,
      rulesVerify,
      rulesRowOf,
      rulesIdsOf,
      rulesFilterRows,
      rulesVisibleRows,
      rulesRowTitle,
      emptyRuleDraft,
      draftFromRule,
      buildRulePayload,
      openRulesDialog,
      closeRulesDialog,
      RULE_PRESET_FIELDS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      rulePresetLabel,
      rulePresetHint,
      ruleSourceLabel,
      RULES_VERIFY_BUCKETS
    } = rules;
    const modes = makeModes({
      h,
      React,
      createPortal,
      S,
      CloudModeIcon,
      LocalModeIcon,
      ShieldIcon,
      useSessionStates,
      refreshSessionStates,
      requestSessionStatesRefresh,
      SessionSyncIndicator,
      badgeOf,
      sessionLabel,
      sessionGroupSummary,
      sessionGroupRows,
      rulesIdsOf,
      useSessionRules,
      SessionRulesMenuItem,
      labels
    });
    const {
      SessionSyncMenuItem,
      SessionModeMenu,
      SessionModeToggle,
      LocalOnlyToast,
      portalToBody,
      SessionModesSection
    } = modes;
    sessionSyncMenuItem = SessionSyncMenuItem;
    const deleteClient = createDeletePlugin(require2);
    const actions = makeActions({
      publish: store.publish,
      store,
      refreshSessionStates
    });
    return {
      S,
      themeScheme,
      store,
      useSnapshot,
      labels,
      sessions,
      profile,
      rules,
      modes,
      icons,
      primitives,
      CollapsedItem,
      deleteClient,
      actions
    };
  }

  // src/client/shell.mjs
  function makeShell({ h, React, S, t, refresh, CollapsedItem, labels }) {
    function ProgressRow({ label, percent, caption, note, done }) {
      const value = Math.min(100, Math.max(0, Math.round(Number(percent) || 0)));
      const color = done ? "#2f9e44" : "#e8590c";
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6 } },
        h(
          "div",
          { style: { display: "flex", alignItems: "baseline", gap: 8, fontSize: 12.5 } },
          h("span", { style: { fontWeight: 600 } }, label),
          h("span", { style: { marginLeft: "auto", fontWeight: 600 } }, done ? "готово" : `${value}%`)
        ),
        h(
          "div",
          {
            role: "progressbar",
            "aria-label": label,
            "aria-valuemin": "0",
            "aria-valuemax": "100",
            "aria-valuenow": String(done ? 100 : value),
            "aria-valuetext": done ? "готово" : `${value}%`,
            style: {
              height: 6,
              borderRadius: 3,
              background: "rgba(128,128,128,0.22)",
              overflow: "hidden"
            }
          },
          h("div", {
            style: {
              width: `${done ? 100 : Math.max(1, value)}%`,
              height: "100%",
              borderRadius: 3,
              background: color,
              transition: "width .3s ease"
            }
          })
        ),
        h("span", { style: { fontSize: 11.5, opacity: 0.7 } }, note ?? caption)
      );
    }
    function SyncProgress({ data }) {
      const megabytes = (bytes) => `${(Number(bytes ?? 0) / 1024 / 1024).toFixed(1).replace(".", ",")} МБ`;
      const status = data?.status;
      const backup = data?.backup;
      const backend = data?.config?.backend ?? "git";
      const secondaryBackend = data?.secondaryBackend;
      const hasSecondary = typeof secondaryBackend === "string" && secondaryBackend !== "none";
      const primaryPercent = status && status.local > 0 ? status.mirror / status.local * 100 : 100;
      const primaryNote = status ? `${status.mirror} из ${status.local} сессий${status.onlyLocal > 0 ? `, ждут отправки: ${status.onlyLocal}` : ""}` : "";
      const rows = [
        h(ProgressRow, {
          key: "primary",
          label: labels.labelOf("backends", backend),
          percent: primaryPercent,
          done: primaryPercent >= 100,
          note: primaryNote
        })
      ];
      if (hasSecondary) {
        rows.push(
          h(ProgressRow, {
            key: "secondary",
            label: labels.labelOf("backends", secondaryBackend),
            percent: backup?.percent ?? 0,
            done: (backup?.percent ?? 0) >= 100,
            note: backup ? `${megabytes(backup.doneBytes)} из ${megabytes(backup.totalBytes)} · ${backup.doneFiles} из ${backup.totalFiles} файлов` : "готовится к выгрузке"
          })
        );
      }
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 14, marginTop: 4 } },
        ...rows,
        // Резерв включён, но ещё не сверен: отправка в него заблокирована.
        hasSecondary && data?.secondary?.enabled === true && data?.secondary?.initialized === false ? h(
          "span",
          { style: { fontSize: 11.5, color: "var(--dsw-alias-state-warn-primary, #e8590c)" } },
          "Резерв не сверен с облаком — сначала сверка в карточке «Резервный канал»."
        ) : null,
        // backupStatus в SyncProgress: причина сбоя резерва, если она есть.
        data?.backupStatus !== void 0 && data.backupStatus.ok !== true && data.backupStatus.message !== "" ? h("span", { style: { fontSize: 11.5, color: "#d1242f" } }, data.backupStatus.message) : null
      );
    }
    function SyncArrows({ size = 24 }) {
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" },
        h("path", {
          d: "M12.6 8A4.6 4.6 0 1 1 11.2 4.7",
          stroke: "currentColor",
          strokeWidth: 1.4,
          strokeLinecap: "round"
        }),
        h("path", {
          d: "M12.7 2.5v2.7h-2.7",
          stroke: "currentColor",
          strokeWidth: 1.4,
          strokeLinecap: "round",
          strokeLinejoin: "round"
        })
      );
    }
    function SyncPageHeader({ data, loading, onConflictClick, onAlertClick }) {
      const ready = data?.ready === true;
      const last = data?.lastRun;
      const lastFailed = last?.ok === false;
      const chipText = lastFailed ? "ошибка синхронизации" : ready ? t("statusReady") : loading ? t("statusChecking") : t("statusOff");
      const metricsAlert = data?.metrics?.alert ?? data?.metrics?.pendingAlert ?? null;
      const conflictsOpen = Number(data?.conflicts?.open ?? 0) || 0;
      const chipColor = lastFailed ? "var(--dsw-alias-state-error-primary, #d1242f)" : ready ? "var(--dsw-alias-state-success-primary, #2f9e44)" : loading ? "var(--dsw-alias-state-warn-primary, #e8590c)" : "var(--dsw-alias-label-tertiary, rgba(128,128,128,0.8))";
      const lastText = last ? `${t("statusLast")}: ${new Date(last.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })} — ${lastFailed ? "ошибка" : "успешно"}` : t("statusNever");
      return h(
        "header",
        { className: "dshs-sync-header", style: S.header },
        h(
          "span",
          { style: S.headerIcon, "aria-hidden": "true" },
          h("span", { style: S.headerIconInner }, h(SyncArrows, { size: 22 }))
        ),
        h(
          "div",
          { style: S.headerText },
          h("h1", { style: S.pageTitle }, t("title")),
          h("p", { style: S.subtitle }, t("subtitle"))
        ),
        h(
          "div",
          { style: S.headerSide },
          h(
            "span",
            {
              className: "dshs-sync-chip",
              "data-state": lastFailed ? "error" : ready ? "ready" : "off",
              style: S.chip,
              title: last?.message ? `${lastText}: ${last.message}` : lastText
            },
            h("span", { style: { ...S.chipDot, background: chipColor } }),
            chipText
          ),
          h("span", { style: S.meta }, lastText),
          metricsAlert ? h(
            "button",
            {
              type: "button",
              className: "dshs-sync-alert-chip dshs-chip-button",
              style: { ...S.badge, background: "rgba(200,140,0,0.18)" },
              title: `${metricsAlert.message}${metricsAlert.hint ? ` — ${metricsAlert.hint}` : ""}`,
              onClick: () => {
                if (typeof onAlertClick === "function") onAlertClick();
              }
            },
            t("metricsAlert")
          ) : null,
          conflictsOpen > 0 ? h(
            "button",
            {
              type: "button",
              className: "dshs-conflicts-chip dshs-chip-button",
              style: { ...S.badge, background: "rgba(236,96,100,0.16)", color: "var(--dsw-alias-state-error-primary, #d1242f)" },
              title: "Приём не стал склеивать версии: конфликты ждут решения в блоке «Конфликты»",
              onClick: () => {
                if (typeof onConflictClick === "function") onConflictClick();
              }
            },
            `конфликты: ${conflictsOpen}`
          ) : null,
          h(
            "button",
            {
              type: "button",
              style: S.buttonSmall,
              disabled: loading,
              title: t("actionRefresh"),
              onClick: () => void refresh()
            },
            t("actionRefresh")
          )
        )
      );
    }
    function Card(props) {
      const { title, hint, actions, meta } = props;
      const children = props.children;
      return h(
        "section",
        { className: "dshs-sync-card", style: S.card },
        h(
          "div",
          { style: S.cardHead },
          h("span", { style: S.accent }),
          h("h2", { style: S.cardTitle }, title),
          // Счётчик в шапке карточки: у «Сессий и режима» — группы и субагенты.
          meta === void 0 || meta === null ? null : h("span", { style: { marginLeft: "auto", minWidth: 0, display: "flex" } }, meta)
        ),
        hint ? h("p", { style: S.hint }, hint) : null,
        h("div", { style: S.cardBody }, children),
        actions ? h("div", { style: S.cardActions }, actions) : null
      );
    }
    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: "" };
      }
      static getDerivedStateFromError(error) {
        return { error: String(error?.message ?? error) };
      }
      componentDidCatch(error) {
        console.error("[dsh-sync] сбой рендера:", error);
      }
      render() {
        if (this.state.error !== "") {
          return h(
            "div",
            { style: { padding: 16, fontSize: 12.5, color: "#d1242f", whiteSpace: "pre-wrap" } },
            "Ошибка рендера: " + this.state.error
          );
        }
        return this.props.children;
      }
    }
    function SaveBadge({ dirty }) {
      if (dirty !== true) return null;
      return h(
        "span",
        {
          className: "dshs-save-badge",
          "data-dirty": "true",
          style: { ...S.badge, background: "rgba(232,89,12,0.16)", color: "var(--dsw-alias-state-warn-primary, #e8590c)" }
        },
        "есть изменения"
      );
    }
    function SaveRow({ dirty, busy, busyText, onSave, note }) {
      const active = dirty === true;
      return h(
        "div",
        { className: "dshs-save-row", style: { ...S.cardActions, marginTop: 2 } },
        h(
          "button",
          {
            type: "button",
            className: active ? "dshs-btn-primary" : void 0,
            style: active ? S.primary : S.button,
            disabled: dirty !== true || busy,
            onClick: () => {
              if (typeof onSave === "function") void onSave();
            }
          },
          busy ? busyText ?? "Сохранение…" : "Сохранить"
        ),
        h(SaveBadge, { dirty }),
        note ? h("span", { style: S.meta }, note) : null
      );
    }
    function ReserveStatusBadge({ state }) {
      if (state === null || state === void 0) return null;
      const background = state.tone === "ok" ? "rgba(40,150,80,0.16)" : state.tone === "error" ? "rgba(209,36,47,0.16)" : state.tone === "warn" ? "rgba(232,89,12,0.16)" : "rgba(128,128,128,0.14)";
      return h(
        "span",
        {
          className: "dshs-reserve-status",
          "data-state": state.key,
          title: state.hint ?? "",
          style: { ...S.badge, background }
        },
        state.label
      );
    }
    function SectionAccordion({ title, summary, badge, danger, children }) {
      const [open, setOpen] = React.useState(false);
      return h(
        "section",
        {
          className: `dshs-accordion${danger === true ? " dshs-accordion-danger" : ""}`,
          "data-open": open ? "true" : "false",
          "data-danger": danger === true ? "true" : void 0
        },
        h(
          "button",
          {
            type: "button",
            className: "dshs-accordion-head",
            "aria-expanded": open ? "true" : "false",
            style: { ...S.button, gap: 10, padding: "0 12px", justifyContent: "flex-start" },
            onClick: () => setOpen((value) => !value)
          },
          h("span", { className: "dshs-accordion-chevron", "aria-hidden": "true", style: { fontSize: 10, opacity: 0.75, flex: "0 0 auto" } }, open ? "▾" : "▸"),
          danger === true ? h("span", { className: "dshs-accordion-danger-dot", "aria-hidden": "true", style: { width: 8, height: 8, borderRadius: 4, background: "var(--dsw-alias-state-error-primary, #d1242f)", flex: "0 0 auto" } }) : null,
          h("h2", { className: "dshs-accordion-title", style: { ...S.cardTitle, margin: 0, fontSize: 14 } }, title),
          badge !== void 0 && badge !== null && badge !== "" ? h("span", { style: { ...S.badge, background: "rgba(128,128,128,0.16)" } }, String(badge)) : null,
          summary ? h("span", { className: "dshs-accordion-summary", style: { ...S.meta, marginLeft: "auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 } }, summary) : null
        ),
        h(
          "div",
          { className: "dshs-accordion-body", style: { display: open ? "flex" : "none", flexDirection: "column", gap: 16, minWidth: 0 } },
          children
        )
      );
    }
    function Collapsible({ title, summary, badge, defaultOpen, children, className }) {
      const [open, setOpen] = React.useState(defaultOpen === true);
      return h(
        "div",
        { className: `dshs-collapsible${className === void 0 ? "" : ` ${className}`}`, "data-open": open ? "true" : "false" },
        h(
          "button",
          {
            type: "button",
            className: "dshs-collapsible-head",
            "aria-expanded": open ? "true" : "false",
            style: { ...S.button, gap: 8, padding: "0 12px", justifyContent: "flex-start" },
            onClick: () => setOpen((value) => !value)
          },
          h("span", { className: "dshs-collapsible-chevron", "aria-hidden": "true", style: { fontSize: 10, opacity: 0.7, flex: "0 0 auto" } }, open ? "▾" : "▸"),
          h("span", { className: "dshs-collapsible-title", style: { fontWeight: 600 } }, title),
          badge !== void 0 && badge !== null && badge !== "" ? h("span", { style: { ...S.badge, background: "rgba(106,139,208,0.22)" } }, String(badge)) : null,
          summary ? h("span", { style: { ...S.meta, marginLeft: "auto" } }, summary) : null
        ),
        h(
          "div",
          { className: "dshs-collapsible-body", style: { display: open ? "flex" : "none", flexDirection: "column", gap: 10, minWidth: 0 } },
          children
        )
      );
    }
    function PlanBucket({ label, count, bytes, items, note }) {
      const size = Number(bytes ?? 0) || 0;
      const reason = typeof note === "string" && note.trim() !== "" ? ` — ${note.trim()}` : "";
      const summary = count === 0 ? "нет" : `${count}${size > 0 ? ` · ${(size / 1024).toFixed(1).replace(".", ",")} КБ` : ""}${reason}`;
      return h(
        CollapsedItem,
        { title: label, summary, badge: count > 0 ? String(count) : void 0 },
        count === 0 ? h("span", { style: { fontSize: 11.5, opacity: 0.6 } }, "пусто") : h(
          "div",
          {
            style: {
              display: "flex",
              flexDirection: "column",
              gap: 2,
              minWidth: 0,
              maxHeight: 180,
              overflowY: "auto",
              overscrollBehavior: "contain"
            }
          },
          reason !== "" ? h("span", { style: { fontSize: 11.5, opacity: 0.85 } }, `причина: ${note.trim()}`) : null,
          ...items.slice(0, 50).map((item) => h(
            "span",
            {
              key: item.id,
              title: String(item.shortId ?? shortSessionId(item.id)),
              style: { fontSize: 11.5, overflowWrap: "anywhere" }
            },
            item.title !== void 0 && item.title !== "" ? item.title : "Без названия"
          )),
          count > items.length ? h("span", { style: { fontSize: 11, opacity: 0.6 } }, `… ещё ${count - items.length}`) : null
        )
      );
    }
    return {
      SyncArrows,
      SyncPageHeader,
      Card,
      ErrorBoundary,
      SaveBadge,
      SaveRow,
      ReserveStatusBadge,
      SectionAccordion,
      Collapsible,
      PlanBucket,
      ProgressRow,
      SyncProgress
    };
  }

  // src/client/footer-sync.mjs
  var svg = (h, size, path) => h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 16 16",
      fill: "none",
      "aria-hidden": "true",
      focusable: "false"
    },
    ...path.map((d, index) => h("path", {
      key: `p${index}`,
      d,
      stroke: "currentColor",
      strokeWidth: 1.3,
      strokeLinecap: "round",
      strokeLinejoin: "round"
    }))
  );
  function PlanIcon({ h, size }) {
    return svg(h, size, ["M7 3.2a3.8 3.8 0 1 1 0 7.6 3.8 3.8 0 0 1 0-7.6Z", "M9.8 9.8l3.1 3.1"]);
  }
  function PushIcon({ h, size }) {
    return svg(h, size, [
      "M5.2 11.5h5.6a2.4 2.4 0 0 0 .2-4.8 3.4 3.4 0 0 0-6.5-.3 2.8 2.8 0 0 0 .7 5.1Z",
      "M8 10.1V7.3",
      "M6.9 8.4 8 7.3l1.1 1.1"
    ]);
  }
  function PullIcon({ h, size }) {
    return svg(h, size, [
      "M5.2 11.5h5.6a2.4 2.4 0 0 0 .2-4.8 3.4 3.4 0 0 0-6.5-.3 2.8 2.8 0 0 0 .7 5.1Z",
      "M8 7.3v2.8",
      "M6.9 9.1 8 10.2l1.1-1.1"
    ]);
  }
  function CancelIcon({ h, size }) {
    return svg(h, size, ["M4.6 4.6l6.8 6.8", "M11.4 4.6l-6.8 6.8"]);
  }
  var ITEMS = [
    { action: "plan", label: "Проверить", hint: "Только сравнить, ничего не менять", Icon: PlanIcon },
    { action: "push", label: "Отправить", hint: "Отправить ваши изменения на сервер", Icon: PushIcon, primary: true },
    { action: "pull", label: "Принять", hint: "Забрать изменения с сервера", Icon: PullIcon }
  ];
  function makeFooterSync({ h, useSnapshot, run, runPlan, cancelRun }) {
    const notifyFinished = (action, result) => {
      try {
        const target = globalThis.window;
        if (target === void 0 || target === null || typeof target.dispatchEvent !== "function") return;
        if (typeof globalThis.CustomEvent !== "function") return;
        target.dispatchEvent(new globalThis.CustomEvent("dsh-sessions:sync-finished", {
          detail: {
            action,
            ok: result?.ok === true,
            message: typeof result?.message === "string" ? result.message : ""
          }
        }));
      } catch {
      }
    };
    function SyncFooterActions(props) {
      const wide = props?.wide !== false;
      const state = useSnapshot();
      const busy = typeof state?.busy === "string" ? state.busy : "";
      const running = busy !== "";
      const canCancel = state?.runCanCancel === true && typeof cancelRun === "function";
      const result = state?.syncResult ?? null;
      const tone = syncResultTone(result);
      const shortText = result === null || result === void 0 ? "" : syncResultShort(result);
      const fullText = result === null || result === void 0 ? "" : `${syncResultText(result)} ${syncResultNext(result)}`.trim();
      const trigger = (action) => {
        if (running) return;
        const promise = action === "plan" ? runPlan() : run(action);
        void Promise.resolve(promise).then((value) => notifyFinished(action, value)).catch(() => {
        });
      };
      return h(
        "div",
        {
          className: "dshs-footer-sync",
          "data-wide": wide ? "true" : "false",
          "data-tone": tone,
          title: fullText !== "" ? fullText : "Ручная синхронизация сессий: проверить, отправить, принять"
        },
        h(
          "div",
          { className: "dshs-footer-sync-row" },
          ...ITEMS.map((item) => h(
            "button",
            {
              key: item.action,
              type: "button",
              className: "dshs-footer-sync-btn",
              "data-action": item.action,
              "data-primary": item.primary === true ? "true" : void 0,
              "data-busy": busy === item.action ? "true" : void 0,
              "aria-label": `${item.label}: ${item.hint}`,
              "aria-busy": busy === item.action ? "true" : void 0,
              title: `${item.label} — ${item.hint}${fullText !== "" ? `. ${fullText}` : ""}`,
              disabled: running,
              onClick: () => trigger(item.action)
            },
            busy === item.action ? h("span", { className: "dshs-footer-sync-spin", "aria-hidden": "true" }) : h(item.Icon, { h, size: wide ? 12 : 16 }),
            wide ? h("span", { className: "dshs-footer-sync-label" }, item.label) : null
          )),
          canCancel ? h(
            "button",
            {
              key: "cancel",
              type: "button",
              className: "dshs-footer-sync-btn",
              "data-cancel": "true",
              "aria-label": "Отменить: не ждать ответа сервера",
              title: "Отменить — не ждать ответа сервера. Синхронизация продолжится, состояние обновится после её завершения.",
              onClick: () => {
                try {
                  cancelRun();
                } catch {
                }
              }
            },
            wide ? h("span", { className: "dshs-footer-sync-label" }, "Отменить") : h(CancelIcon, { h, size: 16 })
          ) : null
        ),
        wide && shortText !== "" ? h("span", { className: "dshs-footer-sync-result", "data-tone": tone }, shortText) : null
      );
    }
    return { SyncFooterActions };
  }

  // src/client/sections.mjs
  var NOTIFICATIONS_PATH = "/api/dsh-sync/notifications";
  var TOAST_LIFETIME_MS = 12e3;
  var TOAST_POLL_MS = 2e4;
  var CONFLICT_KIND_LABELS = {
    "rule-owner": "правило владельца",
    "forbid-fork": "запрет развилки",
    divergence: "расхождение версий",
    integrity: "повреждённая копия"
  };
  function conflictKeyOf(item) {
    return `${String(item?.projectId ?? "")}\0${String(item?.id ?? "")}`;
  }
  function conflictActionNeedsConfirm(confirmKey, item, resolution) {
    const key = conflictKeyOf(item);
    if (resolution !== "remote") return { perform: true, confirmKey: "" };
    if (confirmKey !== key) return { perform: false, confirmKey: key };
    return { perform: true, confirmKey: "" };
  }
  function conflictKindLabel(kind) {
    const code = String(kind ?? "");
    return CONFLICT_KIND_LABELS[code] ?? (code === "" ? "расхождение" : code);
  }
  var CONFLICT_EVENT_LABELS = {
    "user/message": "сообщение пользователя",
    "assistant/message": "ответ ассистента",
    "tool/call": "вызов инструмента",
    "tool/result": "результат инструмента",
    "session/title": "название сессии",
    "turn/start": "начало хода",
    "turn/end": "конец хода"
  };
  function conflictEventLabel(type) {
    const code = String(type ?? "");
    return CONFLICT_EVENT_LABELS[code] ?? (code === "" ? "событие" : code);
  }
  function conflictEventMoment(value) {
    if (typeof value !== "string" || value === "") return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }
  function conflictBranchLine(prefix, event) {
    if (event === null || typeof event !== "object") return "";
    const type = String(event.type ?? "");
    const moment = conflictEventMoment(event.at);
    const preview = typeof event.preview === "string" ? event.preview.trim() : "";
    if (type === "" && preview === "") return "";
    const label = conflictEventLabel(type);
    return `${prefix}: ${label}${moment === "" ? "" : ` · ${moment}`}${preview === "" ? "" : ` — «${preview}»`}`;
  }
  function conflictResolutionLabel(resolution) {
    if (resolution === "local") return "оставлена локальная версия";
    if (resolution === "remote") return "принята версия из зеркала";
    if (resolution === "fork") return "создана отдельная копия";
    return String(resolution ?? "");
  }
  function makeSections({ h, React, S, createPortal, t, useSnapshot, run, runPlan, cancelRun, resolveConflict, refresh, publish, SyncCard, SyncPageHeader, ProgressRow, BrowserSettingsBridge, SessionRulesDialogHost, labels }) {
    const { SyncFooterActions } = makeFooterSync({ h, useSnapshot, run, runPlan, cancelRun });
    function ConflictsSection({ conflicts }) {
      const [confirmKey, setConfirmKey] = React.useState("");
      const [busyKey, setBusyKey] = React.useState("");
      const [note, setNote] = React.useState("");
      const [error, setError] = React.useState("");
      const open = Number(conflicts?.open ?? 0) || 0;
      const items = Array.isArray(conflicts?.items) ? conflicts.items : [];
      if (open === 0 && items.length === 0) return null;
      const act = async (item, resolution) => {
        const key = conflictKeyOf(item);
        const decision = conflictActionNeedsConfirm(confirmKey, item, resolution);
        if (!decision.perform) {
          setConfirmKey(decision.confirmKey);
          setNote("");
          setError("");
          return;
        }
        setConfirmKey("");
        setBusyKey(key);
        setNote("");
        setError("");
        try {
          const result = await resolveConflict?.(item, resolution);
          if (result?.ok === true) {
            setNote(result.message || `Конфликт разрешён: ${conflictResolutionLabel(resolution)}.`);
          } else {
            setError(result?.message ?? "Не удалось разрешить конфликт.");
          }
        } catch (failure) {
          setError(`Не удалось разрешить конфликт: ${explain(failure)}`);
        } finally {
          setBusyKey("");
        }
      };
      return h(
        "section",
        {
          className: "dshs-conflicts",
          style: { ...S.card, gap: 10, borderColor: "rgba(236,96,100,0.35)" },
          "aria-label": "Конфликты синхронизации"
        },
        h(
          "div",
          { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 } },
          h("h2", { style: { ...S.cardTitle, margin: 0 } }, "Конфликты"),
          h(
            "span",
            { className: "dshs-conflicts-chip", style: { ...S.badge, background: "rgba(236,96,100,0.16)", color: "var(--dsw-alias-state-error-primary, #d1242f)" } },
            String(open)
          ),
          h("span", { style: S.hint }, "Приём не стал склеивать версии — выберите, что делать с каждой. Ничего не изменено без вашего решения.")
        ),
        ...items.map((item) => {
          const key = `${item?.projectId ?? ""}\0${item?.id ?? ""}`;
          const busy = busyKey === key;
          const project = typeof item?.projectId === "string" && item.projectId !== "" ? item.projectId : "проект не указан";
          const date = item?.at ? new Date(item.at).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
          const title = typeof item?.title === "string" ? item.title.trim() : "";
          const heading = title !== "" ? `Сессия «${title}»` : "Сессия без названия";
          const rawMessage = typeof item?.message === "string" ? item.message : "";
          const message = item?.kind === "rule-owner" ? "Локальная версия и версия в зеркале разошлись. Выберите, что оставить; технический id скрыт в подсказке." : title !== "" && rawMessage !== "" ? rawMessage.split(item.id).join(`«${title}»`) : rawMessage;
          const baseEvents = Number(item?.baseEvents ?? NaN);
          const localEvents = Number(item?.localEvents ?? NaN);
          const remoteEvents = Number(item?.remoteEvents ?? NaN);
          const hasCounts = Number.isFinite(baseEvents) && Number.isFinite(localEvents) && Number.isFinite(remoteEvents);
          const localAdded = Number.isFinite(Number(item?.localAdded)) ? Number(item.localAdded) : Math.max(0, localEvents - baseEvents);
          const remoteAdded = Number.isFinite(Number(item?.remoteAdded)) ? Number(item.remoteAdded) : Math.max(0, remoteEvents - baseEvents);
          const detailLines = [];
          if (hasCounts) {
            detailLines.push(
              `Общих событий: ${baseEvents}. Локально добавлено: ${localAdded} (всего ${localEvents}). В зеркале добавлено: ${remoteAdded} (всего ${remoteEvents}).`
            );
          }
          const localLine = conflictBranchLine("Локально последнее", item?.lastLocal);
          if (localLine !== "") detailLines.push(localLine);
          const remoteLine = conflictBranchLine("В зеркале последнее", item?.lastRemote);
          if (remoteLine !== "") detailLines.push(remoteLine);
          const originDevice = typeof item?.originDevice === "string" ? item.originDevice.trim() : "";
          if (originDevice !== "") {
            const originMoment = conflictEventMoment(item?.originAt);
            detailLines.push(`Зеркало отправлено с устройства ${originDevice}${originMoment === "" ? "" : ` · ${originMoment}`}.`);
          }
          return h(
            "div",
            {
              key,
              className: "dshs-conflict-row",
              title: `id: ${item.id}`,
              style: { display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,0.28))", minWidth: 0 }
            },
            h(
              "div",
              { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", minWidth: 0 } },
              h("span", { style: { ...S.label, margin: 0 } }, heading),
              h("span", { style: S.meta }, `${project} · ${conflictKindLabel(item.kind)}${date === "" ? "" : ` · ${date}`}`),
              item.pullOnly === true ? h("span", { className: "dshs-conflict-pullonly", style: { ...S.badge, background: "rgba(128,128,128,0.16)" }, title: "Проект только на приём: локальные данные не отправляются, строка не подсвечивается" }, "только приём") : null
            ),
            h(
              "span",
              { style: { ...S.hint, minWidth: 0, textAlign: "justify", hyphens: "auto" } },
              message !== "" ? message : `локальный хвост ${Number(item.localTail ?? 0)} Б, в зеркале ${Number(item.remoteTail ?? 0)} Б`
            ),
            detailLines.length > 0 ? h(
              "div",
              { className: "dshs-conflict-details", style: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 } },
              ...detailLines.map((line, index) => h("span", { key: index, style: { ...S.meta, overflowWrap: "anywhere" } }, line))
            ) : null,
            h(
              "div",
              { style: { ...S.buttons, flexWrap: "wrap" } },
              h(
                "button",
                { type: "button", style: S.button, disabled: busy, title: "Оставить локальную версию, зеркало не перезаписывать", onClick: () => void act(item, "local") },
                busy ? "Выполняется…" : "Оставить моё"
              ),
              h(
                "button",
                { type: "button", style: S.button, disabled: busy, title: "Принять версию из зеркала поверх локальной (с бэкапом)", onClick: () => void act(item, "remote") },
                "Взять из зеркала"
              ),
              h(
                "button",
                { type: "button", style: S.button, disabled: busy, title: "Создать копию удалённой версии отдельной сессией", onClick: () => void act(item, "fork") },
                "Создать копию"
              )
            ),
            h(
              "span",
              { className: "dshs-conflict-actions-hint", style: { ...S.meta, fontSize: "11.5px", lineHeight: 1.35 } },
              "«Оставить моё» — локальная версия останется, зеркало не изменится. «Взять из зеркала» — сначала бэкап, затем замена локальной. «Создать копию» — версия из зеркала станет отдельной сессией."
            ),
            confirmKey === key ? h("span", { style: { ...S.note, color: "var(--dsw-alias-state-warn-primary, #e8590c)" } }, "Взять версию из зеркала поверх локальной? Локальная копия сначала уйдёт в бэкап. Нажмите «Взять из зеркала» ещё раз для подтверждения.") : null
          );
        }),
        note !== "" ? h("span", { style: S.ok }, note) : null,
        error !== "" ? h("span", { style: S.error }, error) : null
      );
    }
    function DetailSection(props) {
      const state = useSnapshot();
      const subject = props?.subject;
      const packageName = subject?.kind === "bundle" && typeof subject?.pkg?.name === "string" ? subject.pkg.name : typeof subject?.id === "string" ? subject.id : "";
      if (packageName !== "dsh-sessions" && packageName !== "dsh-sync") return null;
      return h(
        "div",
        { className: "dshs-detail", style: { ...S.container, gap: 12 } },
        h(SyncCard, { view: null })
      );
    }
    function SyncPanel() {
      const pageState = useSnapshot();
      React.useEffect(() => {
        if (typeof refresh === "function") void refresh();
      }, []);
      const focusOverview = (target) => {
        if (typeof publish === "function") publish({ syncTab: "overview", syncFocus: target });
      };
      return h(
        "div",
        { className: "dshs-card dshs-sync-page", style: S.page },
        h(
          "div",
          { className: "dshs-sync-container", style: S.container },
          h(SyncPageHeader, {
            data: pageState?.data ?? null,
            loading: pageState?.loading !== false,
            onConflictClick: () => focusOverview("conflicts"),
            onAlertClick: () => focusOverview("alert")
          }),
          h(SyncCard, { view: null }),
          // Браузерная настройка dsh-polish.enabled не видна host-части:
          // панель отдаёт её наверх и забирает очередь после приёма профиля.
          // Состав левой панели (panelVisibility) не синхронизируется.
          h(BrowserSettingsBridge, null)
        )
      );
    }
    function UpdateDialog({ from, version }) {
      const [closed, setClosed] = React.useState(false);
      const dialogRef = React.useRef(null);
      const storageKey = `dsh-sessions-updated-${version}`;
      React.useEffect(() => {
        try {
          if (localStorage.getItem(storageKey) === "1") setClosed(true);
        } catch {
        }
      }, [storageKey]);
      const open = !closed && Boolean(version);
      const done = () => {
        setClosed(true);
        try {
          localStorage.setItem(storageKey, "1");
        } catch {
        }
        void post("/api/dsh-sync/ack-update", { version }).catch(() => {
        });
      };
      React.useEffect(() => {
        if (!open) return void 0;
        const previous = typeof document !== "undefined" ? document.activeElement : null;
        const focusTimer = setTimeout(() => {
          try {
            dialogRef.current?.focus?.({ preventScroll: true });
          } catch {
          }
        }, 0);
        const onKeyDown = (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            done();
            return;
          }
          if (event.key !== "Tab") return;
          const node = dialogRef.current;
          if (!node || typeof node.querySelectorAll !== "function") return;
          const items = [...node.querySelectorAll('button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]')];
          if (items.length === 0) {
            event.preventDefault();
            node.focus?.();
            return;
          }
          const first = items[0];
          const last = items[items.length - 1];
          const active = document.activeElement;
          if (event.shiftKey && (active === first || active === node)) {
            event.preventDefault();
            last.focus?.();
          } else if (!event.shiftKey && active === last) {
            event.preventDefault();
            first.focus?.();
          }
        };
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
          clearTimeout(focusTimer);
          document.removeEventListener("keydown", onKeyDown, true);
          try {
            if (previous && previous.isConnected !== false && typeof previous.focus === "function") previous.focus({ preventScroll: true });
          } catch {
          }
        };
      }, [open]);
      if (!open) return null;
      const row = (label) => h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 8, fontSize: 13 } },
        h(
          "span",
          {
            "aria-hidden": "true",
            style: {
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 18,
              height: 18,
              borderRadius: 9,
              background: "rgba(47,158,68,0.18)",
              color: "#2f9e44",
              fontSize: 11,
              flex: "0 0 auto"
            }
          },
          "✓"
        ),
        h("span", null, label)
      );
      const overlay = h(
        "div",
        {
          role: "presentation",
          style: {
            position: "fixed",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 12,
            boxSizing: "border-box",
            background: "rgba(0,0,0,0.45)",
            zIndex: 80
          },
          onClick: done
        },
        h(
          "div",
          {
            ref: dialogRef,
            role: "dialog",
            "aria-modal": "true",
            "aria-labelledby": "dshs-update-dialog-title",
            "aria-describedby": "dshs-update-dialog-desc",
            tabIndex: -1,
            onClick: (event) => event.stopPropagation(),
            style: {
              width: "100%",
              maxWidth: 420,
              maxHeight: "calc(100vh - 24px)",
              overflowY: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 14,
              padding: "20px 22px",
              borderRadius: 14,
              border: "1px solid rgba(128,128,128,0.28)",
              background: "var(--dsw-alias-bg-base, #22242a)",
              color: "var(--dsw-alias-label-primary, inherit)",
              boxShadow: "0 18px 50px rgba(0,0,0,0.45)",
              boxSizing: "border-box",
              outline: "none"
            }
          },
          h("div", { id: "dshs-update-dialog-title", style: { fontSize: 15, fontWeight: 600 } }, "Обновление dsh-sessions"),
          h("div", { id: "dshs-update-dialog-desc", style: { fontSize: 13, opacity: 0.8 } }, `Версия ${from} → ${version}`),
          h(
            "div",
            {
              style: {
                display: "flex",
                flexDirection: "column",
                gap: 8,
                padding: "10px 12px",
                borderRadius: 10,
                background: "rgba(128,128,128,0.08)"
              }
            },
            row("Плагин установлен и запущен."),
            row("Настройки, зеркало и резервное хранилище сохранены."),
            row("Синхронизация продолжит работу автоматически.")
          ),
          h(
            "div",
            { style: { display: "flex", justifyContent: "flex-end" } },
            h(
              "button",
              {
                type: "button",
                "data-modal-autofocus": "true",
                onClick: done,
                style: { ...S.primary }
              },
              "Готово"
            )
          )
        )
      );
      try {
        return createPortal(overlay, document.body);
      } catch {
        return overlay;
      }
    }
    function SyncToasts() {
      const [items, setItems] = React.useState([]);
      const snapshot = useSnapshot();
      React.useEffect(() => {
        let cursor = 0;
        let stopped = false;
        let timer;
        const schedule = () => {
          if (stopped) return;
          timer = setTimeout(() => void poll(), TOAST_POLL_MS);
        };
        const poll = async () => {
          try {
            const result = await post(NOTIFICATIONS_PATH, { since: cursor });
            if (result?.ok === true) {
              cursor = Number(result.cursor) || cursor;
              if (Array.isArray(result.items) && result.items.length > 0) {
                setItems((current2) => [...current2, ...result.items].slice(-3));
              }
            }
          } catch {
          }
          schedule();
        };
        void poll();
        return () => {
          stopped = true;
          clearTimeout(timer);
        };
      }, []);
      React.useEffect(() => {
        if (items.length === 0) return void 0;
        const timer = setTimeout(() => {
          setItems((current2) => current2.slice(1));
        }, TOAST_LIFETIME_MS);
        return () => clearTimeout(timer);
      }, [items]);
      const color = (kind) => kind === "error" ? "#d1242f" : kind === "update" ? "#1f6feb" : "#2f9e44";
      const toasts = h(
        "div",
        {
          className: "dshs-sync-toasts",
          role: "status",
          "aria-live": "polite",
          "aria-atomic": "false",
          style: {
            position: "fixed",
            right: 16,
            bottom: 16,
            display: "flex",
            flexDirection: "column",
            gap: 8,
            zIndex: 60,
            maxWidth: 340
          }
        },
        ...items.map(
          (item) => h(
            "div",
            {
              key: item.id,
              role: "status",
              "aria-live": "polite",
              style: {
                background: "var(--dsh-surface-strong, #1f2430)",
                color: "#fff",
                borderLeft: `3px solid ${color(item.kind)}`,
                borderRadius: 6,
                padding: "8px 10px",
                fontSize: 12,
                lineHeight: 1.35,
                boxShadow: "0 6px 20px rgba(0,0,0,0.35)"
              }
            },
            item.text
          )
        )
      );
      const from = snapshot.data?.updatedFrom;
      const current = snapshot.data?.version;
      const layer = h(
        React.Fragment,
        null,
        toasts,
        from && current ? h(UpdateDialog, { from, version: current }) : null
      );
      try {
        return createPortal(layer, document.body);
      } catch {
        return layer;
      }
    }
    function SyncHeaderBadge() {
      const state = useSnapshot();
      const data = state.data;
      const loaded = data !== null && data !== void 0;
      const configured = loaded && data.ready === true;
      const ref = React.useRef(null);
      const [anchor, setAnchor] = React.useState(null);
      const isOpen = anchor !== null;
      const lastFailed = loaded && data.lastRun?.ok === false;
      const pending = configured && data.pending === true;
      const percent = configured ? data.backup?.percent : void 0;
      const color = !loaded ? "rgba(128,128,128,0.7)" : lastFailed ? "var(--dsw-alias-state-error-primary, #d1242f)" : !configured ? "rgba(128,128,128,0.7)" : pending ? "#e8590c" : "#2f9e44";
      const caption = !loaded ? "синхронизация" : lastFailed ? "ошибка синхронизации" : !configured ? "не настроено" : typeof percent === "number" ? `резерв ${percent}%` : pending ? "есть изменения" : "синхронизировано";
      const close = () => setAnchor(null);
      const toggle = () => {
        if (isOpen) {
          close();
          return;
        }
        const rect = ref.current?.getBoundingClientRect?.();
        if (rect !== void 0 && rect !== null) {
          setAnchor({ left: rect.left, top: rect.top, width: rect.width });
        } else {
          setAnchor({ left: 8, top: 40, width: 0 });
        }
      };
      React.useEffect(() => {
        if (!isOpen || typeof document === "undefined") return void 0;
        const onPointerDown = (event) => {
          const target = event?.target;
          if (ref.current && typeof ref.current.contains === "function" && ref.current.contains(target)) return;
          if (target && typeof target.closest === "function" && target.closest("[data-dshs-popover]")) return;
          close();
        };
        const onKeyDown = (event) => {
          if (event?.key !== "Escape") return;
          event.preventDefault?.();
          close();
          try {
            ref.current?.focus?.({ preventScroll: true });
          } catch {
          }
        };
        document.addEventListener("mousedown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
          document.removeEventListener("mousedown", onPointerDown, true);
          document.removeEventListener("keydown", onKeyDown, true);
        };
      }, [isOpen]);
      return h(
        "button",
        {
          ref,
          type: "button",
          role: "button",
          className: "dshs-sync-badge",
          "aria-haspopup": "dialog",
          "aria-expanded": isOpen ? "true" : "false",
          "aria-label": `Синхронизация: ${caption}`,
          "data-state": !loaded ? "idle" : lastFailed ? "error" : !configured ? "off" : pending ? "pending" : "ok",
          title: !loaded ? "Состояние синхронизации загружается" : !configured && !lastFailed ? "Синхронизация не настроена" : lastFailed ? "Ошибка синхронизации" : void 0,
          onClick: toggle,
          onKeyDown: (event) => {
            if (event?.key === "Escape") {
              close();
              return;
            }
            if (event?.key === "Enter" || event?.key === " " || event?.key === "Spacebar") {
              event.preventDefault?.();
              toggle();
            }
          },
          style: {
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            height: 24,
            padding: "0 9px",
            borderRadius: 8,
            border: "1px solid rgba(128,128,128,0.28)",
            background: "rgba(128,128,128,0.08)",
            font: "inherit",
            fontSize: 11.5,
            color: "inherit",
            whiteSpace: "nowrap",
            userSelect: "none",
            cursor: "pointer",
            minWidth: 0,
            maxWidth: "100%"
          }
        },
        h("span", {
          "aria-hidden": "true",
          style: { width: 7, height: 7, borderRadius: 4, background: color, flex: "0 0 auto" }
        }),
        h("span", { style: { opacity: 0.85, overflow: "hidden", textOverflow: "ellipsis" } }, caption),
        anchor !== null ? h(SyncPopover, { anchor, data }) : null
      );
    }
    function SyncPopover({ anchor, data }) {
      if (data === null || data === void 0) return null;
      const megabytes = (bytes) => `${(Number(bytes ?? 0) / 1024 / 1024).toFixed(1).replace(".", ",")} МБ`;
      const status = data.status;
      const backup = data.backup;
      const backend = data.config?.backend ?? "git";
      const secondaryBackend = data.secondaryBackend;
      const hasSecondary = typeof secondaryBackend === "string" && secondaryBackend !== "none";
      const primaryPercent = status && status.local > 0 ? status.mirror / status.local * 100 : 100;
      const viewportWidth = typeof window !== "undefined" && Number.isFinite(Number(window.innerWidth)) ? Number(window.innerWidth) : 320;
      const viewportHeight = typeof window !== "undefined" && Number.isFinite(Number(window.innerHeight)) ? Number(window.innerHeight) : 640;
      const popoverWidth = Math.min(280, Math.max(160, viewportWidth - 16));
      const rows = [
        h(ProgressRow, {
          key: "primary",
          label: labels.labelOf("backends", backend, "Основное"),
          percent: primaryPercent,
          done: primaryPercent >= 100,
          note: status ? `${status.mirror} из ${status.local} сессий` : ""
        })
      ];
      if (hasSecondary) {
        rows.push(
          h(ProgressRow, {
            key: "secondary",
            label: labels.labelOf("backends", secondaryBackend, "Резерв"),
            percent: backup?.percent ?? 0,
            done: (backup?.percent ?? 0) >= 100,
            note: backup ? `${megabytes(backup.doneBytes)} из ${megabytes(backup.totalBytes)} · ${backup.doneFiles} из ${backup.totalFiles} файлов` : "готовится к выгрузке"
          })
        );
      }
      const card = h(
        "div",
        {
          "data-dshs-popover": "true",
          role: "dialog",
          "aria-label": "Состояние синхронизации",
          className: "dshs-sync-popover",
          style: {
            position: "fixed",
            left: Math.max(8, Math.min(Number(anchor?.left ?? 8), viewportWidth - popoverWidth - 8)),
            bottom: Math.max(8, viewportHeight - Number(anchor?.top ?? 40) + 8),
            width: "min(280px, calc(100vw - 16px))",
            maxWidth: "calc(100vw - 16px)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
            padding: "12px 14px",
            boxSizing: "border-box",
            borderRadius: 12,
            border: "1px solid rgba(128,128,128,0.3)",
            background: "var(--dsw-alias-bg-base, #22242a)",
            color: "var(--dsw-alias-label-primary, inherit)",
            boxShadow: "0 12px 32px rgba(0,0,0,0.35)",
            zIndex: 2147483e3,
            pointerEvents: "auto"
          }
        },
        h("span", { style: { fontSize: 12.5, fontWeight: 600 } }, "Синхронизация"),
        ...rows
      );
      try {
        return createPortal(card, document.body);
      } catch {
        return card;
      }
    }
    function SyncSidebarIcon(props) {
      const size = Number(props && props.size) || 16;
      const state = useSnapshot();
      const data = state.data;
      const loaded = data !== null && data !== void 0;
      const configured = loaded && data.ready === true;
      const lastFailed = loaded && data.lastRun?.ok === false;
      const pending = configured && data.pending === true;
      const percent = configured ? data.backup?.percent : void 0;
      const dotColor = !loaded || !configured && !lastFailed ? "rgba(128,128,128,0.7)" : lastFailed ? "var(--dsw-alias-state-error-primary, #d1242f)" : pending ? "#e8590c" : "#2f9e44";
      const hint = !loaded ? "Синхронизация сессий" : lastFailed ? "Ошибка синхронизации" : !configured ? "Синхронизация не настроена" : typeof percent === "number" ? `${pending ? "Есть изменения" : "Синхронизировано"} · резерв ${percent}%` : pending ? "Есть изменения" : "Синхронизировано";
      return h(
        "span",
        { title: hint, style: { display: "inline-flex", alignItems: "center", position: "relative" } },
        h(
          "svg",
          { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true, focusable: false },
          h("path", {
            d: "M12.6 8A4.6 4.6 0 1 1 11.2 4.7",
            stroke: "currentColor",
            strokeWidth: 1.2,
            strokeLinecap: "round"
          }),
          h("path", {
            d: "M12.7 2.5v2.7h-2.7",
            stroke: "currentColor",
            strokeWidth: 1.2,
            strokeLinecap: "round",
            strokeLinejoin: "round"
          })
        ),
        h("span", {
          style: {
            position: "absolute",
            top: -1,
            right: -2,
            width: 6,
            height: 6,
            borderRadius: 3,
            background: dotColor,
            boxShadow: "0 0 0 2px var(--dsw-alias-bg-base, #1c1d22)"
          }
        }),
        h(SyncToasts, null),
        // Модалка правил живёт здесь: меню сессии закрывается после клика, а
        // иконка в левой панели смонтирована всегда.
        h(SessionRulesDialogHost, null)
      );
    }
    return {
      DetailSection,
      SyncPanel,
      UpdateDialog,
      SyncToasts,
      SyncHeaderBadge,
      SyncPopover,
      SyncSidebarIcon,
      SyncFooterActions,
      ConflictsSection
    };
  }

  // src/client/test-api.mjs
  function makeTestApi({ store, hooks, labels, sessions, rules, modes, icons, deleteClient, actions }) {
    const {
      sessionStates,
      requestSessionStatesRefresh,
      sessionLabel,
      badgeOf,
      INDICATOR_STATES,
      INDICATOR_COLORS,
      indicatorTitleOf,
      indicatorStateOf,
      indicatorTip,
      indicatorTipLines,
      indicatorTipId,
      shortIndicatorMoment,
      placeIndicatorTip: placeIndicatorTip2,
      indicatorPanelBounds: indicatorPanelBounds2,
      computeIndicatorTipBox: computeIndicatorTipBox2,
      lastErrorLine,
      outboxCount,
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      SessionSyncIndicator,
      SyncDot
    } = sessions;
    const {
      rulesState,
      rulesVerify,
      verifyRules,
      SessionRulesPanel,
      SessionRulesDialog,
      SessionRulesDialogHost,
      SessionRulesMenuItem,
      SessionMenuItems,
      openRulesDialog,
      closeRulesDialog,
      RULE_PRESET_FIELDS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      rulePresetLabel,
      rulePresetHint,
      ruleSourceLabel,
      RULES_VERIFY_BUCKETS,
      rulesRowOf,
      rulesIdsOf,
      rulesFilterRows,
      rulesVisibleRows,
      rulesRowTitle,
      emptyRuleDraft,
      draftFromRule,
      buildRulePayload
    } = rules;
    const { SessionModeToggle, SessionModeMenu, LocalOnlyToast } = modes;
    const { ShieldIcon } = icons;
    return {
      setSessionStates: (value) => {
        sessionStates.data = value ?? null;
        sessionStates.at = Date.now();
        for (const listener of sessionStates.listeners) listener();
      },
      readSessionStates: () => sessionStates.data,
      // Состояние host-части для тестов панели: в живом интерфейсе его
      // приносит опрос STATE_PATH (раз в 30 секунд).
      setHostState: (value) => {
        store.publish({ loading: false, data: value ?? null, error: "" });
      },
      readHostState: () => store.getSnapshot().data,
      // M4: отчёт онбординга и открытая карточка «Это новое устройство».
      // В живом интерфейсе отчёт приносит GET /api/dsh-sync/onboarding.
      setOnboarding: (value) => {
        store.publish({ onboarding: value ?? null });
      },
      readOnboarding: () => store.getSnapshot().onboarding,
      setOnboardingOpen: (value) => {
        store.publish({
          onboardingOpen: value === true,
          onboardingBusy: false,
          onboardingError: "",
          onboardingNotice: "",
          onboardingConfirm: ""
        });
      },
      readOnboardingOpen: () => store.getSnapshot().onboardingOpen === true,
      readOnboardingConfirm: () => store.getSnapshot().onboardingConfirm,
      // Действия шагов онбординга: только существующие маршруты плагина.
      runOnboardingAction: (route) => hooks.onboarding?.run?.(route),
      refreshOnboarding: () => hooks.onboarding?.refresh?.(),
      onboardingCounts: (report) => {
        const steps = Array.isArray(report?.steps) ? report.steps : [];
        return {
          ready: report?.ready === true,
          count: Number(report?.count ?? 0) || 0,
          warn: steps.filter((step) => step.status === "warn").length,
          fail: steps.filter((step) => step.status === "fail").length,
          todo: steps.filter((step) => step.status === "todo").length
        };
      },
      // Черновик настроек для headless-тестов перестроенной страницы: бейдж
      // «есть изменения» и кнопка «Сохранить» рядом с полями.
      setDraft: (patch) => {
        hooks.draft = { ...hooks.draft ?? {}, ...patch ?? {} };
        hooks.touched = true;
        store.notify();
      },
      resetDraft: () => {
        hooks.draft = null;
        hooks.touched = false;
        store.notify();
      },
      // Черновик, совпадающий с сохранёнными настройками: нужен стенду, чтобы
      // показать поле с реальным сохранённым значением и без бейджа «изменено».
      setDraftSaved: (patch) => {
        hooks.draft = { ...hooks.draft ?? {}, ...patch ?? {} };
        hooks.touched = false;
        store.notify();
      },
      readDraftOverride: () => hooks.draft,
      // Статусы резервного канала и человеческие тексты ошибок сверки.
      // Подписи статусов — из словаря /state: биндим помощник к снимку store.
      reserveStatusOf: (payload) => reserveStatusOf(payload, labels),
      reserveStatusOfWith: (payload, customLabels) => reserveStatusOf(payload, customLabels),
      reserveErrorText,
      // Машина состояний автоматизации: строка панели и «повтор через X».
      automationStateLine,
      formatRetryDelay,
      // Центр конфликтов: подписи видов и разрешений для headless-тестов.
      conflictKindLabel,
      conflictResolutionLabel,
      conflictActionNeedsConfirm,
      conflictKeyOf,
      // Полоса прогресса полной сверки резерва: для headless-тестов рендера
      // (N из M файлов, X из Y МБ, текущий файл, кнопка «Отменить»).
      ReserveProgress: (props) => typeof hooks.reserveProgress === "function" ? hooks.reserveProgress(props ?? {}) : null,
      // Кнопки ручного обмена в подвале левой панели: компонент создаётся в
      // apply (makeSections), тесты рисуют его с wide true/false без слота.
      SyncFooterActions: (props) => typeof hooks.footerActions === "function" ? hooks.footerActions(props ?? {}) : null,
      // Итог последнего ручного действия и busy для тестов карточки и подвала:
      // в живом интерфейсе их публикуют actions.run/runPlan.
      setSyncResult: (value) => {
        store.publish({ syncResult: value ?? null });
      },
      // Ручной обмен и его отмена: тесты подменяют fetch и проверяют, что
      // «Отменить» снимает ожидание, а не оставляет панель в «Выполняется…».
      actionRun: (action, extra) => actions?.run?.(action ?? "sync", extra ?? {}),
      actionRunPlan: () => actions?.runPlan?.(),
      actionCancelRun: () => actions?.cancelRun?.(),
      readRunCanCancel: () => store.getSnapshot().runCanCancel === true,
      readSyncBusy: () => store.getSnapshot().busy ?? "",
      readSyncNotice: () => store.getSnapshot().notice ?? "",
      // Сводка плана «Проверить» из сырого ответа /plan: тесты проверяют, что
      // «к отправке» считается по pushCounts, а pull-only идёт в пояснение.
      summarizePlan,
      // Задача 45: сводка push с причинами («отправлено X из N · пропущено …»),
      // строки по проектам и текст причин — тесты U1–U4.
      summarizeSync,
      syncProjectLines,
      skipReasonsOf,
      skipReasonsText,
      SYNC_REASON_HINT,
      readSyncResult: () => store.getSnapshot().syncResult,
      setSyncBusy: (value) => {
        store.publish({ busy: typeof value === "string" ? value : "" });
      },
      storageDirtyOf,
      automationDirtyOf,
      secondaryDirtyOf,
      TABS,
      // Вкладки страницы: тесты могут переключить активную вкладку через store.
      selectTab: (id) => store.publish({ syncTab: id, syncFocus: "" }),
      readActiveTab: () => store.getSnapshot().syncTab ?? "overview",
      setSyncFocus: (value) => store.publish({ syncFocus: value ?? "" }),
      // P1: чистый черновик «Хранилища» из /state — backend webdav/yandex не
      // схлопывается в git, секретов в черновике нет (только флаги).
      draftFromConfig,
      // «Хранить вложения в облаке (дней)»: clamp 0–3650 для headless-тестов поля.
      clampRetentionDays,
      // P1-4: «Убирать пустые сессии через (часов)» — clamp 0–8760.
      clampBlankQuarantineHours,
      // План «Проверить» для тестов карточки: в живом интерфейсе его приносит
      // маршрут /api/dsh-sync/plan по кнопке.
      setPlan: (value) => {
        store.publish({ plan: value ?? null });
      },
      readPlan: () => store.getSnapshot().plan,
      // Состояние обновления для headless-тестов плашки: в живом интерфейсе его
      // приносит маршрут /api/dsh-sync/update, значение null — «ещё не проверено».
      setUpdateState: (value) => {
        hooks.update = value ?? null;
      },
      readUpdateState: () => hooks.update,
      // Отчёт «Найти дубли» для тестов карточки: в живом интерфейсе его
      // приносит маршрут /api/dsh-sync/duplicates по кнопке.
      setDuplicates: (value) => {
        store.publish({ duplicates: value ?? null });
      },
      readDuplicates: () => store.getSnapshot().duplicates,
      requestSessionStatesRefresh,
      sessionLabel,
      shortSessionId,
      badgeOf,
      // Словари подписей «код → подпись/тон» из host-части (/state.labels).
      // Тесты проверяют рендер из снимка и fallback на неизвестный код.
      labels,
      labelOf: (group, code, fallback) => labels.labelOf(group, code, fallback),
      toneOf: (group, code) => labels.toneOf(group, code),
      INDICATOR_STATES,
      INDICATOR_COLORS,
      indicatorTitleOf,
      indicatorStateOf,
      indicatorTip,
      indicatorTipLines,
      indicatorTipId,
      shortIndicatorMoment,
      placeIndicatorTip: placeIndicatorTip2,
      indicatorPanelBounds: indicatorPanelBounds2,
      computeIndicatorTipBox: computeIndicatorTipBox2,
      lastErrorLine,
      outboxCount,
      formatBytesShort,
      SessionSyncIndicator,
      SyncDot,
      // Переключатель режима в шапке сессии: для headless-тестов рендера
      // (меню, подтверждение и тост «Отменить» без настоящего React).
      SessionModeToggle,
      SessionModeMenu,
      LocalOnlyToast,
      // Группы «родитель + субагенты»: сводка для шапки, строки с вложенностью,
      // счётчик и диалог удаления (подтверждение с числом субагентов).
      sessionGroupSummary,
      sessionGroupRows,
      SessionGroupsCounter,
      // M6: правила сессий — данные сводки и проверки, компоненты и чистые
      // помощники для headless-тестов рендера и тела POST.
      setSessionRules: (value) => {
        rulesState.data = value ?? null;
        rulesState.at = Date.now();
        for (const listener of rulesState.listeners) listener();
      },
      readSessionRules: () => rulesState.data,
      setRulesVerify: (value) => {
        rulesVerify.data = value ?? null;
        rulesVerify.at = Date.now();
        for (const listener of rulesState.listeners) listener();
      },
      readRulesVerify: () => rulesVerify.data,
      verifyRules,
      SessionRulesPanel,
      SessionRulesDialog,
      SessionRulesDialogHost,
      SessionRulesMenuItem,
      SessionMenuItems,
      openRulesDialog,
      closeRulesDialog,
      ShieldIcon,
      RULE_PRESET_FIELDS,
      RULE_PRESET_ORDER,
      RULE_FILTERS,
      rulePresetLabel,
      rulePresetHint,
      ruleSourceLabel,
      RULES_VERIFY_BUCKETS,
      formatMbValue,
      rulesRowOf,
      rulesIdsOf,
      rulesFilterRows,
      rulesVisibleRows,
      rulesRowTitle,
      emptyRuleDraft,
      draftFromRule,
      buildRulePayload,
      deleteDialog: deleteClient.__test,
      // A4: уведомления об ошибках синхронизации через dsh-notify. Тесты
      // подменяют fetch и проверяют: один POST на алерт, дедупликация по `at`,
      // notify=false, повтор после 500 и молчание для pendingAlert.
      NOTIFY_PUSH_ROUTE,
      alertPushPayload,
      pushSyncAlert,
      resetAlertPushMemory,
      // Опрос состояния как в живом интерфейсе: проверяет, что записанный
      // алерт из /state сам уходит в dsh-notify (refresh вызывается таймером).
      refreshState: () => actions?.refresh?.()
    };
  }

  // src/client/startup-banner.mjs
  function makeStartupBanner({ h, React, createPortal }) {
    const { useEffect, useState } = React;
    const NS2 = "dsh-sync:startup";
    function StartupBanner() {
      const [state, setState] = useState({
        enabled: true,
        active: true,
        phase: "queued",
        percent: 1,
        message: "Проверяем состояние синхронизации…",
        startedAt: (/* @__PURE__ */ new Date()).toISOString(),
        restartRequired: false,
        summary: null,
        error: ""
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
        const skipKey2 = "dsh-sync:startup-skip";
        const poll = async () => {
          if (stopped) return;
          try {
            const response = await fetch("/api/dsh-sync/startup", { cache: "no-store" });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const next = await response.json();
            if (stopped) return;
            failures = 0;
            if (next.phase === "active" || next.active === true || next.restartRequired === true) {
              try {
                sessionStorage.removeItem(skipKey2);
              } catch {
              }
            }
            setState(next);
            if (next.enabled === false || next.phase === "disabled" || next.phase === "idle") {
              setHidden(true);
              return;
            }
            if (next.phase === "error") {
              let skipped = false;
              try {
                skipped = sessionStorage.getItem(skipKey2) === "1";
              } catch {
              }
              if (skipped) setHidden(true);
              return;
            }
            if (next.phase === "done" && next.restartRequired !== true && !hideScheduled) {
              hideScheduled = true;
              hideTimer = setTimeout(() => {
                if (!stopped) setHidden(true);
              }, 1600);
            }
          } catch {
            failures += 1;
            if (failures >= 10) setHidden(true);
          }
        };
        void poll();
        pollTimer = setInterval(() => {
          void poll();
        }, 700);
        tickTimer = setInterval(() => setNow(Date.now()), 1e3);
        return () => {
          stopped = true;
          clearInterval(pollTimer);
          clearInterval(tickTimer);
          clearTimeout(hideTimer);
        };
      }, []);
      if (hidden || !state || state.enabled === false || state.phase === "idle" || state.phase === "disabled") {
        return null;
      }
      const percent = Math.max(0, Math.min(100, Number(state.percent) || 0));
      const failed = state.phase === "error";
      const done = state.phase === "done";
      const restart = state.restartRequired === true;
      const active = state.active === true && !done && !failed;
      const started = Date.parse(state.startedAt || "");
      let eta = "";
      if (active && Number.isFinite(started) && percent >= 5) {
        const elapsed = Math.max(0, now - started);
        const remainingMs = elapsed * (100 - percent) / percent;
        const seconds = Math.max(1, Math.ceil(remainingMs / 1e3 / 5) * 5);
        eta = `Осталось примерно ${seconds} с`;
      } else if (active) {
        eta = "Оценка времени…";
      }
      const summary = state.summary && typeof state.summary === "object" ? state.summary : null;
      const summaryText = summary ? [
        summary.imported > 0 ? `принято новых: ${summary.imported}` : "",
        summary.updated > 0 ? `обновлено: ${summary.updated}` : "",
        summary.deleted > 0 ? `удалено: ${summary.deleted}` : "",
        summary.conflicts > 0 ? `конфликтов: ${summary.conflicts}` : ""
      ].filter(Boolean).join(" · ") : "";
      const card = h("div", {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Синхронизация сессий DSH",
        style: {
          width: "min(560px, calc(100vw - 32px))",
          boxSizing: "border-box",
          padding: "28px 28px 24px",
          borderRadius: "16px",
          border: "1px solid #343c4c",
          background: "#1b202b",
          color: "#f4f6fb",
          boxShadow: "0 24px 90px rgba(0,0,0,.55)",
          fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif'
        }
      }, [
        h(
          "div",
          { key: "eyebrow", style: { fontSize: "11px", letterSpacing: ".09em", textTransform: "uppercase", color: "#8da2c4", fontWeight: 700 } },
          "DeepSeek Harness · синхронизация сессий"
        ),
        h(
          "div",
          { key: "title", style: { marginTop: "10px", fontSize: "22px", lineHeight: 1.25, fontWeight: 700 } },
          failed ? "Синхронизация не завершилась" : done ? restart ? "Синхронизация готова" : "Всё готово" : "Синхронизируем сессии с облаком"
        ),
        h(
          "div",
          { key: "message", style: { marginTop: "10px", fontSize: "14px", lineHeight: 1.55, color: "#c8d2e2" } },
          failed ? state.error || state.message || "Проверьте подключение и повторите." : state.message || "Проверяем облако и локальные сессии…"
        ),
        h(
          "div",
          { key: "bar", style: { marginTop: "20px", height: "8px", borderRadius: "999px", background: "#2b3240", overflow: "hidden" } },
          h("div", { style: { width: `${done ? 100 : percent}%`, height: "100%", borderRadius: "999px", background: failed ? "#c25b5b" : "#63b3ed", transition: "width .35s ease" } })
        ),
        h("div", { key: "meta", style: { display: "flex", justifyContent: "space-between", gap: "12px", marginTop: "9px", fontSize: "12px", color: "#9aa8bd" } }, [
          h("span", { key: "phase" }, failed ? "Ошибка" : done ? restart ? "Требуется перезапуск DSH" : "Готово" : `${Math.round(percent)}%`),
          h("span", { key: "eta" }, eta)
        ]),
        summaryText !== "" ? h("div", { key: "summary", style: { marginTop: "14px", fontSize: "12px", color: "#a9b8cf" } }, summaryText) : null,
        restart && done ? h(
          "div",
          { key: "restart-hint", style: { marginTop: "16px", padding: "12px 14px", borderRadius: "10px", background: "#27354a", color: "#d9e8ff", fontSize: "13px", lineHeight: 1.5 } },
          "Закройте окно DSH полностью и откройте его снова. Это нужно, чтобы приложение перечитало обновлённые логи сессий и не использовало старое состояние из памяти."
        ) : null,
        done && !restart ? h("div", { key: "done-note", style: { marginTop: "16px", fontSize: "15px", color: "#b9e2c1" } }, "Синхронизация завершена. Приятного пользования!") : null,
        failed ? h("div", { key: "actions", style: { display: "flex", flexWrap: "wrap", gap: "10px", marginTop: "20px" } }, [
          h("button", {
            key: "retry",
            type: "button",
            onClick: () => {
              window.location.reload();
            },
            style: { height: "36px", padding: "0 16px", borderRadius: "10px", border: "1px solid #4d668b", background: "#2c415e", color: "#eaf2ff", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }
          }, "Повторить"),
          h("button", {
            key: "skip",
            type: "button",
            onClick: () => {
              try {
                sessionStorage.setItem(skipKey, "1");
              } catch {
              }
              setHidden(true);
            },
            style: { height: "36px", padding: "0 16px", borderRadius: "10px", border: "1px solid #414b5d", background: "transparent", color: "#b9c5d8", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }
          }, "Продолжить без синхронизации")
        ]) : null
      ]);
      return createPortal(h("div", {
        style: {
          position: "fixed",
          inset: 0,
          zIndex: 2147483e3,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "16px",
          boxSizing: "border-box",
          background: "rgba(8, 11, 17, .72)",
          backdropFilter: "blur(4px)",
          pointerEvents: "all"
        }
      }, card), document.body);
    }
    StartupBanner.displayName = "DshSyncStartupBanner";
    return StartupBanner;
  }

  // src/client/context-meter.mjs
  function makeContextMeter({ h, React }) {
    const { useEffect, useState } = React;
    const CONTEXT_PATH = "/api/dsh-sync/context";
    return function ContextMeter(props) {
      const sessionId = typeof props?.sessionId === "string" ? props.sessionId : "";
      const [info, setInfo] = useState(null);
      useEffect(() => {
        if (sessionId === "") {
          setInfo(null);
          return void 0;
        }
        let stopped = false;
        const tick = async () => {
          try {
            const next = await post(CONTEXT_PATH, { sessionId });
            if (stopped) return;
            if (next?.ok === true) setInfo(next);
            else setInfo(null);
          } catch {
          }
        };
        void tick();
        const timer = setInterval(() => {
          void tick();
        }, 1e4);
        return () => {
          stopped = true;
          clearInterval(timer);
        };
      }, [sessionId]);
      if (!info || !(Number(info.contextTokens) > 0)) return null;
      const tokens = Number(info.contextTokens) || 0;
      const thousands = tokens >= 1e6 ? `${(tokens / 1e6).toFixed(tokens >= 1e7 ? 0 : 1)}M` : `${Math.round(tokens / 1e3)}k`;
      const cost = Number(info.stepCostUsd);
      const costText = Number.isFinite(cost) && cost > 0 ? `~$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}/шаг` : "";
      const hot = tokens >= 25e4 || Number.isFinite(cost) && cost >= 0.01;
      const title = [
        `Контекст активной сессии: ${tokens.toLocaleString("ru-RU")} токенов`,
        Number.isFinite(cost) && cost > 0 ? `Оценка следующего шага: $${cost.toFixed(5)} (тариф ${info.peak ? "пик" : "вне пика"})` : "",
        info.model ? `Модель: ${info.model}${info.reasoningEffort ? ` · усилия ${info.reasoningEffort}` : ""}` : "",
        "Это оценка по тарифам dsh-expenses; обновляется после нового шага."
      ].filter(Boolean).join("\n");
      return h("span", {
        className: "dshs-context-meter",
        title,
        role: "status",
        "aria-label": title,
        style: {
          display: "inline-flex",
          alignItems: "center",
          gap: 5,
          height: 24,
          padding: "0 9px",
          borderRadius: 8,
          border: `1px solid ${hot ? "rgba(232,89,12,.35)" : "rgba(128,128,128,.22)"}`,
          background: hot ? "rgba(232,89,12,.08)" : "rgba(128,128,128,.06)",
          color: hot ? "var(--dsw-alias-state-warn-primary, #e8590c)" : "inherit",
          font: "inherit",
          fontSize: 11,
          lineHeight: 1,
          whiteSpace: "nowrap",
          opacity: 0.82,
          userSelect: "none",
          minWidth: 0
        }
      }, [
        h("span", { key: "dot", "aria-hidden": "true", style: { width: 6, height: 6, borderRadius: 3, background: "currentColor", opacity: 0.7, flex: "0 0 auto" } }),
        h("span", { key: "text" }, [`контекст ${thousands}`, costText].filter(Boolean).join(" · "))
      ]);
    };
  }

  // src/client/index.mjs
  var PANEL_ID = "plugin-dsh-sessions";
  var PANEL_SHORT_ID = "dsh-sessions";
  var PANEL_ORDER = 6;
  var LEGACY_PANEL_KEYS = ["dsh-sessions", "dsh-sync"];
  var PANEL_VISIBILITY_KEY = "dsh-polish:panel-visibility";
  var PANELS_CHANGED_EVENT = "dsh-polish:panels-changed";
  function readPanelState() {
    try {
      const raw = globalThis.localStorage?.getItem(PANEL_VISIBILITY_KEY);
      if (raw === null || raw === void 0 || raw === "") return null;
      const parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object") return null;
      const ids = (value) => Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
      return { visible: ids(parsed.visible), pinned: ids(parsed.pinned), known: ids(parsed.known) };
    } catch {
      return null;
    }
  }
  function isPanelPinned() {
    const state = readPanelState();
    if (state === null) return true;
    const known = state.known.length > 0 ? state.known : [...state.visible, ...state.pinned];
    if (!known.includes(PANEL_SHORT_ID)) return true;
    if (!state.pinned.includes(PANEL_SHORT_ID)) return false;
    return state.visible.length === 0 || state.visible.includes(PANEL_SHORT_ID);
  }
  window.__ModuleLoader__.load({
    id: "dsh-sessions",
    factory: (require2) => {
      const module = { exports: {} };
      const exports = module.exports;
      const React = require2("react");
      const h = React.createElement;
      const { createPortal } = require2("react-dom");
      const hooks = {
        draft: null,
        touched: false,
        update: null,
        reserveProgress: null,
        onboarding: null,
        // Компонент кнопок в подвале панели: подставляется в apply, чтобы
        // headless-тесты могли отрисовать его без настоящего слота.
        footerActions: null
      };
      const runtime = makeRuntime({ h, React, createPortal, require: require2 });
      const StartupBanner = makeStartupBanner({ h, React, createPortal });
      const ContextMeter = makeContextMeter({ h, React });
      const { S, store, labels, sessions, profile, rules, modes, deleteClient, icons, actions } = runtime;
      const { CollapsedItem } = runtime;
      function apply(ctx) {
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), "dsh-sync: card dictionaries");
        try {
          ctx.effect(() => {
            const style = document.createElement("style");
            style.textContent = BASE_CSS;
            document.head.appendChild(style);
            return () => style.remove();
          }, "dsh-sync: styles");
        } catch (error) {
          console.error("[dsh-sync] анимация недоступна:", error);
        }
        const publish = store.publish;
        hooks.onboarding = actions.onboarding;
        let detailState = "не зарегистрирована";
        try {
          ctx.effect(() => {
            let stopped = false;
            let timer;
            const tick = async () => {
              if (stopped) return;
              await actions.refresh();
              if (stopped) return;
              timer = setTimeout(() => void tick(), 3e4);
              timer?.unref?.();
            };
            void tick();
            return () => {
              stopped = true;
              clearTimeout(timer);
            };
          }, "dsh-sync: состояние для панели");
        } catch (error) {
          console.error("[dsh-sync] опрос состояния недоступен:", error);
        }
        const shell = makeShell({ h, React, S, t, refresh: actions.refresh, CollapsedItem, labels });
        let SyncCardImpl = null;
        const SyncCardSlot = (props) => SyncCardImpl ? h(SyncCardImpl, props) : null;
        const ConflictsSlot = (props) => h(sections.ConflictsSection, props);
        const { SyncCard, ReserveProgress } = makeSyncCard({
          h,
          React,
          S,
          CollapsedItem,
          useSnapshot: store.useSnapshot,
          themeScheme: runtime.themeScheme,
          lastErrorLine: sessions.lastErrorLine,
          outboxCount: sessions.outboxCount,
          SessionGroupsCounter: sessions.SessionGroupsCounter,
          ProfileLayerSection: profile.ProfileLayerSection,
          SessionModesSection: modes.SessionModesSection,
          SessionRulesPanel: rules.SessionRulesPanel,
          Card: shell.Card,
          Collapsible: shell.Collapsible,
          PlanBucket: shell.PlanBucket,
          ReserveStatusBadge: shell.ReserveStatusBadge,
          SaveBadge: shell.SaveBadge,
          SaveRow: shell.SaveRow,
          SectionAccordion: shell.SectionAccordion,
          SyncProgress: shell.SyncProgress,
          ConflictsSection: ConflictsSlot,
          t,
          publish,
          refresh: actions.refresh,
          run: actions.run,
          runPlan: actions.runPlan,
          save: actions.save,
          setAutoSync: actions.setAutoSync,
          refreshOnboarding: actions.refreshOnboarding,
          runOnboardingAction: actions.runOnboardingAction,
          copyOnboardingCommand: actions.copyOnboardingCommand,
          labels,
          cardHooks: {
            draft: () => hooks.draft,
            touched: () => hooks.touched,
            update: () => hooks.update
          }
        });
        hooks.reserveProgress = ReserveProgress;
        const sections = makeSections({
          h,
          React,
          S,
          createPortal,
          t,
          useSnapshot: store.useSnapshot,
          run: actions.run,
          runPlan: actions.runPlan,
          cancelRun: actions.cancelRun,
          resolveConflict: actions.resolveConflict,
          publish,
          refresh: actions.refresh,
          SyncCard: SyncCardSlot,
          SyncPageHeader: shell.SyncPageHeader,
          ProgressRow: shell.ProgressRow,
          BrowserSettingsBridge: profile.BrowserSettingsBridge,
          SessionRulesDialogHost: rules.SessionRulesDialogHost,
          labels
        });
        SyncCardImpl = SyncCard;
        const { SyncPanel, SyncSidebarIcon, SyncHeaderBadge, DetailSection, SyncFooterActions } = sections;
        const { ErrorBoundary } = shell;
        const { SessionSyncIndicator } = sessions;
        const { SessionMenuItems } = rules;
        const { SessionModeToggle } = modes;
        hooks.footerActions = SyncFooterActions;
        try {
          ctx.slots.inject("main", () => {
            const SafePanel = () => h(ErrorBoundary, null, h(SyncPanel));
            ctx.slots.register({ name: "main", key: PANEL_ID }, SafePanel);
            for (const key of LEGACY_PANEL_KEYS) ctx.slots.register({ name: "main", key }, SafePanel);
          });
        } catch (error) {
          console.error("[dsh-sync] страница панели недоступна:", error);
        }
        let disposePanelRow = null;
        const unregisterPanelRow = () => {
          const dispose = disposePanelRow;
          disposePanelRow = null;
          if (typeof dispose !== "function") return;
          try {
            dispose();
          } catch (error) {
            console.error("[dsh-sync] не удалось снять строку левой панели:", error);
          }
        };
        const registerPanelRow = () => {
          if (disposePanelRow !== null) return;
          try {
            const dispose = ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
              name: "sidebar.panellist",
              id: PANEL_ID,
              order: PANEL_ORDER,
              label: () => "Синхронизация сессий",
              locale: NS
            }, SyncSidebarIcon));
            disposePanelRow = typeof dispose === "function" ? dispose : () => {
            };
          } catch (error) {
            console.error("[dsh-sync] пункт в левой панели недоступен:", error);
          }
        };
        const syncPanelRow = () => {
          if (isPanelPinned()) registerPanelRow();
          else unregisterPanelRow();
        };
        syncPanelRow();
        const onPanelsChanged = () => syncPanelRow();
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
          window.addEventListener(PANELS_CHANGED_EVENT, onPanelsChanged);
        }
        if (typeof ctx.effect === "function") {
          ctx.effect(() => () => {
            if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
              window.removeEventListener(PANELS_CHANGED_EVENT, onPanelsChanged);
            }
            unregisterPanelRow();
          }, "dsh-sync: panel row");
        }
        try {
          ctx.slots.inject("shell.overlay", () => ctx.slots.register({
            name: "shell.overlay",
            id: "dsh-sync.startup",
            order: 200
          }, StartupBanner));
        } catch (error) {
          console.error("[dsh-sync] плашка стартовой сверки недоступна:", error);
        }
        try {
          ctx.slots.inject("sidebar.session.row.leading", () => ctx.slots.register({
            name: "sidebar.session.row.leading",
            id: "dsh-sync",
            order: 60
          }, SessionSyncIndicator));
        } catch (error) {
          console.error("[dsh-sync] индикатор в списке сессий недоступен:", error);
        }
        try {
          ctx.slots.inject("sidebar.workspaces.session.menu.item", () => ctx.slots.register({
            name: "sidebar.workspaces.session.menu.item",
            id: "dsh-sync.session-mode",
            order: 55
          }, SessionMenuItems));
        } catch (error) {
          console.error("[dsh-sync] пункт меню сессии недоступен:", error);
        }
        try {
          ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
            name: "conversation.session.header.actions",
            id: "dsh-sync.mode",
            order: 35,
            locale: NS,
            inject: (sessionId) => ({ sessionId: String(sessionId ?? "") })
          }, SessionModeToggle));
        } catch (error) {
          console.error("[dsh-sync] переключатель режима в шапке сессии недоступен:", error);
        }
        try {
          ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
            name: "conversation.composer.dock",
            id: "dsh-sync-header",
            order: 80
          }, SyncHeaderBadge));
        } catch (error) {
          console.error("[dsh-sync] плашка у поля ввода недоступна:", error);
        }
        try {
          ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
            name: "conversation.composer.dock",
            id: "dsh-sync-context",
            order: 82,
            inject: (sessionId) => ({ sessionId: String(sessionId ?? "") })
          }, ContextMeter));
        } catch (error) {
          console.error("[dsh-sync] индикатор контекста недоступен:", error);
        }
        try {
          ctx.slots.inject("plugins.detail.section", () => ctx.slots.register({
            name: "plugins.detail.section",
            id: "dsh-sync-detail",
            order: 50,
            locale: NS
          }, DetailSection));
          detailState = "зарегистрирована";
        } catch (error) {
          detailState = "ошибка: " + String(error?.message ?? error).slice(0, 120);
          console.error("[dsh-sync] секция на странице плагина недоступна:", error);
        }
      }
      exports.apply = (ctx) => {
        apply(ctx);
        try {
          deleteClient.apply(ctx);
        } catch (error) {
          console.error("[dsh-sessions] удаление сессий недоступно:", error);
        }
      };
      exports.inject = ["slots", "locale"];
      exports.NS = NS;
      exports.__test = makeTestApi({ store, hooks, labels, sessions, rules, modes, icons, deleteClient, actions });
      return module.exports;
    }
  });
})();
