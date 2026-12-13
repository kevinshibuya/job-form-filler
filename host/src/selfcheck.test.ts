import { describe, it, expect, beforeEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { HostResponse, Provider, ProviderKind, SelfCheck } from '@jff/shared'
import { createAiCaller } from './ai/aiCaller.js'
import type { AccountReading, ProviderSpec } from './ai/driver.js'
import { createProviderPool } from './ai/providerPool.js'
import { createClaudeDriver } from './ai/claudeDriver.js'
import { createTempCodexDriver, type TempAccountIo } from './ai/tempDrivers.js'
import { claudeTranscript, replayQuery } from './testing/claudeReplay.js'
import type { HostConfig } from './config.js'
import { addProvider } from './db/providers.js'
import { openDb } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { createProviderRouter } from './providerDefaults.js'
import { createSelfCheck, selfCheck } from './selfcheck.js'
import { factsReply, mappingReply, scriptedProvider, type FakeProvider, type FakeScript } from './testing/fakeAi.js'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * The Self-check (spec #120, decision 57; ticket #128) at the Native host's
 * request seam: the handler on a database that holds the Providers, with the
 * Self-check and the AI caller the Native host builds, each Provider's driver
 * a scripted fake built from its row. What a test asserts is the response and
 * what each fake was asked for.
 */

const SIGNED_IN: AccountReading = { installed: true, signedIn: true, detail: 'signed in', accountType: null, plan: null }

/** Every structured Task the tests ask for answers with a reply its schema accepts. */
const ANSWERS: FakeScript = {
  tasks: {
    mapping: { reply: mappingReply([{ ref: '0:1', decision: 'custom' }]) },
    factsExtract: { reply: factsReply({ email: 'ada@example.com' }) },
  },
}

interface Built { spec: ProviderSpec; fake: FakeProvider }

/** A Native host's Self-check and AI path on `db`, with a fake built for each
 *  Provider from the script of its kind. */
function hostOn(db: Database.Database, scripts: Partial<Record<ProviderKind, FakeScript>> = {}, opts: { timeoutMs?: number } = {}) {
  const built: Built[] = []
  const factory = (spec: ProviderSpec): FakeProvider => {
    const fake = scriptedProvider({ ...structuredClone(ANSWERS), ...scripts[spec.kind] })
    built.push({ spec, fake })
    return fake
  }
  const pool = createProviderPool({ claude: factory, codex: factory })
  const deps: HandlerDeps = {
    db,
    ai: createAiCaller({ route: createProviderRouter(db, pool), sleep: async () => {} }),
    config: { claudePath: '/opt/tools/bin/claude', codexPath: '/opt/tools/bin/codex', projectsPaths: [] } as unknown as HostConfig,
    selfCheckFn: createSelfCheck({ db, pool, dbPath: '/tmp/jff-test.sqlite', ...opts }),
  }
  const send = (method: string, params: unknown): Promise<HostResponse> =>
    handleRaw(deps, { requestId: crypto.randomUUID(), method, params })
  /** The fake of a Provider, by its binary path. */
  const fakeOf = (p: Provider): FakeProvider => {
    const b = built.find((x) => x.spec.kind === p.kind && x.spec.binaryPath === p.binaryPath)
    if (b === undefined) throw new Error(`no driver was built for ${p.name}`)
    return b.fake
  }
  const check = async (): Promise<SelfCheck> => ok<SelfCheck>(await send('selfCheck', {}))
  return { send, check, fakeOf, built }
}

function ok<T>(res: HostResponse): T {
  if (!res.ok) throw new Error(`expected ok, got ${res.error.kind}: ${res.error.message}`)
  return res.result as T
}

const claude = (db: Database.Database, over: Partial<Provider> = {}): Provider =>
  addProvider(db, { kind: 'claude', name: 'Claude Code', binaryPath: '/opt/tools/bin/claude', configHome: '', auth: 'signIn', ...over })
const codex = (db: Database.Database, over: Partial<Provider> = {}): Provider =>
  addProvider(db, { kind: 'codex', name: 'Codex', binaryPath: '/opt/tools/bin/codex', configHome: '', auth: 'signIn', ...over })

const mapping = {
  epoch: 5, url: 'https://boards.greenhouse.io/acme/jobs/1', hostname: 'boards.greenhouse.io',
  company: 'Acme', jobText: 'Senior engineer wanted.',
  fields: [{
    frameId: 0, fid: 1, epoch: 5, label: 'Describe a hard bug you fixed.', name: null,
    idAttr: null, kind: 'text', options: [], required: false, visible: true,
    currentValue: null, demographic: false,
  }],
}

let db: Database.Database
beforeEach(() => { db = openDb(':memory:') })

describe('the Self-check reports each Provider', () => {
  it('lists every Provider in the order they were created, with installed, signed in, a detail line and the account, and no per-CLI field', async () => {
    const c = claude(db)
    const x = codex(db, { name: 'Codex (work)' })
    const host = hostOn(db, {
      claude: { account: { ...SIGNED_IN, detail: 'signed in as a subscriber', accountType: 'subscription', plan: 'pro' } },
      codex: { account: { installed: true, signedIn: false, detail: 'not signed in: run `codex login`', accountType: null, plan: null } },
    })
    const r = await host.check()
    expect(Object.keys(r).sort()).toEqual(['db', 'node', 'providers'])
    expect(r.providers).toEqual([
      { id: c.id, name: 'Claude Code', kind: 'claude', installed: true, signedIn: true, detail: 'signed in as a subscriber', accountType: 'subscription', plan: 'pro' },
      { id: x.id, name: 'Codex (work)', kind: 'codex', installed: true, signedIn: false, detail: 'not signed in: run `codex login`', accountType: null, plan: null },
    ])
  })

  it('reports two Providers of one kind each on its own reading', async () => {
    claude(db, { name: 'Personal' })
    claude(db, { name: 'Work', binaryPath: '/opt/work/bin/claude' })
    const host = hostOn(db)
    const r = await host.check()
    expect(r.providers.map((p) => p.name)).toEqual(['Personal', 'Work'])
    expect(host.built).toHaveLength(2)
  })

  it('reads one account per Provider and makes no AI call; a Mapping request on the same fakes makes one', async () => {
    const c = claude(db)
    const x = codex(db)
    const host = hostOn(db)
    await host.check()
    expect(host.fakeOf(c).readings).toEqual(['account'])
    expect(host.fakeOf(x).readings).toEqual(['account'])
    expect(host.fakeOf(c).calls).toEqual([])
    expect(host.fakeOf(x).calls).toEqual([])

    ok(await host.send('resolve.mapping', mapping))
    expect(host.fakeOf(x).calls.map((call) => call.task)).toEqual(['mapping'])
  })

  it('reports a Provider whose account reading threw as not working, with the reason, and still reports the others', async () => {
    const c = claude(db)
    codex(db)
    const host = hostOn(db, { claude: { account: () => { throw new Error('the runtime crashed') } } })
    const r = await host.check()
    expect(r.providers.find((p) => p.id === c.id)).toMatchObject({ installed: false, signedIn: false, detail: 'the runtime crashed' })
    expect(r.providers.find((p) => p.kind === 'codex')).toMatchObject({ installed: true, signedIn: true })
  })

  it('reports a Provider whose account reading never answers as timed out once the bound passes, and then answers', async () => {
    const c = claude(db)
    codex(db)
    const host = hostOn(db, { claude: { account: () => new Promise<AccountReading>(() => {}) } }, { timeoutMs: 30 })
    const r = await host.check()
    expect(r.providers.find((p) => p.id === c.id)).toMatchObject({ installed: false, signedIn: false, detail: 'timed out' })
    expect(r.providers.find((p) => p.kind === 'codex')).toMatchObject({ installed: true, signedIn: true })
  })

  it('reads every account together', async () => {
    claude(db)
    const x = codex(db)
    let release!: () => void
    const gate = new Promise<void>((done) => { release = done })
    const host = hostOn(db, { claude: { account: async () => { await gate; return SIGNED_IN } } })
    const pending = host.check()
    await vi.waitFor(() => expect(host.fakeOf(x).readings).toEqual(['account']))
    release()
    expect((await pending).providers.every((p) => p.signedIn)).toBe(true)
  })

  it('with no Provider at all, reports none', async () => {
    const r = await hostOn(db).check()
    expect(r.providers).toEqual([])
  })

  it('reports node ok on the current runtime (the plan pins Node >= 20), and a usable database', async () => {
    const r = await hostOn(db).check()
    expect(r.node).toEqual({ ok: true, version: process.version })
    expect(r.db).toEqual({ ok: true, path: '/tmp/jff-test.sqlite' })
  })
})

describe('Onboarding on one working Provider', () => {
  it('with only a Claude Code Provider, the Self-check reports it working and the fact extraction runs on it', async () => {
    const c = claude(db)
    const host = hostOn(db)
    expect((await host.check()).providers).toMatchObject([{ id: c.id, installed: true, signedIn: true }])
    const facts = await host.send('facts.extract', { cvText: 'Ada Lovelace, ada@example.com' })
    expect(facts).toMatchObject({ ok: true, result: { email: 'ada@example.com' } })
    expect(host.fakeOf(c).calls.map((call) => call.task)).toEqual(['factsExtract'])
  })
})

describe('selfCheck', () => {
  it('reports a refused database with the reason, whatever the connection says', async () => {
    const reason = 'The database comes from a newer version of the tool (schema version 9; this Native host knows up to 1).'
    const r = await selfCheck({ dbPath: '/tmp/jff-test.sqlite', dbOk: () => true, dbRefusal: reason, providers: [] })
    expect(r.db).toEqual({ ok: false, path: '/tmp/jff-test.sqlite', detail: reason })
  })
})

describe('the Self-check over the shipped drivers', () => {
  const io = (over: Partial<TempAccountIo> = {}): TempAccountIo => ({
    fileExists: () => true, readAuthCache: () => null, writeAuthEntry: vi.fn(), now: () => new Date('2026-07-27T12:00:00Z'), ...over,
  })

  it('reports a missing claude as not installed and does not start it, and probes the codex that is there', async () => {
    const claudePath = '/nonexistent/tools/bin/claude'
    const codexPath = '/opt/tools/bin/codex'
    const files = io({ fileExists: (p) => p !== claudePath })
    const claude = replayQuery(claudeTranscript('account'))
    const codexProbe = vi.fn(async () => ({ ok: true }))
    const r = await selfCheck({
      dbPath: '/tmp/jff-test.sqlite', dbOk: () => true,
      providers: [
        { provider: { id: 1, name: 'Claude Code', kind: 'claude' }, driver: createClaudeDriver({ kind: 'claude', binaryPath: claudePath, configHome: '', auth: 'signIn' }, { query: claude.query }) },
        { provider: { id: 2, name: 'Codex', kind: 'codex' }, driver: createTempCodexDriver({ kind: 'codex', binaryPath: codexPath, configHome: '', auth: 'signIn' }, { io: files, runner: { complete: codexProbe } }) },
      ],
    })
    expect(r.providers).toMatchObject([
      { name: 'Claude Code', installed: false, signedIn: false, detail: `Claude Code was not found at ${claudePath}.` },
      { name: 'Codex', installed: true, signedIn: true, detail: 'logged in' },
    ])
    expect(claude.queries).toHaveLength(0)
    expect(codexProbe).toHaveBeenCalledTimes(1)
  })
})
