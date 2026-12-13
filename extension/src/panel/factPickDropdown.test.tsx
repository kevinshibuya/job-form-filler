import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, waitFor, within } from '@testing-library/react'
import type { EnumField } from '@jff/shared'
import { App } from './App'
import { REASON_HINT } from './FieldRow'
import type { Session } from './sessions'
import { field, installHeldMappingHost, rowOf, status, type FactPickAnswer } from './testing/heldMapping'

/**
 * "Pick with AI" on a dropdown whose Options a Scan left unknown, at the panel
 * seam (spec #146, ticket #151). The App renders against a fake Native host and
 * a fake page. The click first reads that one dropdown with a Fill entry that
 * carries no Value, stores the Options it reports on the Field, and only then
 * asks for the pick. An empty read, a list over the limit and a failed read
 * make no request.
 */

const SOURCE = 'How did you hear about us?'
const STACK = 'Which of these best describes your backend work?'
const OFFICE = 'Which office would you work from?'
const OPTIONS = ['A job board', 'A friend', 'A conference talk']
const PASSAGE = 'Heard about the analytical engine team at a conference talk'

const PAGE: EnumField[] = [
  field(0, SOURCE, { kind: 'combobox' }),
  // A second dropdown the Scan also left unread: a click on the first never reads it.
  field(1, STACK, { kind: 'combobox' }),
  field(2, OFFICE, { kind: 'select', options: ['London', 'Lisbon'] }),
]

const EMPTY_LINE = 'This dropdown showed no options to pick from.'
const TOO_MANY_LINE = 'Too many options to pick from.'
const PROPOSED_LINE = 'The AI picked this from what you stored. Check what it rests on, then accept it or pick another.'

const host = installHeldMappingHost()

beforeEach(() => {
  host.fields = PAGE
  host.nothingPending = true
  host.offers = { 0: OPTIONS, 1: ['Mostly Python', 'Mostly TypeScript'] }
})

const conferencePick: FactPickAnswer = { outcome: 'picked', picks: [{ position: 2, basis: [{ source: 'about_me', passage: PASSAGE }] }] }

const row = (label: string): HTMLElement => rowOf(label) as HTMLElement
const tierOf = (label: string): string | null => row(label).getAttribute('data-jff-tier')
const pickIn = (label: string): HTMLButtonElement | null =>
  within(row(label)).queryByRole('button', { name: 'Pick with AI' }) as HTMLButtonElement | null
const pickerOf = (label: string): HTMLInputElement | null => row(label).querySelector('[data-jff-editor="picker"]')
const pickerOptions = (label: string): string[] =>
  [...row(label).querySelectorAll('datalist option')].map((o) => o.getAttribute('value') ?? '')
const hintOf = (label: string): string | null => row(label).querySelector('[data-jff-hint]')?.textContent ?? null
const basisOf = (label: string): string[] =>
  [...row(label).querySelectorAll('[data-jff-basis] li')].map((li) => li.textContent ?? '')
const sessionRow = (): Session | undefined => host.storage['jff:session:7'] as Session | undefined
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30))
const options = (n: number): string[] => Array.from({ length: n }, (_, i) => `Option ${i + 1}`)

async function mountScanned(): Promise<ReturnType<typeof render>> {
  const view = render(<App />)
  await waitFor(() => { expect(status()).toBe('done') })
  return view
}

/** Click the row's button and wait for the click to finish, request or none. */
async function click(label: string): Promise<void> {
  fireEvent.click(pickIn(label)!)
  await waitFor(() => { expect(within(row(label)).queryByRole('button', { name: 'Picking…' })).toBeNull() })
  await settle()
}

describe('a dropdown whose Options the Scan left unknown', () => {
  it('offers the button, and a Scan with no click reads nothing', async () => {
    await mountScanned()
    await settle()
    expect(tierOf(SOURCE)).toBe('needs_input')
    expect(pickIn(SOURCE)).not.toBeNull()
    expect(host.reads).toEqual([])
    expect(host.factPicks).toEqual([])
  })

  it('a click reads that one dropdown, commits nothing, and asks with the Options the read reported', async () => {
    let answer!: () => void
    host.factPick = () => new Promise((r) => { answer = () => r({ outcome: 'none' }) })
    await mountScanned()
    fireEvent.click(pickIn(SOURCE)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    expect(host.reads).toEqual([0])
    expect(host.sent).toEqual([])
    expect(host.page).toEqual({})
    expect(host.factPicks[0]).toEqual({ label: SOURCE, options: OPTIONS, multiple: false })
    // The picker lists the Options while the request is still out...
    await waitFor(() => { expect(pickerOptions(SOURCE)).toEqual(OPTIONS) })
    answer()
    await waitFor(() => { expect(pickIn(SOURCE)?.disabled).toBe(false) })
    // ...and after it came back with no pick.
    expect(tierOf(SOURCE)).toBe('needs_input')
    expect(pickerOptions(SOURCE)).toEqual(OPTIONS)
    expect(host.reads).toEqual([0])
  })

  it('a pick lands Proposed with its Basis, and Accept commits the Option on the page', async () => {
    host.factPick = () => conferencePick
    await mountScanned()
    await click(SOURCE)
    await waitFor(() => { expect(tierOf(SOURCE)).toBe('proposed') })
    expect(pickerOf(SOURCE)?.value).toBe('A conference talk')
    expect(pickerOptions(SOURCE)).toEqual(OPTIONS)
    expect(row(SOURCE).textContent).toContain(PROPOSED_LINE)
    expect(basisOf(SOURCE)).toEqual([`From About me: "${PASSAGE}"`])
    expect(host.sent).toEqual([])
    fireEvent.click(within(row(SOURCE)).getByRole('button', { name: 'Accept' }))
    await waitFor(() => { expect(host.page[0]).toBe('A conference talk') })
    expect(host.sent).toEqual([{ fid: 0, value: 'A conference talk' }])
    expect(host.factPicks).toHaveLength(1)
  })

  it('a second click asks again without reading the dropdown again', async () => {
    host.factPick = () => ({ outcome: 'unchecked' })
    await mountScanned()
    await click(SOURCE)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    await click(SOURCE)
    await waitFor(() => { expect(host.factPicks).toHaveLength(2) })
    expect(host.reads).toEqual([0])
    expect(host.factPicks[1]!.options).toEqual(OPTIONS)
  })
})

describe('a dropdown whose Options are known', () => {
  it('is asked without a read', async () => {
    await mountScanned()
    await click(OFFICE)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    expect(host.reads).toEqual([])
    expect(host.factPicks[0]!.options).toEqual(['London', 'Lisbon'])
  })
})

describe('a click that makes no request', () => {
  it('a read that reports no Options leaves the row Needs input with its line and the button, also after a reload', async () => {
    host.offers = {}
    const view = await mountScanned()
    await click(SOURCE)
    await waitFor(() => { expect(hintOf(SOURCE)).toBe(EMPTY_LINE) })
    expect(host.reads).toEqual([0])
    expect(host.factPicks).toEqual([])
    expect(tierOf(SOURCE)).toBe('needs_input')
    expect(pickIn(SOURCE)).not.toBeNull()
    await waitFor(() => { expect(sessionRow()?.resolutions.find((r) => r.handle.fid === 0)?.reason).toBe('fact-pick-no-options') }, { timeout: 3_000 })
    view.unmount()
    render(<App />)
    await waitFor(() => { expect(rowOf(SOURCE)?.querySelector('[data-jff-hint]')?.textContent).toBe(EMPTY_LINE) }, { timeout: 8_000 })
    expect(host.factPicks).toEqual([])
  }, 20_000)

  it('a read that reports as many Options as the limit is followed by the request', async () => {
    host.offers = { 0: options(40) }
    await mountScanned()
    await click(SOURCE)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    expect(host.factPicks[0]!.options).toEqual(options(40))
  })

  it('a read that reports one more says so and sends nothing', async () => {
    host.offers = { 0: options(41) }
    await mountScanned()
    await click(SOURCE)
    await waitFor(() => { expect(hintOf(SOURCE)).toBe(TOO_MANY_LINE) })
    expect(host.reads).toEqual([0])
    expect(host.factPicks).toEqual([])
    expect(tierOf(SOURCE)).toBe('needs_input')
    expect(pickIn(SOURCE)).not.toBeNull()
  })

  it('a read that fails leaves the row Needs input with the miss shown, and sends nothing', async () => {
    host.refuseRead = { 0: 'listbox-left-open' }
    await mountScanned()
    await click(SOURCE)
    await waitFor(() => { expect(hintOf(SOURCE)).toBe(REASON_HINT['listbox-left-open']) })
    expect(row(SOURCE).textContent).toContain('listbox-left-open')
    expect(host.reads).toEqual([0])
    expect(host.factPicks).toEqual([])
    expect(tierOf(SOURCE)).toBe('needs_input')
    expect(pickIn(SOURCE)).not.toBeNull()
  })
})
