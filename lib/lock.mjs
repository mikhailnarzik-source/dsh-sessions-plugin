/**
 * Межпроцессный лок синхронизации.
 *
 * Два экземпляра DSH на одной машине, автоматика и ручная кнопка могут
 * запустить синхронизацию одновременно — тогда два процесса пишут в одно
 * git-дерево. Лок создаётся атомарно каталогом и снимается по завершении.
 *
 * Лок живёт на pid + heartbeat: владелец раз в минуту обновляет время в
 * owner.json, а чужой процесс снимает лок автоматически, если владелец умер
 * (pid не существует) или молчит дольше 5 минут.
 *
 * У владельца есть token (pid + uuid + startedAt): heartbeat и release
 * проверяют его перед записью/удалением. Без токена старый процесс после
 * takeover мог перезаписать или снять лок нового владельца — «вечный» лок или
 * два писателя одновременно.
 *
 * Захват устойчив к гонке «между mkdir и owner.json» и к перезаписи владельца:
 * - свежий каталог без owner.json (сосед только что создал лок и ещё пишет
 *   владельца) считается занятым, а не брошенным — grace-порог;
 * - файл владельца, который прямо сейчас переписывает heartbeat, читается
 *   несколько раз, а его свежий mtime тоже не даёт снять живой лок;
 * - брошенный лок снимается переименованием каталога: победитель один,
 *   второй писатель не отберёт только что созданный лок;
 * - перед takeover владелец перечитывается: если файл успели обновить или
 *   токен сменился, лок не трогаем;
 * - EPERM/недоступность pid считаются живым процессом: «не знаю» не повод
 *   отбирать лок у работающего писателя (только ESRCH — мёртв).
 *
 * Без этого два процесса могли одновременно решить «лок битый», снять каталог
 * друг у друга и писать в зеркало параллельно (M9-B: ловилось стресс-тестом
 * test/mirror-lock.test.mjs).
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Имя каталога лока внутри `~/.dsh/dsh-sync`. */
export const LOCK_NAME = 'sync.lock'
/** Порог молчания: дольше — лок считается брошенным и снимается. */
export const LOCK_STALE_MS = 5 * 60_000
/** Интервал heartbeat, пока лок удерживается. */
export const LOCK_HEARTBEAT_MS = 60_000
/**
 * Сколько ждём, пока сосед дописывает owner.json, прежде чем считать каталог
 * лока брошенным. Защищает от «отбора» живого лока в момент создания.
 */
export const LOCK_CREATE_GRACE_MS = 5_000

/** Возраст файла/каталога в миллисекундах; undefined — объекта нет. */
async function ageMs(target, now) {
  try {
    const info = await stat(target)
    return Math.max(0, now() - info.mtimeMs)
  } catch {
    return undefined
  }
}

/** Пауза без захвата event loop насовсем (нужна только между перечитываниями). */
function pause(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Жив ли процесс. `kill(pid, 0)` ничего не убивает — только проверяет право
 * сигналить. EPERM значит «процесс есть, но сигнал запрещён» — это живой
 * владелец, а не мёртвый; отбирать у него лок нельзя. Мёртвым считается
 * только явный ESRCH (и подобное «процесса нет»).
 *
 * @param {number} pid
 * @param {(pid: number, signal?: number | string) => void} [kill]
 * @returns {boolean}
 */
export function isProcessAlive(pid, kill = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    const code = error?.code
    // EPERM/EACCES: процесс существует, но мы не вправе его проверять.
    if (code === 'EPERM' || code === 'EACCES' || code === 'EIO') return true
    if (code === 'ESRCH') return false
    // Неизвестная ошибка проверки — считаем живым: безопаснее подождать,
    // чем отобрать лок у работающего писателя.
    return true
  }
}

/** Прочитать owner.json; undefined — файла нет или он битый/переписывается. */
async function readOwnerFile(infoPath) {
  try {
    const parsed = JSON.parse(await readFile(infoPath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Запись владельца свежая (в пределах grace) — лок живой, не отбираем. */
function isFreshOwner(info, { now, staleMs, createGraceMs }) {
  if (info === undefined) return false
  const at = typeof info.at === 'number' ? info.at : 0
  const age = now() - at
  return age <= Math.max(createGraceMs, 0) || age <= staleMs
}

/**
 * Взять лок.
 * @param dir каталог состояния (~/.dsh/dsh-sync)
 * @param owner подпись владельца для диагностики
 * @param options служебное: staleMs, heartbeatMs, createGraceMs, now, kill,
 *   tokenFactory (для тестов)
 * @returns объект с heartbeat() и release() либо undefined, если лок занят
 */
export async function acquireLock(dir, owner = 'sync', options = {}) {
  const {
    staleMs = LOCK_STALE_MS,
    heartbeatMs = LOCK_HEARTBEAT_MS,
    createGraceMs = LOCK_CREATE_GRACE_MS,
    now = Date.now,
    kill = process.kill,
    tokenFactory = randomUUID,
    // Тестовый шов: вызывается, когда лок признан брошенным, но до повторной
    // проверки владельца. В бою не задаётся.
    onStale = undefined,
  } = options
  const path = join(dir, LOCK_NAME)
  const infoPath = join(path, 'owner.json')
  await mkdir(dir, { recursive: true })

  // Токен — идентичность конкретного захвата: pid может переиспользоваться,
  // а heartbeat/release должны трогать только свою запись.
  const token = `${process.pid}-${tokenFactory()}`
  const startedAt = now()
  const record = () => JSON.stringify({ pid: process.pid, at: now(), owner, token, startedAt })

  // Пишем на месте (как раньше): читатель прикрыт grace-порогом. Атомарная
  // подмена через rename оставляла окно, когда owner.json на мгновение нет,
  // а heartbeat на каждом тике делал лишнюю пару файловых операций.
  const writeInfo = async () => {
    await writeFile(infoPath, `${record()}\n`, 'utf8')
  }

  const makeHandle = () => {
    let stopped = false
    /** true — owner.json всё ещё наш (token совпадает). */
    const stillOurs = async () => {
      const info = await readOwnerFile(infoPath)
      return info !== undefined && info.token === token
    }
    // Heartbeat держит лок свежим, пока синхронизация идёт дольше порога
    // (первая выгрузка может занимать минуты). Таймер не мешает процессу
    // завершиться, когда лок уже не нужен.
    const timer = setInterval(() => {
      if (stopped) return
      void (async () => {
        // Чужой takeover: наша запись больше не владелец. Не перезаписываем
        // нового владельца и прекращаем heartbeat.
        if (!(await stillOurs())) {
          stopped = true
          clearInterval(timer)
          return
        }
        await writeInfo().catch(() => {})
      })()
    }, heartbeatMs)
    timer.unref?.()
    return {
      path,
      token,
      startedAt,
      async heartbeat() {
        if (stopped || !(await stillOurs())) return false
        try {
          await writeInfo()
          return true
        } catch {
          return false
        }
      },
      async release() {
        stopped = true
        clearInterval(timer)
        // Снимаем только свой лок: если владельца уже сменили (takeover после
        // зависания), удаление чужого каталога оставило бы нового писателя без
        // лока. Файла нет — не трогаем каталог: разберётся acquireLock.
        if (!(await stillOurs())) return false
        await rm(path, { recursive: true, force: true }).catch(() => {})
        return true
      },
    }
  }

  const tryTake = async () => {
    await mkdir(path)
    try {
      await writeInfo()
    } catch (error) {
      // Каталог лока исчез между mkdir и записью владельца — значит, сосед
      // уже забрал лок. Это не ошибка: попробуем на следующем опросе.
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
    return makeHandle()
  }

  try {
    return await tryTake()
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }

  let info = await readOwnerFile(infoPath)
  if (info === undefined) {
    // Файл владельца ещё не создан (каталог только что создан соседом) или его
    // прямо сейчас переписывает heartbeat. Несколько раз перечитываем, лишь
    // потом принимаем решение: иначе живой лок отбирается на ровном месте.
    for (let attempt = 0; attempt < 3 && info === undefined; attempt += 1) {
      await pause(3)
      info = await readOwnerFile(infoPath)
    }
  }

  if (info !== undefined) {
    let stale = typeof info.at !== 'number' || now() - info.at > staleMs
    // Владелец мог быть убит (перезапуск DSH, диспетчер задач): такой лок
    // снимаем сразу, иначе синхронизация простаивает до истечения порога.
    if (!stale && typeof info.pid === 'number' && info.pid !== process.pid) {
      if (!isProcessAlive(info.pid, kill)) stale = true
    }
    if (!stale) return undefined
  } else {
    // Записи владельца нет вовсе: либо сосед как раз создаёт лок (свежий
    // каталог), либо остался мусор от упавшего процесса (старый каталог).
    const age = (await ageMs(infoPath, now)) ?? (await ageMs(path, now))
    if (age !== undefined && age <= createGraceMs) return undefined
  }

  // Повторная проверка прямо перед takeover: пока мы думали, лок мог перейти
  // новому процессу (token) или появиться у соседа, который только что создал
  // каталог. Свежий НОВЫЙ владелец отменяет снятие; та же запись, которую мы
  // уже признали брошенной (мёртвый pid/старый at), снимается как раньше.
  if (typeof onStale === 'function') await onStale(infoPath)
  await pause(3)
  const again = await readOwnerFile(infoPath)
  if (again !== undefined) {
    const changedOwner = info === undefined || again.token !== info.token
    if (changedOwner && isFreshOwner(again, { now, staleMs, createGraceMs })) return undefined
  }

  // Лок остался от упавшего процесса или замолчал — снимаем и пробуем снова.
  // Снимаем переименованием: из двух процессов, решивших «лок брошен»,
  // каталог заберёт только один, второй увидит ENOENT и подождёт.
  const backup = `${path}.stale-${process.pid}-${now().toString(36)}`
  try {
    await rename(path, backup)
  } catch {
    // Кто-то уже снял/пересоздал лок — не отбираем, попробуем позже.
    return undefined
  }
  await rm(backup, { recursive: true, force: true }).catch(() => {})
  try {
    return await tryTake()
  } catch {
    return undefined
  }
}
