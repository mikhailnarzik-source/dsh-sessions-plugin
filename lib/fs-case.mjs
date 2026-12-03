/**
 * Чувствительность файловой системы к регистру.
 *
 * Нужна для двух вещей:
 * - поиск существующего пути (`unicode-fs.resolveExistingPath`): на APFS/NTFS
 *   `CaseName` и `casename` — одна запись, на Linux/чувствительной APFS — разные;
 * - сравнение путей (`format.samePath`, профиль): на нечувствительной ФС
 *   регистр не должен давать «разные» пути.
 *
 * Определяется один раз на процесс: env `DSH_FS_CASE_INSENSITIVE` (тесты и
 * редкие случаи) либо пробным файлом в `os.tmpdir()`; при невозможности записи
 * — платформенный дефолт. Env читается при каждом вызове, чтобы тесты могли
 * переключать режим в одном процессе.
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Переменная для тестов: `1`/`true` — нечувствительна, `0`/`false` — чувствительна. */
export const FS_CASE_ENV = 'DSH_FS_CASE_INSENSITIVE'

/** Платформы, где ФС по умолчанию регистронезависима (APFS/NTFS). */
const DEFAULT_INSENSITIVE_PLATFORMS = new Set(['win32', 'darwin'])

const INSENSITIVE_VALUES = new Set(['1', 'true', 'yes', 'on', 'insensitive', 'case-insensitive'])
const SENSITIVE_VALUES = new Set(['0', 'false', 'no', 'off', 'sensitive', 'case-sensitive'])

function envCaseSensitivity() {
  const raw = process.env[FS_CASE_ENV]
  if (typeof raw !== 'string') return undefined
  const value = raw.trim().toLowerCase()
  if (value === '') return undefined
  if (INSENSITIVE_VALUES.has(value)) return true
  if (SENSITIVE_VALUES.has(value)) return false
  return undefined
}

let probedSensitivity

/**
 * Регистронезависима ли ФС для временного каталога.
 * @returns {boolean}
 */
export function isCaseInsensitiveFs() {
  const override = envCaseSensitivity()
  if (override !== undefined) return override
  if (probedSensitivity === undefined) probedSensitivity = probeCaseInsensitiveFs()
  return probedSensitivity
}

function probeCaseInsensitiveFs() {
  const name = `DshCaseProbe-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`
  const file = join(tmpdir(), name)
  try {
    writeFileSync(file, '')
  } catch {
    return DEFAULT_INSENSITIVE_PLATFORMS.has(process.platform)
  }
  try {
    return existsSync(join(tmpdir(), name.toUpperCase()))
  } catch {
    return DEFAULT_INSENSITIVE_PLATFORMS.has(process.platform)
  } finally {
    try {
      rmSync(file, { force: true })
    } catch {
      // уборка необязательна
    }
  }
}
