import { describe, it, expect, beforeEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { HostResponse, LimitsList, Provider, ResolveResult } from '@jff/shared'
import { createAiCaller } from './ai/aiCaller.js'
import type { ProviderDriver, ProviderSpec } from './ai/driver.js'
import { createProviderPool } from './ai/providerPool.js'
import type { HostConfig } from './config.js'
import { openDb } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { createProviderRouter } from './providerDefaults.js'
import { ANSWERS, MAPPING_REQUEST, addClaude, addCodex, okResult } from './testing/providerHost.js'
import { scriptedProvider, type FakeProvider, type FakeScript } from './testing/fakeAi.js'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * The Limit windows request (spec #120, ticket #134) at the Native host's
 * request seam: the handler on a database that holds the Providers, each
 * Provider's driver a scripted fake built from its row. A test asserts the
 * response and what each fake was asked for.
 */

const SESSION = { kind: 'session', model: null, usedShare: 0.11, resetsAt: '2026-12-12T23:00:00.000Z' }
const WEEKLY = { kind: 'weekly', model: null, usedShare: 0.75, resetsAt: '2026-12-15T08:00:00.000Z' }
const WEEKLY_FABLE = { kind: 'weeklyModel', model: 'fable', usedShare: 0.73, resetsAt: '2026-12-15T08:00:00.000Z' }

interface HostOpts {
  /** The script of the fake built for a Provider. Absent: ANSWERS. */
  scriptFor?: (spec: ProviderSpec) => FakeScript
  /** The driver the pool hands out for a Provider, given its fake. Absent: the fake. */
  driverFor?: (spec: ProviderSpec, fake: FakeProvider) => ProviderDriver
  limitsTimeoutMs?: number
}

function hostOn(db: Database.Database, opts: HostOpts = {}) {
  const built: { spec: ProviderSpec; fake: FakeProvider }[] = []
  const factory = (spec: ProviderSpec): ProviderDriver => {
    const fake = scriptedProvider(opts.scriptFor?.(spec) ?? structuredClone(ANSWERS))
    built.push({ spec, fake })
    return opts.driverFor?.(spec, fake) ?? fake
  }
  const pool = createProviderPool({ claude: factory, codex: factory })
  const deps: HandlerDeps = {
    db,
    ai: createAiCaller({ route: createProviderRouter(db, pool), sleep: async () => {} }),
    pool,
    config: { claudePath: '/opt/tools/bin/claude', codexPath: '/opt/tools/bin/codex', projectsPaths: [] } as unknown as HostConfig,
    selfCheckFn: async () => { throw new Error('not used') },
    ...(opts.limitsTimeoutMs === undefined ? {} : { limitsTimeoutMs: opts.limitsTimeoutMs }),
  }
  const send = (method: string, params: unknown): Promise<HostResponse> =>
    handleRaw(deps, { requestId: crypto.randomUUID(), method, params })
  /** Every reading the fakes built for a Provider were asked for. */
  const readingsOn = (p: Provider): string[] =>
    built.filter((b) => b.spec.binaryPath === p.binaryPath).flatMap((b) => b.fake.readings)
  return { send, readingsOn }
}

let db: Database.Database
beforeEach(() => { db = openDb(':memory:') })

const limitsOf = async (host: ReturnType<typeof hostOn>): Promise<LimitsList> => okResult<LimitsList>(await host.send('limits.list', {}))

describe('limits.list', () => {
  it('returns each Provider\'s windows with kind, share used and reset time, in the order they were created', async () => {
    const claude = addClaude(db)
    const codex = addCodex(db)
    const host = hostOn(db, {
      scriptFor: (spec) => ({ ...structuredClone(ANSWERS), limits: spec.kind === 'claude' ? [SESSION, WEEKLY, WEEKLY_FABLE] : [WEEKLY] }),
    })

    expect(await limitsOf(host)).toEqual({
      providers: [
        { id: claude.id, name: 'Claude Code', kind: 'claude', limits: { available: true, windows: [SESSION, WEEKLY, WEEKLY_FABLE] } },
        { id: codex.id, name: 'Codex', kind: 'codex', limits: { available: true, windows: [WEEKLY] } },
      ],
    })
  })

  it('answers no Providers when there are none', async () => {
    expect(await limitsOf(hostOn(db))).toEqual({ providers: [] })
  })

  it('reports a Provider whose reading throws as unavailable with the reason, and still returns the others\' windows', async () => {
    const claude = addClaude(db)
    const codex = addCodex(db)
    const host = hostOn(db, {
      scriptFor: () => ({ ...structuredClone(ANSWERS), limits: [WEEKLY] }),
      // A driver whose own guard let an exception through.
      driverFor: (spec, fake) => spec.kind === 'claude'
        ? { ...fake, readLimits: () => Promise.reject(new Error('control channel closed')) }
        : fake,
    })

    const { providers } = await limitsOf(host)
    expect(providers.map((p) => [p.id, p.limits])).toEqual([
      [claude.id, { available: false, reason: expect.stringContaining('control channel closed') }],
      [codex.id, { available: true, windows: [WEEKLY] }],
    ])
  })

  it('reports a Provider whose reading never answers as timed out once the bound passes, and a Mapping request sent after it runs', async () => {
    const claude = addClaude(db)
    const codex = addCodex(db)
    const host = hostOn(db, {
      limitsTimeoutMs: 30,
      scriptFor: (spec) => ({ ...structuredClone(ANSWERS), limits: spec.kind === 'codex' ? () => new Promise(() => {}) : [SESSION] }),
    })

    const { providers } = await limitsOf(host)
    expect(providers.map((p) => [p.id, p.limits])).toEqual([
      [claude.id, { available: true, windows: [SESSION] }],
      [codex.id, { available: false, reason: 'timed out' }],
    ])

    // With both kinds present Mapping runs on the Codex Provider, the one
    // whose reading is still hanging.
    const mapping = await host.send('resolve.mapping', MAPPING_REQUEST)
    expect(okResult<ResolveResult>(mapping).llmError).toBeNull()
  })

  it('reports an API key Provider as unavailable without reading its Limit windows', async () => {
    const keyed = addClaude(db, { name: 'Claude API', binaryPath: '/opt/tools/bin/claude-api', auth: 'apiKey' })
    const signedIn = addClaude(db)
    const host = hostOn(db, { scriptFor: () => ({ ...structuredClone(ANSWERS), limits: [SESSION] }) })

    const { providers } = await limitsOf(host)
    expect(providers.map((p) => [p.id, p.limits])).toEqual([
      [keyed.id, { available: false, reason: expect.stringMatching(/API key/) }],
      [signedIn.id, { available: true, windows: [SESSION] }],
    ])
    expect(host.readingsOn(keyed)).not.toContain('limits')
    expect(host.readingsOn(signedIn)).toContain('limits')
  })

})
