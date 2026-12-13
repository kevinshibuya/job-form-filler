import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { BasisItem, EnumField, HostResponse, SaveItem } from '@jff/shared'
import { App } from './App'
import { field, installHeldMappingHost, rowOf, status, type FactPickAnswer } from './testing/heldMapping'

/**
 * "Save answers" and a Fact pick (spec #146, ticket #153, ADR 0015), at the
 * panel seam: the App renders against a fake Native host and a fake page. A
 * Fact pick the user accepted is stored as the question and the wording on
 * the page, with the usual Reusable or company-specific suggestion, as an
 * Option picked by hand is. A pick never accepted stores nothing, and no item
 * carries the Basis.
 */

const TS = 'Have you worked with TypeScript?'
const ACME = 'Have you used Acme\'s analytical engine before?'
const TYPED = 'Describe a hard bug you fixed.'
const PASSAGE = 'Built the analytical engine compiler in TypeScript'

const PAGE: EnumField[] = [
  field(0, TS, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(1, ACME, { kind: 'select', options: ['Yes', 'No'] }),
  field(2, TYPED, { kind: 'textarea' }),
]

const host = installHeldMappingHost()
let saves: SaveItem[][]

beforeEach(() => {
  saves = []
  host.fields = PAGE
  host.nothingPending = true
  host.factPick = () => picked(0, [{ source: 'resume', passage: PASSAGE }])
  const base = window.__jffHostBridge!
  window.__jffHostBridge = async (req): Promise<HostResponse> => {
    if (req.method === 'save') {
      saves.push((req.params as { items: SaveItem[] }).items)
      return { requestId: req.requestId, ok: true, result: { saved: saves.at(-1)!.length } }
    }
    return await base(req)
  }
})

const picked = (position: number, basis: BasisItem[]): FactPickAnswer => ({ outcome: 'picked', picks: [{ position, basis }] })

const row = (label: string): HTMLElement => rowOf(label) as HTMLElement
const tierOf = (label: string): string | null => row(label).getAttribute('data-jff-tier')
const segment = (label: string, option: string): HTMLElement =>
  within(row(label).querySelector('[data-jff-editor="segmented"]') as HTMLElement).getByRole('button', { name: option })
const companyInput = (): HTMLInputElement => document.querySelector('[data-jff-company] input') as HTMLInputElement

async function mountScanned(): Promise<void> {
  render(<App />)
  await waitFor(() => { expect(status()).toBe('done') })
}

async function pick(label: string): Promise<void> {
  const before = host.factPicks.length
  fireEvent.click(within(row(label)).getByRole('button', { name: 'Pick with AI' }))
  await waitFor(() => { expect(host.factPicks).toHaveLength(before + 1) })
  await waitFor(() => { expect(tierOf(label)).toBe('proposed') })
}

async function accept(label: string): Promise<void> {
  fireEvent.click(within(row(label)).getByRole('button', { name: 'Accept' }))
  await waitFor(() => { expect(tierOf(label)).not.toBe('proposed') })
}

async function saveAnswers(): Promise<SaveItem[]> {
  const before = saves.length
  fireEvent.click(screen.getByRole('button', { name: 'Save answers' }))
  await waitFor(() => { expect(saves.length).toBe(before + 1) })
  return saves.at(-1)!
}

const itemFor = (items: SaveItem[], question: string): SaveItem | undefined => items.find((i) => i.questionRaw === question)

describe('an accepted Fact pick', () => {
  it('is stored as the question and the Option\'s wording, Reusable for a question that does not name the Company', async () => {
    await mountScanned()
    await pick(TS)
    await accept(TS)
    expect(host.page[0]).toBe('Yes')
    const items = await saveAnswers()
    expect(items.filter((i) => i.questionRaw === TS)).toEqual([
      { handle: { frameId: 0, fid: 0, epoch: expect.any(Number) }, questionRaw: TS, answer: 'Yes', reusability: 'reusable', fieldKey: null },
    ])
  })

  it('gets the company-specific suggestion on a question that names the Company', async () => {
    await mountScanned()
    fireEvent.change(companyInput(), { target: { value: 'Acme' } })
    await pick(ACME)
    await accept(ACME)
    const items = await saveAnswers()
    expect(itemFor(items, ACME)).toMatchObject({ answer: 'Yes', reusability: 'company_specific' })
  })

  it('stores the page\'s wording when the user changed the answer on the page after accepting', async () => {
    await mountScanned()
    await pick(TS)
    await accept(TS)
    host.snapshot = { 0: 'No' }
    const items = await saveAnswers()
    expect(items.filter((i) => i.questionRaw === TS).map((i) => i.answer)).toEqual(['No'])
  })

  it('carries no Basis on the saved item', async () => {
    await mountScanned()
    await pick(TS)
    await accept(TS)
    const items = await saveAnswers()
    const item = itemFor(items, TS)
    expect(item).toBeDefined()
    expect(Object.keys(item!).sort()).toEqual(['answer', 'fieldKey', 'handle', 'questionRaw', 'reusability'])
    expect(JSON.stringify(saves)).not.toContain(PASSAGE)
  })
})

describe('a Fact pick that was not accepted', () => {
  it('stores nothing while it is only proposed', async () => {
    await mountScanned()
    await pick(TS)
    const items = await saveAnswers()
    expect(itemFor(items, TS)).toBeUndefined()
    expect(host.page[0]).toBeUndefined()
  })

  it('stores nothing after the page refused the Accept', async () => {
    host.refuse = { 0: 'no-commit' }
    await mountScanned()
    await pick(TS)
    await accept(TS)
    expect(tierOf(TS)).toBe('needs_input')
    const items = await saveAnswers()
    expect(itemFor(items, TS)).toBeUndefined()
  })
})

describe('rows the user answered by hand', () => {
  it('stores the Option the user chose over the pick and put on the page', async () => {
    await mountScanned()
    await pick(TS)
    fireEvent.click(segment(TS, 'No'))
    await accept(TS)
    expect(host.page[0]).toBe('No')
    const items = await saveAnswers()
    expect(items.filter((i) => i.questionRaw === TS).map((i) => i.answer)).toEqual(['No'])
  })

  it('stores a row with no pick that the user answered by hand, as before', async () => {
    await mountScanned()
    fireEvent.change(screen.getByLabelText(TYPED), { target: { value: 'The websocket reconnect storm.' } })
    const items = await saveAnswers()
    expect(items).toEqual([
      { handle: { frameId: 0, fid: 2, epoch: expect.any(Number) }, questionRaw: TYPED, answer: 'The websocket reconnect storm.', reusability: 'reusable', fieldKey: null },
    ])
  })
})

describe('an accepted Option pick for a stored Value', () => {
  it('still stores nothing', async () => {
    const RELOCATE = 'Are you open to relocation?'
    host.fields = [field(0, RELOCATE, { kind: 'combobox' })]
    host.nothingPending = false
    host.firstValues = { 0: 'Yes, anywhere in Europe' }
    host.firstPatch = { 0: { source: 'saved_answer', answerId: 3, reason: 'saved_answer' } }
    host.offers = { 0: ['Yes', 'No'] }
    host.pick = () => ({ position: 0 })
    await mountScanned()
    await waitFor(() => { expect(tierOf(RELOCATE)).toBe('proposed') })
    await accept(RELOCATE)
    expect(host.page[0]).toBe('Yes')
    const items = await saveAnswers()
    expect(itemFor(items, RELOCATE)).toBeUndefined()
  })
})
