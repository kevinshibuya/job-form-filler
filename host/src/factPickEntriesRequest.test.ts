import { describe, it, expect, beforeEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { HostResponse } from '@jff/shared'
import { openDb, setAboutMe, setAnswerBank, setProfile } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { SAVED_ANSWERS_MAX } from './llm/generate.js'
import { resolveModels } from './llm/models.js'

// Ticket #148 at seam 1 of spec #146: a Fact pick may rest on a whole stored
// entry, a Profile entry, an Answer bank entry or a Saved answer, named by the
// id the prompt gave it. Driven through the host's request handler, with a
// real in-memory database and a fake structured-task runner.

const structured = vi.fn(async (_prompt: string, _schema?: unknown, _opts?: unknown): Promise<unknown> => ({ picks: [] }))
const writer = vi.fn(async (_prompt: string, _schema?: unknown, _opts?: unknown): Promise<unknown> => ({ draft: 'A draft.' }))

let db: Database.Database
let deps: HandlerDeps

const RESUME = 'Ada Lovelace\nSoftware engineer.\nBuilt the billing service in TypeScript and Node.js.'
const ABOUT_ME = 'I can start in two weeks.'
const QUESTION = 'Are you willing to relocate?'
const YES_NO = ['Yes', 'No']

beforeEach(() => {
  db = openDb(':memory:')
  setProfile(db, { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+15550100' })
  setAnswerBank(db, { relocate: 'yes' })
  setAboutMe(db, ABOUT_ME)
  structured.mockReset()
  structured.mockImplementation(async () => ({ picks: [] }))
  writer.mockReset()
  writer.mockImplementation(async () => ({ draft: 'A draft.' }))
  deps = {
    db,
    runner: { complete: writer } as unknown as HandlerDeps['runner'],
    codex: { complete: structured } as unknown as HandlerDeps['codex'],
    models: resolveModels({}),
    config: { claudePath: '/bin/true', codexPath: '/bin/true', projectsPaths: [], dbPath: ':memory:', authCachePath: '/tmp/jff-auth.json', capturesDir: '/nonexistent/jff-captures', privateStringsPath: '/nonexistent/jff-private-strings.txt', models: {} },
    selfCheckFn: async () => { throw new Error('not used') },
  }
})

async function call(method: string, params: unknown): Promise<HostResponse> {
  return await handleRaw(deps, { requestId: crypto.randomUUID(), method, params })
}

/** Stores one Saved answer through the `save` request and answers its id. */
async function saveAnswer(questionRaw: string, answer: string, reusability: 'reusable' | 'company_specific' = 'reusable'): Promise<number> {
  const r = await call('save', {
    url: 'https://jobs.example.com/apply', company: 'Example Ltd', generatedCount: 0,
    items: [{ handle: { frameId: 0, fid: 1, epoch: 1 }, questionRaw, answer, reusability, fieldKey: null }],
  })
  if (!r.ok) throw new Error(`save refused: ${r.error.message}`)
  const list = await call('qa.list', { page: 0 })
  if (!list.ok) throw new Error('qa.list refused')
  const row = (list.result as { items: { id: number; questionRaw: string }[] }).items.find((i) => i.questionRaw === questionRaw)
  if (row === undefined) throw new Error(`no stored row for ${questionRaw}`)
  return row.id
}

async function result(params: Record<string, unknown> = {}): Promise<unknown> {
  const r = await call('fact.pick', { label: QUESTION, options: YES_NO, multiple: false, cvText: RESUME, ...params })
  if (!r.ok) throw new Error(`refused: ${r.error.kind} ${r.error.message}`)
  return r.result
}

function modelSays(reply: unknown): void {
  structured.mockImplementation(async () => reply)
}

const pickYes = (...basis: unknown[]): unknown => ({ picks: [{ position: 0, basis }] })

const promptSent = (): string => structured.mock.calls[0]![0]

describe('fact.pick answers picked on a stored entry the prompt gave an id', () => {
  it('a Reusable Saved answer, with its question and answer as stored', async () => {
    const id = await saveAnswer('Can you be on site one day a week?', '  Yes, on Tuesdays.\n')
    modelSays(pickYes({ id: `saved_answer:${id}` }))
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'saved_answer', question: 'Can you be on site one day a week?', answer: '  Yes, on Tuesdays.\n' }] }],
      model: 'claude-opus-5-5',
    })
  })
})

describe('fact.pick answers a Profile or Answer bank entry with its Known key and its Value as the prompt showed it', () => {
  it('a Profile entry under profile', async () => {
    modelSays(pickYes({ id: 'profile:email' }))
    expect(await result({ label: 'Can we reach you at your email?' })).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'profile', key: 'email', value: 'ada@example.com' }] }],
      model: 'claude-opus-5-5',
    })
  })

  it('an Answer bank entry under answer_bank, its typed Value formatted', async () => {
    modelSays(pickYes({ id: 'answer_bank:relocate' }))
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'answer_bank', key: 'relocate', value: 'Yes' }] }],
      model: 'claude-opus-5-5',
    })
  })
})

describe('fact.pick writes an entry item from the store', () => {
  it('whatever text the model sends beside the id', async () => {
    const id = await saveAnswer('Can you be on site one day a week?', 'Yes, on Tuesdays.')
    modelSays(pickYes(
      { id: `saved_answer:${id}`, source: 'saved_answer', question: 'Do you love us?', answer: 'Yes, forever.' },
      { id: 'answer_bank:relocate', source: 'profile', key: 'relocate', value: 'Anywhere, tomorrow' },
      { id: 'profile:email', source: 'resume', passage: 'Software engineer.' },
    ))
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{
        position: 0,
        basis: [
          { source: 'saved_answer', question: 'Can you be on site one day a week?', answer: 'Yes, on Tuesdays.' },
          { source: 'answer_bank', key: 'relocate', value: 'Yes' },
          { source: 'profile', key: 'email', value: 'ada@example.com' },
        ],
      }],
      model: 'claude-opus-5-5',
    })
  })
})

describe('fact.pick answers unchecked on an id the prompt did not carry', () => {
  it.each([
    ['a Saved answer that does not exist', 'saved_answer:9999'],
    ['a Known key with nothing stored', 'profile:linkedin'],
    ['a Profile key named as an Answer bank entry', 'answer_bank:email'],
    ['an Answer bank key named as a Profile entry', 'profile:relocate'],
    ['a bare Known key', 'email'],
  ])('%s', async (_name, id) => {
    modelSays(pickYes({ id }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('an id that is not a string', async () => {
    modelSays(pickYes({ id: 1 }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('a company-specific Saved answer', async () => {
    const id = await saveAnswer('Why do you want to work at Example Ltd?', 'The billing team.', 'company_specific')
    modelSays(pickYes({ id: `saved_answer:${id}` }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('a Saved answer to an accommodation question', async () => {
    const id = await saveAnswer('Do you need any accommodation during the interview?', 'No.')
    modelSays(pickYes({ id: `saved_answer:${id}` }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('a Saved answer left out because the block was full, though alone it is sent', async () => {
    const older = await saveAnswer('Can you relocate within the EU?', 'Yes.')
    modelSays(pickYes({ id: `saved_answer:${older}` }))
    expect(await result()).toMatchObject({ outcome: 'picked' })
    // A newer Saved answer fills the block, and the older one no longer fits.
    await saveAnswer('Describe the billing service you built.', `It ${'billed customers. '.repeat((SAVED_ANSWERS_MAX - 120) / 18)}`)
    structured.mockClear()
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
    expect(promptSent()).not.toContain('Can you relocate within the EU?')
  })
})

describe('fact.pick on a position that mixes passages and entries', () => {
  it('answers unchecked when the passage passes and the id fails', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'Software engineer.' }, { id: 'saved_answer:9999' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('answers unchecked when the id passes and the passage fails', async () => {
    modelSays(pickYes({ id: 'answer_bank:relocate' }, { source: 'resume', passage: 'Happy to relocate anywhere.' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('answers picked with both items when both pass', async () => {
    modelSays(pickYes({ source: 'about_me', passage: 'I can start in two weeks.' }, { id: 'answer_bank:relocate' }))
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'about_me', passage: 'I can start in two weeks.' }, { source: 'answer_bank', key: 'relocate', value: 'Yes' }] }],
      model: 'claude-opus-5-5',
    })
  })

  it('counts both kinds toward the cap of three, ignoring a fourth that would fail', async () => {
    modelSays(pickYes(
      { id: 'profile:firstName' },
      { source: 'resume', passage: 'Software engineer.' },
      { id: 'answer_bank:relocate' },
      { id: 'saved_answer:9999' },
    ))
    const r = await result() as { outcome: string; picks: { basis: unknown[] }[] }
    expect(r.outcome).toBe('picked')
    expect(r.picks[0]!.basis).toEqual([
      { source: 'profile', key: 'firstName', value: 'Ada' },
      { source: 'resume', passage: 'Software engineer.' },
      { source: 'answer_bank', key: 'relocate', value: 'Yes' },
    ])
  })
})

describe('entry ids reach the Fact pick prompt and no other', () => {
  it('fact.pick carries the id of every entry it lists, and generate over the same store carries none', async () => {
    const onSite = await saveAnswer('Can you be on site one day a week?', 'Yes, on Tuesdays.')
    const english = await saveAnswer('What is your level of English?', 'Fluent.')
    const ids = [
      'profile:firstName', 'profile:lastName', 'profile:email', 'profile:phone',
      'answer_bank:relocate', `saved_answer:${onSite}`, `saved_answer:${english}`,
    ]

    await result()
    const factPrompt = promptSent()
    for (const id of ids) expect(factPrompt).toContain(`[${id}]`)

    structured.mockReset()
    structured.mockImplementation(async () => ({ draft: 'A draft.', unsupported: [] }))
    const r = await call('generate', {
      handle: { frameId: 0, fid: 9, epoch: 1 }, questionRaw: QUESTION, jobText: 'Acme builds payment rails.',
      company: 'Acme', cvText: RESUME, fieldClass: 'personal_fact',
    })
    expect(r).toMatchObject({ ok: true })
    const generatePrompts = [...writer.mock.calls, ...structured.mock.calls].map((c) => c[0])
    expect(generatePrompts.length).toBeGreaterThan(0)
    for (const prompt of generatePrompts) {
      // The same facts are there, without their ids.
      expect(prompt).toContain('email: ada@example.com')
      expect(prompt).toContain('Yes, on Tuesdays.')
      for (const id of ids) expect(prompt).not.toContain(id)
    }
  })
})
