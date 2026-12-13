import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { TASKS, type HostResponse, type Provider, type ProviderKind, type ResolveResult, type Task } from '@jff/shared'
import { createAiCaller } from './ai/aiCaller.js'
import type { ProviderSpec } from './ai/driver.js'
import { createProviderPool } from './ai/providerPool.js'
import type { HostConfig } from './config.js'
import { addProvider, editProvider, removeProvider } from './db/providers.js'
import { openDb } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { createProviderRouter, defaultAssignment } from './providerDefaults.js'
import { mappingReply, scriptedProvider, type FakeProvider, type FakeScript } from './testing/fakeAi.js'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * Defaults (spec #120, ticket #127), at the Native host's request seam: the
 * handler on a database that holds the Providers, with the AI caller the
 * Native host builds, whose drivers are scripted fake Providers built from
 * each Provider's row. What a test asserts is which Provider's driver
 * received the call, on which model and effort, and what the request answered.
 */

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jff-defaults-'))
  dirs.push(dir)
  return join(dir, 'db.sqlite')
}

/** Every Task answers with a reply its schema accepts. */
const ANSWERS: FakeScript = {
  tasks: {
    mapping: { reply: mappingReply([{ ref: '0:1', decision: 'custom' }]) },
    generate: { reply: { draft: 'I wrote the first published algorithm.', missing: null } },
    reviewDraft: { reply: { draft: 'I wrote the first published algorithm.', unsupported: [] } },
  },
}

interface Built { spec: ProviderSpec; fake: FakeProvider }

/** A Native host's AI path on `db`: the driver pool, the router and the AI
 *  caller, with a fake built for each Provider from the script of its kind. */
function hostOn(db: Database.Database, scripts: Partial<Record<ProviderKind, FakeScript>> = {}) {
  const built: Built[] = []
  const factory = (spec: ProviderSpec): FakeProvider => {
    const fake = scriptedProvider(structuredClone(scripts[spec.kind] ?? ANSWERS))
    built.push({ spec, fake })
    return fake
  }
  const pool = createProviderPool({ claude: factory, codex: factory })
  const deps: HandlerDeps = {
    db,
    ai: createAiCaller({ route: createProviderRouter(db, pool), sleep: async () => {} }),
    config: { claudePath: '/opt/tools/bin/claude', codexPath: '/opt/tools/bin/codex', projectsPaths: [] } as unknown as HostConfig,
    selfCheckFn: async () => { throw new Error('not used') },
  }
  const send = (method: string, params: unknown): Promise<HostResponse> =>
    handleRaw(deps, { requestId: crypto.randomUUID(), method, params })
  /** The drivers built for a Provider, oldest first. */
  const driversOf = (p: Provider): Built[] => built.filter((b) => b.spec.kind === p.kind && b.spec.binaryPath === p.binaryPath)
  /** Every call each Provider's drivers received: [task, model, effort]. */
  const callsOn = (p: Provider): [Task, string, string | null][] =>
    driversOf(p).flatMap((b) => b.fake.calls.map((c): [Task, string, string | null] => [c.task, c.model, c.effort]))
  return { send, built, driversOf, callsOn }
}

const mapping = {
  epoch: 5, url: 'https://boards.greenhouse.io/acme/jobs/1', hostname: 'boards.greenhouse.io',
  company: 'Acme', jobText: 'Senior engineer wanted.',
  fields: [{
    frameId: 0, fid: 1, epoch: 5, label: 'Describe a hard bug you fixed.', name: null,
    idAttr: null, kind: 'text', options: [], required: false, visible: true,
    currentValue: null, demographic: false,
  }],
}
const generation = { handle: { frameId: 0, fid: 3, epoch: 1 }, questionRaw: 'Why us?', jobText: 'Senior engineer wanted.', company: 'Acme' }

const claude = (db: Database.Database, over: Partial<Provider> = {}): Provider =>
  addProvider(db, { kind: 'claude', name: 'Claude Code', binaryPath: '/opt/tools/bin/claude', configHome: '', auth: 'signIn', ...over })
const codex = (db: Database.Database, over: Partial<Provider> = {}): Provider =>
  addProvider(db, { kind: 'codex', name: 'Codex', binaryPath: '/opt/tools/bin/codex', configHome: '', auth: 'signIn', ...over })

function ok<T>(res: HostResponse): T {
  if (!res.ok) throw new Error(`expected ok, got ${res.error.kind}: ${res.error.message}`)
  return res.result as T
}

let db: Database.Database
beforeEach(() => { db = openDb(':memory:') })

describe('a Task runs on its default, worked out from the Providers that exist', () => {
  it('with both kinds present, Mapping and the Draft check run on gpt-6.2-sol on Codex, and Generation on claude-opus-5-5 on Claude Code, with no effort', async () => {
    const c = claude(db)
    const x = codex(db)
    const host = hostOn(db)
    ok(await host.send('resolve.mapping', mapping))
    ok(await host.send('generate', generation))
    expect(host.callsOn(x)).toEqual([['mapping', 'gpt-6.2-sol', null], ['reviewDraft', 'gpt-6.2-sol', null]])
    expect(host.callsOn(c)).toEqual([['generate', 'claude-opus-5-5', null]])
  })

  it('with only Claude Code, Mapping runs on claude-sonnet-5-5 and Generation on claude-opus-5-5', async () => {
    const c = claude(db)
    const host = hostOn(db)
    ok(await host.send('resolve.mapping', mapping))
    ok(await host.send('generate', generation))
    expect(host.callsOn(c)).toEqual([
      ['mapping', 'claude-sonnet-5-5', null], ['generate', 'claude-opus-5-5', null], ['reviewDraft', 'claude-sonnet-5-5', null],
    ])
  })

  it('with only Codex, Mapping and Generation both run on gpt-6.2-sol', async () => {
    const x = codex(db)
    const host = hostOn(db)
    ok(await host.send('resolve.mapping', mapping))
    ok(await host.send('generate', generation))
    expect(host.callsOn(x)).toEqual([['mapping', 'gpt-6.2-sol', null], ['generate', 'gpt-6.2-sol', null], ['reviewDraft', 'gpt-6.2-sol', null]])
  })

  it('with two Providers of one kind, a default runs on the one created first, and on the other once that one is removed', async () => {
    const first = codex(db, { name: 'Codex (work)', binaryPath: '/opt/work/codex' })
    const second = codex(db, { name: 'Codex (personal)', binaryPath: '/opt/personal/codex' })
    const host = hostOn(db)
    ok(await host.send('resolve.mapping', mapping))
    expect(host.callsOn(first)).toEqual([['mapping', 'gpt-6.2-sol', null]])
    expect(host.callsOn(second)).toEqual([])

    removeProvider(db, first.id)
    ok(await host.send('resolve.mapping', mapping))
    expect(host.callsOn(second)).toEqual([['mapping', 'gpt-6.2-sol', null]])
    // The removed Provider's driver was stopped at that AI call.
    expect(host.driversOf(first).map((b) => b.fake.stops)).toEqual([1])
  })

  it('with a Codex Provider whose account reading says signed out, Mapping still goes to it and fails as signed out, and Claude Code is never called', async () => {
    const c = claude(db)
    const x = codex(db)
    const host = hostOn(db, {
      codex: {
        account: { installed: true, signedIn: false, detail: 'not signed in', accountType: null, plan: null },
        tasks: { mapping: { error: 'not_authed', message: 'codex is not signed in' } },
      },
    })
    const res = ok<ResolveResult>(await host.send('resolve.mapping', mapping))
    expect(res.llmError).toMatchObject({ kind: 'not_authed' })
    expect(host.callsOn(x)).toEqual([['mapping', 'gpt-6.2-sol', null]])
    expect(host.callsOn(c)).toEqual([])
  })

  it('with no Provider, an AI call fails and says to add one in settings, and no driver is built', async () => {
    const host = hostOn(db)
    const res = await host.send('facts.extract', { cvText: 'Ada Lovelace, ada@example.com' })
    expect(res).toMatchObject({ ok: false, error: { kind: 'not_installed', message: expect.stringMatching(/no Provider.*settings/i) } })
    expect(host.built).toEqual([])
  })
})

describe('one live driver per Provider, compared with its row at each AI call', () => {
  it('builds one driver for a Provider and keeps it across AI calls, built from the row\'s kind, binary path, config home and sign-in', async () => {
    const x = codex(db, { configHome: '/Users/ada/.codex-work' })
    const host = hostOn(db)
    ok(await host.send('resolve.mapping', mapping))
    ok(await host.send('resolve.mapping', mapping))
    expect(host.driversOf(x).map((b) => b.spec)).toEqual([{ kind: 'codex', binaryPath: '/opt/tools/bin/codex', configHome: '/Users/ada/.codex-work', auth: 'signIn' }])
    expect(host.callsOn(x)).toHaveLength(2)
  })

  it('after the config home is changed through another connection, the next AI call stops the old driver and runs on one built with the new config home', async () => {
    const path = tempDbPath()
    const mine = openDb(path)
    const other = openDb(path)
    const x = codex(mine)
    const host = hostOn(mine)
    ok(await host.send('resolve.mapping', mapping))

    editProvider(other, x.id, { configHome: '/Users/ada/.codex-personal' })
    ok(await host.send('resolve.mapping', mapping))

    const [old, now] = host.driversOf(x)
    expect(host.driversOf(x)).toHaveLength(2)
    expect(old!.fake.stops).toBe(1)
    expect(old!.fake.calls).toHaveLength(1)
    expect(now!.spec.configHome).toBe('/Users/ada/.codex-personal')
    expect(now!.fake.calls.map((c) => c.task)).toEqual(['mapping'])
    expect(now!.fake.stops).toBe(0)
    mine.close()
    other.close()
  })

  it('after a rename through another connection, the next AI call runs on the same driver', async () => {
    const path = tempDbPath()
    const mine = openDb(path)
    const other = openDb(path)
    const x = codex(mine)
    const host = hostOn(mine)
    ok(await host.send('resolve.mapping', mapping))
    editProvider(other, x.id, { name: 'Codex (work)' })
    ok(await host.send('resolve.mapping', mapping))
    expect(host.driversOf(x)).toHaveLength(1)
    expect(host.driversOf(x)[0]!.fake.calls).toHaveLength(2)
    expect(host.driversOf(x)[0]!.fake.stops).toBe(0)
    mine.close()
    other.close()
  })

  it('a binary path changed in this process rebuilds the driver too', async () => {
    const c = claude(db)
    const host = hostOn(db)
    ok(await host.send('generate', generation))
    editProvider(db, c.id, { binaryPath: '/usr/local/bin/claude' })
    ok(await host.send('generate', generation))
    expect(host.built.map((b) => [b.spec.binaryPath, b.fake.stops, b.fake.calls.length])).toEqual([
      ['/opt/tools/bin/claude', 1, 2], ['/usr/local/bin/claude', 0, 2],
    ])
  })
})

describe('defaultAssignment', () => {
  const p = (id: number, kind: ProviderKind): Provider => ({ id, kind, name: kind, binaryPath: `/bin/${kind}`, configHome: '', auth: 'signIn', createdAt: '2026-12-12T09:00:00.000Z' })
  const WRITERS: Task[] = ['generate', 'applicationEmail']
  const STRUCTURED = TASKS.filter((t) => !WRITERS.includes(t))

  it('the structured Tasks are every Task but the two writers', () => {
    expect([...STRUCTURED].sort()).toEqual(['applicationEmailCheck', 'applyAddressPick', 'factsExtract', 'mapping', 'optionPick', 'reviewDraft'])
  })

  it('sets every Task for both kinds, Claude Code only and Codex only, each with no effort', () => {
    const at = (providers: Provider[]) => Object.fromEntries(TASKS.map((t) => {
      const a = defaultAssignment(t, providers)
      return [t, a === null ? null : [a.provider.id, a.model, a.effort]]
    }))
    expect(at([p(1, 'claude'), p(2, 'codex')])).toEqual(Object.fromEntries(TASKS.map((t) =>
      [t, WRITERS.includes(t) ? [1, 'claude-opus-5-5', null] : [2, 'gpt-6.2-sol', null]])))
    expect(at([p(1, 'claude')])).toEqual(Object.fromEntries(TASKS.map((t) =>
      [t, WRITERS.includes(t) ? [1, 'claude-opus-5-5', null] : [1, 'claude-sonnet-5-5', null]])))
    expect(at([p(2, 'codex')])).toEqual(Object.fromEntries(TASKS.map((t) => [t, [2, 'gpt-6.2-sol', null]])))
    expect(at([])).toEqual(Object.fromEntries(TASKS.map((t) => [t, null])))
  })

  it('takes the Provider created first when two of the needed kind exist, whatever order they are given in', () => {
    expect(defaultAssignment('mapping', [p(7, 'codex'), p(3, 'codex'), p(5, 'claude')])?.provider.id).toBe(3)
    expect(defaultAssignment('generate', [p(9, 'claude'), p(4, 'claude')])?.provider.id).toBe(4)
  })
})
