import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import type { HostResponse } from '@jff/shared'
import { openDb, setAboutMe, setAnswerBank, setProfile } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { resolveModels } from './llm/models.js'

// Ticket #147 at seam 1 of spec #146: the `fact.pick` request through the
// host's request handler, with a real in-memory database, Project notes on
// disk and a fake structured-task runner. What is asserted is what the request
// answers and what the model was shown.

const structured = vi.fn(async (_prompt: string, _schema?: unknown, _opts?: unknown): Promise<unknown> => ({ picks: [] }))
const writer = vi.fn(async (): Promise<unknown> => { throw new Error('the Fact pick never calls the writer') })

let db: Database.Database
let deps: HandlerDeps
let dir: string

const RESUME = 'Ada Lovelace\nSoftware engineer.\n\nBuilt the billing service in   TypeScript and Node.js, 2019 to 2024.'
const ABOUT_ME = 'I hold a valid work permit for the European Union. I can start in two weeks.'
const NOTES = 'Analytical engine notes: wrote the first published algorithm for Bernoulli numbers.'

const QUESTION = 'Have you worked with TypeScript?'
const YES_NO = ['Yes', 'No']

function withNotes(...files: string[]): void {
  deps.config.projectsPaths = files.map((text, i) => {
    const path = join(dir, `notes-${i}.md`)
    writeFileSync(path, text, 'utf8')
    return path
  })
}

beforeEach(() => {
  db = openDb(':memory:')
  dir = mkdtempSync(join(tmpdir(), 'jff-factpick-'))
  setProfile(db, { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+15550100' })
  setAboutMe(db, ABOUT_ME)
  structured.mockReset()
  structured.mockImplementation(async () => ({ picks: [] }))
  writer.mockClear()
  deps = {
    db,
    runner: { complete: writer } as unknown as HandlerDeps['runner'],
    codex: { complete: structured } as unknown as HandlerDeps['codex'],
    models: resolveModels({}),
    config: { claudePath: '/bin/true', codexPath: '/bin/true', projectsPaths: [], dbPath: ':memory:', authCachePath: '/tmp/jff-auth.json', capturesDir: '/nonexistent/jff-captures', privateStringsPath: '/nonexistent/jff-private-strings.txt', models: {} },
    selfCheckFn: async () => { throw new Error('not used') },
  }
  withNotes(NOTES)
})

afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

interface Params { label?: string; description?: string; options?: string[]; multiple?: boolean; cvText?: string; [extra: string]: unknown }

async function factPick(params: Params = {}): Promise<HostResponse> {
  return await handleRaw(deps, {
    requestId: crypto.randomUUID(), method: 'fact.pick',
    params: { label: QUESTION, options: YES_NO, multiple: false, cvText: RESUME, ...params },
  })
}

/** The request's result, failing the test when the request was refused. */
async function result(params: Params = {}): Promise<unknown> {
  const r = await factPick(params)
  if (!r.ok) throw new Error(`refused: ${r.error.kind} ${r.error.message}`)
  return r.result
}

/** The model answers this reply to the next call. */
function modelSays(reply: unknown): void {
  structured.mockImplementation(async () => reply)
}

const pickYes = (...basis: unknown[]): unknown => ({ picks: [{ position: 0, basis }] })

const promptSent = (): string => structured.mock.calls[0]![0]

describe('fact.pick answers picked when the passage is in the source it names', () => {
  it('from the Resume the request carried', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'Built the billing service in TypeScript' }))
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'resume', passage: 'Built the billing service in TypeScript' }] }],
      model: 'claude-opus-5-5',
    })
  })

  it('from About me', async () => {
    modelSays(pickYes({ source: 'about_me', passage: 'I hold a valid work permit for the European Union.' }))
    expect(await result({ label: 'Are you authorised to work in the EU?' })).toMatchObject({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'about_me', passage: 'I hold a valid work permit for the European Union.' }] }],
    })
  })

  it('from Project notes', async () => {
    modelSays(pickYes({ source: 'project_notes', passage: 'wrote the first published algorithm for Bernoulli numbers' }))
    expect(await result({ label: 'Have you published an algorithm?' })).toMatchObject({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'project_notes', passage: 'wrote the first published algorithm for Bernoulli numbers' }] }],
    })
  })

  it('when the passage differs from the source only in spaces and line breaks', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'Software engineer. Built the billing\nservice in TypeScript' }))
    expect(await result()).toMatchObject({ outcome: 'picked', picks: [{ position: 0 }] })
  })

  it('keeps three Basis items and ignores the rest, even a fourth that would fail', async () => {
    modelSays(pickYes(
      { source: 'resume', passage: 'Software engineer.' },
      { source: 'resume', passage: 'TypeScript and Node.js' },
      { source: 'about_me', passage: 'I can start in two weeks.' },
      { source: 'resume', passage: 'an invented quote' },
    ))
    const r = await result() as { outcome: string; picks: { basis: unknown[] }[] }
    expect(r.outcome).toBe('picked')
    expect(r.picks[0]!.basis).toEqual([
      { source: 'resume', passage: 'Software engineer.' },
      { source: 'resume', passage: 'TypeScript and Node.js' },
      { source: 'about_me', passage: 'I can start in two weeks.' },
    ])
  })
})

describe('fact.pick answers unchecked when a passage fails the check', () => {
  it('when it differs from the source in one letter', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'Built the billing service in TypeScrypt' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('when it differs from the source in case', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'built the billing service in typescript' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('when one of its items fails and the others pass', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'Software engineer.' }, { source: 'resume', passage: 'Ten years of Rust.' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('when the passage is in About me but named as the Resume', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'I can start in two weeks.' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('when the passage appears only in the question or in an Option', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'Have you worked with TypeScript?' }))
    expect(await result()).toMatchObject({ outcome: 'unchecked' })
    structured.mockClear()
    modelSays(pickYes({ source: 'about_me', passage: 'Yes, with TypeScript since 2015' }))
    expect(await result({ options: ['Yes, with TypeScript since 2015', 'No'] })).toMatchObject({ outcome: 'unchecked' })
  })

  it('when the passage is over 300 characters, though the source holds it', async () => {
    const long = `Wrote ${'a very long passage about engines '.repeat(9)}and more.`
    expect(long.length).toBeGreaterThan(300)
    modelSays(pickYes({ source: 'resume', passage: long }))
    expect(await result({ cvText: `${RESUME}\n${long}` })).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
    // The same source and a passage of 300 characters or fewer from it passes.
    structured.mockClear()
    modelSays(pickYes({ source: 'resume', passage: long.slice(0, 300) }))
    expect(await result({ cvText: `${RESUME}\n${long}` })).toMatchObject({ outcome: 'picked' })
  })

  it('when the passage is in the stored Project notes only past where the prompt cut them', async () => {
    const tail = 'Led the difference engine rewrite.'
    withNotes(`${'x'.repeat(4_500)}\n${tail}`)
    modelSays(pickYes({ source: 'project_notes', passage: tail }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
    // Inside the cut, the same passage passes.
    structured.mockClear()
    withNotes(`${tail}\n${'x'.repeat(4_500)}`)
    expect(await result()).toMatchObject({ outcome: 'picked' })
  })

  it('when the position has no Basis item', async () => {
    modelSays({ picks: [{ position: 0, basis: [] }] })
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
    modelSays({ picks: [{ position: 0 }] })
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('when a Basis item is not a passage from a named source', async () => {
    modelSays(pickYes({ source: 'job_post', passage: 'TypeScript' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
    modelSays(pickYes({ source: 'resume', passage: '' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })
})

describe('fact.pick answers none', () => {
  it('for a position outside the Options', async () => {
    modelSays({ picks: [{ position: 2, basis: [{ source: 'resume', passage: 'Software engineer.' }] }] })
    expect(await result()).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
    modelSays({ picks: [{ position: -1, basis: [{ source: 'resume', passage: 'Software engineer.' }] }] })
    expect(await result()).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
  })

  it('for two positions', async () => {
    const basis = [{ source: 'resume', passage: 'Software engineer.' }]
    modelSays({ picks: [{ position: 0, basis }, { position: 1, basis }] })
    expect(await result()).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
  })

  it('for a reply that is not the expected shape', async () => {
    for (const reply of [null, 'Yes', { position: 0 }, { picks: 'Yes' }, { picks: [{ position: 'Yes', basis: [] }] }, { picks: [{ position: 0.5, basis: [] }] }]) {
      modelSays(reply)
      expect(await result()).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
    }
  })

  it('with the gap as one line, cut at the cap Generation uses', async () => {
    modelSays({ picks: [], missing: 'Nothing stored says\n\nwhether   you used TypeScript. ' })
    expect(await result()).toEqual({ outcome: 'none', missing: 'Nothing stored says whether you used TypeScript.', model: 'claude-opus-5-5' })
    modelSays({ picks: [], missing: `Missing ${'y'.repeat(400)}` })
    const r = await result() as { missing: string }
    expect(r.missing).toHaveLength(300)
    expect(r.missing.startsWith('Missing yyy')).toBe(true)
  })

  it('with no missing field when the model gave no gap, or a blank one', async () => {
    modelSays({ picks: [] })
    expect(await result()).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
    modelSays({ picks: [], missing: '   ' })
    expect(await result()).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
  })
})

describe('fact.pick keeps only what the host owns', () => {
  it('drops a gap line beside a pick', async () => {
    modelSays({ ...(pickYes({ source: 'resume', passage: 'Software engineer.' }) as object), missing: 'Years of TypeScript.' })
    const r = await result()
    expect(r).toMatchObject({ outcome: 'picked' })
    expect(r).not.toHaveProperty('missing')
  })

  it('loses any text field the model adds to its reply, to a pick or to a Basis item', async () => {
    modelSays({
      value: 'Yes, for five years', answer: 'I love TypeScript',
      picks: [{ position: 0, answer: 'Yes', basis: [{ source: 'resume', passage: 'Software engineer.', value: 'invented' }] }],
    })
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [{ source: 'resume', passage: 'Software engineer.' }] }],
      model: 'claude-opus-5-5',
    })
  })
})

describe('fact.pick shows the model', () => {
  it('each source that has content, outside the fences, and the question, the help text and every Option fenced with its position', async () => {
    setAnswerBank(db, { relocate: 'yes' })
    await handleRaw(deps, {
      requestId: crypto.randomUUID(), method: 'save',
      params: {
        url: 'https://jobs.example.com/apply', company: 'Example Ltd', generatedCount: 0,
        items: [{ handle: { frameId: 0, fid: 1, epoch: 1 }, questionRaw: 'Can you be on site one day a week?', answer: 'Yes, on Tuesdays.', reusability: 'reusable', fieldKey: null }],
      },
    })
    await result({ description: 'Answer for your current role only.', options: ['Yes', 'No', 'Prefer not to say'] })
    const prompt = promptSent()
    expect(prompt).toContain('Built the billing service in   TypeScript')
    expect(prompt).toContain(ABOUT_ME)
    expect(prompt).toContain(NOTES)
    expect(prompt).toContain('firstName: Ada')
    expect(prompt).toContain('relocate: Yes')
    expect(prompt).toContain('<stored_question>Can you be on site one day a week?</stored_question>')
    expect(prompt).toContain('Yes, on Tuesdays.')
    expect(prompt).toContain(`<field_label>${QUESTION}</field_label>`)
    expect(prompt).toContain('<field_description>Answer for your current role only.</field_description>')
    expect(prompt).toMatch(/position=0 <option>Yes<\/option>/)
    expect(prompt).toMatch(/position=1 <option>No<\/option>/)
    expect(prompt).toMatch(/position=2 <option>Prefer not to say<\/option>/)
  })

  it('no Resume, About me or Project notes block when there is none, and the request still answers', async () => {
    setAboutMe(db, '')
    withNotes()
    const r = await result({ cvText: undefined })
    expect(r).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
    const prompt = promptSent()
    expect(prompt).not.toContain('CANDIDATE CV (trusted')
    expect(prompt).not.toContain('ABOUT ME (trusted')
    expect(prompt).not.toContain('PROJECT NOTES (trusted')
    expect(prompt).not.toContain('Software engineer.')
    // The Profile block is there all the same.
    expect(prompt).toContain('firstName: Ada')
  })

  it('a passage cannot rest on a source left out of the prompt', async () => {
    setAboutMe(db, '')
    modelSays(pickYes({ source: 'about_me', passage: 'I can start in two weeks.' }))
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('no Saved answer to an accommodation question, while another Saved answer is there', async () => {
    for (const [questionRaw, answer] of [['Do you need any accommodation during the interview?', 'NEEDS-EN'], ['Can you relocate?', 'RELOCATE-YES']]) {
      await handleRaw(deps, {
        requestId: crypto.randomUUID(), method: 'save',
        params: {
          url: 'https://jobs.example.com/apply', company: 'Example Ltd', generatedCount: 0,
          items: [{ handle: { frameId: 0, fid: 2, epoch: 1 }, questionRaw, answer, reusability: 'reusable', fieldKey: null }],
        },
      })
    }
    await result()
    expect(promptSent()).toContain('RELOCATE-YES')
    expect(promptSent()).not.toContain('NEEDS-EN')
  })
})

describe('fact.pick refuses with no AI call', () => {
  const options = (n: number): string[] => Array.from({ length: n }, (_, i) => `Option ${i + 1}`)

  it('a request with 40 Options reaches the model and answers', async () => {
    const r = await factPick({ options: options(40) })
    expect(r).toMatchObject({ ok: true, result: { outcome: 'none' } })
    expect(structured).toHaveBeenCalledTimes(1)
    expect(promptSent()).toContain('position=39 <option>Option 40</option>')
  })

  it.each([
    ['41 Options', { options: options(41) }],
    ['no Options', { options: [] }],
    ['a question about accommodation needs', { label: 'Do you need any accommodations to take part in the interview?' }],
    ['a question about accommodation needs, in Portuguese', { label: 'Você precisa de alguma adaptação?' }],
    ['multiple: true', { multiple: true }],
    ['Job posting text beside the valid params', { jobText: 'Acme builds payment rails.' }],
  ])('refuses %s as a bad request', async (_name, params) => {
    const r = await factPick(params)
    expect(r).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect(structured).not.toHaveBeenCalled()
  })

  it('answers the same request without the Job posting text', async () => {
    expect(await factPick()).toMatchObject({ ok: true, result: { outcome: 'none' } })
  })
})

describe('fact.pick runs on its own Model assignment', () => {
  it('the factPick model by default, and an override changes it while optionPick keeps its own', async () => {
    modelSays(pickYes({ source: 'resume', passage: 'Software engineer.' }))
    expect(await result()).toMatchObject({ model: 'claude-opus-5-5' })
    expect(structured.mock.calls[0]![2]).toMatchObject({ model: 'claude-opus-5-5' })

    deps.models = resolveModels({ factPick: 'claude-fable-5-2' })
    expect(deps.models.optionPick).toBe('claude-opus-5-5')
    structured.mockClear()
    expect(await result()).toMatchObject({ outcome: 'picked', model: 'claude-fable-5-2' })
    expect(structured.mock.calls[0]![2]).toMatchObject({ model: 'claude-fable-5-2' })

    structured.mockClear()
    modelSays({ position: null })
    await handleRaw(deps, { requestId: crypto.randomUUID(), method: 'option.pick', params: { label: 'Relocate?', value: 'Yes', options: YES_NO } })
    expect(structured.mock.calls[0]![2]).toMatchObject({ model: 'claude-opus-5-5' })
  })
})
