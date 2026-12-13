import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import type { HostResponse, Provider, ProviderKind, ProvidersList } from '@jff/shared'
import type { AiCaller } from './ai/aiCaller.js'
import { UNKNOWN_USAGE, readLimitsSafely, type AccountReading, type DriverRegistry, type ProviderDriver, type ProviderSpec } from './ai/driver.js'
import type { HostConfig } from './config.js'
import { openDb } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { log } from './log.js'
import { bootstrapProviders } from './providerBootstrap.js'
import { GENERATE_REQUEST, addClaude, addCodex, okResult, providerHost } from './testing/providerHost.js'

// The host log is a file under the real home directory: no test writes to it.
// The bootstrap's lines are read back from the mock.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * Providers (spec #120, ticket #127), at the Native host's request seam: the
 * handler called directly on a database, and the first-start bootstrap run
 * on it the way the Native host runs it before its first request. What a test
 * asserts is what `providers.list` answers.
 */

const CLAUDE_PATH = '/opt/tools/bin/claude'
const CODEX_PATH = '/opt/tools/bin/codex'

/** No request here makes an AI call. */
const noAi: AiCaller = { call: async () => { throw new Error('no AI call here') } }

const dirs: string[] = []
let db: Database.Database

function depsOn(on: Database.Database): HandlerDeps {
  return {
    db: on,
    ai: noAi,
    config: { claudePath: CLAUDE_PATH, codexPath: CODEX_PATH } as HostConfig,
    selfCheckFn: async () => { throw new Error('not used') },
  }
}

beforeEach(() => {
  vi.mocked(log).mockClear()
  db = openDb(':memory:')
})

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function call(method: string, params: unknown, on: Database.Database = db): Promise<HostResponse> {
  return handleRaw(depsOn(on), { requestId: crypto.randomUUID(), method, params })
}

const result = <T>(res: HostResponse): T => {
  if (!res.ok) throw new Error(`expected ok, got ${res.error.kind}: ${res.error.message}`)
  return res.result as T
}

async function list(on: Database.Database = db): Promise<ProvidersList> {
  return result<ProvidersList>(await call('providers.list', {}, on))
}

/** What a test compares: a Provider without its id and creation time. */
const shape = (p: Provider): Omit<Provider, 'id' | 'createdAt'> =>
  ({ kind: p.kind, name: p.name, binaryPath: p.binaryPath, configHome: p.configHome, auth: p.auth })

/* -------------------------------------------------------------- requests */

describe('the Provider requests', () => {
  it('list answers no Provider on a new database, and the bootstrap path of each kind from config.json', async () => {
    expect(await list()).toEqual({ providers: [], bootstrapPaths: { claude: CLAUDE_PATH, codex: CODEX_PATH } })
  })

  it('adds a Provider, renames it, gives it another binary path and config home, removes it, and the list shows each result', async () => {
    const added = result<Provider>(await call('providers.add', { kind: 'claude', name: 'Claude Code', binaryPath: CLAUDE_PATH }))
    expect(shape(added)).toEqual({ kind: 'claude', name: 'Claude Code', binaryPath: CLAUDE_PATH, configHome: '', auth: 'signIn' })
    expect((await list()).providers).toEqual([added])

    const renamed = result<Provider>(await call('providers.edit', { id: added.id, name: 'Work account' }))
    expect(shape(renamed)).toEqual({ ...shape(added), name: 'Work account' })
    expect((await list()).providers).toEqual([renamed])

    const moved = result<Provider>(await call('providers.edit', { id: added.id, binaryPath: '/usr/local/bin/claude', configHome: '/Users/ada/.claude-work' }))
    expect(shape(moved)).toEqual({ ...shape(renamed), binaryPath: '/usr/local/bin/claude', configHome: '/Users/ada/.claude-work' })
    expect((await list()).providers).toEqual([moved])
    expect(moved.createdAt).toBe(added.createdAt)

    expect(result(await call('providers.remove', { id: added.id }))).toEqual({ removed: added.id })
    expect((await list()).providers).toEqual([])
  })

  it('adds a second Provider of a kind that already exists, with its own config home, listed after the first', async () => {
    const first = result<Provider>(await call('providers.add', { kind: 'codex', name: 'Codex', binaryPath: CODEX_PATH }))
    const second = result<Provider>(await call('providers.add', { kind: 'codex', name: 'Codex (personal)', binaryPath: CODEX_PATH, configHome: '/Users/ada/.codex-personal' }))
    expect(second.id).toBeGreaterThan(first.id)
    expect((await list()).providers.map(shape)).toEqual([
      { kind: 'codex', name: 'Codex', binaryPath: CODEX_PATH, configHome: '', auth: 'signIn' },
      { kind: 'codex', name: 'Codex (personal)', binaryPath: CODEX_PATH, configHome: '/Users/ada/.codex-personal', auth: 'signIn' },
    ])
  })

  it('an edit that clears the config home puts the Provider back on the CLI\'s own default', async () => {
    const added = result<Provider>(await call('providers.add', { kind: 'codex', name: 'Codex', binaryPath: CODEX_PATH, configHome: '/Users/ada/.codex-work' }))
    expect(result<Provider>(await call('providers.edit', { id: added.id, configHome: '' })).configHome).toBe('')
  })

  it('refuses an API key Provider until the API key ticket lands, and stores nothing', async () => {
    const add = await call('providers.add', { kind: 'claude', name: 'Key', binaryPath: CLAUDE_PATH, auth: 'apiKey' })
    expect(add).toMatchObject({ ok: false, error: { kind: 'bad_request', message: expect.stringMatching(/API key/) } })
    const added = result<Provider>(await call('providers.add', { kind: 'claude', name: 'Claude Code', binaryPath: CLAUDE_PATH }))
    const edit = await call('providers.edit', { id: added.id, auth: 'apiKey' })
    expect(edit).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect((await list()).providers).toEqual([added])
  })

  it('refuses an edit or a removal of a Provider that does not exist', async () => {
    expect(await call('providers.edit', { id: 41, name: 'Nobody' })).toMatchObject({ ok: false, error: { kind: 'bad_request', message: expect.stringContaining('41') } })
    expect(await call('providers.remove', { id: 41 })).toMatchObject({ ok: false, error: { kind: 'bad_request', message: expect.stringContaining('41') } })
  })

  it('refuses a blank name, a blank binary path, an unknown kind and a change of kind', async () => {
    expect(await call('providers.add', { kind: 'claude', name: '   ', binaryPath: CLAUDE_PATH })).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect(await call('providers.add', { kind: 'claude', name: 'Claude', binaryPath: '' })).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect(await call('providers.add', { kind: 'gemini', name: 'G', binaryPath: '/bin/g' })).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    const added = result<Provider>(await call('providers.add', { kind: 'claude', name: 'Claude', binaryPath: CLAUDE_PATH }))
    expect(await call('providers.edit', { id: added.id, kind: 'codex' })).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect((await list()).providers).toEqual([added])
  })
})

/* ------------------------------------------------------------- bootstrap */

/** Each kind's account reading, or the error the reading throws. */
interface Readings { claude: AccountReading | Error; codex: AccountReading | Error }
const SIGNED_IN: AccountReading = { installed: true, signedIn: true, detail: 'signed in', accountType: null, plan: null }
const SIGNED_OUT: AccountReading = { installed: true, signedIn: false, detail: 'not signed in', accountType: null, plan: null }
const MISSING: AccountReading = { installed: false, signedIn: false, detail: 'not found', accountType: null, plan: null }

/** Drivers whose account reading is the one given for their kind, after the
 *  wait given, recording the specs they were built from and every stop. */
function registry(readings: Readings, wait: () => Promise<void> = async () => {}): { registry: DriverRegistry; built: ProviderSpec[]; stops: number } {
  const out = { built: [] as ProviderSpec[], stops: 0, registry: {} as DriverRegistry }
  const factory = (spec: ProviderSpec): ProviderDriver => {
    out.built.push(spec)
    return {
      run: async () => ({ reply: null, model: 'none', usage: UNKNOWN_USAGE, durationMs: 0 }),
      readAccount: async () => {
        await wait()
        const reading = readings[spec.kind]
        if (reading instanceof Error) throw reading
        return reading
      },
      listModels: async () => [],
      readLimits: () => readLimitsSafely(undefined),
      stop: async () => { out.stops++ },
    }
  }
  out.registry = { claude: factory, codex: factory }
  return out
}

const PATHS = { claude: CLAUDE_PATH, codex: CODEX_PATH }

/** The log lines that name a kind of CLI the bootstrap left out. */
const leftOut = (kind: ProviderKind): unknown[] =>
  vi.mocked(log).mock.calls.filter(([, msg, extra]) => /no Provider/.test(msg) && (extra as { kind?: string } | undefined)?.kind === kind)

describe('the first-start bootstrap', () => {
  it('with both CLIs installed and signed in, creates two Providers, one of each kind, at the bootstrap paths, and stops the drivers it read them with', async () => {
    const r = registry({ claude: SIGNED_IN, codex: SIGNED_IN })
    await bootstrapProviders(db, r.registry, PATHS)
    expect((await list()).providers.map(shape)).toEqual([
      { kind: 'claude', name: 'Claude Code', binaryPath: CLAUDE_PATH, configHome: '', auth: 'signIn' },
      { kind: 'codex', name: 'Codex', binaryPath: CODEX_PATH, configHome: '', auth: 'signIn' },
    ])
    expect(r.built.map((s) => [s.kind, s.binaryPath, s.configHome, s.auth]).sort()).toEqual([
      ['claude', CLAUDE_PATH, '', 'signIn'], ['codex', CODEX_PATH, '', 'signIn'],
    ])
    expect(r.stops).toBe(2)
  })

  it('leaves out a CLI that is installed and signed out, and the log names it', async () => {
    await bootstrapProviders(db, registry({ claude: SIGNED_IN, codex: SIGNED_OUT }).registry, PATHS)
    expect((await list()).providers.map((p) => p.kind)).toEqual(['claude'])
    expect(leftOut('codex')).toHaveLength(1)
    expect(leftOut('claude')).toHaveLength(0)
  })

  it('leaves out a CLI that is not installed, or whose reading throws, and the log names each', async () => {
    await bootstrapProviders(db, registry({ claude: MISSING, codex: SIGNED_IN }).registry, PATHS)
    expect((await list()).providers.map((p) => p.kind)).toEqual(['codex'])
    expect(leftOut('claude')).toHaveLength(1)

    const other = openDb(':memory:')
    await bootstrapProviders(other, registry({ claude: SIGNED_IN, codex: new Error('spawn ENOENT') }).registry, PATHS)
    expect((await list(other)).providers.map((p) => p.kind)).toEqual(['claude'])
    expect(leftOut('codex')).toHaveLength(1)
    other.close()
  })

  it('runs once: after the user removes every Provider, a restart creates none and reads no account', async () => {
    await bootstrapProviders(db, registry({ claude: SIGNED_IN, codex: SIGNED_IN }).registry, PATHS)
    for (const p of (await list()).providers) result(await call('providers.remove', { id: p.id }))
    const again = registry({ claude: SIGNED_IN, codex: SIGNED_IN })
    await bootstrapProviders(db, again.registry, PATHS)
    expect((await list()).providers).toEqual([])
    expect(again.built).toEqual([])
  })

  it('runs once even when it found nothing: a CLI signed in later is added by the user, not by a restart', async () => {
    await bootstrapProviders(db, registry({ claude: SIGNED_OUT, codex: MISSING }).registry, PATHS)
    expect((await list()).providers).toEqual([])
    await bootstrapProviders(db, registry({ claude: SIGNED_IN, codex: SIGNED_IN }).registry, PATHS)
    expect((await list()).providers).toEqual([])
  })

  it('two Native hosts that start at the same moment on a fresh database create each Provider once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jff-providers-'))
    dirs.push(dir)
    const path = join(dir, 'db.sqlite')
    const a = openDb(path)
    const b = openDb(path)
    // Both read their accounts before either writes: each has passed the
    // marker check outside the transaction when the first one commits.
    let reached = 0
    let release!: () => void
    const both = new Promise<void>((r) => { release = r })
    const wait = async (): Promise<void> => { if (++reached === 4) release(); await both }
    await Promise.all([
      bootstrapProviders(a, registry({ claude: SIGNED_IN, codex: SIGNED_IN }, wait).registry, PATHS),
      bootstrapProviders(b, registry({ claude: SIGNED_IN, codex: SIGNED_IN }, wait).registry, PATHS),
    ])
    expect(reached).toBe(4)
    expect((await list(a)).providers.map((p) => p.kind)).toEqual(['claude', 'codex'])
    a.close()
    b.close()
  })
})

/* ----------------------------------------- model lists and assigned Providers */

describe('a Provider\'s models', () => {
  const OPUS = { id: 'claude-opus-5-5', displayName: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' }
  const SONNET = { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }
  const SOL = { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultEffort: null }

  it('the model list request returns what the Provider\'s driver lists, with each model\'s efforts, and two Providers each return their own', async () => {
    const c = addClaude(db)
    const x = addCodex(db)
    const host = providerHost(db, { scriptFor: (spec) => ({ models: spec.kind === 'claude' ? [OPUS, SONNET] : [SOL] }) })
    expect(okResult(await host.send('providers.models', { id: c.id }))).toEqual({ models: [OPUS, SONNET] })
    expect(okResult(await host.send('providers.models', { id: x.id }))).toEqual({ models: [SOL] })
    // Read live, through each Provider's own driver.
    expect(host.driversOf(c).map((b) => b.fake.readings)).toEqual([['models']])
    expect(host.driversOf(x).map((b) => b.fake.readings)).toEqual([['models']])
  })

  it('reads the list again at each request, so a model released since is on it', async () => {
    const c = addClaude(db)
    let models = [OPUS]
    const host = providerHost(db, { scriptFor: () => ({ models: () => models }) })
    expect(okResult(await host.send('providers.models', { id: c.id }))).toEqual({ models: [OPUS] })
    models = [OPUS, SONNET]
    expect(okResult(await host.send('providers.models', { id: c.id }))).toEqual({ models: [OPUS, SONNET] })
  })

  it('refuses a Provider that does not exist', async () => {
    const host = providerHost(db)
    expect(await host.send('providers.models', { id: 41 })).toMatchObject({ ok: false, error: { kind: 'bad_request', message: expect.stringContaining('41') } })
  })
})

describe('removing a Provider that a Task is assigned to', () => {
  it('is refused and names both Tasks; after they are reset, the removal succeeds', async () => {
    const c = addClaude(db)
    addCodex(db)
    const host = providerHost(db)
    okResult(await host.send('assignments.set', { task: 'mapping', providerId: c.id, model: 'claude-sonnet-5-5', effort: null }))
    okResult(await host.send('assignments.set', { task: 'reviewDraft', providerId: c.id, model: 'claude-sonnet-5-5', effort: 'low' }))

    const refused = await host.send('providers.remove', { id: c.id })
    expect(refused).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    if (!refused.ok) {
      expect(refused.error.message).toContain('Mapping')
      expect(refused.error.message).toContain('Draft check')
    }
    expect((await list()).providers.map((p) => p.id)).toContain(c.id)

    okResult(await host.send('assignments.reset', { task: 'mapping' }))
    expect(await host.send('providers.remove', { id: c.id })).toMatchObject({ ok: false, error: { message: expect.not.stringContaining('Mapping') } })
    okResult(await host.send('assignments.reset', { task: 'reviewDraft' }))
    expect(okResult(await host.send('providers.remove', { id: c.id }))).toEqual({ removed: c.id })
    expect((await list()).providers.map((p) => p.kind)).toEqual(['codex'])
  })

  it('a Provider a Task runs on only by default is removed, and the Task moves to the default of the Providers left', async () => {
    const c = addClaude(db)
    const x = addCodex(db)
    const host = providerHost(db)
    okResult(await host.send('providers.remove', { id: c.id }))
    okResult(await host.send('generate', GENERATE_REQUEST))
    expect(host.callsOn(x)[0]).toEqual(['generate', 'gpt-6.2-sol', null])
  })
})
