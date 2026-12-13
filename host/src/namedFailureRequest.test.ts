import { describe, it, expect, beforeEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { EmailDraftResult, GenerateResult, HostErrorKind, ResolveResult } from '@jff/shared'
import { openDb, setProfile } from './db/repos.js'
import {
  ANSWERS, GENERATE_REQUEST, MAPPING_REQUEST, addClaude, addCodex, okResult, providerHost,
} from './testing/providerHost.js'
import type { FakeScript } from './testing/fakeAi.js'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * One failure shape (spec #120, ticket #129), at the Native host's request
 * seam: a failed AI call says its error kind, a message, the Task and the
 * Provider's id and name, in the error of a failed request, in the error
 * Mapping embeds in a resolve result, and in the reason a Draft check did not
 * run. The AI caller never runs a Task on a Provider other than the one its
 * assignment or default names.
 */

let db: Database.Database
beforeEach(() => { db = openDb(':memory:') })

/** A script whose `task` answers with `kind` every time, and every other Task as ANSWERS does. */
const failing = (task: keyof NonNullable<FakeScript['tasks']>, kind: HostErrorKind): FakeScript => {
  const script = structuredClone(ANSWERS)
  script.tasks = { ...script.tasks, [task]: { error: kind, message: `scripted ${kind}` } }
  return script
}

const EMAIL_REQUEST = { jobText: 'We are hiring an analyst. Apply by email.', company: 'Acme', title: 'Analyst', pageSubject: null }
const EMAIL_WRITER = { reply: { subject: 'Analyst application', body: 'I would like to apply for the analyst role.', links: [] } }

describe('a failed request names its Task and its Provider', () => {
  it('with two working Providers and Generation assigned to one at its limit, the request fails with that kind, the Task and that Provider, and the other Provider is never called', async () => {
    const work = addClaude(db, { name: 'Claude Code (work)', binaryPath: '/opt/work/claude' })
    const personal = addClaude(db, { name: 'Claude Code (personal)', binaryPath: '/opt/personal/claude' })
    const host = providerHost(db, { scriptFor: (spec) => spec.binaryPath === '/opt/personal/claude' ? failing('generate', 'rate_limit') : structuredClone(ANSWERS) })
    okResult(await host.send('assignments.set', { task: 'generate', providerId: personal.id, model: 'claude-opus-5-5', effort: null }))

    const res = await host.send('generate', GENERATE_REQUEST)
    expect(res).toEqual({
      requestId: expect.any(String), ok: false, aiCalls: 1,
      error: { kind: 'rate_limit', message: expect.any(String), task: 'generate', provider: { id: personal.id, name: 'Claude Code (personal)' } },
    })
    // At its limit is not transient: one attempt, and nothing on the other one.
    expect(host.callsOn(personal)).toEqual([['generate', 'claude-opus-5-5', null]])
    expect(host.callsOn(work)).toEqual([])
  })

  it.each<[HostErrorKind, number]>([['timeout', 2], ['process', 2], ['invalid_output', 1]])(
    'a %s carries the Task and the Provider, after %i attempt(s) on that Provider',
    async (kind, attempts) => {
      const x = addCodex(db, { name: 'Codex (personal)' })
      const host = providerHost(db, { scriptFor: () => failing('factsExtract', kind) })
      const res = await host.send('facts.extract', { cvText: 'Ada Lovelace, ada@example.com' })
      expect(res).toMatchObject({ ok: false, error: { kind, task: 'factsExtract', provider: { id: x.id, name: 'Codex (personal)' } } })
      expect(host.callsOn(x)).toHaveLength(attempts)
    },
  )

  it('an unusable reply the Native host finds after the call carries the Task and the Provider', async () => {
    const c = addClaude(db)
    // The writer gives no subject and the page gave none.
    const host = providerHost(db, { scriptFor: () => ({ tasks: { applicationEmail: { reply: { subject: null, body: 'Hello.', links: [] } } } }) })
    const res = await host.send('email.draft', EMAIL_REQUEST)
    expect(res).toMatchObject({ ok: false, error: { kind: 'invalid_output', task: 'applicationEmail', provider: { id: c.id, name: 'Claude Code' } } })
  })

  it('with no Provider in the database, a Task fails with the no-Provider kind, the Task and no Provider', async () => {
    const host = providerHost(db)
    const res = await host.send('facts.extract', { cvText: 'Ada Lovelace, ada@example.com' })
    expect(res).toEqual({
      requestId: expect.any(String), ok: false, aiCalls: 0,
      error: { kind: 'no_provider', message: expect.stringMatching(/Provider/), task: 'factsExtract', provider: null },
    })
    expect(host.built).toEqual([])
  })

  it('a failure that is no AI call\'s carries neither a Task nor a Provider', async () => {
    const host = providerHost(db)
    const res = await host.send('providers.remove', { id: 41 })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).not.toHaveProperty('task')
      expect(res.error).not.toHaveProperty('provider')
    }
  })
})

describe('a Mapping failure reaches the Side panel inside the resolve result', () => {
  it('with its kind, its Task and its Provider, and the result\'s Fields are Needs input', async () => {
    const x = addCodex(db)
    const host = providerHost(db, { scriptFor: () => failing('mapping', 'rate_limit') })
    const res = okResult<ResolveResult>(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(res.llmError).toEqual({ kind: 'rate_limit', message: expect.any(String), task: 'mapping', provider: { id: x.id, name: 'Codex' } })
    expect(res.resolutions).toHaveLength(1)
    expect(res.resolutions[0]).toMatchObject({ tier: 'needs_input', reason: 'llm-error:rate_limit' })
  })

  it('with no Provider, as the no-Provider kind and no Provider', async () => {
    const host = providerHost(db)
    const res = okResult<ResolveResult>(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(res.llmError).toEqual({ kind: 'no_provider', message: expect.any(String), task: 'mapping', provider: null })
    expect(res.resolutions[0]).toMatchObject({ tier: 'needs_input', reason: 'llm-error:no_provider' })
  })
})

describe('a Draft check that did not run names its Provider, and the Draft still ships unchecked', () => {
  it('generate: the reply carries the Draft and the failure with the checker\'s Provider name', async () => {
    const c = addClaude(db)
    const x = addCodex(db, { name: 'Codex (checker)' })
    const host = providerHost(db, { scriptFor: (spec) => spec.kind === 'codex' ? failing('reviewDraft', 'rate_limit') : structuredClone(ANSWERS) })
    const reply = okResult<GenerateResult>(await host.send('generate', GENERATE_REQUEST))
    expect(reply).toEqual({
      draft: 'I wrote the first published algorithm.', model: 'claude-opus-5-5',
      checkFailure: { kind: 'rate_limit', message: expect.any(String), task: 'reviewDraft', provider: { id: x.id, name: 'Codex (checker)' } },
    })
    // The check made one attempt, and never moved to the writer's Provider.
    expect(host.callsOn(x)).toEqual([['reviewDraft', 'gpt-6.2-sol', null]])
    expect(host.callsOn(c)).toEqual([['generate', 'claude-opus-5-5', null]])
  })

  it('generate: a Draft whose check ran carries no failure', async () => {
    addClaude(db)
    const host = providerHost(db)
    const reply = okResult<GenerateResult>(await host.send('generate', GENERATE_REQUEST))
    expect(reply).not.toHaveProperty('checkFailure')
  })

  it('email.draft: the reply carries the Draft, marked unchecked, and the failure with the checker\'s Provider name', async () => {
    setProfile(db, { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' })
    addClaude(db)
    const x = addCodex(db, { name: 'Codex (checker)' })
    const host = providerHost(db, {
      scriptFor: (spec) => spec.kind === 'codex'
        ? { tasks: { applicationEmailCheck: { error: 'rate_limit', message: 'at its limit' } } }
        : { tasks: { applicationEmail: EMAIL_WRITER } },
    })
    const reply = okResult<EmailDraftResult>(await host.send('email.draft', EMAIL_REQUEST))
    expect(reply.unchecked).toBe(true)
    expect(reply.body).toContain('I would like to apply for the analyst role.')
    expect(reply.checkFailure).toEqual({ kind: 'rate_limit', message: 'at its limit', task: 'applicationEmailCheck', provider: { id: x.id, name: 'Codex (checker)' } })
  })

  it('email.draft: a Draft whose check ran carries no failure', async () => {
    addClaude(db)
    const host = providerHost(db, {
      scriptFor: () => ({ tasks: { applicationEmail: EMAIL_WRITER, applicationEmailCheck: { reply: { draft: 'I would like to apply for the analyst role.', unsupported: [] } } } }),
    })
    const reply = okResult<EmailDraftResult>(await host.send('email.draft', EMAIL_REQUEST))
    expect(reply.unchecked).toBe(false)
    expect(reply).not.toHaveProperty('checkFailure')
  })
})
