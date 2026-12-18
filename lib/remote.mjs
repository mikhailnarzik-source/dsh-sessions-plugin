/**
 * Два бэкенда хранения зеркала:
 *
 * - `git` — репозиторий (рабочее дерево считается производным: перед каждой
 *   операцией приводится к состоянию удалённой ветки, после — коммит и push);
 * - `folder` — обычная папка на диске (OneDrive, Syncthing, сетевой шар).
 *   Никакого git и бинарников: синхронизацией занимается клиент облака. Если
 *   задана `folderDir` (папка облака), зеркало копируется в локальный кеш
 *   `repoDir` и обратно.
 */
import { commitAndPush, ensureRepo, fetchRemote, setRemote, snapshotCommitAndPush } from './git.mjs'
import { createFolderBackend } from './folder.mjs'

export async function createRemote(config) {
  if (config.backend === 'folder') {
    if (typeof config.folderDir === 'string' && config.folderDir.trim() !== '') {
      return createFolderBackend(config)
    }
    return {
      kind: 'folder',
      async sync() {
        return true
      },
      async commit() {
        return { committed: false, pushed: false }
      },
      async compare() {
        return { local: 0, cloud: 0, differ: 0, onlyLocal: 0, onlyCloud: 0 }
      },
    }
  }

  await ensureRepo({ repoDir: config.repoDir, branch: config.branch })
  return {
    kind: 'git',
    async sync() {
      if (config.remote) {
        await setRemote(config.repoDir, config.remote)
        return fetchRemote(config.repoDir, config.branch)
      }
      return true
    },
    async commit(message, options = {}) {
      return snapshotCommitAndPush({ repoDir: config.repoDir, branch: config.branch, message, ...options })
    },
  }
}
