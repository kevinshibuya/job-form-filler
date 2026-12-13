import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { BasisItem, EnumField } from '@jff/shared'
import { App } from './App'
import { ERROR_COPY } from './port'
import type { Session } from './sessions'
import { field, installHeldMappingHost, mapped, release, rowOf, status, type FactPickAnswer } from './testing/heldMapping'

/**
 * A Fact pick on its row, at the panel seam (spec #146, ticket #149): the App
 * renders against a fake Native host and a fake page. A click asks the host;
 * a pick makes the row Proposed with its Basis, nothing reaches the page until
 * Accept, and every other outcome leaves the row Needs input with its own line
 * and the button.
 */

const TS = 'Have you worked with TypeScript?'
const OFFICE = 'Which office would you work from?'
const PASSAGE = 'Built the analytical engine compiler in TypeScript'

const PAGE: EnumField[] = [
  field(0, TS, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(1, OFFICE, { kind: 'select', options: ['London', 'Lisbon', 'Remote'] }),
]

const PROPOSED_LINE = 'The AI picked this from what you stored. Check what it rests on, then accept it or pick another.'
const NONE_LINE = 'Nothing you stored supports one of these options. Pick one.'
const UNCHECKED_LINE = 'The AI\'s pick could not be checked against what you stored. Pick one.'
const FAILED_LINE = 'The AI pick failed. Pick one.'

const host = installHeldMappingHost()

beforeEach(() => {
  host.fields = PAGE
  host.nothingPending = true
})

const picked = (position: number, basis: BasisItem[]): FactPickAnswer => ({ outcome: 'picked', picks: [{ position, basis }] })
const resumePick = picked(0, [{ source: 'resume', passage: PASSAGE }])

const row = (label: string): HTMLElement => rowOf(label) as HTMLElement
const tierOf = (label: string): string | null => row(label).getAttribute('data-jff-tier')
const pickIn = (label: string): HTMLButtonElement | null =>
  within(row(label)).queryByRole('button', { name: 'Pick with AI' }) as HTMLButtonElement | null
const basisOf = (label: string): string[] =>
  [...row(label).querySelectorAll('[data-jff-basis] li')].map((li) => li.textContent ?? '')
const selected = (label: string): string[] =>
  [...row(label).querySelectorAll('[data-jff-editor="segmented"] button[aria-pressed="true"]')].map((b) => b.textContent ?? '')
const optionButton = (label: string, option: string): HTMLElement =>
  within(row(label).querySelector('[data-jff-editor="segmented"]') as HTMLElement).getByRole('button', { name: option })
const sessionRow = (): Session | undefined => host.storage['jff:session:7'] as Session | undefined
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30))

async function mountScanned(): Promise<ReturnType<typeof render>> {
  const view = render(<App />)
  await waitFor(() => { expect(status()).toBe('done') })
  return view
}

async function pick(label: string): Promise<void> {
  const before = host.factPicks.length
  fireEvent.click(pickIn(label)!)
  await waitFor(() => { expect(host.factPicks).toHaveLength(before + 1) })
  await waitFor(() => { expect(within(row(label)).queryByRole('button', { name: 'Picking…' })).toBeNull() })
}

describe('a pick', () => {
  it('makes the row Proposed with the picked Option, the proposed line and its Basis, and leaves the page untouched', async () => {
    host.factPick = () => resumePick
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    expect(selected(TS)).toEqual(['Yes'])
    expect(row(TS).textContent).toContain(PROPOSED_LINE)
    expect(basisOf(TS)).toEqual([`From your Resume: "${PASSAGE}"`])
    expect(pickIn(TS)).toBeNull()
    expect(host.sent).toEqual([])
    expect(host.page[0]).toBeUndefined()
  })

  it('shows a picked Option of a native select in its picker', async () => {
    host.factPick = () => picked(1, [{ source: 'about_me', passage: 'I live in Lisbon.' }])
    await mountScanned()
    await pick(OFFICE)
    await waitFor(() => { expect(tierOf(OFFICE)).toBe('proposed') })
    expect((row(OFFICE).querySelector('[data-jff-editor="picker"]') as HTMLInputElement).value).toBe('Lisbon')
    expect(basisOf(OFFICE)).toEqual(['From About me: "I live in Lisbon."'])
  })

  it('renders each kind of Basis item in its own copy, a Known key under the Profile editor\'s label', async () => {
    host.factPick = () => picked(0, [
      { source: 'project_notes', passage: 'Typed the difference engine in TypeScript.' },
      { source: 'profile', key: 'currentTitle', value: 'Engineer' },
      { source: 'answer_bank', key: 'relocate', value: 'Yes' },
    ])
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    expect(basisOf(TS)).toEqual([
      'From your Project notes: "Typed the difference engine in TypeScript."',
      'From your Profile: Current title: Engineer',
      'From your Answer bank: Willing to relocate: Yes',
    ])
  })

  it('renders a Saved answer item as its question and its answer, and a key with no label as the key', async () => {
    host.factPick = () => picked(0, [
      { source: 'saved_answer', question: 'Do you use TypeScript daily?', answer: 'Yes' },
      { source: 'answer_bank', key: 'someNewKey', value: 'Yes' },
    ])
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    expect(basisOf(TS)).toEqual([
      'From a Saved answer: "Do you use TypeScript daily?" Yes',
      'From your Answer bank: someNewKey: Yes',
    ])
  })

  it('Accept selects the Option on the page, and the Basis stays on the row', async () => {
    host.factPick = () => resumePick
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    fireEvent.click(within(row(TS)).getByRole('button', { name: 'Accept' }))
    await waitFor(() => { expect(host.page[0]).toBe('Yes') })
    await waitFor(() => { expect(tierOf(TS)).toBe('auto') })
    expect(basisOf(TS)).toEqual([`From your Resume: "${PASSAGE}"`])
    await waitFor(() => { expect(sessionRow()?.resolutions.find((r) => r.handle.fid === 0)).toMatchObject({ tier: 'auto', reason: 'fact-pick' }) }, { timeout: 3_000 })
  })

  it('a refused Accept leaves the row Needs input with the page\'s reason, no Basis, no proposed line, and the button back', async () => {
    host.factPick = () => resumePick
    host.refuse = { 0: 'no-commit' }
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    fireEvent.click(within(row(TS)).getByRole('button', { name: 'Accept' }))
    await waitFor(() => { expect(tierOf(TS)).toBe('needs_input') })
    expect(row(TS).textContent).toContain('no-commit')
    expect(basisOf(TS)).toEqual([])
    expect(row(TS).textContent).not.toContain(PROPOSED_LINE)
    expect(pickIn(TS)).not.toBeNull()
    expect(host.picks).toEqual([])
  })

  it('choosing another Option removes the Basis and the proposed line; choosing the picked one brings them back', async () => {
    host.factPick = () => resumePick
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    fireEvent.click(optionButton(TS, 'No'))
    expect(selected(TS)).toEqual(['No'])
    expect(basisOf(TS)).toEqual([])
    expect(row(TS).textContent).not.toContain(PROPOSED_LINE)
    fireEvent.click(optionButton(TS, 'Yes'))
    expect(basisOf(TS)).toEqual([`From your Resume: "${PASSAGE}"`])
    expect(row(TS).textContent).toContain(PROPOSED_LINE)
  })
})

describe('no pick', () => {
  it('with a gap: the row stays Needs input with the missing line and keeps the button', async () => {
    host.factPick = () => ({ outcome: 'none', missing: 'Whether you have used TypeScript.' })
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(row(TS).querySelector('[data-jff-draft-missing]')?.textContent).toBe('Missing from what you stored: Whether you have used TypeScript.') })
    expect(tierOf(TS)).toBe('needs_input')
    expect(row(TS).textContent).not.toContain(NONE_LINE)
    expect(pickIn(TS)).not.toBeNull()
    expect(selected(TS)).toEqual([])
  })

  it.each([
    ['none without a gap', (): FactPickAnswer => ({ outcome: 'none' }), NONE_LINE],
    ['unchecked', (): FactPickAnswer => ({ outcome: 'unchecked' }), UNCHECKED_LINE],
    ['a failed request', (): FactPickAnswer => ({ error: { kind: 'timeout', message: 'codex timed out' } }), FAILED_LINE],
  ])('%s: the row stays Needs input with its own line and keeps the button', async (_name, answer, line) => {
    host.factPick = answer
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(row(TS).querySelector('[data-jff-hint]')?.textContent).toBe(line) })
    expect(tierOf(TS)).toBe('needs_input')
    expect(row(TS).querySelector('[data-jff-draft-missing]')).toBeNull()
    expect(basisOf(TS)).toEqual([])
    expect(pickIn(TS)).not.toBeNull()
  })

  it('a second click sends a second request, and a pick then replaces the line', async () => {
    host.factPick = () => ({ outcome: 'unchecked' })
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(row(TS).textContent).toContain(UNCHECKED_LINE) })
    host.factPick = () => resumePick
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    expect(host.factPicks).toHaveLength(2)
    expect(row(TS).textContent).not.toContain(UNCHECKED_LINE)
    expect(basisOf(TS)).toEqual([`From your Resume: "${PASSAGE}"`])
  })

  it('a failed request with a host problem raises the host-error banner Generation raises', async () => {
    host.factPick = () => ({ error: { kind: 'not_authed', message: 'codex is not logged in' } })
    await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(document.body.textContent).toContain(ERROR_COPY.not_authed) })
    expect(row(TS).textContent).toContain(FAILED_LINE)
  })
})

describe('a pick that comes back late', () => {
  it('changes nothing once the user chose an Option in the row', async () => {
    let answer!: () => void
    host.factPick = () => new Promise((r) => { answer = () => r(resumePick) })
    await mountScanned()
    fireEvent.click(pickIn(TS)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    fireEvent.click(optionButton(TS, 'No'))
    answer()
    await settle()
    await waitFor(() => { expect(pickIn(TS)).not.toBeNull() })
    expect(tierOf(TS)).toBe('needs_input')
    expect(selected(TS)).toEqual(['No'])
    expect(basisOf(TS)).toEqual([])
    expect(row(TS).textContent).not.toContain(PROPOSED_LINE)
  })

  it('changes nothing once a new Scan replaced the rows', async () => {
    let answer!: () => void
    host.factPick = () => new Promise((r) => { answer = () => r(resumePick) })
    host.nothingPending = false
    host.mappingFor = (fields) => fields.map((f) => ({ handle: { frameId: f.frameId, fid: f.fid, epoch: f.epoch }, tier: 'needs_input', value: null, source: null, key: null, answerId: null, reason: 'custom' }))
    render(<App />)
    await waitFor(() => { expect(host.held).toHaveLength(1) })
    await release(host, (h) => mapped(host, h))
    await waitFor(() => { expect(status()).toBe('done') })
    fireEvent.click(pickIn(TS)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => { expect(host.held).toHaveLength(1) })
    await release(host, (h) => mapped(host, h))
    await waitFor(() => { expect(status()).toBe('done') })
    answer()
    await settle()
    await settle()
    expect(tierOf(TS)).toBe('needs_input')
    expect(basisOf(TS)).toEqual([])
    expect(selected(TS)).toEqual([])
  }, 15_000)
})

describe('a reload of the Side panel', () => {
  async function reload(view: ReturnType<typeof render>, reason: string): Promise<void> {
    await waitFor(() => { expect(sessionRow()?.resolutions.find((r) => r.handle.fid === 0)?.reason).toBe(reason) }, { timeout: 3_000 })
    view.unmount()
    render(<App />)
  }

  it('keeps a proposed Fact pick and its Basis', async () => {
    host.factPick = () => resumePick
    const view = await mountScanned()
    await pick(TS)
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    await reload(view, 'fact-pick')
    await waitFor(() => { expect(basisOf(TS)).toEqual([`From your Resume: "${PASSAGE}"`]) }, { timeout: 8_000 })
    expect(tierOf(TS)).toBe('proposed')
    expect(row(TS).textContent).toContain(PROPOSED_LINE)
  }, 20_000)

  it('keeps the line of a row that got none with a gap', async () => {
    host.factPick = () => ({ outcome: 'none', missing: 'Whether you have used TypeScript.' })
    const view = await mountScanned()
    await pick(TS)
    await reload(view, 'fact-pick-none')
    await waitFor(() => { expect(rowOf(TS)?.querySelector('[data-jff-draft-missing]')?.textContent).toContain('Whether you have used TypeScript.') }, { timeout: 8_000 })
  }, 20_000)

  it('keeps the line of a row that got unchecked', async () => {
    host.factPick = () => ({ outcome: 'unchecked' })
    const view = await mountScanned()
    await pick(TS)
    await reload(view, 'fact-pick-unchecked')
    await waitFor(() => { expect(rowOf(TS)?.textContent).toContain(UNCHECKED_LINE) }, { timeout: 8_000 })
  }, 20_000)
})
