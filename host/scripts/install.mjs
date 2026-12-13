#!/usr/bin/env node
// Installs the native-messaging host. This is a CLI, not the host: printing is fine.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkClis, findClis, shellLookup } from '../dist/install/findClis.js'
import { buildNativeManifest, buildWrapperScript, nativeManifestPath } from '../dist/install/templates.js'

const here = dirname(fileURLToPath(import.meta.url))
const hostRoot = resolve(here, '..')
const repoRoot = resolve(hostRoot, '..')

// 1) Node: use the interpreter running this script, and require >= 20.
const nodePath = process.execPath
const major = Number(process.version.replace(/^v/, '').split('.')[0])
if (!Number.isFinite(major) || major < 20) {
  console.error(`Node ${process.version} is too old. job-form-filler requires Node >= 20.`)
  process.exit(1)
}

// 2) the CLIs: each resolved through a login shell, since this script may run
// from one and the wrapper pins a minimal PATH. One is enough (spec #120): the
// first start creates a Provider for each one found and signed in.
const clis = checkClis(findClis(shellLookup((command) => execFileSync('/bin/sh', ['-lc', command], { encoding: 'utf8' }))))
if (clis.error !== null) {
  console.error(clis.error)
  process.exit(clis.exitCode)
}
for (const note of clis.notes) console.warn(note)

// 3) the built host entry point must exist
const entryPath = resolve(hostRoot, 'dist/index.js')
if (!existsSync(entryPath)) {
  console.error(`Missing ${entryPath}. Run \`npm run build -w @jff/host\` first.`)
  process.exit(1)
}

// 4) the pinned extension id
const extensionIdPath = resolve(repoRoot, 'extension/extension-id.txt')
if (!existsSync(extensionIdPath)) {
  console.error(`Missing ${extensionIdPath}. Generate the extension key first (plan Task 3, Step 1).`)
  process.exit(1)
}
const extensionId = readFileSync(extensionIdPath, 'utf8').trim()
if (!/^[a-p]{32}$/.test(extensionId)) {
  console.error(`extension-id.txt does not look like a Chrome extension id: ${extensionId}`)
  process.exit(1)
}

// 5) write the wrapper
const wrapperPath = resolve(hostRoot, 'bin/jff-host.sh')
mkdirSync(dirname(wrapperPath), { recursive: true })
writeFileSync(wrapperPath, buildWrapperScript({ nodePath, entryPath }))
chmodSync(wrapperPath, 0o755)

// 6) write the host config: the path of each CLI found, as its bootstrap
// path, and the database path
const homeDir = resolve(homedir(), '.job-form-filler')
mkdirSync(homeDir, { recursive: true })
// Keep any hand-written keys, and the path of a CLI not found this time.
const configPath = resolve(homeDir, 'config.json')
let existing = {}
try { existing = JSON.parse(readFileSync(configPath, 'utf8')) } catch { existing = {} }
writeFileSync(configPath, JSON.stringify({
  ...existing,
  ...clis.paths,
  dbPath: resolve(homeDir, 'db.sqlite'),
}, null, 2) + '\n')

// 7) register with Chrome
const manifestPath = nativeManifestPath(homedir())
mkdirSync(dirname(manifestPath), { recursive: true })
writeFileSync(manifestPath, buildNativeManifest({ wrapperPath, extensionId }))

console.log('job-form-filler host installed.')
console.log(`  node        ${nodePath} (${process.version})`)
console.log(`  claude      ${clis.paths.claudePath ?? 'not found'}`)
console.log(`  codex       ${clis.paths.codexPath ?? 'not found'}`)
console.log(`  wrapper     ${wrapperPath}`)
console.log(`  db          ${resolve(homeDir, 'db.sqlite')}`)
console.log(`  chrome      ${manifestPath}`)
console.log(`  extension   ${extensionId}`)
console.log('')
console.log('Next: fully quit and reopen Chrome, load extension/dist as an unpacked extension,')
console.log('then open the side panel and confirm the self-check banner names your Provider.')
