import { describe, it, expect, beforeEach } from 'vitest'
import type Database from 'better-sqlite3'
import type { HostRequest, HostResponse } from '@jff/shared'
import { openDb, setAnswerBank, setProfile } from '../db/repos.js'
import { handleRequest, type HandlerDeps } from '../handlers.js'
import { aiAnswering } from '../testing/stubDriver.js'
import { aiOn, scriptedProvider, type FakeProvider } from '../testing/fakeAi.js'
import { resolveModels } from '../llm/models.js'

// Ticket #31 at seam 2 of spec #6: the `option.pick` request goes through the
// host's request handler with a real in-memory database and the scripted
// fake Provider. What is asserted is what the request answers and what the
// model was shown.

let db: Database.Database
let deps: HandlerDeps
let provider: FakeProvider

beforeEach(() => {
  db = openDb(':memory:')
  provider = scriptedProvider({ tasks: { optionPick: { reply: { position: null } } } })
  setProfile(db, {
    firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+15550100',
    city: 'Paris', country: 'France', linkedin: 'https://linkedin.com/in/ada',
  })
  setAnswerBank(db, { relocate: 'Yes' })
  deps = {
    db,
    ai: aiOn(provider, { models: resolveModels({ optionPick: 'gpt-pick-test' }) }),
    config: { claudePath: '/bin/true', codexPath: '/bin/true', projectsPaths: [], dbPath: ':memory:', authCachePath: '/tmp/jff-auth.json', capturesDir: '/nonexistent/jff-captures', privateStringsPath: '/nonexistent/jff-private-strings.txt', models: {} },
    selfCheckFn: async () => { throw new Error('not used') },
  }
})

const RELOCATE = { label: 'Are you open to relocation?', value: 'Yes', options: ['Select...', 'Yes, I would relocate', 'No'] }
const COUNTRY = { label: 'Country of residence', value: 'France', options: ['French Republic', 'Federal Republic of Germany', 'Kingdom of Spain'] }

async function pick(params: { label: string; value: string; options: string[] }): Promise<HostResponse> {
  return handleRequest(deps, { requestId: crypto.randomUUID(), method: 'option.pick', params } as HostRequest)
}

const promptSent = (): string => provider.callsOf('optionPick')[0]!.prompt

describe('option.pick', () => {
  it('answers with the position of the Option the model pointed at, and nothing else', async () => {
    provider.script.tasks = { optionPick: { reply: { position: 1 } } }
    const r = await pick(RELOCATE)
    expect(r).toMatchObject({ ok: true })
    if (!r.ok) throw new Error('failed')
    expect(r.result).toEqual({ position: 1 })
  })

  it('answers none when the model says none', async () => {
    const r = await pick(RELOCATE)
    if (!r.ok) throw new Error('failed')
    expect(r.result).toEqual({ position: null })
  })

  it.each([
    ['a position past the last Option', { position: 3 }],
    ['a negative position', { position: -1 }],
    ['an Option\'s text instead of a position', { position: 'No' }],
    ['a fraction', { position: 1.5 }],
    ['written text', 'Yes, I would relocate'],
    ['a position beside an Option\'s text', { position: 1, value: 'Yes, definitely', text: 'I would love to move' }],
  ])('answers none for %s', async (_what, reply) => {
    // A driver that enforces nothing: what is refused here is the Native host's doing.
    deps = { ...deps, ai: aiAnswering(reply).ai }
    const r = await pick(RELOCATE)
    if (!r.ok) throw new Error('failed')
    expect(r.result).toEqual({ position: null })
  })

  it('shows the model the label, the stored Value and the Options, and nothing else from the Profile', async () => {
    await pick(COUNTRY)
    const prompt = promptSent()
    expect(prompt).toContain('Country of residence')
    expect(prompt).toContain('<stored_answer>France</stored_answer>')
    for (const o of COUNTRY.options) expect(prompt).toContain(o)
    for (const other of ['Ada', 'Lovelace', 'ada@example.com', '5550100', 'Paris', 'linkedin']) {
      expect(prompt).not.toContain(other)
    }
  })

  it('runs one Option pick, on the Option pick model', async () => {
    await pick(RELOCATE)
    expect(provider.calls).toHaveLength(1)
    expect(provider.calls[0]).toMatchObject({ task: 'optionPick', model: 'gpt-pick-test' })
  })

  it('a model call that fails answers an error the panel can name', async () => {
    provider.script.tasks = { optionPick: { error: 'timeout', message: 'codex timed out' } }
    const r = await pick(RELOCATE)
    expect(r).toMatchObject({ ok: false, error: { kind: 'timeout' } })
  })

  it('a failed pick is not replayed: the same request asks the model again', async () => {
    provider.script.tasks = { optionPick: { error: 'rate_limit', message: 'slow down' } }
    const requestId = crypto.randomUUID()
    const req = { requestId, method: 'option.pick', params: RELOCATE } as HostRequest
    expect((await handleRequest(deps, req)).ok).toBe(false)
    provider.script.tasks = { optionPick: { reply: { position: 2 } } }
    expect(await handleRequest(deps, req)).toMatchObject({ ok: true, result: { position: 2 } })
  })
})
