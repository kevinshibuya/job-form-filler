import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, waitFor, within } from '@testing-library/react'
import { ACCOMMODATION_REASON, FACT_PICK_MAX_OPTIONS, type EnumField } from '@jff/shared'
import { App } from './App'
import { saveResume } from './resume'
import { field, installHeldMappingHost, rowOf, status } from './testing/heldMapping'

/**
 * Where "Pick with AI" is offered, at the panel seam (spec #146, ticket #149):
 * the App renders against a fake Native host whose first Resolution step
 * decides every Field. The button shows on a Needs input single-choice Control
 * or checkbox group (ticket #154) which nothing stored answers, whether or not
 * the Scan read its Options (ticket #151), and a click, never a Scan, sends
 * one `fact.pick` request.
 */

const RADIO = 'Have you worked with TypeScript?'
const SELECT = 'Which office would you work from?'
const KEYED = 'Are you willing to relocate?'
const SAVED = 'Have you applied to us before?'
const IDENTIFIED = 'Which country do you live in?'
const ACCOMMODATION = 'Do you need any accommodation during the interview process?'
const DEMOGRAPHIC = 'Gender'
const CONSENT = 'I agree to the privacy policy'
const TEXT = 'Why do you want this role?'
const GROUP = 'Which tools have you used?'
const DROPDOWN = 'How did you hear about us?'
const PROPOSED = 'Do you hold a driving licence?'

const PAGE: EnumField[] = [
  field(0, RADIO, { kind: 'radiogroup', options: ['Yes', 'No'], description: 'Answer for production work only.' }),
  field(1, SELECT, { kind: 'select', options: ['London', 'Lisbon', 'Remote'] }),
  field(2, KEYED, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(3, SAVED, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(4, IDENTIFIED, { kind: 'select', options: ['Portugal', 'Spain'] }),
  field(5, ACCOMMODATION, { kind: 'radiogroup', options: ['Yes', 'No'] }),
  field(6, DEMOGRAPHIC, { kind: 'select', options: ['Woman', 'Man', 'Prefer not to say'], demographic: true }),
  field(7, CONSENT, { kind: 'checkbox' }),
  field(8, TEXT, { kind: 'textarea' }),
  field(9, GROUP, { kind: 'checkboxgroup', options: ['Git', 'Docker', 'Vim'] }),
  field(10, DROPDOWN, { kind: 'combobox' }),
  field(11, PROPOSED, { kind: 'radiogroup', options: ['Yes', 'No'] }),
]

const RESUME_TEXT = 'Engineer at Example Ltd, 2019 to 2024. TypeScript.'

const host = installHeldMappingHost()

beforeEach(() => {
  host.fields = PAGE
  host.nothingPending = true
  host.firstPatch = {
    2: { key: 'relocate', reason: 'recognizer:no-stored-value' },
    3: { source: 'saved_answer', answerId: 4, reason: 'no-matching-option', value: 'Yes, in 2025' },
    4: { reason: 'exact-match:no-offered-option', identifiedValue: 'United Kingdom' },
    5: { reason: ACCOMMODATION_REASON },
    6: { tier: 'skipped', reason: 'demographic' },
    11: { tier: 'proposed', value: 'Yes', source: 'llm_reuse', answerId: 9, reason: 'llm-reuse' },
  }
})

async function mountScanned(): Promise<void> {
  render(<App />)
  await waitFor(() => { expect(status()).toBe('done') })
}

const pickIn = (label: string): HTMLButtonElement | null =>
  within(rowOf(label) as HTMLElement).queryByRole('button', { name: 'Pick with AI' }) as HTMLButtonElement | null
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30))

describe('where "Pick with AI" is offered', () => {
  it('shows on a Needs input radio group and on a native select whose Options the Scan read', async () => {
    await mountScanned()
    expect(rowOf(RADIO)?.getAttribute('data-jff-tier')).toBe('needs_input')
    expect(pickIn(RADIO)).not.toBeNull()
    expect(pickIn(SELECT)).not.toBeNull()
  })

  it('shows on a Needs input checkbox group, and not on a Consent checkbox (ticket #154)', async () => {
    await mountScanned()
    expect(rowOf(GROUP)?.getAttribute('data-jff-tier')).toBe('needs_input')
    expect(pickIn(GROUP)).not.toBeNull()
    expect(rowOf(CONSENT)?.getAttribute('data-jff-tier')).toBe('needs_input')
    expect(pickIn(CONSENT)).toBeNull()
  })

  it('shows on a Needs input dropdown whose Options the Scan left unknown', async () => {
    await mountScanned()
    expect(rowOf(DROPDOWN)?.getAttribute('data-jff-tier')).toBe('needs_input')
    expect(pickIn(DROPDOWN)).not.toBeNull()
  })

  it('is absent from every row the rule leaves out', async () => {
    await mountScanned()
    for (const label of [KEYED, SAVED, IDENTIFIED, ACCOMMODATION, DEMOGRAPHIC, CONSENT, TEXT, PROPOSED]) {
      expect(rowOf(label), label).toBeDefined()
      expect(pickIn(label), label).toBeNull()
    }
  })

  it('is absent from a row with no question text', async () => {
    host.fields = [field(0, '  ', { kind: 'radiogroup', options: ['Yes', 'No'] }), field(1, SELECT, { kind: 'select', options: ['London', 'Lisbon'] })]
    host.firstPatch = {}
    await mountScanned()
    expect(document.querySelectorAll('[data-jff-rows] li[data-jff-tier="needs_input"]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-jff-fact-pick]')).toHaveLength(1)
    expect(pickIn(SELECT)).not.toBeNull()
  })

  it('withholds the button from an accommodation question whose reason a missed Fill replaced', async () => {
    host.firstPatch = { 5: { reason: 'no-matching-option' } }
    await mountScanned()
    expect(rowOf(ACCOMMODATION)?.getAttribute('data-jff-tier')).toBe('needs_input')
    expect(pickIn(ACCOMMODATION)).toBeNull()
  })
})

describe('what a click sends', () => {
  it('sends nothing after a Scan with no click', async () => {
    await mountScanned()
    await settle()
    expect(host.factPicks).toEqual([])
    expect(host.methods).not.toContain('fact.pick')
    // No dropdown is opened for a Fact pick before its click: the one read
    // is the identified stored Value's (ticket #34).
    expect(host.reads).toEqual([4])
  })

  it('sends one request with the question, the help text, the Scan\'s Options, a single choice and the Resume text', async () => {
    await saveResume(new File(['%PDF-1.4'], 'ada-cv.pdf', { type: 'application/pdf' }), async () => RESUME_TEXT)
    await mountScanned()
    fireEvent.click(pickIn(RADIO)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    await settle()
    expect(host.factPicks).toEqual([{
      label: RADIO, description: 'Answer for production work only.', options: ['Yes', 'No'], multiple: false, cvText: RESUME_TEXT,
    }])
  })

  it('sends a checkbox group\'s Options with multiple: true', async () => {
    await mountScanned()
    fireEvent.click(pickIn(GROUP)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    expect(host.factPicks[0]).toEqual({ label: GROUP, options: ['Git', 'Docker', 'Vim'], multiple: true })
  })

  it('leaves out the help text for a Field with none, and the Resume text for a user with no Resume', async () => {
    // The fake host's stub Resume is a text file, which yields no Resume text.
    await mountScanned()
    fireEvent.click(pickIn(SELECT)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    expect(host.factPicks[0]).toEqual({ label: SELECT, options: ['London', 'Lisbon', 'Remote'], multiple: false })
  })

  it('reads "Picking…" and is disabled while the request runs', async () => {
    let answer!: () => void
    host.factPick = () => new Promise((r) => { answer = () => r({ outcome: 'none' }) })
    await mountScanned()
    fireEvent.click(pickIn(RADIO)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    const busy = within(rowOf(RADIO) as HTMLElement).getByRole('button', { name: 'Picking…' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    answer()
    await waitFor(() => { expect(pickIn(RADIO)?.disabled).toBe(false) })
  })
})

describe('the limit on Options', () => {
  const options = (n: number): string[] => Array.from({ length: n }, (_, i) => `Option ${i + 1}`)

  it('sends a request for a row with as many Options as the limit', async () => {
    expect(FACT_PICK_MAX_OPTIONS).toBe(40)
    host.fields = [field(0, SELECT, { kind: 'select', options: options(40) })]
    host.firstPatch = {}
    await mountScanned()
    fireEvent.click(pickIn(SELECT)!)
    await waitFor(() => { expect(host.factPicks).toHaveLength(1) })
    expect(host.factPicks[0]!.options).toHaveLength(40)
  })

  it('says so on a row with one more, and sends nothing', async () => {
    host.fields = [field(0, SELECT, { kind: 'select', options: options(41) })]
    host.firstPatch = {}
    await mountScanned()
    fireEvent.click(pickIn(SELECT)!)
    await waitFor(() => { expect(rowOf(SELECT)?.textContent).toContain('Too many options to pick from.') })
    await settle()
    expect(host.factPicks).toEqual([])
    expect(rowOf(SELECT)?.getAttribute('data-jff-tier')).toBe('needs_input')
  })
})
