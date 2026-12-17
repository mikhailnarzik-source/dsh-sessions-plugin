/**
 * Встроенный плагин удаления сессий (бывшая изолированная IIFE deleteClient).
 * Часть браузерной половины dsh-sessions (Task 6, фаза 4).
 *
 * Полная изоляция: свой React через loader-require, свой portal, свои иконки и
 * примитивы. Сбой синхронизации не мешает удалению и наоборот. Фабрика
 * возвращает тот же объект, что и прежняя IIFE: { inject, apply, __test }.
 *
 * Сборка: node tools/build-client.mjs — client.js править вручную нельзя.
 */
import { makeIcons } from './icons.mjs';
import { makePrimitives } from './primitives.mjs';
import { normalizeDeletionResult, deletionOutcomeTitle, layerStatusLabel } from './deletion-result.mjs';

export function createDeletePlugin(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'sessionDelete'
    /** Host routes registered by index.js. */
    const INSPECT_PATH = '/api/session-delete/inspect'
    const DELETE_PATH = '/api/session-delete/delete'
    const STATUS_PATH = '/api/session-delete/status'
    const BACKGROUND_STORAGE_KEY = 'dsh-session-delete:background:v1'
    const BACKGROUND_POLL_MS = 1_500
    /** Word the user must type before the last button enables. */
    const CONFIRM_WORD = 'delete'
    /** Private class prefix; never collides with host class names. */
    const P = 'dshsd'
    // Иконки и примитивы — свои: те же фабрики, что у хоста, но созданные
    // внутри плагина удаления, без замыкания на index.mjs.
    const icons = makeIcons(h)
    const primitives = makePrimitives({ h, createPortal, React, prefix: P, CloseIcon: icons.CloseIcon })
    const { Button, Modal, RelatedList, FilesList } = primitives
    const { TrashIcon, WarningIcon } = icons

    const en = {
      'menu.delete': 'Delete session',
      'dialog.title': 'Delete session?',
      'dialog.question': 'Are you sure you want to delete this session?',
      'dialog.detail': 'The conversation history, its projection cache and its workspace entry are removed permanently. Project files on disk are kept unless you choose to delete them in the next step.',
      'dialog.checking': 'Checking linked sessions and files…',
      'dialog.confirmTitle': 'Confirm deletion',
      'dialog.confirmDetail': 'Session "{title}" will be deleted permanently. This action cannot be undone.',
      'dialog.confirmDetailUntitled': 'This session will be deleted permanently. This action cannot be undone.',
      'dialog.typeWord': 'Type {word} in the field below, then press Yes.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Deleting…',
      'dialog.yes': 'Yes',
      'dialog.no': 'No',
      'dialog.close': 'Close',
      'related.title': 'Session is linked to other sessions',
      'related.desc': 'Linked sessions: {count}. Descendant sessions are deleted with this one.',
      'related.note': 'Review the linked sessions before continuing.',
      'related.children': 'Subagent sessions will be deleted together with this one: {count}. They cannot be restored.',
      'related.show': 'Show the list ({count})',
      'related.parent': 'parent session',
      'related.child': 'child session',
      'related.running': 'running',
      'related.untitled': 'Untitled session',
      'files.checkbox': 'Also delete the files this session created, without a copy ({count})',
      'files.show': 'Show the paths ({count})',
      'files.risk': 'The created files will be deleted from disk without a copy and cannot be recovered.',
      'files.protected': 'Existing modified files ({count}) are left in place — they are project sources.',
      'session.liveNote': 'This session is open right now. It will be closed as part of the deletion.',
      'session.runningNote': 'This session is generating a reply. It will be stopped and closed as part of the deletion.',
      'error.active': 'The session could not be closed. Try again.',
      'error.notFound': 'This session no longer exists.',
      'error.invalid': 'The request was rejected.',
      'error.network': 'The request failed. Nothing was deleted.',
      'error.generic': 'Operation failed: {message}',
      'dialog.warning': 'Deletion is permanent: the session disappears from this device, the shared repository and backups, and cannot be restored. Old commits may remain in Git history.',
      'result.partial': 'The deletion was not completed everywhere. Check the layers below and press Retry — the remaining copies will be deleted.',
      'result.failed': 'The deletion did not finish. Check the layers below and press Retry.',
      'result.title.done': 'Deleted permanently',
      'result.title.partial': 'Deletion not finished',
      'result.title.failed': 'Deletion failed',
      'result.title.already': 'Already deleted',
      'result.doneDescription': 'Deletion complete. The layers below show what happened.',
      'background.running': 'Deleting the session in the background — you can keep working',
      'background.runningTitle': 'Deleting “{title}” in the background — you can keep working',
      'background.hint': 'The result window will open automatically.',
      'result.retry': 'Retry',
      'result.job': 'Job: {id}',
      'result.layers': 'What happened',
      'result.already': 'Already deleted',
      'result.layerStatus.done': 'done',
      'result.layerStatus.pending': 'not finished',
      'result.layerStatus.failed': 'error',
      'result.layerStatus.skipped': 'skipped',
      'result.layerStatus.queued': 'in background',
}

    const ru = {
      'menu.delete': 'Удалить сессию',
      'dialog.title': 'Удалить сессию?',
      'dialog.question': 'Вы точно хотите удалить данную сессию?',
      'dialog.detail': 'История переписки, кэш проекций и запись в списке workspace будут удалены безвозвратно. Файлы проекта на диске останутся, если не отметить их удаление на следующем шаге.',
      'dialog.checking': 'Проверка связанных сессий и файлов…',
      'dialog.confirmTitle': 'Подтверждение удаления',
      'dialog.confirmDetail': 'Сессия «{title}» будет удалена безвозвратно. Это действие нельзя отменить.',
      'dialog.confirmDetailUntitled': 'Сессия будет удалена безвозвратно. Это действие нельзя отменить.',
      'dialog.typeWord': 'Введите слово {word} в поле ниже и нажмите «Да».',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Удаление…',
      'dialog.yes': 'Да',
      'dialog.no': 'Нет',
      'dialog.close': 'Закрыть',
      'related.title': 'Сессия связана с другими',
      'related.desc': 'Связанных сессий: {count}. Дочерние сессии будут удалены вместе с этой.',
      'related.note': 'Проверьте список связанных сессий, прежде чем продолжать.',
      'related.children': 'Вместе с этой сессией будут удалены субагенты: {count}. Восстановить их будет нельзя.',
      'related.show': 'Показать список ({count})',
      'related.parent': 'родительская сессия',
      'related.child': 'дочерняя сессия',
      'related.running': 'активна',
      'related.untitled': 'Сессия без названия',
      'files.checkbox': 'Также удалить файлы, созданные этой сессией, без копии ({count})',
      'files.show': 'Показать пути ({count})',
      'files.risk': 'Созданные файлы будут удалены с диска без копии — восстановить их будет нельзя.',
      'files.protected': 'Изменённые существующие файлы ({count}) не удаляются — это исходники проекта.',
      'session.liveNote': 'Сессия открыта прямо сейчас. При удалении она будет закрыта.',
      'session.runningNote': 'Сессия сейчас генерирует ответ. При удалении она будет остановлена и закрыта.',
      'error.active': 'Не удалось закрыть сессию. Попробуйте ещё раз.',
      'error.notFound': 'Сессии уже не существует.',
      'error.invalid': 'Запрос отклонён.',
      'error.network': 'Не удалось выполнить запрос. Ничего не удалено.',
      'error.generic': 'Не удалось выполнить: {message}',
      'dialog.warning': 'Удаление необратимо: сессия исчезнет с этого устройства, из общего репозитория и из резервных копий, восстановить её будет нельзя. В истории Git могут остаться старые коммиты.',
      'result.partial': 'Удаление выполнено не везде. Проверьте слои ниже и нажмите «Повторить» — оставшиеся копии будут удалены.',
      'result.failed': 'Удаление не завершено. Проверьте слои ниже и нажмите «Повторить».',
      'result.title.done': 'Удалено навсегда',
      'result.title.partial': 'Удаление не завершено',
      'result.title.failed': 'Удалить не удалось',
      'result.title.already': 'Уже удалено',
      'result.doneDescription': 'Удаление завершено. Слои ниже показывают, что именно произошло.',
      'background.running': 'Удаление сессии идёт в фоне — можно продолжать работу',
      'background.runningTitle': 'Удаление «{title}» идёт в фоне — можно продолжать работу',
      'background.hint': 'Окно с результатом откроется автоматически.',
      'result.retry': 'Повторить',
      'result.job': 'Задание: {id}',
      'result.layers': 'Что произошло',
      'result.already': 'Уже удалено',
      'result.layerStatus.done': 'готово',
      'result.layerStatus.pending': 'не завершено',
      'result.layerStatus.failed': 'ошибка',
      'result.layerStatus.skipped': 'пропущено',
      'result.layerStatus.queued': 'в фоне',
}

    const de = {
      'menu.delete': 'Sitzung löschen',
      'dialog.title': 'Sitzung löschen?',
      'dialog.question': 'Möchten Sie diese Sitzung wirklich löschen?',
      'dialog.detail': 'Verlauf, Projektions-Cache und Workspace-Eintrag werden entfernt. Projektdateien auf der Festplatte bleiben erhalten, sofern Sie im nächsten Schritt nicht deren Löschung wählen.',
      'dialog.checking': 'Verknüpfte Sitzungen und Dateien werden geprüft…',
      'dialog.confirmTitle': 'Löschen bestätigen',
      'dialog.confirmDetail': 'Sitzung „{title}“ wird endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.',
      'dialog.confirmDetailUntitled': 'Diese Sitzung wird endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.',
      'dialog.typeWord': 'Geben Sie {word} im Feld unten ein und drücken Sie dann Ja.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Wird gelöscht…',
      'dialog.yes': 'Ja',
      'dialog.no': 'Nein',
      'dialog.close': 'Schließen',
      'related.title': 'Sitzung ist mit anderen Sitzungen verknüpft',
      'related.desc': 'Verknüpfte Sitzungen: {count}. Untergeordnete Sitzungen werden mit dieser gelöscht.',
      'related.note': 'Prüfen Sie die verknüpften Sitzungen, bevor Sie fortfahren.',
      'related.children': 'Untergeordnete Sitzungen werden mit dieser gelöscht: {count}. Sie können nicht wiederhergestellt werden.',
      'related.show': 'Liste anzeigen ({count})',
      'related.parent': 'übergeordnete Sitzung',
      'related.child': 'untergeordnete Sitzung',
      'related.running': 'aktiv',
      'related.untitled': 'Unbenannte Sitzung',
      'files.checkbox': 'Auch die von dieser Sitzung erstellten Dateien löschen ({count})',
      'files.show': 'Pfade anzeigen ({count})',
      'files.risk': 'Die erstellten Dateien werden ohne Sicherung von der Festplatte entfernt und können nicht wiederhergestellt werden.',
      'files.protected': 'Geänderte vorhandene Dateien ({count}) bleiben erhalten — es sind Projektquellen.',
      'session.liveNote': 'Diese Sitzung ist gerade geöffnet. Sie wird beim Löschen geschlossen.',
      'session.runningNote': 'Diese Sitzung erzeugt gerade eine Antwort. Sie wird beim Löschen beendet und geschlossen.',
      'error.active': 'Die Sitzung konnte nicht geschlossen werden. Versuchen Sie es erneut.',
      'error.notFound': 'Diese Sitzung existiert nicht mehr.',
      'error.invalid': 'Die Anfrage wurde abgelehnt.',
      'error.network': 'Die Anfrage ist fehlgeschlagen. Es wurde nichts gelöscht.',
      'error.generic': 'Vorgang fehlgeschlagen: {message}',
    }

    const es = {
      'menu.delete': 'Eliminar sesión',
      'dialog.title': '¿Eliminar sesión?',
      'dialog.question': '¿Seguro que quiere eliminar esta sesión?',
      'dialog.detail': 'Se eliminarán el historial, la caché de proyecciones y la entrada del espacio de trabajo. Los archivos del proyecto en disco se conservan salvo que elija eliminarlos en el siguiente paso.',
      'dialog.checking': 'Comprobando sesiones vinculadas y archivos…',
      'dialog.confirmTitle': 'Confirmar eliminación',
      'dialog.confirmDetail': 'La sesión «{title}» se eliminará de forma permanente. Esta acción no se puede deshacer.',
      'dialog.confirmDetailUntitled': 'Esta sesión se eliminará de forma permanente. Esta acción no se puede deshacer.',
      'dialog.typeWord': 'Escriba {word} en el campo y pulse Sí.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Eliminando…',
      'dialog.yes': 'Sí',
      'dialog.no': 'No',
      'dialog.close': 'Cerrar',
      'related.title': 'La sesión está vinculada a otras sesiones',
      'related.desc': 'Sesiones vinculadas: {count}. Las sesiones descendientes se eliminarán con esta.',
      'related.note': 'Revise las sesiones vinculadas antes de continuar.',
      'related.children': 'Las sesiones secundarias se eliminarán junto con esta: {count}. No se podrán recuperar.',
      'related.show': 'Mostrar la lista ({count})',
      'related.parent': 'sesión principal',
      'related.child': 'sesión secundaria',
      'related.running': 'activa',
      'related.untitled': 'Sesión sin título',
      'files.checkbox': 'Eliminar también los archivos creados por esta sesión ({count})',
      'files.show': 'Mostrar las rutas ({count})',
      'files.risk': 'Los archivos creados se eliminarán del disco sin copia y no se podrán recuperar.',
      'files.protected': 'Los archivos existentes modificados ({count}) no se eliminan: son fuentes del proyecto.',
      'session.liveNote': 'Esta sesión está abierta ahora mismo. Se cerrará al eliminarla.',
      'session.runningNote': 'Esta sesión está generando una respuesta. Se detendrá y se cerrará al eliminarla.',
      'error.active': 'No se pudo cerrar la sesión. Inténtelo de nuevo.',
      'error.notFound': 'Esta sesión ya no existe.',
      'error.invalid': 'La solicitud fue rechazada.',
      'error.network': 'La solicitud falló. No se eliminó nada.',
      'error.generic': 'La operación falló: {message}',
    }

    const fr = {
      'menu.delete': 'Supprimer la session',
      'dialog.title': 'Supprimer la session ?',
      'dialog.question': 'Voulez-vous vraiment supprimer cette session ?',
      'dialog.detail': 'L’historique, le cache de projections et l’entrée d’espace de travail seront supprimés. Les fichiers du projet sur le disque sont conservés, sauf si vous choisissez de les supprimer à l’étape suivante.',
      'dialog.checking': 'Vérification des sessions liées et des fichiers…',
      'dialog.confirmTitle': 'Confirmer la suppression',
      'dialog.confirmDetail': 'La session « {title} » sera définitivement supprimée. Cette action est irréversible.',
      'dialog.confirmDetailUntitled': 'Cette session sera définitivement supprimée. Cette action est irréversible.',
      'dialog.typeWord': 'Saisissez {word} dans le champ ci-dessous, puis appuyez sur Oui.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Suppression…',
      'dialog.yes': 'Oui',
      'dialog.no': 'Non',
      'dialog.close': 'Fermer',
      'related.title': 'La session est liée à d’autres sessions',
      'related.desc': 'Sessions liées : {count}. Les sessions descendantes seront supprimées avec celle-ci.',
      'related.note': 'Vérifiez les sessions liées avant de continuer.',
      'related.children': 'Les sessions enfants seront supprimées avec celle-ci : {count}. Elles ne pourront pas être récupérées.',
      'related.show': 'Afficher la liste ({count})',
      'related.parent': 'session parente',
      'related.child': 'session enfant',
      'related.running': 'en cours',
      'related.untitled': 'Session sans titre',
      'files.checkbox': 'Supprimer aussi les fichiers créés par cette session ({count})',
      'files.show': 'Afficher les chemins ({count})',
      'files.risk': 'Les fichiers créés seront supprimés du disque sans copie et ne pourront pas être récupérés.',
      'files.protected': 'Les fichiers existants modifiés ({count}) ne sont pas supprimés : ce sont des sources du projet.',
      'session.liveNote': 'Cette session est actuellement ouverte. Elle sera fermée lors de la suppression.',
      'session.runningNote': 'Cette session génère une réponse. Elle sera arrêtée et fermée lors de la suppression.',
      'error.active': 'Impossible de fermer la session. Réessayez.',
      'error.notFound': 'Cette session n’existe plus.',
      'error.invalid': 'La requête a été refusée.',
      'error.network': 'La requête a échoué. Rien n’a été supprimé.',
      'error.generic': 'Échec de l’opération : {message}',
    }

    const ja = {
      'menu.delete': 'セッションを削除',
      'dialog.title': 'セッションを削除しますか？',
      'dialog.question': 'このセッションを本当に削除しますか？',
      'dialog.detail': '会話履歴、プロジェクションキャッシュ、ワークスペースの登録を削除します。次の手順で選択しない限り、ディスク上のプロジェクトファイルは残ります。',
      'dialog.checking': '関連するセッションとファイルを確認しています…',
      'dialog.confirmTitle': '削除の確認',
      'dialog.confirmDetail': 'セッション「{title}」は完全に削除されます。この操作は元に戻せません。',
      'dialog.confirmDetailUntitled': 'このセッションは完全に削除されます。この操作は元に戻せません。',
      'dialog.typeWord': '下の欄に {word} と入力してから「はい」を押してください。',
      'dialog.placeholder': 'delete',
      'dialog.deleting': '削除しています…',
      'dialog.yes': 'はい',
      'dialog.no': 'いいえ',
      'dialog.close': '閉じる',
      'related.title': 'セッションは他のセッションと関連しています',
      'related.desc': '関連するセッション: {count}。子セッションも一緒に削除されます。',
      'related.note': '続行する前に関連するセッションを確認してください。',
      'related.children': 'このセッションと一緒に子セッションが削除されます: {count}。復元することはできません。',
      'related.show': '一覧を表示 ({count})',
      'related.parent': '親セッション',
      'related.child': '子セッション',
      'related.running': '実行中',
      'related.untitled': '無題のセッション',
      'files.checkbox': 'このセッションが作成したファイルも削除する ({count})',
      'files.show': 'パスを表示 ({count})',
      'files.risk': '作成されたファイルはコピーなしでディスクから削除され、復元できなくなります。',
      'files.protected': '変更された既存ファイル（{count}）は削除されません。プロジェクトのソースです。',
      'session.liveNote': 'このセッションは現在開かれています。削除時に閉じられます。',
      'session.runningNote': 'このセッションは応答を生成中です。削除時に停止して閉じます。',
      'error.active': 'セッションを閉じられませんでした。もう一度お試しください。',
      'error.notFound': 'このセッションはもう存在しません。',
      'error.invalid': 'リクエストは拒否されました。',
      'error.network': 'リクエストに失敗しました。何も削除されていません。',
      'error.generic': '操作に失敗しました: {message}',
    }

    const pt = {
      'menu.delete': 'Excluir sessão',
      'dialog.title': 'Excluir sessão?',
      'dialog.question': 'Tem certeza de que deseja excluir esta sessão?',
      'dialog.detail': 'O histórico, o cache de projeções e o registro no workspace serão removidos. Os arquivos do projeto no disco são mantidos, a menos que você escolha excluí-los na próxima etapa.',
      'dialog.checking': 'Verificando sessões vinculadas e arquivos…',
      'dialog.confirmTitle': 'Confirmar exclusão',
      'dialog.confirmDetail': 'A sessão «{title}» será excluída permanentemente. Esta ação não pode ser desfeita.',
      'dialog.confirmDetailUntitled': 'Esta sessão será excluída permanentemente. Esta ação não pode ser desfeita.',
      'dialog.typeWord': 'Digite {word} no campo abaixo e pressione Sim.',
      'dialog.placeholder': 'delete',
      'dialog.deleting': 'Excluindo…',
      'dialog.yes': 'Sim',
      'dialog.no': 'Não',
      'dialog.close': 'Fechar',
      'related.title': 'A sessão está vinculada a outras sessões',
      'related.desc': 'Sessões vinculadas: {count}. As sessões descendentes serão excluídas junto com esta.',
      'related.note': 'Revise as sessões vinculadas antes de continuar.',
      'related.children': 'As sessões filhas serão excluídas junto com esta: {count}. Não será possível restaurá-las.',
      'related.show': 'Mostrar a lista ({count})',
      'related.parent': 'sessão pai',
      'related.child': 'sessão filha',
      'related.running': 'em execução',
      'related.untitled': 'Sessão sem título',
      'files.checkbox': 'Excluir também os arquivos criados por esta sessão ({count})',
      'files.show': 'Mostrar os caminhos ({count})',
      'files.risk': 'Os arquivos criados serão removidos do disco sem cópia e não poderão ser recuperados.',
      'files.protected': 'Os arquivos existentes modificados ({count}) não são removidos — são fontes do projeto.',
      'session.liveNote': 'Esta sessão está aberta agora. Ela será fechada ao ser excluída.',
      'session.runningNote': 'Esta sessão está gerando uma resposta. Ela será interrompida e fechada ao ser excluída.',
      'error.active': 'Não foi possível fechar a sessão. Tente novamente.',
      'error.notFound': 'Esta sessão não existe mais.',
      'error.invalid': 'A solicitação foi recusada.',
      'error.network': 'A solicitação falhou. Nada foi excluído.',
      'error.generic': 'Falha na operação: {message}',
    }

    const zh = {
      'menu.delete': '删除会话',
      'dialog.title': '删除会话？',
      'dialog.question': '您确定要删除此会话吗？',
      'dialog.detail': '将删除对话历史、投影缓存和工作区记录。除非在下一步选择，磁盘上的项目文件会保留。',
      'dialog.checking': '正在检查关联会话和文件…',
      'dialog.confirmTitle': '确认删除',
      'dialog.confirmDetail': '会话“{title}”将被永久删除。此操作无法撤销。',
      'dialog.confirmDetailUntitled': '此会话将被永久删除。此操作无法撤销。',
      'dialog.typeWord': '在下方输入 {word}，然后点击“是”。',
      'dialog.placeholder': 'delete',
      'dialog.deleting': '正在删除…',
      'dialog.yes': '是',
      'dialog.no': '否',
      'dialog.close': '关闭',
      'related.title': '会话与其他会话相关联',
      'related.desc': '关联会话：{count}。子会话也将随之删除。',
      'related.note': '继续前请检查关联会话。',
      'related.children': '将随此会话一起删除子会话: {count}。无法恢复。',
      'related.show': '显示列表（{count}）',
      'related.parent': '父会话',
      'related.child': '子会话',
      'related.running': '运行中',
      'related.untitled': '未命名会话',
      'files.checkbox': '同时删除此会话创建的文件（{count}）',
      'files.show': '显示路径（{count}）',
      'files.risk': '创建的文件将从磁盘删除且不保留副本，无法恢复。',
      'files.protected': '已修改的现有文件（{count}）不会被删除——它们是项目源代码。',
      'session.liveNote': '此会话当前已打开，删除时会被关闭。',
      'session.runningNote': '此会话正在生成回复，删除时会被停止并关闭。',
      'error.active': '无法关闭会话。请重试。',
      'error.notFound': '此会话已不存在。',
      'error.invalid': '请求被拒绝。',
      'error.network': '请求失败，未删除任何内容。',
      'error.generic': '操作失败：{message}',
    }

    const dictionaries = { en, ru, de, es, fr, ja, pt, zh }
    // Новые ключи итога удаления есть в en/ru; остальным языкам временно
    // подставляем английские подписи, чтобы не показывать сырые ключи.
    for (const dictionary of [de, es, fr, ja, pt, zh]) {
      for (const key of Object.keys(en)) {
        if (key.startsWith('result.') && dictionary[key] === undefined) dictionary[key] = en[key]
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
`

    /* ---------------------------------------------------------------- state */

    let pluginCtx = null
    let translate = (key) => key
    // Итог регистрации секции страницы плагина: показываем в карточке списка.
    let detailState = 'не регистрировали'

    function readStoredBackground() {
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(BACKGROUND_STORAGE_KEY) : null
        if (raw === null || raw === '') return null
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return null
        const jobId = typeof parsed.jobId === 'string' ? parsed.jobId : ''
        const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : ''
        if (jobId === '' || sessionId === '') return null
        return {
          jobId,
          sessionId,
          title: typeof parsed.title === 'string' ? parsed.title : '',
          deleteFiles: parsed.deleteFiles === true,
          startedAt: Number(parsed.startedAt) || Date.now(),
        }
      } catch {
        return null
      }
    }

    function saveBackground(background) {
      try {
        if (typeof localStorage === 'undefined') return
        if (background === null || background === undefined) localStorage.removeItem(BACKGROUND_STORAGE_KEY)
        else localStorage.setItem(BACKGROUND_STORAGE_KEY, JSON.stringify(background))
      } catch { /* localStorage can be unavailable или переполнен */ }
    }

    const initialState = {
      open: false,
      step: 'confirm',
      target: null,
      info: null,
      draft: '',
      busy: false,
      error: null,
      deleteFiles: false,
      result: null,
      relatedOpen: false,
      filesOpen: false,
      background: null,
    }

    let state = { ...initialState, background: readStoredBackground() }
    const listeners = new Set()
    let backgroundTimer = null
    let backgroundPollBusy = false

    function getState() {
      return state
    }

    function patch(next) {
      state = { ...state, ...next }
      if (Object.prototype.hasOwnProperty.call(next, 'background')) saveBackground(state.background)
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch (error) {
          console.error('[session-delete] state listener failed:', error)
        }
      }
    }

    function subscribeState(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }

    function usePluginStateSync() {
      return React.useSyncExternalStore(subscribeState, getState, getState)
    }

    function usePluginStateLegacy() {
      const [value, setValue] = React.useState(getState)
      React.useEffect(() => {
        setValue(getState())
        return subscribeState(() => setValue(getState()))
      }, [])
      return value
    }

    const usePluginState = typeof React.useSyncExternalStore === 'function'
      ? usePluginStateSync
      : usePluginStateLegacy

    /* -------------------------------------------------------------- actions */

    function openDialog(target) {
      patch({ ...initialState, open: true, target, background: state.background })
    }

    function closeDialog() {
      if (state.busy) return
      patch({ ...initialState, background: state.background })
    }

    function describeFailure(payload, status) {
      const code = payload !== null && typeof payload === 'object' && typeof payload.code === 'string' ? payload.code : ''
      if (code === 'session/active') return translate('error.active')
      if (code === 'session/not-found') return translate('error.notFound')
      if (code === 'request/invalid') return translate('error.invalid')
      const message = payload !== null && typeof payload === 'object' && typeof payload.message === 'string' && payload.message !== ''
        ? payload.message
        : `HTTP ${String(status)}`
      return translate('error.generic', { message })
    }

    async function postJson(endpoint, body, timeoutMs = 120_000) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        const payload = await response.json().catch(() => null)
        return { response, payload }
      } finally {
        clearTimeout(timer)
      }
    }

    function startBackgroundPolling() {
      if (state.background === null || state.background === undefined) return
      if (backgroundTimer !== null) return
      backgroundTimer = setInterval(() => { void pollBackground() }, BACKGROUND_POLL_MS)
      void pollBackground()
    }

    function stopBackgroundPolling() {
      if (backgroundTimer !== null) {
        clearInterval(backgroundTimer)
        backgroundTimer = null
      }
    }

    /** Опросить host о фоновом удалении; завершённый результат открыть окном. */
    async function pollBackground() {
      if (backgroundPollBusy) return
      const background = state.background
      if (background === null || background === undefined) {
        stopBackgroundPolling()
        return
      }
      backgroundPollBusy = true
      try {
        const { response, payload } = await postJson(STATUS_PATH, { jobId: background.jobId }, 20_000)
        // Пока шёл запрос, могли закрыть/заменить фон или уже показать итог.
        if (state.background === null || state.background.jobId !== background.jobId) return
        if (response.status === 404) {
          stopBackgroundPolling()
          const message = payload !== null && typeof payload === 'object' && typeof payload.message === 'string'
            ? payload.message
            : 'фоновая задача не найдена'
          patch({
            ...initialState,
            open: true,
            step: 'word',
            target: { sessionId: background.sessionId, displayTitle: background.title },
            deleteFiles: background.deleteFiles === true,
            draft: '',
            error: translate('error.generic', { message }),
            background: null,
          })
          return
        }
        if (response.ok && payload !== null && typeof payload === 'object' && payload.ok === true && payload.status === 'running') {
          const stage = typeof payload.stage === 'string' ? payload.stage : ''
          if (stage !== '' && stage !== background.stage) {
            patch({ background: { ...background, stage } })
          }
          return
        }
        if (response.ok && payload !== null && typeof payload === 'object' && payload.ok === true
          && payload.status === 'done' && payload.result !== null && typeof payload.result === 'object') {
          stopBackgroundPolling()
          refreshSessions()
          const result = payload.result
          patch({
            ...initialState,
            open: true,
            step: 'result',
            target: {
              sessionId: background.sessionId,
              displayTitle: background.title !== '' ? background.title : (typeof result.title === 'string' ? result.title : ''),
            },
            deleteFiles: background.deleteFiles === true,
            result,
            background: null,
          })
          return
        }
        console.warn('[session-delete] status request returned unexpected response:', response.status)
      } catch (error) {
        // Сеть/DSH перезапускается: продолжаем опрос, фоновая задача не теряется.
        console.warn('[session-delete] background status check failed:', error)
      } finally {
        backgroundPollBusy = false
      }
    }

    /** Step one: ask the Host what this deletion would touch. */
    async function startInspection() {
      const target = state.target
      if (target === null || state.busy) return
      patch({ busy: true, error: null })
      try {
        const { response, payload } = await postJson(INSPECT_PATH, { sessionId: target.sessionId })
        if (response.ok && payload !== null && payload.ok === true) {
          const related = Array.isArray(payload.related) ? payload.related : []
          patch({
            busy: false,
            info: payload,
            step: related.length > 0 ? 'related' : 'word',
            relatedOpen: false,
            filesOpen: false,
            deleteFiles: false,
            error: null,
          })
          return
        }
        patch({ busy: false, error: describeFailure(payload, response.status) })
      } catch (error) {
        console.error('[session-delete] inspect request failed:', error)
        patch({ busy: false, error: translate('error.network') })
      }
    }

    function newBackgroundJobId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return `bg-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
        }
      } catch { /* fall through to Math.random */ }
      return `bg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    }

    /** Last step: confirm the deletion. Modern host runs it in background. */
    async function confirmDelete() {
      const target = state.target
      if (target === null || state.busy) return
      const background = {
        jobId: newBackgroundJobId(),
        sessionId: target.sessionId,
        title: typeof target.displayTitle === 'string' ? target.displayTitle : '',
        deleteFiles: state.deleteFiles === true,
        startedAt: Date.now(),
      }
      patch({ busy: true, error: null, background })
      try {
        const { response, payload } = await postJson(DELETE_PATH, {
          sessionId: target.sessionId,
          confirm: CONFIRM_WORD,
          deleteFiles: state.deleteFiles === true,
          background: true,
          jobId: background.jobId,
          title: background.title,
        })
        if (response.ok && payload !== null && typeof payload === 'object' && payload.background === true) {
          // Host принял задачу: закрываем блокирующий диалог и продолжаем
          // работать. Окно результата откроет опрос статуса.
          const accepted = {
            ...background,
            ...(typeof payload.jobId === 'string' && payload.jobId !== '' ? { jobId: payload.jobId } : {}),
            ...(typeof payload.stage === 'string' && payload.stage !== '' ? { stage: payload.stage } : {}),
          }
          patch({ ...initialState, open: false, target: null, background: accepted })
          startBackgroundPolling()
          return
        }
        // Host отдаёт 200 и полный отчёт даже при ok:false/overall:partial
        // (например, недоступен резерв): показываем слои и «Повторить», а не
        // общую ошибку «HTTP 409».
        const isReport = payload !== null && typeof payload === 'object'
          && (payload.ok === true || (payload.layers !== undefined && payload.layers !== null && typeof payload.overall === 'string'))
        if (response.ok && isReport) {
          refreshSessions()
          const outcome = normalizeDeletionResult(payload)
          if (outcome.overall === 'done') {
            patch({ ...initialState, background: null })
            return
          }
          // partial/failed: показываем слои и даём «Повторить» тем же вызовом.
          patch({ busy: false, step: 'result', result: payload, error: null, background: null })
          return
        }
        // Даже при ошибке/частичном удалении хост мог уже убрать сессию из
        // workspace и локального стора — перечитываем список, чтобы строка не
        // осталась висеть в «Разгруппировано» как осиротевшая.
        refreshSessions()
        patch({ busy: false, background: null, error: describeFailure(payload, response.status) })
      } catch (error) {
        console.error('[session-delete] delete request failed:', error)
        refreshSessions()
        patch({ busy: false, background: null, error: translate('error.network') })
      }
    }

    /** Ask the Session Controller to re-read its durable list after a removal. */
    function refreshSessions() {
      if (pluginCtx === null) return
      const sessions = pluginCtx.get('sessions')
      if (sessions === undefined || sessions === null || typeof sessions.refresh !== 'function') return
      try {
        const pending = sessions.refresh()
        if (pending !== undefined && pending !== null && typeof pending.catch === 'function') {
          pending.catch((error) => console.warn('[session-delete] session list refresh failed:', error))
        }
      } catch (error) {
        console.warn('[session-delete] session list refresh failed:', error)
      }
    }


    /* -------------------------------------------------------------- entries */

    function SessionDeleteMenuItem(props) {
      const sessionId = props.sessionId
      const displayTitle = props.displayTitle ?? ''
      const [, setMenuOpen] = props.useMenuOpenState()
      return h('div', { className: `${P}-item-wrap` }, [
        h('div', { key: 'separator', className: `${P}-separator`, role: 'separator' }),
        h('button', {
          key: 'item',
          type: 'button',
          role: 'menuitem',
          className: `${P}-item ${P}-item-danger`,
          onClick: () => {
            setMenuOpen(false)
            openDialog({ sessionId, displayTitle })
          },
        }, [
          h('span', { key: 'icon', className: `${P}-item-icon` }, h(TrashIcon, { size: 14 })),
          h('span', { key: 'label', className: `${P}-item-label` }, translate('menu.delete')),
        ]),
      ])
    }

    function SessionDeleteDialog() {
      const current = usePluginState()
      const t = translate
      if (current.open !== true || current.target === null) {
        // Идёт фоновое удаление: небольшой неблокирующий индикатор можно
        // продолжать работать; по завершении окно результата откроется само.
        if (current.background === null || current.background === undefined) return null
        const background = current.background
        return h('div', {
          className: `${P}-bg`,
          role: 'status',
          'aria-live': 'polite',
          'data-background-job': background.jobId,
        }, [
          h('span', { key: 'text', className: `${P}-bg-text` },
            background.title !== ''
              ? t('background.runningTitle', { title: background.title })
              : t('background.running')),
          h('span', { key: 'hint', className: `${P}-bg-hint` }, t('background.hint')),
        ])
      }

      const target = current.target
      const info = current.info
      const related = info !== null && Array.isArray(info.related) ? info.related : []
      // Субагенты исчезнут вместе с родителем: их количество показываем в
      // подтверждении, чтобы удаление группы не было неожиданностью.
      const childrenCount = related.filter((row) => row?.relation === 'child').length
      const files = info !== null && Array.isArray(info.files) ? info.files : []
      // Изменённые существующие файлы хост не удаляет: это исходники проекта.
      const protectedFiles = info !== null && Array.isArray(info.protectedFiles) ? info.protectedFiles : []
      const busy = current.busy === true
      const typed = current.draft.trim().toLowerCase() === CONFIRM_WORD
      const outcome = current.result !== null && current.result !== undefined
        ? normalizeDeletionResult(current.result)
        : null
      const errorNode = current.error === null
        ? null
        : h('p', { key: 'error', className: `${P}-error`, role: 'alert' }, current.error)

      const close = () => {
        closeDialog()
      }

      let title
      let description
      let body
      let footer

      if (current.step === 'related') {
        title = t('related.title')
        description = t('related.desc', { count: String(related.length) })
        body = [
          h('p', { key: 'note', className: `${P}-note` }, t('related.note')),
          childrenCount > 0
            ? h('p', { key: 'children', className: `${P}-error` }, t('related.children', { count: String(childrenCount) }))
            : null,
          h(RelatedList, {
            key: 'related',
            rows: related,
            open: current.relatedOpen === true,
            onToggle: (open) => patch({ relatedOpen: open }),
            t,
          }),
          errorNode,
        ]
        footer = [
          h(Button, { key: 'no', variant: 'outline', disabled: busy, onClick: close }, t('dialog.no')),
          h(Button, {
            key: 'yes',
            variant: 'primary',
            disabled: busy,
            onClick: () => patch({ step: 'word', error: null }),
          }, t('dialog.yes')),
        ]
      } else if (current.step === 'result' && outcome !== null) {
        title = outcome.alreadyDeleted === true
          ? t('result.title.already')
          : outcome.overall === 'failed'
            ? t('result.title.failed')
            : outcome.overall === 'done'
              ? t('result.title.done')
              : t('result.title.partial')
        description = outcome.overall === 'failed'
          ? t('result.failed')
          : outcome.overall === 'done'
            ? t('result.doneDescription')
            : t('result.partial')
        body = [
          outcome.jobId !== ''
            ? h('p', { key: 'job', className: `${P}-status`, 'data-job-id': outcome.jobId }, t('result.job', { id: outcome.jobId }))
            : null,
          outcome.message !== ''
            ? h('p', { key: 'message', className: `${P}-status`, 'data-message': '' }, outcome.message)
            : null,
          h(
            'div',
            { key: 'layers', className: `${P}-layers`, 'data-overall': outcome.overall, 'aria-live': 'polite' },
            h('p', { className: `${P}-status` }, t('result.layers')),
            ...outcome.layers.map((layer) => h(
              'div',
              {
                key: layer.key,
                className: `${P}-layer`,
                'data-layer': layer.key,
                'data-status': layer.status,
              },
              [
                h('span', { key: 'icon', className: `${P}-layer-icon`, 'aria-hidden': 'true' }, layer.tone === 'ok' ? '✓' : layer.tone === 'error' ? '✕' : layer.tone === 'warn' ? '!' : '–'),
                h('span', { key: 'label', className: `${P}-layer-label` }, layer.label),
                h(
                  'span',
                  { key: 'status', className: `${P}-layer-status` },
                  `${t(`result.layerStatus.${layer.status}`) !== `result.layerStatus.${layer.status}` ? t(`result.layerStatus.${layer.status}`) : layer.statusLabel}${layer.count > 0 ? ` · ${layer.count}` : ''}${layer.pending.length > 0 ? ` · ещё ${layer.pending.length}` : ''}`,
                ),
                layer.error !== ''
                  ? h('span', { key: 'error', className: `${P}-layer-error` }, layer.error)
                  : null,
              ],
            )),
          ),
          errorNode,
          busy ? h('p', { key: 'status', className: `${P}-status`, role: 'status' }, t('dialog.deleting')) : null,
        ]
        footer = outcome.overall === 'done'
          ? [h(Button, { key: 'close', variant: 'outline', onClick: close }, t('dialog.close'))]
          : [
            h(Button, { key: 'no', variant: 'outline', disabled: busy, onClick: close }, t('dialog.no')),
            h(Button, {
              key: 'retry',
              variant: 'outline',
              danger: true,
              disabled: busy,
              onClick: () => { void confirmDelete() },
            }, t('result.retry')),
          ]
      } else if (current.step === 'word') {
        const sessionTitle = info !== null && info.session !== undefined && typeof info.session.title === 'string'
          ? info.session.title
          : ''
        const shownTitle = sessionTitle !== '' ? sessionTitle : (target.displayTitle ?? '')
        title = t('dialog.confirmTitle')
        description = shownTitle === '' ? t('dialog.confirmDetailUntitled') : t('dialog.confirmDetail', { title: shownTitle })
        body = [
          h('div', { key: 'warning', className: `${P}-warning` }, [
            h(WarningIcon, { key: 'icon', size: 18 }),
            h('p', { key: 'prompt' }, t('dialog.typeWord', { word: CONFIRM_WORD })),
          ]),
          // «Вместе с N субагентами»: у родителя в подтверждении видно, что
          // удаляется вся группа, а не одна сессия.
          childrenCount > 0
            ? h('p', { key: 'children', className: `${P}-error`, 'data-children': String(childrenCount) }, t('related.children', { count: String(childrenCount) }))
            : null,
          h('input', {
            key: 'field',
            type: 'text',
            className: `${P}-field`,
            value: current.draft,
            placeholder: t('dialog.placeholder'),
            autoComplete: 'off',
            autoCapitalize: 'off',
            autoCorrect: 'off',
            spellCheck: false,
            autoFocus: true,
            'data-modal-autofocus': true,
            disabled: busy,
            onChange: (event) => patch({ draft: event.target.value, error: null }),
            onKeyDown: (event) => {
              if (event.key !== 'Enter' || event.shiftKey) return
              event.preventDefault()
              if (current.draft.trim().toLowerCase() === CONFIRM_WORD && !busy) {
                void confirmDelete()
              }
            },
          }),
          info !== null && info.live === true
            ? h('p', { key: 'live', className: `${P}-note` }, info.running === true
              ? t('session.runningNote')
              : t('session.liveNote'))
            : null,
          h('p', { key: 'warning', className: `${P}-error`, role: 'note' }, t('dialog.warning')),
          files.length > 0 ? h('label', { key: 'check', className: `${P}-check` }, [
            h('input', {
              key: 'box',
              type: 'checkbox',
              checked: current.deleteFiles === true,
              disabled: busy,
              onChange: (event) => patch({ deleteFiles: event.target.checked }),
            }),
            h('span', { key: 'text' }, t('files.checkbox', { count: String(files.length) })),
          ]) : null,
          files.length > 0 ? h(FilesList, {
            key: 'files',
            files,
            open: current.filesOpen === true,
            onToggle: (open) => patch({ filesOpen: open }),
            t,
          }) : null,
          files.length > 0 && current.deleteFiles === true
            ? h('p', { key: 'risk', className: `${P}-note` }, t('files.risk'))
            : null,
          protectedFiles.length > 0
            ? h('p', {
                key: 'protected',
                className: `${P}-note`,
                'data-protected-files': String(protectedFiles.length),
              }, t('files.protected', { count: String(protectedFiles.length) }))
            : null,
          busy ? h('p', { key: 'status', className: `${P}-status`, role: 'status' }, t('dialog.deleting')) : null,
          errorNode,
        ]
        footer = [
          h(Button, { key: 'no', variant: 'outline', disabled: busy, onClick: close }, t('dialog.no')),
          current.error !== null
            ? h(Button, {
                key: 'retry',
                variant: 'outline',
                disabled: busy || !typed,
                onClick: () => { void confirmDelete() },
              }, t('result.retry'))
            : null,
          h(Button, {
            key: 'yes',
            variant: 'outline',
            danger: true,
            disabled: busy || !typed,
            onClick: () => {
              void confirmDelete()
            },
          }, t('dialog.yes')),
        ]
      } else {
        title = t('dialog.title')
        description = t('dialog.question')
        body = [
          h('p', { key: 'note', className: `${P}-note` }, t('dialog.detail')),
          busy ? h('p', { key: 'status', className: `${P}-status`, role: 'status' }, t('dialog.checking')) : null,
          errorNode,
        ]
        footer = [
          h(Button, { key: 'no', variant: 'outline', disabled: busy, onClick: close }, t('dialog.no')),
          h(Button, {
            key: 'yes',
            variant: 'primary',
            disabled: busy,
            onClick: () => {
              void startInspection()
            },
          }, t('dialog.yes')),
        ]
      }

      return h(Modal, {
        open: true,
        onClose: close,
        closeLabel: t('dialog.close'),
        title,
        description,
        footer,
        busy,
        // Диалог удаления — предупреждающий: role=alertdialog.
        role: 'alertdialog',
      }, body)
    }

    /* ---------------------------------------------------------------- apply */

    function apply(ctx) {
      pluginCtx = ctx
      translate = ctx.locale.bind(NS)

      for (const [locale, dictionary] of Object.entries(dictionaries)) {
        ctx.effect(() => ctx.locale.register(NS, locale, dictionary), `session-delete: ${locale} dictionary`)
      }

      /* Re-render open surfaces with the new language; `translate` reads it live. */
      ctx.effect(() => ctx.locale.subscribe(() => patch({})), 'session-delete: locale changes')

      ctx.effect(() => {
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-session-delete'
        tag.dataset.pluginCss = 'dsh-session-delete/client.css'
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => {
          tag.remove()
        }
      }, 'session-delete: styles')

      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'session-delete.delete',
        order: 500,
      }, SessionDeleteMenuItem))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-delete.dialog',
        order: 1000,
      }, SessionDeleteDialog))

      // После перезагрузки страницы/включения плагина незавершённое фоновое
      // удаление продолжает опрашиваться; при отключении таймер убирается.
      ctx.effect(() => {
        if (state.background !== null && state.background !== undefined) startBackgroundPolling()
        return () => stopBackgroundPolling()
      }, 'session-delete: background polling')
    }

      return {
        inject: ['slots', 'locale'],
        apply,
        // Крючок для headless-тестов диалога удаления: состояние и подсчёт
        // группы. На живое поведение не влияет.
        __test: {
          getState,
          setState: (next) => patch(next ?? {}),
          resetState: () => patch({ ...initialState }),
          pollBackground,
          stopBackgroundPolling,
          relatedChildren: (related) => (Array.isArray(related) ? related.filter((row) => row?.relation === 'child').length : 0),
          relatedSummary: (related) => {
            const rows = Array.isArray(related) ? related : [];
            return {
              total: rows.length,
              children: rows.filter((row) => row?.relation === 'child').length,
              parents: rows.filter((row) => row?.relation === 'parent').length,
            };
          },
        },
      };
}
