import { describe, it, expect } from 'vitest'
import { fireEvent, render, within } from '@testing-library/react'
import { useState } from 'react'
import { optionSetValue, type EnumField, type Resolution } from '@jff/shared'
import { FACT_PICK_SET_NOTE, FieldRow, type FieldRowProps } from './FieldRow'
import { FACT_PICK } from './factPick'

// A checkbox group a Saved answer only partly matches comes back Proposed with
// the matching Options as its Value. The row shows those Options ticked, so the
// user confirms the partial answer before it reaches the page.

const group: EnumField = {
  frameId: 0, fid: 7, epoch: 2, label: 'How did you hear about us?', name: 'source', idAttr: null,
  kind: 'checkboxgroup', options: ['LinkedIn', 'Indeed', 'Employee Referral', 'Other'],
  required: false, visible: true, currentValue: null, demographic: false,
}

const proposed = (value: string): Resolution => ({
  handle: { frameId: 0, fid: 7, epoch: 2 }, tier: 'proposed', value,
  source: 'saved_answer', key: null, answerId: 3, reason: 'exact-match:partial',
})

const noop = () => undefined
const base: Omit<FieldRowProps, 'row'> = {
  edited: null, onEdit: noop, onAccept: noop, onGenerate: noop, onFill: noop, onSaveFact: noop,
  generating: false, filled: false, acting: null, locked: false, facts: {}, factsReady: false,
}

function ticked(value: string): Record<string, boolean> {
  const { container } = render(<ul><FieldRow {...base} row={{ ref: '0:7', field: group, resolution: proposed(value) }} /></ul>)
  const row = within(container).getByRole('group', { name: 'How did you hear about us?' })
  return Object.fromEntries(group.options.map((o) => [o, (within(row).getByRole('checkbox', { name: o }) as HTMLInputElement).checked]))
}

describe('a Proposed checkbox group row', () => {
  it('shows the matching Options ticked and the others clear', () => {
    expect(ticked(optionSetValue(['LinkedIn', 'Employee Referral']))).toEqual({
      LinkedIn: true, Indeed: false, 'Employee Referral': true, Other: false,
    })
  })

  it('offers Accept, so the user confirms the partial answer', () => {
    const { container } = render(<ul><FieldRow {...base} row={{ ref: '0:7', field: group, resolution: proposed('LinkedIn') }} /></ul>)
    const row = within(container).getByRole('listitem')
    expect(row.getAttribute('data-jff-tier')).toBe('proposed')
    expect(within(row).getByRole('button', { name: 'Accept' })).toBeTruthy()
  })
})

// A checkbox group's Fact pick (ticket #154): the picked Options ticked, each
// one's Basis under its tick box, and the line that says the set may be
// incomplete. A partial Saved answer is not a Fact pick and carries no such line.

const factPicked: Resolution = {
  handle: { frameId: 0, fid: 7, epoch: 2 }, tier: 'proposed', value: optionSetValue(['LinkedIn', 'Other']),
  source: null, key: null, answerId: null, reason: FACT_PICK,
  basis: [
    { option: 'Other', items: [{ source: 'about_me', passage: 'A friend told me about Acme.' }] },
    { option: 'LinkedIn', items: [{ source: 'resume', passage: 'Active on LinkedIn.' }] },
  ],
}

/** The row as the panel holds it: the user's ticks are kept as the row's edit. */
function PickedRow() {
  const [edited, setEdited] = useState<string | null>(null)
  return <ul><FieldRow {...base} row={{ ref: '0:7', field: group, resolution: factPicked }} edited={edited} onEdit={(_, v) => setEdited(v)} /></ul>
}

const linesUnder = (container: HTMLElement): Record<string, string[]> => Object.fromEntries(
  [...container.querySelectorAll('[data-jff-basis-option]')].map((ul) => [
    ul.getAttribute('data-jff-basis-option'), [...ul.querySelectorAll('li')].map((li) => li.textContent ?? ''),
  ]),
)

describe('a checkbox group row with a proposed Fact pick', () => {
  it('shows each ticked Option\'s Basis under it, and the set line', () => {
    const { container } = render(<PickedRow />)
    expect(linesUnder(container)).toEqual({
      LinkedIn: ['From your Resume: "Active on LinkedIn."'],
      Other: ['From About me: "A friend told me about Acme."'],
    })
    expect(container.textContent).toContain(FACT_PICK_SET_NOTE)
  })

  it('drops an unticked Option\'s Basis and keeps the set line; a hand-ticked Option has none', () => {
    const { container } = render(<PickedRow />)
    fireEvent.click(within(container).getByRole('checkbox', { name: 'Other' }))
    fireEvent.click(within(container).getByRole('checkbox', { name: 'Indeed' }))
    expect(linesUnder(container)).toEqual({ LinkedIn: ['From your Resume: "Active on LinkedIn."'] })
    expect(container.textContent).toContain(FACT_PICK_SET_NOTE)
  })

  it('a partial Saved answer shows no set line and no Basis', () => {
    const { container } = render(<ul><FieldRow {...base} row={{ ref: '0:7', field: group, resolution: proposed('LinkedIn') }} /></ul>)
    expect(container.textContent).not.toContain(FACT_PICK_SET_NOTE)
    expect(container.querySelector('[data-jff-basis]')).toBeNull()
  })
})
