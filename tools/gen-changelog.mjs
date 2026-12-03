/**
 * Генерация CHANGELOG.md по истории версий package.json.
 *
 * Источник — git: для каждого коммита, менявшего package.json, берётся версия
 * на этот коммит и subject. Скрипт не входит в пакет (tools/ не публикуется),
 * запускается вручную из каталога плагина: node tools/gen-changelog.mjs
 */
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

/** История версий: [version, date, subject], новые сверху, без повторов. */
function readHistory() {
  const rows = []
  const seen = new Set()
  for (const line of git(['log', '--format=%H%x09%ad%x09%s', '--date=short', '--', 'package.json']).split('\n')) {
    if (line.trim() === '') continue
    const [sha, date, subject] = line.split('\t')
    if (sha === undefined || date === undefined || subject === undefined) continue
    let version
    try {
      const json = JSON.parse(git(['show', `${sha}:package.json`]))
      version = typeof json.version === 'string' ? json.version : ''
    } catch {
      continue
    }
    if (!/^\d+\.\d+\.\d+$/.test(version) || seen.has(version)) continue
    seen.add(version)
    rows.push({ version, date, subject })
  }
  return rows
}

const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()
const summaryOf = (subject) => clean(subject).replace(/^dsh-sessions\s+\d+\.\d+\.\d+\s*:\s*/i, '') || clean(subject)

const compare = (left, right) => {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return b[index] - a[index]
  }
  return 0
}

const unreleased = `## Unreleased

Безопасность, лимиты API и документация (аудит 1.1.30):

- секреты (GitHub-токен, пароль WebDAV) больше не пишутся в \`process.env\`
  host-процесса: они уходят только в env конкретного дочернего процесса
  (\`syncChildEnv\`), а host-путь держит токен в памяти \`lib/git.mjs\`;
- git-токен передаётся дочернему git через \`GIT_CONFIG_COUNT/KEY/VALUE\`
  (http.extraHeader), а не флагом в argv — токена нет в командной строке;
- нет plaintext-фолбэка пароля WebDAV: если credential store недоступен,
  сохранение настроек отклоняется понятной ошибкой, пароль в файл не пишется;
- API: тело запроса ограничено 1 МБ (413 \`request/body-too-large\`), массивы
  \`ids\` — 500 элементами, \`projectId\` из зеркальных надгробий нормализуется
  перед join() (защита от \`..\\..\`);
- ошибка записи надгробий при восстановлении не теряется: предупреждение в
  ответе + операция в очереди отправки;
- клиент: у запросов есть таймауты и AbortSignal, у ручного обмена — кнопка
  «Отменить» (ожидание в браузере, host-операция продолжается);
- CI: windows/macos/ubuntu × Node 22/24, \`fail-fast: false\`, проверка
  \`node --check\` для host-части;
- документация: этот CHANGELOG, README/DETAIL с новыми разделами, тест-линт
  «версия пакета есть в CHANGELOG» (\`test/changelog.test.mjs\`).`

const highlights = `## Ключевые изменения 1.1.x

- **1.1.30** — APFS case-insensitive \`samePath\` для проекта и профиля.
- **1.1.29** — центр конфликтов: state machine, разрешения mine/theirs/fork,
  backoff при ошибках.
- **1.1.28** — macOS APFS: регистр путей и Unicode-проекты (S-4/S-5).
- **1.1.27** — понятные числа и причины пропусков в «Отправить» (задача 45).
- **1.1.26** — профильный флаг \`scheduleSync\`: задачи не синхронизируются.
- **1.1.25** — macOS P0: NFC/NFD нормализация логов и id (S-1).
- **1.1.24** — append-only дельта логов (P2).
- **1.1.23** — уведомления об ошибках синхронизации через dsh-notify (A4).
- **1.1.22** — безопасный GC бэкапов и карантина (P2).
- **1.1.21** — метрики и алерты синхронизации (P2).
- **1.1.20** — идемпотентная история: без дублей и откатов last-run (H10).
- **1.1.19** — \`ownerDevice\` для всех сессий с миграцией (P1-2C).`

const history = readHistory()
history.sort((left, right) => compare(left.version, right.version))
const lines = [
  '# Журнал изменений dsh-sessions',
  '',
  'История релизов плагина «Сессии» (синхронизация, профиль и удаление сессий).',
  'Формат: версия — дата — что изменилось. Самые новые релизы сверху.',
  '',
  unreleased,
  '',
  highlights,
  '',
  '## Все релизы',
  '',
]
for (const row of history) {
  lines.push(`### ${row.version} — ${row.date}`, '', `- ${summaryOf(row.subject)}`, '')
}
const text = `${lines.join('\n').trimEnd()}\n`
await writeFile(new URL('../CHANGELOG.md', import.meta.url), text, 'utf8')
console.log(`CHANGELOG.md: ${history.length} релизов, ${text.length} символов`)
