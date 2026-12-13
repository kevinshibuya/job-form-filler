import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, waitFor, within } from '@testing-library/react'
import type { EmailDraftParams, EmailDraftResult, FoundAddress, HostResponse } from '@jff/shared'
import { App } from './App'
import type { Session } from './sessions'
import { DRAFT_PROSE, draftReply, field, installHeldMappingHost, mapped, release, resolution, rowOf, status } from './testing/heldMapping'

/**
 * What the Usage log needs from the Side panel (spec #120, ticket #133), at
 * the panel seam: the whole App against a fake Native host, reading the
 * requests it receives. Every request that makes an AI call inside a Session
 * carries the tab's Session id: Mapping, the Option pick, Generation, the
 * Apply address pick and the Application email. A writer's request is marked
 * a regeneration when the Field's row, or the Application email, already
 * holds a Draft.
 */

const host = installHeldMappingHost()

/** Every request the fake Native host received, in order. */
let received: { method: string; params: Record<string, unknown> }[]

beforeEach(() => {
  received = []
  const base = window.__jffHostBridge!
  window.__jffHostBridge = async (req): Promise<HostResponse> => {
    received.push({ method: req.method, params: req.params as Record<string, unknown> })
    if (req.method === 'generate') {
      return { requestId: req.requestId, ok: true, result: { draft: 'I would enjoy building analytical engines here.', model: 'claude-opus-5-5' } }
    }
    return await base(req)
  }
})

const sessionRow = (): Session | undefined => host.storage['jff:session:7'] as Session | undefined
/** The Session's id, once its row reached storage. */
async function storedId(): Promise<string> {
  await waitFor(() => { expect(sessionRow()).toBeDefined() })
  return sessionRow()!.id
}
const sentOf = (method: string): Record<string, unknown>[] => received.filter((r) => r.method === method).map((r) => r.params)

const WHY = 'Why do you want this role?'
const COUNTRY = 'Country of residence'

describe('Mapping and Generation carry the Session id', () => {
  beforeEach(() => {
    host.fields = [field(0, WHY, { kind: 'textarea' })]
    host.mappingFor = (fields) => fields.map((f) => resolution(f, { fieldClass: 'prose' }))
  })

  it('sends Mapping with the Session id, then Generation with it, unmarked the first time and marked once the row holds a Draft', async () => {
    render(<App />)
    await waitFor(() => { expect(host.held).toHaveLength(1) })
    const id = await storedId()
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(sentOf('resolve.mapping')).toEqual([expect.objectContaining({ sessionId: id })])
    await release(host, (h) => mapped(host, h))
    await waitFor(() => { expect(status()).toBe('done') })

    const generate = (): void => {
      fireEvent.click(within(rowOf(WHY) as HTMLElement).getByRole('button', { name: 'Generate with AI' }))
    }
    generate()
    await waitFor(() => { expect(sessionRow()?.generatedRefs).toHaveLength(1) })
    generate()
    await waitFor(() => { expect(sentOf('generate')).toHaveLength(2) })
    expect(sentOf('generate').map((p) => [p.sessionId, p.regeneration])).toEqual([[id, false], [id, true]])
  })
})

describe('the Option pick carries the Session id', () => {
  beforeEach(() => {
    host.nothingPending = true
    host.fields = [field(0, COUNTRY, { kind: 'combobox' })]
    host.firstValues = { 0: 'France' }
    host.firstCandidates = { 0: ['France', 'França'] }
    host.firstPatch = { 0: { key: 'country', source: 'profile', reason: 'recognizer:country' } }
    host.offers = { 0: ['French Republic', 'Kingdom of Spain', 'Italian Republic'] }
  })

  it('sends the pick a missed Fill owes with the Session id', async () => {
    render(<App />)
    await waitFor(() => { expect(host.picks).toHaveLength(1) })
    const id = await storedId()
    expect(sentOf('option.pick')).toEqual([expect.objectContaining({ label: COUNTRY, sessionId: id })])
  })
})

describe('the Apply address pick and the Application email carry the Session id', () => {
  const PAGE: FoundAddress[] = [
    { address: 'jobs@example.org', context: { kind: 'mailto', linkText: 'Apply by email', subject: 'Application: Analyst' } },
    { address: 'hr@example.org', context: { kind: 'text', sentence: 'Questions about the role go to hr@example.org.' } },
  ]
  const NEW_PROSE = 'Hello,\n\nA second Draft, shorter.'

  beforeEach(() => {
    const tab = { id: 7, url: 'https://careers.example.com/jobs/1', title: 'Analyst at Acme' }
    const chrome = (globalThis as unknown as { chrome: { tabs: { query: unknown; get: unknown } } }).chrome
    chrome.tabs.query = async () => [tab]
    chrome.tabs.get = async () => tab
    host.addresses = PAGE
    host.jobText = { text: 'Acme is hiring an analyst to build analytical engines. '.repeat(10).trim(), selector: null, source: 'heuristic' }
    host.addressPick = () => ({ position: 0 })
    host.emailDraft = (p: EmailDraftParams): EmailDraftResult =>
      host.emailDrafts.length === 1 ? draftReply(p) : { ...draftReply(p), body: `${NEW_PROSE}\n\nBest regards,\nAda Lovelace` }
  })

  it('sends the pick and the first Draft with the Session id, unmarked, and Regenerate marked as a regeneration', async () => {
    render(<App />)
    const body = (): string | undefined => document.querySelector<HTMLTextAreaElement>('[data-jff-email-body] textarea')?.value
    await waitFor(() => { expect(body()).toContain(DRAFT_PROSE) }, { timeout: 8_000 })
    const id = await storedId()
    expect(sentOf('applyAddress.pick')).toEqual([expect.objectContaining({ sessionId: id })])

    const regenerateRow = document.querySelector('[data-jff-email-regenerate]') as HTMLElement
    fireEvent.click(within(regenerateRow).getByRole('button', { name: 'Regenerate' }))
    await waitFor(() => { expect(body()).toContain(NEW_PROSE) })
    const drafts = sentOf('email.draft')
    expect(drafts).toHaveLength(2)
    expect(drafts.map((p) => [p.sessionId, p.regeneration])).toEqual([[id, undefined], [id, true]])
  }, 15_000)
})
