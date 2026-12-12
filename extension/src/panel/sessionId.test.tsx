import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { FoundAddress, HostResponse, MailSendersResult, MailStatus } from '@jff/shared'
import { App } from './App'
import { capForStorage, newSession, type Session } from './sessions'
import { field, installHeldMappingHost, status } from './testing/heldMapping'

/**
 * A Session's durable id and its record (spec #120, ticket #124), at the
 * panel seam: the whole App against a fake Native host. The Side panel gives
 * a Session an id when it starts, sends its record then and again when the
 * Company, the ATS or the channel changes, carries the id on every request
 * that ends it as applied, and reports a discard. Closing the tab reports
 * nothing.
 */

const host = installHeldMappingHost()

type Reg = { addListener: ReturnType<typeof vi.fn> }
interface FakeChrome {
  tabs: { query: unknown; get: unknown; onActivated: Reg; onRemoved: Reg }
  webNavigation: { onCommitted: Reg }
}
const fake = (): FakeChrome => (globalThis as unknown as { chrome: FakeChrome }).chrome

let records: Record<string, unknown>[]
let discards: Record<string, unknown>[]
let marks: Record<string, unknown>[]

beforeEach(() => {
  records = []
  discards = []
  marks = []
  host.fields = [field(0, 'Email')]
  host.nothingPending = true
  window.history.replaceState(null, '', '/?jffFakeHost=1&tabId=7')
  const base = window.__jffHostBridge!
  window.__jffHostBridge = async (req): Promise<HostResponse> => {
    if (req.method === 'session.record') {
      records.push(req.params as Record<string, unknown>)
      return { requestId: req.requestId, ok: true, result: {} }
    }
    if (req.method === 'session.discard') {
      discards.push(req.params as Record<string, unknown>)
      return { requestId: req.requestId, ok: true, result: {} }
    }
    if (req.method === 'applied.mark') {
      marks.push(req.params as Record<string, unknown>)
      return { requestId: req.requestId, ok: true, result: { id: 1, markedAt: '2026-12-01T12:00:00.000Z', channel: 'form' } }
    }
    return await base(req)
  }
})

const row = (): Session | undefined => host.storage['jff:session:7'] as Session | undefined
const scanned = async (): Promise<void> => {
  await waitFor(() => { expect(status()).toBe('done') })
}

/** Chrome fires an event: every listener the panel registered hears it. */
const fire = async (reg: Reg, ...args: unknown[]): Promise<void> => {
  await act(async () => {
    for (const [fn] of reg.addListener.mock.calls) (fn as (...a: unknown[]) => void)(...args)
  })
}
const navListening = async (): Promise<void> => {
  await waitFor(() => { expect(fake().webNavigation.onCommitted.addListener.mock.calls.length).toBeGreaterThan(0) })
}
const settle = async (ms = 50): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, ms)) }) }

/** A Session has started: its record reached the Native host. */
async function started(): Promise<string> {
  render(<App />)
  await scanned()
  await waitFor(() => { expect(records.length).toBeGreaterThan(0) }, { timeout: 3_000 })
  return row()!.id
}

describe('a Session has a durable id and a record', () => {
  it('sends the record when the Session starts: its id, start, address, ATS and the channel form', async () => {
    const id = await started()
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(records[0]).toMatchObject({ id, url: 'https://jobs.example.com/apply', ats: 'generic', channel: 'form' })
    expect(new Date(records[0]!.startedAt as string).getTime()).toBe(row()!.createdAt)
  })

  it('keeps the id through a tab switch, a parked detour and a Scan repeated on the same site', async () => {
    const id = await started()
    await navListening()

    // Another tab is activated, then this one again.
    await fire(fake().tabs.onActivated, { tabId: 8, windowId: 1 })
    await fire(fake().tabs.onActivated, { tabId: 7, windowId: 1 })
    await settle()
    expect(row()!.id).toBe(id)

    // A detour off the site parks the Session; coming back brings it home.
    await fire(fake().webNavigation.onCommitted, { tabId: 7, frameId: 0, url: 'https://sso.example.org/login' })
    await waitFor(() => { expect(document.querySelector('[data-jff-parked]')).not.toBeNull() })
    await waitFor(() => { expect(row()?.parked).toBe(true) })
    expect(row()!.id).toBe(id)
    await fire(fake().webNavigation.onCommitted, { tabId: 7, frameId: 0, url: 'https://jobs.example.com/apply/step2' })
    await scanned()
    await waitFor(() => { expect(row()?.parked).toBe(false) })
    expect(row()!.id).toBe(id)

    // The user scans the same site again.
    const scans = host.scans
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => { expect(host.scans).toBeGreaterThan(scans) })
    await scanned()
    await settle(600)
    expect(row()!.id).toBe(id)
    expect(new Set(records.map((r) => r.id))).toEqual(new Set([id]))
  })

  it('sends the record again with the Company when the user changes it, under the same id', async () => {
    const id = await started()
    fireEvent.change(document.querySelector('[data-jff-company] input')!, { target: { value: 'Acme' } })
    await waitFor(() => { expect(records.at(-1)).toMatchObject({ id, company: 'Acme', ats: 'generic', channel: 'form' }) }, { timeout: 3_000 })
  })

  it('sends nothing more while nothing the record holds changes', async () => {
    await started()
    const sent = records.length
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } })
    await waitFor(() => { expect(row()?.edits['0:0']).toBe('ada@example.com') })
    await settle(600)
    expect(records).toHaveLength(sent)
  })

  it('carries the id on Mark applied and reports no discard', async () => {
    const id = await started()
    fireEvent.click(screen.getByRole('button', { name: 'Mark applied' }))
    await waitFor(() => { expect(marks).toHaveLength(1) })
    expect(marks[0]).toMatchObject({ sessionId: id, url: 'https://jobs.example.com/apply', channel: 'form' })
    await waitFor(() => { expect(row()).toBeUndefined() })
    expect(discards).toEqual([])
  })

  it('reports a discard with the id', async () => {
    const id = await started()
    fireEvent.click(screen.getByRole('button', { name: 'Discard session' }))
    await waitFor(() => { expect(discards).toEqual([{ id }]) })
    await waitFor(() => { expect(row()).toBeUndefined() })
  })

  it('reports nothing when the tab closes', async () => {
    await started()
    await navListening()
    const sent = records.length
    await fire(fake().tabs.onRemoved, 7, { windowId: 1, isWindowClosing: false })
    await waitFor(() => { expect(row()).toBeUndefined() })
    await settle(600)
    expect(discards).toEqual([])
    expect(marks).toEqual([])
    expect(records).toHaveLength(sent)
  })

  it('gives a Session stored without an id one when it is reopened, and records it under that id', async () => {
    const { id: _none, ...old } = capForStorage(newSession(7, 'https://jobs.example.com/apply'))
    host.storage['jff:session:7'] = { ...old, lastOutcome: { kind: 'done', filled: 0, alreadyOnPage: 0, proposed: 0, needsInput: 0 } }
    host.holdScan = true
    render(<App />)
    await waitFor(() => { expect(row()?.id).toMatch(/^[0-9a-f-]{36}$/) })
    const id = row()!.id
    await waitFor(() => { expect(records.some((r) => r.id === id)).toBe(true) }, { timeout: 3_000 })
    expect(new Set(records.map((r) => r.id))).toEqual(new Set([id]))
  })
})

describe('a Session that goes by email', () => {
  const URL_OF_TAB = 'https://careers.example.com/jobs/1'
  const PAGE: FoundAddress[] = [
    { address: 'jobs@example.org', context: { kind: 'mailto', linkText: 'Apply by email', subject: 'Application: Analyst' } },
  ]
  const CONNECTED: MailStatus = { state: 'connected', kind: 'gmail', address: 'ada@example.com', connectedAt: '2026-11-19T12:00:00.000Z' }
  const SENDERS: MailSendersResult = { address: 'ada@example.com', senders: [{ address: 'ada@example.com', displayName: 'Ada Lovelace' }], lastUsed: null }

  beforeEach(() => {
    const tab = { id: 7, url: URL_OF_TAB, title: 'Analyst at Acme', active: true, windowId: 1 }
    const chrome = fake()
    chrome.tabs.query = async () => [tab]
    chrome.tabs.get = async () => tab
    host.fields = []
    host.addresses = PAGE
    host.jobText = { text: 'Acme is hiring an analyst to build analytical engines. '.repeat(10).trim(), selector: null, source: 'heuristic' }
    host.addressPick = () => ({ position: 0 })
    host.mailStatus = () => CONNECTED
    host.mailSenders = () => SENDERS
  })

  const sendButton = (): HTMLButtonElement | null => document.querySelector('button[data-jff-email-sendmail]')

  async function sendShown(): Promise<string> {
    render(<App />)
    await waitFor(() => { expect(status()).toBe('email') }, { timeout: 8_000 })
    await waitFor(() => { expect(sendButton()).not.toBeNull() }, { timeout: 8_000 })
    return row()!.id
  }

  it('records the channel email once the Session hands over to email', async () => {
    const id = await sendShown()
    await waitFor(() => { expect(records.at(-1)).toMatchObject({ id, channel: 'email', url: URL_OF_TAB }) }, { timeout: 3_000 })
    expect(records[0]).toMatchObject({ id, channel: 'form' })
  }, 20_000)

  it('carries the id on a Send', async () => {
    const id = await sendShown()
    fireEvent.click(sendButton()!)
    await waitFor(() => { expect(host.mailSends).toHaveLength(1) })
    expect(host.mailSends[0]!.sessionId).toBe(id)
    expect(discards).toEqual([])
  }, 20_000)

  it('carries the id on "It arrived" after a Send whose outcome was unknown', async () => {
    host.mailSend = () => ({ outcome: 'unknown', attemptRequestId: 'ATTEMPT_1' })
    const id = await sendShown()
    fireEvent.click(sendButton()!)
    const prompt = await waitFor(() => {
      const p = document.querySelector<HTMLElement>('[data-jff-send-unknown]')
      expect(p).not.toBeNull()
      return p!
    })
    fireEvent.click(within(prompt).getByRole('button', { name: 'It arrived' }))
    await waitFor(() => { expect(host.mailArrivals).toHaveLength(1) })
    expect(host.mailArrivals[0]!.sessionId).toBe(id)
  }, 20_000)
})
