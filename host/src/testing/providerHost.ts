// Test-only, outside the host's build. A Native host's AI path on a database
// that holds Providers (spec #120): the driver pool, the router and the AI
// caller the Native host builds, with a scripted fake Provider built for each
// Provider from its row. A test asserts which Provider's driver received a
// call, on which model and effort, and what the request answered.
import type Database from 'better-sqlite3'
import type { HostResponse, Provider, Task } from '@jff/shared'
import { createAiCaller, type SleepFn } from '../ai/aiCaller.js'
import type { ProviderSpec } from '../ai/driver.js'
import { createProviderPool } from '../ai/providerPool.js'
import type { HostConfig } from '../config.js'
import { createAiCallLog } from '../db/aiCalls.js'
import { addProvider } from '../db/providers.js'
import { handleRaw, type HandlerDeps } from '../handlers.js'
import { createProviderRouter } from '../providerDefaults.js'
import { factsReply, mappingReply, scriptedProvider, type FakeProvider, type FakeScript } from './fakeAi.js'

/** Every Task a request test here makes answers with a reply its schema accepts. */
export const ANSWERS: FakeScript = {
  tasks: {
    mapping: { reply: mappingReply([{ ref: '0:1', decision: 'custom' }]) },
    generate: { reply: { draft: 'I wrote the first published algorithm.', missing: null } },
    reviewDraft: { reply: { draft: 'I wrote the first published algorithm.', unsupported: [] } },
    factsExtract: { reply: factsReply() },
  },
}

export interface Built { spec: ProviderSpec; fake: FakeProvider }

export interface ProviderHostOptions {
  /** The script of the fake built for a Provider, by the spec it is built
   *  from. Absent: ANSWERS for every Provider. */
  scriptFor?: (spec: ProviderSpec) => FakeScript
  /** The AI caller's wait before a retry. Absent: none. */
  sleep?: SleepFn
}

export function providerHost(db: Database.Database, opts: ProviderHostOptions = {}) {
  const built: Built[] = []
  const factory = (spec: ProviderSpec): FakeProvider => {
    const fake = scriptedProvider(opts.scriptFor?.(spec) ?? structuredClone(ANSWERS))
    built.push({ spec, fake })
    return fake
  }
  const pool = createProviderPool({ claude: factory, codex: factory })
  const deps: HandlerDeps = {
    db,
    ai: createAiCaller({ route: createProviderRouter(db, pool), log: createAiCallLog(db), sleep: opts.sleep ?? (async () => {}) }),
    pool,
    config: { claudePath: '/opt/tools/bin/claude', codexPath: '/opt/tools/bin/codex', projectsPaths: [] } as unknown as HostConfig,
    selfCheckFn: async () => { throw new Error('not used') },
  }
  const send = (method: string, params: unknown): Promise<HostResponse> =>
    handleRaw(deps, { requestId: crypto.randomUUID(), method, params })
  /** The drivers built for a Provider, oldest first. Each Provider of a test
   *  has a binary path of its own. */
  const driversOf = (p: Provider): Built[] => built.filter((b) => b.spec.kind === p.kind && b.spec.binaryPath === p.binaryPath)
  /** Every call each Provider's drivers received: [task, model, effort]. */
  const callsOn = (p: Provider): [Task, string, string | null][] =>
    driversOf(p).flatMap((b) => b.fake.calls.map((c): [Task, string, string | null] => [c.task, c.model, c.effort]))
  return { send, built, driversOf, callsOn, deps }
}

export const addClaude = (db: Database.Database, over: Partial<Provider> = {}): Provider =>
  addProvider(db, { kind: 'claude', name: 'Claude Code', binaryPath: '/opt/tools/bin/claude', configHome: '', auth: 'signIn', ...over })
export const addCodex = (db: Database.Database, over: Partial<Provider> = {}): Provider =>
  addProvider(db, { kind: 'codex', name: 'Codex', binaryPath: '/opt/tools/bin/codex', configHome: '', auth: 'signIn', ...over })

export function okResult<T>(res: HostResponse): T {
  if (!res.ok) throw new Error(`expected ok, got ${res.error.kind}: ${res.error.message}`)
  return res.result as T
}

/** A Mapping request over one text Field with no Known key. */
export const MAPPING_REQUEST = {
  epoch: 5, url: 'https://boards.greenhouse.io/acme/jobs/1', hostname: 'boards.greenhouse.io',
  company: 'Acme', jobText: 'Senior engineer wanted.',
  fields: [{
    frameId: 0, fid: 1, epoch: 5, label: 'Describe a hard bug you fixed.', name: null,
    idAttr: null, kind: 'text', options: [], required: false, visible: true,
    currentValue: null, demographic: false,
  }],
}

/** A Generation request for one question. */
export const GENERATE_REQUEST = { handle: { frameId: 0, fid: 3, epoch: 1 }, questionRaw: 'Why us?', jobText: 'Senior engineer wanted.', company: 'Acme' }
