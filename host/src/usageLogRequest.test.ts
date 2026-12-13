import { describe, it, expect, beforeEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { EmailDraftResult, GenerateResult, HostResponse, Provider, SessionRecord, SessionUsage } from '@jff/shared'
import { AI_CALL_QUERIES } from './db/aiCalls.js'
import { openDb, setProfile } from './db/repos.js'
import { handleRaw } from './handlers.js'
import type { ProviderSpec } from './ai/driver.js'
import { factsReply, mappingReply, type FakeScript } from './testing/fakeAi.js'
import { addClaude, addCodex, GENERATE_REQUEST, MAPPING_REQUEST, okResult, providerHost } from './testing/providerHost.js'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * The Usage log (spec #120, ticket #133), at the Native host's request seam:
 * requests go in through the handler on an in-memory database that holds a
 * Claude Code and a Codex Provider, each answered by the scripted fake. A
 * test asserts what the requests answer and the rows the log then holds, read
 * straight from the table, and what `usage.session` answers.
 */

const SESSION = '6f1c1a8e-3d0b-4f43-9a52-2d6f3b7c9e10'
const DRAFT = 'I wrote the first published algorithm.'
const PROSE = 'I would like to apply for the Analyst role at Acme.'

const POSTING = {
  jobText: 'Acme is hiring an analyst. Write to jobs@example.org.',
  company: 'Acme', title: 'Analyst at Acme', pageSubject: null,
}

/** What each kind of Provider answers. Generation and the writers run on
 *  Claude Code, the structured Tasks and the checks on Codex: the defaults
 *  with both kinds present. */
let scripts: Record<ProviderSpec['kind'], FakeScript>
let db: Database.Database
let claude: Provider
let codex: Provider
let host: ReturnType<typeof providerHost>

beforeEach(() => {
  scripts = {
    claude: {
      tasks: {
        generate: { reply: { draft: DRAFT, missing: null }, usage: { input: 1200, cached: 300, output: 450 }, durationMs: 15_000 },
        applicationEmail: { reply: { subject: 'Application', body: PROSE, links: [] }, usage: { input: 2000, cached: 0, output: 600 }, durationMs: 20_000 },
      },
    },
    codex: {
      tasks: {
        reviewDraft: { reply: { draft: DRAFT, unsupported: [] }, usage: { input: 900, cached: 100, output: 80 }, durationMs: 4_000 },
        applicationEmailCheck: { reply: { draft: PROSE, unsupported: [] }, usage: { input: 950, cached: 50, output: 70 }, durationMs: 4_500 },
        mapping: { reply: mappingReply([{ ref: '0:1', decision: 'custom' }]), usage: { input: 3000, cached: 1000, output: 200 }, durationMs: 9_000 },
        optionPick: { reply: { position: 0 }, usage: { input: 400, cached: 0, output: 10 }, durationMs: 2_000 },
        applyAddressPick: { reply: { position: 0 }, usage: { input: 500, cached: 0, output: 12 }, durationMs: 2_500 },
        factsExtract: { reply: factsReply({ email: 'ada@example.com' }), usage: { input: 5000, cached: 0, output: 300 }, durationMs: 11_000 },
      },
    },
  }
  db = openDb(':memory:')
  setProfile(db, { fullName: 'Ada Lovelace', email: 'ada@example.com' })
  claude = addClaude(db)
  codex = addCodex(db)
  host = providerHost(db, { scriptFor: (spec) => scripts[spec.kind] })
})

interface Row {
  id: number; at: string; sessionId: string | null; task: string
  providerId: number; providerName: string; providerKind: string
  model: string; effort: string | null
  input: number | null; cached: number | null; output: number | null
  durationMs: number; ok: number; errorKind: string | null
  regeneration: number | null; flagged: number | null
}

/** Every row the log holds, oldest first. */
const rows = (): Row[] => db.prepare(
  `SELECT id, at, session_id AS sessionId, task, provider_id AS providerId, provider_name AS providerName,
          provider_kind AS providerKind, model, effort, input_tokens AS input, cached_tokens AS cached,
          output_tokens AS output, duration_ms AS durationMs, ok, error_kind AS errorKind, regeneration, flagged
   FROM ai_calls ORDER BY id`,
).all() as Row[]

const rowsOf = (task: string): Row[] => rows().filter((r) => r.task === task)

const send = (method: string, params: unknown, requestId: string = crypto.randomUUID()): Promise<HostResponse> =>
  handleRaw(host.deps, { requestId, method, params })

const generate = (extra: Record<string, unknown> = {}): Promise<HostResponse> =>
  send('generate', { ...GENERATE_REQUEST, sessionId: SESSION, ...extra })

const emailDraft = (extra: Record<string, unknown> = {}): Promise<HostResponse> =>
  send('email.draft', { ...POSTING, sessionId: SESSION, ...extra })

/** Every call the fakes received, of every Provider. */
const fakeCalls = (): number => host.built.reduce((n, b) => n + b.fake.calls.length, 0)

describe('every AI call is a row of the Usage log', () => {
  it('logs Generation and its Draft check as two rows tied to the Session, and the response counts two AI calls', async () => {
    const res = await generate()
    expect(okResult<GenerateResult>(res).draft).toBe(DRAFT)
    expect(res.aiCalls).toBe(2)

    const [writer, check, ...rest] = rows()
    expect(rest).toEqual([])
    expect(writer).toMatchObject({
      sessionId: SESSION, task: 'generate', providerId: claude.id, providerName: 'Claude Code', providerKind: 'claude',
      model: 'claude-opus-5-5', effort: null, input: 1200, cached: 300, output: 450, durationMs: 15_000, ok: 1, errorKind: null,
    })
    expect(check).toMatchObject({
      sessionId: SESSION, task: 'reviewDraft', providerId: codex.id, providerName: 'Codex', providerKind: 'codex',
      model: 'gpt-6.2-sol', effort: null, input: 900, cached: 100, output: 80, durationMs: 4_000, ok: 1, errorKind: null,
    })
    expect(Number.isNaN(Date.parse(writer!.at))).toBe(false)
  })

  it('logs the effort of a chosen Model assignment', async () => {
    okResult(await send('assignments.set', { task: 'generate', providerId: claude.id, model: 'claude-opus-5-5', effort: 'high' }))
    await generate()
    expect(rowsOf('generate')[0]).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' })
  })

  it('names the model that served Generation, on its row and in the reply, when it is not the one assigned', async () => {
    scripts.claude.tasks!.generate = { reply: { draft: DRAFT, missing: null }, model: 'claude-sonnet-5-5' }
    const reply = okResult<GenerateResult>(await generate())
    expect(host.callsOn(claude)[0]).toEqual(['generate', 'claude-opus-5-5', null])
    expect(reply.model).toBe('claude-sonnet-5-5')
    expect(rowsOf('generate')[0]!.model).toBe('claude-sonnet-5-5')
  })

  it('names the model that served the Application email, on its row and in the reply, when it is not the one assigned', async () => {
    scripts.claude.tasks!.applicationEmail = { reply: { subject: 'Application', body: PROSE, links: [] }, model: 'claude-sonnet-5-5' }
    const res = await emailDraft()
    const reply = okResult<EmailDraftResult>(res)
    expect(reply.model).toBe('claude-sonnet-5-5')
    expect(rowsOf('applicationEmail')[0]!.model).toBe('claude-sonnet-5-5')
    expect(rowsOf('applicationEmailCheck')).toHaveLength(1)
    expect(res.aiCalls).toBe(2)
  })

  it('logs a call that failed at its limit with its error kind and the Usage the driver reported, and leaves the rest empty', async () => {
    scripts.codex.tasks!.optionPick = { error: 'rate_limit', usage: { input: 400 }, durationMs: 1_500 }
    const res = await send('option.pick', { label: 'Country', value: 'United Kingdom', options: ['UK', 'France'], sessionId: SESSION })
    expect(res.ok).toBe(false)
    expect(res.aiCalls).toBe(1)
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatchObject({
      task: 'optionPick', providerName: 'Codex', model: 'gpt-6.2-sol', ok: 0, errorKind: 'rate_limit',
      input: 400, cached: null, output: null, durationMs: 1_500, sessionId: SESSION,
    })
  })

  it('logs a timeout and its successful retry as two rows, each with the duration the driver reported', async () => {
    scripts.claude.tasks!.generate = [
      { error: 'timeout', usage: { input: 1200 }, durationMs: 240_000 },
      { reply: { draft: DRAFT, missing: null }, usage: { input: 1200, cached: 0, output: 450 }, durationMs: 14_000 },
    ]
    const res = await generate()
    expect(okResult<GenerateResult>(res).draft).toBe(DRAFT)
    expect(res.aiCalls).toBe(3)
    const [failed, retried] = rowsOf('generate')
    expect(failed).toMatchObject({ ok: 0, errorKind: 'timeout', durationMs: 240_000, input: 1200, output: null })
    expect(retried).toMatchObject({ ok: 1, errorKind: null, durationMs: 14_000, input: 1200, output: 450 })
  })

  it('replays a request it has answered with the same response, no new AI call and no new row', async () => {
    const requestId = crypto.randomUUID()
    const params = { ...GENERATE_REQUEST, sessionId: SESSION }
    const once = await send('generate', params, requestId)
    expect(once.ok).toBe(true)
    const calls = fakeCalls()
    const logged = rows()
    expect(logged).toHaveLength(2)
    const twice = await send('generate', params, requestId)
    expect(twice).toEqual(once)
    expect(fakeCalls()).toBe(calls)
    expect(rows()).toEqual(logged)
  })

  it('creates a record for a Session it has not seen, which a later record request fills in', async () => {
    await generate()
    const bare = okResult<SessionRecord>(await send('session.record', { id: SESSION }))
    expect(bare).toMatchObject({ id: SESSION, url: null, company: null, title: null, ended: null })
    const filled = okResult<SessionRecord>(await send('session.record', {
      id: SESSION, startedAt: '2026-12-01T09:30:00.000Z', url: 'https://boards.greenhouse.io/acme/jobs/42',
      title: 'Analyst at Acme', company: 'Acme', ats: 'greenhouse', channel: 'form',
    }))
    expect(filled).toMatchObject({
      id: SESSION, url: 'https://boards.greenhouse.io/acme/jobs/42', canonicalUrl: 'boards.greenhouse.io/acme/jobs/42',
      title: 'Analyst at Acme', company: 'Acme',
    })
    expect(rows().every((r) => r.sessionId === SESSION)).toBe(true)
  })

  it('logs Onboarding\'s fact extraction outside a Session', async () => {
    const res = await send('facts.extract', { cvText: 'Ada Lovelace, ada@example.com' })
    expect(res.ok).toBe(true)
    expect(res.aiCalls).toBe(1)
    expect(rows()).toEqual([expect.objectContaining({ task: 'factsExtract', sessionId: null, ok: 1, input: 5000 })])
  })

  it('logs Mapping and the Apply address pick against the Session the request names', async () => {
    const mapped = await send('resolve.mapping', { ...MAPPING_REQUEST, sessionId: SESSION })
    expect(mapped.ok).toBe(true)
    expect(mapped.aiCalls).toBe(1)
    const picked = await send('applyAddress.pick', {
      candidates: [{ address: 'jobs@example.org', contexts: [{ kind: 'text', sentence: 'Write to jobs@example.org.' }] }],
      title: 'Analyst', company: 'Acme', jobText: 'Acme is hiring.', sessionId: SESSION,
    })
    expect(picked.ok).toBe(true)
    expect(rows().map((r) => [r.task, r.sessionId])).toEqual([['mapping', SESSION], ['applyAddressPick', SESSION]])
  })

  it('keeps the Provider\'s name on its earlier rows after a rename', async () => {
    await generate()
    okResult(await send('providers.edit', { id: claude.id, name: 'Claude at work' }))
    await generate()
    expect(rowsOf('generate').map((r) => r.providerName)).toEqual(['Claude Code', 'Claude at work'])
  })

  it('marks a writer\'s call that asks for a new Draft as a regeneration, and leaves the first one unmarked', async () => {
    await generate()
    await generate({ regeneration: true })
    expect(rowsOf('generate').map((r) => r.regeneration)).toEqual([0, 1])
    expect(rowsOf('reviewDraft').map((r) => r.regeneration)).toEqual([null, null])

    await emailDraft()
    await emailDraft({ regeneration: true, instruction: 'shorter' })
    expect(rowsOf('applicationEmail').map((r) => r.regeneration)).toEqual([0, 1])
    expect(rowsOf('applicationEmailCheck').map((r) => r.regeneration)).toEqual([null, null])
  })

  it('marks the Draft check flagged when the reply the user saw carried an unsupported claim, and not when it carried none', async () => {
    await generate()
    scripts.codex.tasks!.reviewDraft = { reply: { draft: DRAFT, unsupported: [DRAFT] } }
    const flagged = okResult<GenerateResult>(await generate())
    expect(flagged.unsupportedClaims).toEqual([DRAFT])
    expect(rowsOf('reviewDraft').map((r) => r.flagged)).toEqual([0, 1])
    expect(rowsOf('generate').map((r) => r.flagged)).toEqual([null, null])
  })

  it('marks the Application email check flagged when the reply carried an unsupported claim, and not when it carried none', async () => {
    await emailDraft()
    scripts.codex.tasks!.applicationEmailCheck = { reply: { draft: PROSE, unsupported: [PROSE] } }
    const flagged = okResult<EmailDraftResult>(await emailDraft())
    expect(flagged.unsupportedClaims).toEqual([PROSE])
    expect(rowsOf('applicationEmailCheck').map((r) => r.flagged)).toEqual([0, 1])
  })

  it('keeps no prompt and no reply text in the row', async () => {
    const PROMPT_MARKER = 'zq-prompt-marker-7d1'
    const REPLY_MARKER = 'zq-reply-marker-4c9'
    scripts.claude.tasks!.generate = { reply: { draft: `I fixed it: ${REPLY_MARKER}.`, missing: REPLY_MARKER } }
    scripts.codex.tasks!.reviewDraft = { reply: { draft: `I fixed it: ${REPLY_MARKER}.`, unsupported: [] } }
    const res = await generate({ questionRaw: `Why us? ${PROMPT_MARKER}` })
    expect(okResult<GenerateResult>(res).draft).toContain(REPLY_MARKER)
    expect(host.built.some((b) => b.fake.calls.some((c) => c.prompt.includes(PROMPT_MARKER)))).toBe(true)
    const everyCell = db.prepare('SELECT * FROM ai_calls').all().flatMap((r) => Object.values(r as Record<string, unknown>)).map(String)
    expect(everyCell.length).toBeGreaterThan(0)
    for (const cell of everyCell) {
      expect(cell).not.toContain(PROMPT_MARKER)
      expect(cell).not.toContain(REPLY_MARKER)
    }
  })
})

describe('usage.session', () => {
  it('answers the Session\'s input, cached and output tokens per model and its number of AI calls', async () => {
    // Generation on claude-opus-5-5: 1200 / 300 / 450, then its retry after a
    // timeout that reported 700 input; the Draft check on gpt-6.2-sol twice:
    // 900 / 100 / 80 each. A Mapping on gpt-6.2-sol: 3000 / 1000 / 200.
    scripts.claude.tasks!.generate = [
      { reply: { draft: DRAFT, missing: null }, usage: { input: 1200, cached: 300, output: 450 } },
      { error: 'timeout', usage: { input: 700 } },
      { reply: { draft: DRAFT, missing: null }, usage: { input: 1100, cached: 200, output: 400 } },
    ]
    await generate()
    await generate({ regeneration: true })
    await send('resolve.mapping', { ...MAPPING_REQUEST, sessionId: SESSION })
    // Another Session's and an out-of-Session call count for neither.
    await send('option.pick', { label: 'Country', value: 'United Kingdom', options: ['UK'], sessionId: 'another-session' })
    await send('facts.extract', { cvText: 'Ada Lovelace' })

    const usage = okResult<SessionUsage>(await send('usage.session', { id: SESSION }))
    expect(usage.aiCalls).toBe(6)
    expect([...usage.models].sort((a, b) => a.model.localeCompare(b.model))).toEqual([
      { model: 'claude-opus-5-5', input: 1200 + 700 + 1100, cached: 300 + 200, output: 450 + 400 },
      { model: 'gpt-6.2-sol', input: 900 + 900 + 3000, cached: 100 + 100 + 1000, output: 80 + 80 + 200 },
    ])
  })

  it('answers no tokens and no AI calls for a Session with none', async () => {
    expect(okResult<SessionUsage>(await send('usage.session', { id: SESSION }))).toEqual({ models: [], aiCalls: 0 })
  })
})

describe('the log\'s indexes', () => {
  const plan = (sql: string): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ sessionId: SESSION, from: '2026-12-01', to: '2026-12-31' }) as { detail: string }[])
      .map((r) => r.detail).join('\n')

  it('reads one Session\'s rows through the Session index', () => {
    expect(plan(AI_CALL_QUERIES.ofSession)).toMatch(/USING (COVERING )?INDEX ai_calls_by_session/)
  })

  it('reads a time range through the time index', () => {
    expect(plan(AI_CALL_QUERIES.between)).toMatch(/USING (COVERING )?INDEX ai_calls_by_time/)
  })
})
