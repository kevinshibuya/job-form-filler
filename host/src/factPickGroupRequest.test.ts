import { describe, it, expect, beforeEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { HostResponse } from '@jff/shared'
import { openDb, setAboutMe, setProfile } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { resolveModels } from './llm/models.js'

// Ticket #154 at seam 1 of spec #146: a `fact.pick` request with
// `multiple: true`, for a checkbox group, through the host's request handler
// with an in-memory database and a fake structured-task runner. Each position
// is checked as a single pick is, and a position whose Basis fails leaves the
// set while the others stay.

const structured = vi.fn(async (_prompt: string, _schema?: unknown, _opts?: unknown): Promise<unknown> => ({ picks: [] }))

let db: Database.Database
let deps: HandlerDeps

const RESUME = 'Ada Lovelace\nSoftware engineer.\n\nBuilt the billing service in TypeScript and Node.js, 2019 to 2024.\nWrote the reporting jobs in Python.'
const ABOUT_ME = 'I have used PostgreSQL in every job since 2015.'

const QUESTION = 'Which of these have you used?'
const TOOLS = ['TypeScript', 'Python', 'Rust', 'PostgreSQL']

beforeEach(() => {
  db = openDb(':memory:')
  setProfile(db, { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+15550100' })
  setAboutMe(db, ABOUT_ME)
  structured.mockReset()
  structured.mockImplementation(async () => ({ picks: [] }))
  deps = {
    db,
    runner: { complete: vi.fn() } as unknown as HandlerDeps['runner'],
    codex: { complete: structured } as unknown as HandlerDeps['codex'],
    models: resolveModels({}),
    config: { claudePath: '/bin/true', codexPath: '/bin/true', projectsPaths: [], dbPath: ':memory:', authCachePath: '/tmp/jff-auth.json', capturesDir: '/nonexistent/jff-captures', privateStringsPath: '/nonexistent/jff-private-strings.txt', models: {} },
    selfCheckFn: async () => { throw new Error('not used') },
  }
})

async function factPick(multiple = true): Promise<HostResponse> {
  return await handleRaw(deps, {
    requestId: crypto.randomUUID(), method: 'fact.pick',
    params: { label: QUESTION, options: TOOLS, multiple, cvText: RESUME },
  })
}

async function result(multiple = true): Promise<unknown> {
  const r = await factPick(multiple)
  if (!r.ok) throw new Error(`refused: ${r.error.kind} ${r.error.message}`)
  return r.result
}

function modelSays(reply: unknown): void {
  structured.mockImplementation(async () => reply)
}

const TS = { source: 'resume', passage: 'Built the billing service in TypeScript' }
const PY = { source: 'resume', passage: 'Wrote the reporting jobs in Python.' }
const PG = { source: 'about_me', passage: 'I have used PostgreSQL in every job since 2015.' }
const INVENTED = { source: 'resume', passage: 'Ten years of Rust in production.' }

describe('fact.pick on a checkbox group', () => {
  it('answers picked with every position whose Basis passes', async () => {
    modelSays({ picks: [{ position: 0, basis: [TS] }, { position: 3, basis: [PG] }] })
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [
        { position: 0, basis: [TS] },
        { position: 3, basis: [PG] },
      ],
      model: 'claude-opus-5-5',
    })
  })

  it('drops a position whose Basis fails and keeps the others', async () => {
    modelSays({ picks: [{ position: 0, basis: [TS] }, { position: 2, basis: [INVENTED] }, { position: 1, basis: [PY] }] })
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [TS] }, { position: 1, basis: [PY] }],
      model: 'claude-opus-5-5',
    })
  })

  it('drops a position with no Basis item, and one whose items pass but for one', async () => {
    modelSays({ picks: [{ position: 0, basis: [TS] }, { position: 1 }, { position: 3, basis: [PG, INVENTED] }] })
    expect(await result()).toEqual({ outcome: 'picked', picks: [{ position: 0, basis: [TS] }], model: 'claude-opus-5-5' })
  })

  it('answers unchecked when the model picked and every position fails', async () => {
    modelSays({ picks: [{ position: 2, basis: [INVENTED] }, { position: 1, basis: [{ source: 'about_me', passage: 'Python' }] }] })
    expect(await result()).toEqual({ outcome: 'unchecked', model: 'claude-opus-5-5' })
  })

  it('answers none with the gap line when the model picked nothing', async () => {
    modelSays({ picks: [], missing: 'Which of these tools\nthe candidate has used.' })
    expect(await result()).toEqual({ outcome: 'none', missing: 'Which of these tools the candidate has used.', model: 'claude-opus-5-5' })
  })

  it('answers none for a reply with one valid position and one outside the Options', async () => {
    modelSays({ picks: [{ position: 0, basis: [TS] }, { position: 4, basis: [PY] }] })
    expect(await result()).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
  })

  it('counts a repeated position once', async () => {
    modelSays({ picks: [{ position: 0, basis: [TS] }, { position: 3, basis: [PG] }, { position: 0, basis: [TS] }] })
    expect(await result()).toEqual({
      outcome: 'picked',
      picks: [{ position: 0, basis: [TS] }, { position: 3, basis: [PG] }],
      model: 'claude-opus-5-5',
    })
  })

  it('still answers none for two positions on a single-choice Control', async () => {
    modelSays({ picks: [{ position: 0, basis: [TS] }, { position: 3, basis: [PG] }] })
    expect(await result(false)).toEqual({ outcome: 'none', model: 'claude-opus-5-5' })
  })

  it('reaches the model with every Option fenced, and runs on the Fact pick\'s model', async () => {
    modelSays({ picks: [{ position: 1, basis: [PY] }] })
    expect(await result()).toMatchObject({ outcome: 'picked' })
    expect(structured).toHaveBeenCalledTimes(1)
    const [prompt, , opts] = structured.mock.calls[0]!
    for (const [i, o] of TOOLS.entries()) expect(prompt).toContain(`position=${i} <option>${o}</option>`)
    expect(opts).toMatchObject({ model: 'claude-opus-5-5' })
  })
})
