import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// config.js's log, read back: the module is loaded fresh per case, the mock
// stays the same.
const logged = vi.hoisted(() => ({ calls: [] as unknown[][] }))
vi.mock('./log.js', () => ({ log: (...args: unknown[]) => { logged.calls.push(args) } }))
const warnings = (): string[] => logged.calls.filter(([level]) => level === 'warn').map(([, msg]) => String(msg))

let home: string

// HOME_DIR is read at module load, so each case gets a fresh dir + fresh module.
async function loadWith(config: unknown) {
  if (config !== undefined) {
    writeFileSync(join(home, 'config.json'), JSON.stringify(config), 'utf8')
  }
  vi.resetModules()
  process.env.JFF_HOME = home
  const mod = await import('./config.js')
  return mod.loadConfig()
}

beforeEach(() => {
  logged.calls.length = 0
  home = mkdtempSync(join(tmpdir(), 'jff-config-'))
})

afterEach(() => {
  delete process.env.JFF_HOME
  rmSync(home, { recursive: true, force: true })
})

describe('loadConfig', () => {
  it('keeps the bootstrap paths, the project notes paths and the database path', async () => {
    const cfg = await loadWith({ claudePath: '/opt/tools/bin/claude', codexPath: '/opt/tools/bin/codex', projectsPaths: ['/notes/a.md', 7], dbPath: '/data/db.sqlite' })
    expect(cfg).toMatchObject({ claudePath: '/opt/tools/bin/claude', codexPath: '/opt/tools/bin/codex', projectsPaths: ['/notes/a.md'], dbPath: '/data/db.sqlite' })
  })

  it('falls back to the bare CLI names and the app directory when config.json is absent, and warns of nothing', async () => {
    const cfg = await loadWith(undefined)
    expect(cfg).toMatchObject({ claudePath: 'claude', codexPath: 'codex', projectsPaths: [], dbPath: join(home, 'db.sqlite') })
    expect(warnings()).toEqual([])
  })

  it('ignores a models entry: the config carries no model, and the log gets one warning that says so', async () => {
    const cfg = await loadWith({ claudePath: '/opt/tools/bin/claude', models: { generate: 'claude-fable-5-2', mapping: 'gpt-6-luna', nope: 7 } })
    expect(cfg).not.toHaveProperty('models')
    expect(JSON.stringify(cfg)).not.toMatch(/fable|luna/)
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatch(/models/)
  })

  it('writes no warning when models is absent', async () => {
    await loadWith({ claudePath: '/opt/tools/bin/claude' })
    expect(warnings()).toEqual([])
  })

  it('leaves authCachePath non-overridable', async () => {
    const cfg = await loadWith({ authCachePath: '/tmp/hijacked.json' })
    expect(cfg.authCachePath).toBe(join(home, 'authcheck.json'))
  })

  it('keeps Captures in the app directory, whatever config.json says', async () => {
    const saved = process.env.JFF_PRIVATE_STRINGS
    delete process.env.JFF_PRIVATE_STRINGS
    try {
      const cfg = await loadWith({ capturesDir: '/tmp/elsewhere', privateStringsPath: '/tmp/none.txt' })
      expect(cfg.capturesDir).toBe(join(home, 'captures'))
      expect(cfg.privateStringsPath).toBe(join(home, 'private-strings.txt'))
    } finally {
      if (saved !== undefined) process.env.JFF_PRIVATE_STRINGS = saved
    }
  })
})
