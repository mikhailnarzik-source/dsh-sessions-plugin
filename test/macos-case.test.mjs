/**
 * macOS P1 S-4/S-5: APFS-регистронезависимость и Unicode-сопоставление проектов.
 *
 * S-4 (`lib/unicode-fs.mjs`): на APFS по умолчанию регистр не значим, поэтому
 * `CaseName` должен находиться запросом `casename`, а NFD+регистр — запросом
 * NFC-нижнего регистра. Fallback включается только на нечувствительной ФС:
 * env `DSH_FS_CASE_INSENSITIVE=1|0` для тестов, иначе проба tmp-файла
 * (кэш на процесс); на Linux/чувствительных ФС имени в другом регистре нет.
 * Реальное имя из `readdir` сохраняется, файлы/каталоги не переименовываются,
 * symlink не подменяется, `..` не выводит за корень.
 *
 * S-5 (`lib/mirror-meta.mjs`): проект зеркала сопоставляется с локальной
 * папкой по Unicode-нормализованному ключу (NFC, нижний регистр, любые буквы и
 * цифры): `DeepSeek Harness` = `deepseek-harness` = NFD-вариант, кириллица
 * работает; разные проекты не склеиваются; id проекта не меняется.
 *
 * Запуск: node --import ./test/setup.mjs --test test/macos-case.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import {
  FS_CASE_ENV,
  isCaseInsensitiveFs,
  resolveExistingPath,
  sameEntryNameIgnoringCase,
} from '../lib/unicode-fs.mjs'
import { matchProjectPath, projectNameKey } from '../lib/mirror-meta.mjs'
import { samePath } from '../lib/format.mjs'

// --- помощники --------------------------------------------------------------

const nfc = value => String(value).normalize('NFC')
const nfd = value => String(value).normalize('NFD')
const lowerKey = value => nfc(value).toLowerCase()

/** Регистронезависимая ли ФС платформы по факту (не по env). */
const platformFsInsensitive = process.platform === 'win32' || process.platform === 'darwin'

async function withTemp(name, run) {
  const root = await mkdtemp(join(tmpdir(), `dsh-case-${name}-`))
  try {
    return await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** Выполнить блок с env-переопределением чувствительности ФС и вернуть прежнее значение. */
async function withCaseEnv(value, run) {
  const previous = process.env[FS_CASE_ENV]
  if (value === undefined) delete process.env[FS_CASE_ENV]
  else process.env[FS_CASE_ENV] = value
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env[FS_CASE_ENV]
    else process.env[FS_CASE_ENV] = previous
  }
}

// --- S-4: определение чувствительности ФС -----------------------------------

test('S-4: env-переопределение чувствительности ФС и дефолт платформы', async () => {
  for (const value of ['1', 'true', 'on', 'insensitive']) {
    await withCaseEnv(value, () => assert.equal(isCaseInsensitiveFs(), true, `env=${value} → нечувствительна`))
  }
  for (const value of ['0', 'false', 'off', 'sensitive']) {
    await withCaseEnv(value, () => assert.equal(isCaseInsensitiveFs(), false, `env=${value} → чувствительна`))
  }
  // Пустое/неизвестное значение не считается переопределением: отвечает проба.
  await withCaseEnv(undefined, () => {
    const value = isCaseInsensitiveFs()
    assert.equal(typeof value, 'boolean')
    if (platformFsInsensitive) assert.equal(value, true, 'APFS/NTFS по умолчанию регистронезависимы')
  })
})

test('S-4: сравнение имён без учёта регистра (NFC-ключ)', () => {
  assert.equal(sameEntryNameIgnoringCase('CaseName', 'casename'), true)
  assert.equal(sameEntryNameIgnoringCase(nfd('Проект-Й'), nfc('проект-й')), true)
  assert.equal(sameEntryNameIgnoringCase('session-AbC', 'SESSION-abc'), true)
  assert.equal(sameEntryNameIgnoringCase('Проект', 'Проект2'), false)
  assert.equal(sameEntryNameIgnoringCase('Проект', 'Proekt'), false, 'кириллица и латиница — разные имена')
})

// --- S-4: APFS-режим находит другое имя -------------------------------------

test('S-4: «APFS-режим» находит другой регистр и сохраняет реальное имя', async () => {
  await withTemp('case', async root => {
    const dir = join(root, 'CaseName')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'Data.txt'), 'x')

    await withCaseEnv('1', () => {
      const query = join(root, 'casename')
      const resolved = resolveExistingPath(query)
      assert.equal(existsSync(resolved), true, 'каталог найден запросом в другом регистре')
      assert.equal(lowerKey(basename(resolved)), 'casename')
      // Если запрос не разрешился статом (Linux/Windows-NFD), вернулся реальный
      // регистр из readdir, а не бутафория из запроса.
      if (!existsSync(query)) assert.equal(basename(resolved), 'CaseName')

      // Вложенное имя тоже ищется без учёта регистра (DATA.txt → Data.txt).
      const nested = resolveExistingPath(join(root, 'casename', 'DATA.txt'))
      assert.equal(existsSync(nested), true, 'вложенный файл найден')
      assert.equal(lowerKey(basename(nested)), 'data.txt')

      // Ничего не переименовано и не задвоено.
      assert.deepEqual(readdirSync(root), ['CaseName'])
      assert.deepEqual(readdirSync(dir), ['Data.txt'])
    })
  })
})

test('S-4: «APFS-режим» находит NFD+другой регистр (как macOS → Windows)', async () => {
  await withTemp('case-nfd', async root => {
    const diskName = nfd('Проект-Й')
    const dir = join(root, diskName)
    await mkdir(dir, { recursive: true })

    await withCaseEnv('1', () => {
      const query = join(root, nfc('проект-й'))
      const resolved = resolveExistingPath(query)
      assert.equal(existsSync(resolved), true, 'NFD-каталог с другим регистром найден')
      assert.equal(lowerKey(basename(resolved)), lowerKey(diskName))
      if (!existsSync(query)) assert.equal(nfc(basename(resolved)), nfc(diskName), 'вернулось реальное NFD-имя')
      // Каталог на диске остался в прежней форме и с прежним регистром.
      const entries = readdirSync(root)
      assert.equal(entries.length, 1)
      assert.equal(nfc(entries[0]), nfc(diskName))
    })
  })
})

// --- S-4: чувствительная ФС не находит другой регистр ------------------------

test('S-4: на чувствительной ФС другой регистр не находится', async (t) => {
  if (platformFsInsensitive) {
    t.skip('ФС платформы регистронезависима: env не отключает поведение stat/readdir ОС')
    return
  }
  await withTemp('sensitive', async root => {
    await mkdir(join(root, 'CaseName'), { recursive: true })

    await withCaseEnv('0', () => {
      const query = join(root, 'casename')
      assert.equal(existsSync(query), false)
      assert.equal(resolveExistingPath(query), query, 'несуществующий путь возвращается как есть для mkdir')
      // NFD+регистр тоже не совпадает: ни точное/NFC, ни case-fallback не включены.
      const queryNfd = join(root, nfc('Проект-Й'))
      assert.equal(resolveExistingPath(queryNfd), queryNfd)
    })
  })
})

test('S-4: NFD+регистр на чувствительной ФС не находится (кроссплатформенно)', async () => {
  // Здесь проверка работает и на Windows: NTFS не нормализует Unicode, а NFD
  // отличается от NFC даже без учёта регистра.
  await withTemp('sensitive-nfd', async root => {
    await mkdir(join(root, nfd('Проект-Й')), { recursive: true })
    const query = join(root, nfc('проект-й'))
    await withCaseEnv('0', async () => {
      if (existsSync(query)) {
        // APFS: stat нечувствителен и к нормализации, env его не отключит.
        assert.equal(process.platform, 'darwin')
        return
      }
      assert.equal(resolveExistingPath(query), query, 'без fallback имя не найдено')
    })
  })
})

// --- S-4: symlink и выход за корень -----------------------------------------

test('S-4: symlink с другим регистром находится, ссылка не подменяется', async (t) => {
  await withTemp('case-link', async root => {
    const real = join(root, 'RealDir')
    await mkdir(real, { recursive: true })
    await writeFile(join(real, 'File.txt'), 'x')
    const link = join(root, 'LinkDir')
    try {
      // junction на Windows не требует прав администратора (только каталоги).
      await symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      t.skip(`symlink недоступен: ${error.code ?? error.message}`)
      return
    }
    assert.equal(lstatSync(link).isSymbolicLink(), true, 'ссылка создана как symlink/junction')

    await withCaseEnv('1', () => {
      const resolved = resolveExistingPath(join(root, 'linkdir', 'file.txt'))
      assert.equal(existsSync(resolved), true, 'путь через symlink в другом регистре найден')
      // Ссылка осталась ссылкой, копии каталога не появилось.
      assert.equal(lstatSync(link).isSymbolicLink(), true)
      assert.equal(lowerKey(basename(resolved)), 'file.txt')
      assert.deepEqual(readdirSync(root).sort(), ['LinkDir', 'RealDir'])
    })
  })
})

test('S-4: резолв с «..» и регистром не выходит за корень', async () => {
  await withTemp('case-dotdot', async root => {
    await mkdir(join(root, 'Inside'), { recursive: true })
    await writeFile(join(root, 'Inside', 'file.txt'), 'x')

    await withCaseEnv('1', async () => {
      const resolved = resolveExistingPath(join(root, 'INSIDE', '..', 'inside', 'file.txt'))
      assert.equal(existsSync(resolved), true, 'путь с .. и регистром разрешён')
      const rootReal = realpathSync(root)
      const resolvedReal = realpathSync(resolved)
      // Сравниваем реальные пути без учёта регистра: на Windows/APFS stat сам
      // разрешает другой регистр, и строка может сохранить регистр запроса.
      const expectedReal = realpathSync(join(root, 'Inside', 'file.txt'))
      assert.equal(resolvedReal.toLowerCase(), expectedReal.toLowerCase())
      assert.ok(
        resolvedReal.toLowerCase().startsWith(rootReal.toLowerCase()),
        `результат внутри корня: ${resolvedReal}`,
      )
      // Родитель корня по «.. имени» не подставляется: записи с именем «..» нет.
      assert.equal(resolveExistingPath(join(root, '..имя')), join(root, '..имя'))
    })
  })
})

// --- S-5: сопоставление проектов --------------------------------------------

test('S-5: ключ проекта — Unicode-нормализованный, без регистра и разделителей', () => {
  assert.equal(projectNameKey('DeepSeek Harness'), 'deepseekharness')
  assert.equal(projectNameKey('deepseek-harness'), 'deepseekharness')
  assert.equal(projectNameKey(nfd('DeepSeek Harness')), 'deepseekharness')
  assert.equal(projectNameKey('Проект-й'), projectNameKey(nfd('ПРОЕКТ-Й')))
  assert.equal(projectNameKey('Проект'), projectNameKey('проект'))
  assert.notEqual(projectNameKey('Проект'), projectNameKey('Проект2'))
  assert.notEqual(projectNameKey('Проект'), projectNameKey('Proekt'), 'кириллица ≠ латиница')
  for (const value of [undefined, null, 0, {}, []]) assert.equal(projectNameKey(value), '')
})

test('S-5: проект зеркала находится по Unicode-имени (NFC/NFD, регистр)', () => {
  const paths = [`/Users/me/${nfd('Проект-Й')}`, '/Users/me/Проект2']
  assert.equal(matchProjectPath('проект-й', nfd('Проект-Й'), paths), paths[0])
  assert.equal(matchProjectPath(nfd('ПРОЕКТ-Й'), 'Проект-й', paths), paths[0])
  assert.equal(matchProjectPath('p', 'Проект2', paths), paths[1])
  assert.equal(matchProjectPath('p', 'Проект23', paths), undefined, 'похожее имя — не тот проект')
})

test('S-5: DeepSeek Harness = deepseek-harness = NFD-вариант', () => {
  const paths = [join('E:', 'DeepSeek Harness'), '/Users/me/deepseek-harness']
  assert.equal(matchProjectPath('harness', 'DeepSeek Harness', paths), paths[0])
  assert.equal(matchProjectPath('deepseek-harness', nfd('DeepSeek Harness'), paths), paths[0])
  assert.equal(matchProjectPath('deepseekharness', nfd('deepseek harness'), paths), paths[0])
  assert.equal(matchProjectPath('unknown', 'nope', paths), undefined)
  // Разделители пути Windows/posix равноправны: имя папки — последний сегмент.
  assert.equal(matchProjectPath('harness', 'DeepSeek Harness', ['E:/DeepSeek Harness']), 'E:/DeepSeek Harness')
  assert.equal(matchProjectPath('harness', 'DeepSeek Harness', ['E:\\DeepSeek Harness\\']), 'E:\\DeepSeek Harness\\')
})

test('S-5: разные проекты не склеиваются', () => {
  const paths = ['/Users/me/Работа', '/Users/me/Работа-2', '/Users/me/work', '/Users/me/Pабота']
  assert.equal(matchProjectPath('x', 'Работа', paths), paths[0], 'точное имя проекта')
  assert.equal(matchProjectPath('x', 'Работа 2', paths), paths[1])
  assert.equal(matchProjectPath('x', 'Word', paths), undefined)
  // «Pабота» (латинская P + кириллица) — другой проект, а не «Работа».
  assert.equal(matchProjectPath('p', 'Pабота', ['/Users/me/Работа']), undefined)
})

test('S-5: пустые и нестроковые входы не ломают сопоставление', () => {
  assert.equal(matchProjectPath('p', 'P', undefined), undefined)
  assert.equal(matchProjectPath('', '', ['/x/y']), undefined)
  assert.equal(matchProjectPath('p', 'P', []), undefined)
  assert.equal(matchProjectPath('p', 'P', [undefined, null, '', '/']), undefined)
})

test('samePath: APFS-регистронезависимость учитывается (если ФС нечувствительна)', { skip: process.platform === 'win32' }, () => {
  const prev = process.env[FS_CASE_ENV]
  try {
    process.env[FS_CASE_ENV] = '1'
    assert.equal(isCaseInsensitiveFs(), true)
    assert.equal(samePath('/Users/me/CaseName', '/Users/me/casename'), true)
    process.env[FS_CASE_ENV] = '0'
    assert.equal(isCaseInsensitiveFs(), false)
    assert.equal(samePath('/Users/me/CaseName', '/Users/me/casename'), false)
  } finally {
    if (prev === undefined) delete process.env[FS_CASE_ENV]
    else process.env[FS_CASE_ENV] = prev
  }
})
