import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ACCOMMODATION_REASON, type EnumField, type FactPickParams, type HostResponse } from '@jff/shared'
import { App } from './App'
import { ERROR_COPY } from './port'
import { field, installHeldMappingHost, rowOf, status, type FactPickAnswer } from './testing/heldMapping'

/**
 * "Generate all remaining" over the rows that offer "Pick with AI" (spec #146,
 * ticket #152), at the panel seam: the App renders against a fake Native host
 * and a fake page. The button counts the rows that offer Generation and the
 * rows that offer the Fact pick, and one click runs them one at a time in the
 * panel's order. A Fact pick row the AI answered for, or one the tool found it
 * cannot ask, is tried, and neither the count nor a later run takes it again.
 * A failed request does not make a row tried.
 */

const WHY = 'Why do you want this role?'
const TS = 'Have you worked with TypeScript?'
const VERSIONS = 'Which versions of TypeScript have you used?'
const SOURCE = 'How did you hear about us?'
const OFFICE = 'Which office would you work from?'
const KEYED = 'Are you willing to relocate?'
const ACCOMMODATION = 'Do you need any accommodation during the interview process?'
const DEMOGRAPHIC = 'Gender'
const CONSENT = 'I agree to the privacy policy'

const SOURCE_OPTIONS = ['A job board', 'A friend', 'A conference talk']
const PASSAGE = 'Built the analytical engine compiler in TypeScript'
const GAP = 'Where you heard about the role'

/** Two text rows and two Fact pick rows, in that interleaved order, among rows no AI may touch. */
const PAGE: EnumField[] = [
  field(0, WHY, { kind: 'textarea' }),
  field(1, TS, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(2, KEYED, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(3, VERSIONS, { kind: 'text' }),
  field(4, ACCOMMODATION, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(5, DEMOGRAPHIC, { kind: 'select', options: ['Woman', 'Man', 'Prefer not to say'], demographic: true }),
  field(6, CONSENT, { kind: 'checkbox' }),
  // A dropdown whose Options the Scan left unknown: the run reads it first.
  field(7, SOURCE, { kind: 'combobox' }),
]

/** Fact pick rows alone. */
const CHOICES: EnumField[] = [
  field(0, TS, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(1, OFFICE, { kind: 'select', options: ['London', 'Lisbon', 'Remote'] }),
]

const PROPOSED_LINE = 'The AI picked this from what you stored. Check what it rests on, then accept it or pick another.'

const host = installHeldMappingHost()
/** The question of every `generate` and `fact.pick` request, in the order the panel sent them. */
let asked: string[]
let generated: string[]
let generate: (question: string) => Promise<void>
let saves: { generatedCount?: number }[]

beforeEach(() => {
  asked = []
  generated = []
  saves = []
  generate = async () => {}
  host.fields = PAGE
  host.nothingPending = true
  host.offers = { 7: SOURCE_OPTIONS }
  host.firstPatch = {
    2: { key: 'relocate', reason: 'recognizer:no-stored-value' },
    4: { reason: ACCOMMODATION_REASON },
    5: { tier: 'skipped', reason: 'demographic' },
  }
  const base = window.__jffHostBridge!
  window.__jffHostBridge = async (req): Promise<HostResponse> => {
    if (req.method === 'generate') {
      const p = req.params as { questionRaw: string }
      asked.push(p.questionRaw)
      await generate(p.questionRaw)
      generated.push(p.questionRaw)
      return { requestId: req.requestId, ok: true, result: { draft: `Draft for: ${p.questionRaw}` } }
    }
    if (req.method === 'fact.pick') asked.push((req.params as FactPickParams).label)
    if (req.method === 'save') {
      saves.push(req.params as { generatedCount?: number })
      return { requestId: req.requestId, ok: true, result: { saved: 0 } }
    }
    return await base(req)
  }
})

const row = (label: string): HTMLElement => rowOf(label) as HTMLElement
const tierOf = (label: string): string | null => row(label).getAttribute('data-jff-tier')
const hintOf = (label: string): string | null => row(label).querySelector('[data-jff-hint]')?.textContent ?? null
const basisOf = (label: string): string[] =>
  [...row(label).querySelectorAll('[data-jff-basis] li')].map((li) => li.textContent ?? '')
const pickIn = (label: string): HTMLButtonElement | null =>
  within(row(label)).queryByRole('button', { name: 'Pick with AI' }) as HTMLButtonElement | null
const bulk = (): HTMLButtonElement | null => document.querySelector('[data-jff-generate-all] button')
const bulkText = (): string | null => bulk()?.textContent ?? null
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30))
const factPicked = (): string[] => host.factPicks.map((p) => p.label)

async function mountScanned(): Promise<ReturnType<typeof render>> {
  const view = render(<App />)
  await waitFor(() => { expect(status()).toBe('done') })
  await settle()
  return view
}

/** Click the bulk button and wait for the run to end. */
async function runAll(): Promise<void> {
  fireEvent.click(bulk()!)
  await waitFor(() => { expect(bulkText() ?? '').not.toMatch(/^Generating/) })
  await settle()
}

const byLabel = (answers: Record<string, FactPickAnswer>) => (p: FactPickParams): FactPickAnswer =>
  answers[p.label] ?? { outcome: 'none' }

describe('the count', () => {
  it('counts two text rows and two Fact pick rows, and no row the AI may not touch', async () => {
    await mountScanned()
    expect(bulkText()).toBe('Generate all remaining (4)')
  })

  it('shows and counts Fact pick rows when no row offers Generation', async () => {
    host.fields = CHOICES
    host.firstPatch = {}
    await mountScanned()
    expect(bulkText()).toBe('Generate all remaining (2)')
  })

  it('leaves out a row the user edited, and the run does not ask for it', async () => {
    host.fields = CHOICES
    host.firstPatch = {}
    await mountScanned()
    fireEvent.click(within(row(TS).querySelector('[data-jff-editor="segmented"]') as HTMLElement).getByRole('button', { name: 'No' }))
    await waitFor(() => { expect(bulkText()).toBe('Generate all remaining (1)') })
    await runAll()
    expect(factPicked()).toEqual([OFFICE])
  })

  it('leaves out a Fact pick row that got no pick from its own button, and the run does not ask for it again', async () => {
    host.fields = CHOICES
    host.firstPatch = {}
    await mountScanned()
    fireEvent.click(pickIn(TS)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    await waitFor(() => { expect(bulkText()).toBe('Generate all remaining (1)') })
    await runAll()
    expect(factPicked()).toEqual([TS, OFFICE])
  })
})

describe('one click', () => {
  it('drafts the text rows and asks a Fact pick for the choice rows, one row at a time, in the panel\'s order', async () => {
    let release!: () => void
    generate = (q) => q === WHY ? new Promise((r) => { release = r }) : Promise.resolve()
    host.factPick = byLabel({
      [TS]: { outcome: 'picked', picks: [{ position: 0, basis: [{ source: 'resume', passage: PASSAGE }] }] },
      [SOURCE]: { outcome: 'none', missing: GAP },
    })
    await mountScanned()
    fireEvent.click(bulk()!)
    await waitFor(() => { expect(asked).toEqual([WHY]) })
    // The first Draft is still out: nothing else is asked.
    await settle()
    expect(asked).toEqual([WHY])
    release()
    await waitFor(() => { expect(bulkText() ?? '').not.toMatch(/^Generating/) })
    await settle()
    expect(asked).toEqual([WHY, TS, VERSIONS, SOURCE])
    expect(generated).toEqual([WHY, VERSIONS])
    // The dropdown was read first, and its request carried what the read reported.
    expect(host.reads).toEqual([7])
    expect(host.factPicks.find((p) => p.label === SOURCE)?.options).toEqual(SOURCE_OPTIONS)
    // Each row shows what its own button would have left.
    expect(tierOf(TS)).toBe('proposed')
    expect(row(TS).textContent).toContain(PROPOSED_LINE)
    expect(basisOf(TS)).toEqual([`From your Resume: "${PASSAGE}"`])
    expect(tierOf(SOURCE)).toBe('needs_input')
    expect(row(SOURCE).textContent).toContain(`Missing from what you stored: ${GAP}`)
    expect(pickIn(SOURCE)).not.toBeNull()
    // Nothing reached the page.
    expect(host.sent).toEqual([])
  })

  it('carries on past a row with no pick in the middle of the run', async () => {
    host.factPick = byLabel({
      [TS]: { outcome: 'none' },
      [SOURCE]: { outcome: 'picked', picks: [{ position: 2, basis: [{ source: 'about_me', passage: 'Heard about it at a conference talk' }] }] },
    })
    await mountScanned()
    await runAll()
    expect(asked).toEqual([WHY, TS, VERSIONS, SOURCE])
    expect(tierOf(TS)).toBe('needs_input')
    expect(tierOf(SOURCE)).toBe('proposed')
  })

  it('never asks for an accommodation question, a keyed row, a Consent checkbox or a Skipped Demographic Field', async () => {
    await mountScanned()
    await runAll()
    for (const label of [KEYED, ACCOMMODATION, CONSENT, DEMOGRAPHIC]) expect(asked, label).not.toContain(label)
    expect(host.reads).toEqual([7])
  })
})

describe('a second click', () => {
  it('does not ask again for a row that got no pick, while a row whose request failed is still counted and asked again', async () => {
    host.fields = CHOICES
    host.firstPatch = {}
    host.factPick = byLabel({
      [TS]: { outcome: 'none' },
      [OFFICE]: { error: { kind: 'timeout', message: 'codex did not answer in time' } },
    })
    await mountScanned()
    await runAll()
    expect(factPicked()).toEqual([TS, OFFICE])
    expect(bulkText()).toBe('Generate all remaining (1)')
    await runAll()
    expect(factPicked()).toEqual([TS, OFFICE, OFFICE])
  })

  it('leaves out a dropdown whose read showed no Options, and one with too many', async () => {
    host.fields = [
      field(0, SOURCE, { kind: 'combobox' }),
      field(1, OFFICE, { kind: 'combobox' }),
    ]
    host.firstPatch = {}
    host.offers = { 0: [], 1: Array.from({ length: 41 }, (_, i) => `Office ${i + 1}`) }
    await mountScanned()
    expect(bulkText()).toBe('Generate all remaining (2)')
    await runAll()
    expect(host.reads).toEqual([0, 1])
    expect(host.factPicks).toEqual([])
    expect(hintOf(SOURCE)).toBe('This dropdown showed no options to pick from.')
    expect(hintOf(OFFICE)).toBe('Too many options to pick from.')
    expect(bulk()).toBeNull()
  })

  it('still leaves out a row that got no pick after the Side panel reloads', async () => {
    host.fields = CHOICES
    host.firstPatch = {}
    host.factPick = byLabel({
      [TS]: { outcome: 'unchecked' },
      [OFFICE]: { error: { kind: 'process', message: 'codex exited' } },
    })
    const view = await mountScanned()
    await runAll()
    expect(bulkText()).toBe('Generate all remaining (1)')
    // The record reaches storage before the panel goes.
    await waitFor(() => {
      const stored = host.storage['jff:session:7'] as { factPickTriedRefs?: string[] } | undefined
      expect(stored?.factPickTriedRefs).toEqual(['0:0'])
    }, { timeout: 3_000 })
    view.unmount()
    render(<App />)
    await waitFor(() => { expect(bulkText()).toBe('Generate all remaining (1)') }, { timeout: 8_000 })
    host.factPick = () => ({ outcome: 'none' })
    await runAll()
    expect(factPicked()).toEqual([TS, OFFICE, OFFICE])
  }, 20_000)
})

describe('a host problem that fails every row', () => {
  it('stops the run at that row with the host-error banner, and the next click asks for that row first', async () => {
    host.fields = CHOICES
    host.firstPatch = {}
    host.factPick = () => ({ error: { kind: 'not_authed', message: 'codex is not logged in' } })
    await mountScanned()
    await runAll()
    expect(factPicked()).toEqual([TS])
    expect(document.body.textContent).toContain(ERROR_COPY.not_authed)
    expect(bulkText()).toBe('Generate all remaining (2)')
    host.factPick = () => ({ outcome: 'none' })
    await runAll()
    expect(factPicked()).toEqual([TS, TS, OFFICE])
  })
})

describe('"Save answers" after a run', () => {
  it('reports one generated answer after a run over one text row and one Fact pick row', async () => {
    host.fields = [field(0, WHY, { kind: 'textarea' }), field(1, TS, { kind: 'radiogroup', options: ['Yes', 'No'] })]
    host.firstPatch = {}
    host.factPick = () => ({ outcome: 'picked', picks: [{ position: 0, basis: [{ source: 'resume', passage: PASSAGE }] }] })
    await mountScanned()
    await runAll()
    expect(asked).toEqual([WHY, TS])
    await waitFor(() => { expect(tierOf(TS)).toBe('proposed') })
    fireEvent.click(screen.getByRole('button', { name: 'Save answers' }))
    await waitFor(() => { expect(saves).toHaveLength(1) })
    expect(saves[0]!.generatedCount).toBe(1)
  })
})
