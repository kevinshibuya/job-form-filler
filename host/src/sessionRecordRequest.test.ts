import { describe, it, expect, beforeEach, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { HostResponse, MailSendArrivedParams, MailSendParams, SessionRecord } from '@jff/shared'
import type { AiCaller } from './ai/aiCaller.js'
import type { HostConfig } from './config.js'
import { openDb, saveMailAccount, setProfile } from './db/repos.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { createMailRequests } from './mail/requests.js'
import { createFakeMailDriver, mailError, type FakeMailDriver } from '../testing/jffFakeMail/driver.mjs'
import { createFakeSecretStore, type FakeSecretStore } from '../testing/jffFakeMail/secretStore.mjs'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * The Session record (spec #120, ticket #124), at the Native host's request
 * seam: the handler called directly on an in-memory database. The Side panel
 * sends a Session's record at its start and when its Company, ATS or channel
 * changes; a request that creates an Applied job ends the Session as applied
 * in the same transaction; a discard is a request of its own. What a test
 * asserts is what the requests answer, read back through `session.record`.
 */

const ID = '6f1c1a8e-3d0b-4f43-9a52-2d6f3b7c9e10'
const STARTED = '2026-12-01T09:30:00.000Z'
const START_URL = 'https://boards.greenhouse.io/acme/jobs/42?gh_src=feed&utm_source=board'
const CANONICAL = 'boards.greenhouse.io/acme/jobs/42'
const CONNECTED_AT = '2026-11-19T12:00:00.000Z'

let db: Database.Database
let deps: HandlerDeps
let driver: FakeMailDriver
let secrets: FakeSecretStore

/** No request here makes an AI call. */
const noAi: AiCaller = { call: async () => { throw new Error('no AI call here') } }

beforeEach(() => {
  db = openDb(':memory:')
  setProfile(db, { fullName: 'Ada Lovelace' })
  secrets = createFakeSecretStore()
  driver = createFakeMailDriver({})
  saveMailAccount(db, { kind: 'gmail', address: 'ada@example.com', clientId: 'CLIENT_ID_PLACEHOLDER.apps.googleusercontent.com', connectedAt: CONNECTED_AT })
  secrets.items.set('gmail:ada@example.com:refresh_token', 'REFRESH_TOKEN_PLACEHOLDER')
  secrets.items.set('gmail:ada@example.com:client_secret', 'CLIENT_SECRET_PLACEHOLDER')
  deps = {
    db,
    ai: noAi,
    config: {} as HostConfig,
    selfCheckFn: async () => { throw new Error('not used') },
    mail: createMailRequests({ driver, secrets, now: () => new Date(CONNECTED_AT), timeout: () => new Promise(() => {}) }),
  }
})

async function call(method: string, params: unknown): Promise<HostResponse> {
  return handleRaw(deps, { requestId: crypto.randomUUID(), method, params })
}

const result = <T>(res: HostResponse): T => {
  if (!res.ok) throw new Error(`expected ok, got ${res.error.kind}: ${res.error.message}`)
  return res.result as T
}

async function record(params: Record<string, unknown>): Promise<SessionRecord> {
  return result<SessionRecord>(await call('session.record', params))
}

/** The record as the Native host holds it: a record request that carries
 *  nothing but the id changes nothing. */
const stored = (id: string = ID): Promise<SessionRecord> => record({ id })

const START = { id: ID, startedAt: STARTED, url: START_URL, company: null, ats: 'greenhouse', channel: 'form' }

const applied = (): Promise<unknown[]> => Promise.resolve(db.prepare('SELECT canonical_url FROM applied_jobs').all())

const MARK = { url: START_URL, company: 'Acme', jobTitle: 'Analyst at Acme' }

const SEND: MailSendParams = {
  url: START_URL, company: 'Acme', jobTitle: 'Analyst at Acme',
  applyAddress: 'jobs@example.org', senderAddress: 'ada@example.com',
  subject: 'Application: Analyst', body: 'Hello,\n\nI would like to apply.\n\nAda Lovelace', language: 'en',
  resume: { name: 'Ada Lovelace - Resume.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4 resume').toString('base64') },
  aiDrafted: true, edited: false, model: 'claude-opus-5-5', resend: false, abandonAttempt: null,
}

const ARRIVED: Omit<MailSendArrivedParams, 'attemptRequestId'> = {
  url: START_URL, company: 'Acme', jobTitle: 'Analyst at Acme',
  applyAddress: 'jobs@example.org', senderAddress: 'ada@example.com',
  subject: 'Application: Analyst', body: 'Hello,\n\nI would like to apply.\n\nAda Lovelace', language: 'en',
  attachmentNames: ['Ada Lovelace - Resume.pdf'], aiDrafted: true, edited: false, model: 'claude-opus-5-5',
}

describe('session.record', () => {
  it('keeps a started Session with its id, start, Canonical URL, ATS and the channel form, and no end', async () => {
    await record(START)
    expect(await stored()).toEqual({
      id: ID, startedAt: STARTED, url: START_URL, canonicalUrl: CANONICAL, title: null, company: null,
      ats: 'greenhouse', channel: 'form', ended: null, endedAt: null,
    })
  })

  it('updates the Company and keeps the title and ATS it holds', async () => {
    await record({ ...START, title: 'Analyst at Acme' })
    await record({ id: ID, company: 'Acme' })
    expect(await stored()).toMatchObject({ company: 'Acme', title: 'Analyst at Acme', ats: 'greenhouse', canonicalUrl: CANONICAL, startedAt: STARTED })
  })

  it('takes the channel email when the Session hands over to email', async () => {
    await record(START)
    await record({ id: ID, channel: 'email' })
    expect((await stored()).channel).toBe('email')
  })

  it('holds one record when the same record is sent twice', async () => {
    await record(START)
    await record(START)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 })
    expect((await stored()).startedAt).toBe(STARTED)
  })

  it('keeps two Sessions apart by their ids', async () => {
    const other = '0e9b8f3a-1111-4c2d-8e7f-000000000002'
    await record(START)
    await record({ ...START, id: other, ats: 'lever', company: 'Globex' })
    expect((await stored()).company).toBeNull()
    expect(await stored(other)).toMatchObject({ company: 'Globex', ats: 'lever' })
  })

  it('refuses a record with no id', async () => {
    const r = await call('session.record', { startedAt: STARTED })
    expect(r).toMatchObject({ ok: false, error: { kind: 'bad_request' } })
  })
})

describe('Mark applied with a Session id', () => {
  it('creates the Applied job and records the Session as applied', async () => {
    await record(START)
    const r = await call('applied.mark', { ...MARK, sessionId: ID })
    expect(r.ok).toBe(true)
    expect(await applied()).toEqual([{ canonical_url: CANONICAL }])
    const s = await stored()
    expect(s.ended).toBe('applied')
    expect(s.endedAt).not.toBeNull()
    // The mark knew the title and the Company the record lacked.
    expect(s).toMatchObject({ company: 'Acme', title: 'Analyst at Acme', channel: 'form' })
  })

  it('creates the record and marks it applied for an id the Native host has not seen', async () => {
    const r = await call('applied.mark', { ...MARK, sessionId: ID })
    expect(r.ok).toBe(true)
    expect(await stored()).toMatchObject({
      id: ID, url: START_URL, canonicalUrl: CANONICAL, company: 'Acme', title: 'Analyst at Acme', channel: 'form', ended: 'applied',
    })
  })

  it('still marks applied without a Session id, and records no Session', async () => {
    const r = await call('applied.mark', MARK)
    expect(r.ok).toBe(true)
    expect(await applied()).toHaveLength(1)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
  })

  it('records no end when creating the Applied job fails', async () => {
    await record(START)
    db.exec(`CREATE TRIGGER no_applied BEFORE INSERT ON applied_jobs BEGIN SELECT RAISE(ABORT, 'applied job refused'); END`)
    const r = await call('applied.mark', { ...MARK, sessionId: ID })
    expect(r.ok).toBe(false)
    expect((await stored()).ended).toBeNull()
  })

  it('creates no Applied job when recording the Session fails', async () => {
    await record(START)
    db.exec(`CREATE TRIGGER no_end BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'session refused'); END`)
    const r = await call('applied.mark', { ...MARK, sessionId: ID })
    expect(r.ok).toBe(false)
    expect(await applied()).toEqual([])
    db.exec('DROP TRIGGER no_end')
    expect((await stored()).ended).toBeNull()
  })

  it('creates no Applied job when the bare record for an unseen id cannot be created', async () => {
    db.exec(`CREATE TRIGGER no_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'session refused'); END`)
    const r = await call('applied.mark', { ...MARK, sessionId: ID })
    expect(r.ok).toBe(false)
    expect(await applied()).toEqual([])
  })
})

describe('an end is final', () => {
  it('leaves an applied Session applied when a record is sent after it, and takes its Company and title', async () => {
    await record(START)
    await call('applied.mark', { ...MARK, sessionId: ID })
    const before = await stored()
    await record({ ...START, company: 'Acme Analytical', title: 'Senior Analyst', channel: 'email', ats: 'lever' })
    expect(await stored()).toEqual({ ...before, company: 'Acme Analytical', title: 'Senior Analyst' })
  })

  it('leaves an applied Session applied when a discard follows', async () => {
    await record(START)
    await call('applied.mark', { ...MARK, sessionId: ID })
    await call('session.discard', { id: ID })
    expect((await stored()).ended).toBe('applied')
  })
})

describe('session.discard', () => {
  it('records the Session as discarded', async () => {
    await record(START)
    const r = await call('session.discard', { id: ID })
    expect(r.ok).toBe(true)
    const s = await stored()
    expect(s.ended).toBe('discarded')
    expect(s.endedAt).not.toBeNull()
    expect(s.canonicalUrl).toBe(CANONICAL)
  })

  it('leaves a Session that was never discarded nor applied with no end', async () => {
    await record(START)
    await record({ id: ID, company: 'Acme' })
    expect((await stored()).ended).toBeNull()
  })
})

describe('a Send ends its Session as applied', () => {
  it('records the Session as applied when the Send goes out', async () => {
    await record({ ...START, channel: 'email' })
    const r = await call('mail.send', { ...SEND, sessionId: ID })
    expect(result<{ outcome: string }>(r).outcome).toBe('sent')
    expect(await stored()).toMatchObject({ ended: 'applied', channel: 'email' })
  })

  it('records nothing when the Send fails', async () => {
    await record({ ...START, channel: 'email' })
    driver.sendFails = mailError('bad_request', 'Gmail refused the message.')
    const r = await call('mail.send', { ...SEND, sessionId: ID })
    expect(r.ok).toBe(false)
    expect((await stored()).ended).toBeNull()
  })

  it('records the Session as applied on "It arrived" after an outcome that was unknown', async () => {
    await record({ ...START, channel: 'email' })
    const r = await call('mail.send.arrived', { ...ARRIVED, attemptRequestId: crypto.randomUUID(), sessionId: ID })
    expect(r.ok).toBe(true)
    expect(await stored()).toMatchObject({ ended: 'applied', channel: 'email' })
  })
})
