import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { optionSetValue, type EnumField, type FactPickParams, type HostResponse, type SaveItem } from '@jff/shared'
import { App } from './App'
import { field, installHeldMappingHost, rowOf, status, type FactPickAnswer } from './testing/heldMapping'

/**
 * A Fact pick on a checkbox group (spec #146, ticket #154, ADR 0015), at the
 * panel seam: the App renders against a fake Native host and a fake page. The
 * AI ticks every Option the stored facts support, each with its own Basis, and
 * the row says the set may be incomplete. The user completes the set in the
 * row, and one Accept fills what is ticked.
 */

const TOOLS = 'Which of these tools have you used?'
const CONSENT = 'I agree to the privacy policy'
const OPTIONS = ['TypeScript', 'Python', 'Rust', 'PostgreSQL']

const TS_PASSAGE = 'Built the analytical engine compiler in TypeScript'
const PG_PASSAGE = 'I have used PostgreSQL in every job since 2015.'

const PAGE: EnumField[] = [
  field(0, TOOLS, { kind: 'checkboxgroup', options: OPTIONS }),
  field(1, CONSENT, { kind: 'checkbox' }),
]

const FIXED_LINE = 'Only the options your stored facts support are ticked. Check the rest.'
const NONE_LINE = 'Nothing you stored supports one of these options. Pick one.'
const UNCHECKED_LINE = 'The AI\'s pick could not be checked against what you stored. Pick one.'
const FAILED_LINE = 'The AI pick failed. Pick one.'

/** TypeScript and PostgreSQL, each with its own Basis. */
const twoPicked: FactPickAnswer = {
  outcome: 'picked',
  picks: [
    { position: 3, basis: [{ source: 'about_me', passage: PG_PASSAGE }] },
    { position: 0, basis: [{ source: 'resume', passage: TS_PASSAGE }, { source: 'profile', key: 'currentTitle', value: 'Engineer' }] },
  ],
}

const host = installHeldMappingHost()
let saves: SaveItem[][]

beforeEach(() => {
  saves = []
  host.fields = PAGE
  host.nothingPending = true
  host.factPick = () => twoPicked
  const base = window.__jffHostBridge!
  window.__jffHostBridge = async (req): Promise<HostResponse> => {
    if (req.method === 'save') {
      saves.push((req.params as { items: SaveItem[] }).items)
      return { requestId: req.requestId, ok: true, result: { saved: saves.at(-1)!.length } }
    }
    return await base(req)
  }
})

const row = (label: string): HTMLElement => rowOf(label) as HTMLElement
const tierOf = (label: string): string | null => row(label).getAttribute('data-jff-tier')
const pickIn = (label: string): HTMLButtonElement | null =>
  within(row(label)).queryByRole('button', { name: 'Pick with AI' }) as HTMLButtonElement | null
const box = (option: string): HTMLInputElement =>
  within(row(TOOLS)).getByRole('checkbox', { name: option }) as HTMLInputElement
const ticked = (): string[] => OPTIONS.filter((o) => box(o).checked)
/** The Basis lines the row shows under each Option, for the Options that have any. */
const basisByOption = (): Record<string, string[]> => Object.fromEntries(
  [...row(TOOLS).querySelectorAll('[data-jff-basis-option]')].map((ul) => [
    ul.getAttribute('data-jff-basis-option'),
    [...ul.querySelectorAll('li')].map((li) => li.textContent ?? ''),
  ]),
)
const bulk = (): HTMLButtonElement | null => document.querySelector('[data-jff-generate-all] button')
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30))

async function mountScanned(): Promise<void> {
  render(<App />)
  await waitFor(() => { expect(status()).toBe('done') })
}

async function pick(): Promise<void> {
  const before = host.factPicks.length
  fireEvent.click(pickIn(TOOLS)!)
  await waitFor(() => { expect(host.factPicks).toHaveLength(before + 1) })
  await waitFor(() => { expect(within(row(TOOLS)).queryByRole('button', { name: 'Picking…' })).toBeNull() })
}

describe('the offer on a checkbox group', () => {
  it('shows "Pick with AI" on a Needs input checkbox group, and not on a Consent checkbox', async () => {
    await mountScanned()
    expect(tierOf(TOOLS)).toBe('needs_input')
    expect(pickIn(TOOLS)).not.toBeNull()
    expect(rowOf(CONSENT)).toBeDefined()
    expect(pickIn(CONSENT)).toBeNull()
  })

  it('a click sends the group\'s Options with multiple: true', async () => {
    await mountScanned()
    await pick()
    expect(host.factPicks).toEqual<FactPickParams[]>([{ label: TOOLS, options: OPTIONS, multiple: true }])
  })
})

describe('a picked set', () => {
  it('makes the row Proposed with exactly the picked Options ticked, each Option\'s Basis under it, the fixed line, and the page untouched', async () => {
    await mountScanned()
    await pick()
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('proposed') })
    expect(ticked()).toEqual(['TypeScript', 'PostgreSQL'])
    expect(basisByOption()).toEqual({
      TypeScript: [`From your Resume: "${TS_PASSAGE}"`, 'From your Profile: Current title: Engineer'],
      PostgreSQL: [`From About me: "${PG_PASSAGE}"`],
    })
    expect(row(TOOLS).textContent).toContain(FIXED_LINE)
    expect(pickIn(TOOLS)).toBeNull()
    expect(host.sent).toEqual([])
    expect(host.page[0]).toBeUndefined()
  })

  it('unticking a picked Option removes its Basis lines and keeps the other Option\'s lines and the fixed line', async () => {
    await mountScanned()
    await pick()
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('proposed') })
    fireEvent.click(box('PostgreSQL'))
    expect(ticked()).toEqual(['TypeScript'])
    expect(basisByOption()).toEqual({
      TypeScript: [`From your Resume: "${TS_PASSAGE}"`, 'From your Profile: Current title: Engineer'],
    })
    expect(row(TOOLS).textContent).toContain(FIXED_LINE)
  })

  it('ticking another Option by hand adds no Basis line', async () => {
    await mountScanned()
    await pick()
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('proposed') })
    fireEvent.click(box('Rust'))
    expect(ticked()).toEqual(['TypeScript', 'Rust', 'PostgreSQL'])
    expect(Object.keys(basisByOption()).sort()).toEqual(['PostgreSQL', 'TypeScript'])
    expect(row(TOOLS).textContent).toContain(FIXED_LINE)
  })

  it('Accept ticks on the page the set ticked in the row, with an Option the user added and without one the user removed', async () => {
    await mountScanned()
    await pick()
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('proposed') })
    fireEvent.click(box('Python'))
    fireEvent.click(box('PostgreSQL'))
    fireEvent.click(within(row(TOOLS)).getByRole('button', { name: 'Accept' }))
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('auto') })
    expect(host.sent).toEqual([{ fid: 0, value: optionSetValue(['TypeScript', 'Python']) }])
    expect(host.page[0]).toBe(optionSetValue(['TypeScript', 'Python']))
    expect(row(TOOLS).textContent).not.toContain(FIXED_LINE)
  })
})

describe('no pick on a checkbox group', () => {
  it('none with a gap: the row stays Needs input with the missing line, nothing ticked, and the button', async () => {
    host.factPick = () => ({ outcome: 'none', missing: 'Which tools you have used.' })
    await mountScanned()
    await pick()
    await waitFor(() => { expect(row(TOOLS).querySelector('[data-jff-draft-missing]')?.textContent).toBe('Missing from what you stored: Which tools you have used.') })
    expect(tierOf(TOOLS)).toBe('needs_input')
    expect(ticked()).toEqual([])
    expect(pickIn(TOOLS)).not.toBeNull()
    expect(row(TOOLS).textContent).not.toContain(FIXED_LINE)
  })

  it.each([
    ['none without a gap', (): FactPickAnswer => ({ outcome: 'none' }), NONE_LINE],
    ['unchecked', (): FactPickAnswer => ({ outcome: 'unchecked' }), UNCHECKED_LINE],
    ['a failed request', (): FactPickAnswer => ({ error: { kind: 'timeout', message: 'codex timed out' } }), FAILED_LINE],
  ])('%s: the row stays Needs input with its own line, nothing ticked, and the button', async (_name, answer, line) => {
    host.factPick = answer
    await mountScanned()
    await pick()
    await waitFor(() => { expect(row(TOOLS).querySelector('[data-jff-hint]')?.textContent).toBe(line) })
    expect(tierOf(TOOLS)).toBe('needs_input')
    expect(ticked()).toEqual([])
    expect(basisByOption()).toEqual({})
    expect(pickIn(TOOLS)).not.toBeNull()
  })

  it('too many Options: the row says so and sends nothing', async () => {
    host.fields = [field(0, TOOLS, { kind: 'checkboxgroup', options: Array.from({ length: 41 }, (_, i) => `Tool ${i + 1}`) })]
    await mountScanned()
    fireEvent.click(pickIn(TOOLS)!)
    await waitFor(() => { expect(row(TOOLS).textContent).toContain('Too many options to pick from.') })
    await settle()
    expect(host.factPicks).toEqual([])
    expect(tierOf(TOOLS)).toBe('needs_input')
  })
})

describe('the bulk button and "Save answers"', () => {
  it('"Generate all remaining" counts a checkbox group row and runs it', async () => {
    await mountScanned()
    await settle()
    expect(bulk()?.textContent).toBe('Generate all remaining (1)')
    fireEvent.click(bulk()!)
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('proposed') })
    expect(host.factPicks).toEqual([{ label: TOOLS, options: OPTIONS, multiple: true }])
    expect(ticked()).toEqual(['TypeScript', 'PostgreSQL'])
  })

  it('after Accept, "Save answers" sends one item whose answer is the set of wordings on the page', async () => {
    await mountScanned()
    await pick()
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('proposed') })
    fireEvent.click(within(row(TOOLS)).getByRole('button', { name: 'Accept' }))
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('auto') })
    fireEvent.click(screen.getByRole('button', { name: 'Save answers' }))
    await waitFor(() => { expect(saves).toHaveLength(1) })
    expect(saves[0]!.filter((i) => i.questionRaw === TOOLS)).toEqual([
      { handle: { frameId: 0, fid: 0, epoch: expect.any(Number) }, questionRaw: TOOLS, answer: optionSetValue(['TypeScript', 'PostgreSQL']), reusability: 'reusable', fieldKey: null },
    ])
  })

  it('a proposed set never accepted is not stored', async () => {
    await mountScanned()
    await pick()
    await waitFor(() => { expect(tierOf(TOOLS)).toBe('proposed') })
    fireEvent.click(screen.getByRole('button', { name: 'Save answers' }))
    await waitFor(() => { expect(saves).toHaveLength(1) })
    expect(saves[0]!.filter((i) => i.questionRaw === TOOLS)).toEqual([])
  })
})
