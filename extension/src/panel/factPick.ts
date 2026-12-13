import {
  ACCOMMODATION_REASON, FACT_PICK_MAX_OPTIONS, FactPickResultSchema, OPTIONS_READ, asksAboutAccommodation, optionSetLabels, optionSetValue,
  type BasisItem, type FieldHandle, type FillReport, type HostErrorKind, type Resolution, type WidgetKind,
} from '@jff/shared'
import { refOf, type Row } from './group'
import type { HostPort } from './port'

/**
 * The Fact pick on a row (spec #146, ADR 0015). Every outcome is kept on the
 * row's Resolution under one of these reasons, so it survives a reload of the
 * Side panel and goes with the rows when a new Scan replaces them.
 */
/** A proposed pick: the row is Proposed and carries its Basis. */
export const FACT_PICK = 'fact-pick'
/** No Option is supported; the gap, when the model named one, is the Resolution's `missing`. */
export const FACT_PICK_NONE = 'fact-pick-none'
/** The model picked, but no pick survived the Native host's Basis check. */
export const FACT_PICK_UNCHECKED = 'fact-pick-unchecked'
/** The request failed. */
export const FACT_PICK_FAILED = 'fact-pick-failed'
/** More Options than a prompt holds: no request was made. */
export const FACT_PICK_TOO_MANY = 'fact-pick-too-many'
/** The click's read of a dropdown reported no Options: no request was made (ticket #151). */
export const FACT_PICK_NO_OPTIONS = 'fact-pick-no-options'

/** The Controls a Fact pick is offered on: those that take one Option, and a
 *  checkbox group, which takes a set (ticket #154). A lone checkbox is a
 *  Consent checkbox and never offers it. */
const PICKABLE: ReadonlySet<WidgetKind> = new Set(['select', 'combobox', 'radiogroup', 'choice', 'checkboxgroup'])

/** Whether the Control takes a set of Options: a checkbox group. */
export function takesSet(kind: WidgetKind): boolean {
  return kind === 'checkboxgroup'
}

/**
 * Whether a row offers "Pick with AI": a Needs input single-choice Control or
 * checkbox group whose Field no Known key, no Saved answer and no identified stored Value
 * answers, with a question to read, and not a question about accommodation
 * needs by its wording (the rule Generation's offer reads). Its Options need
 * not be known: a dropdown a Scan left unread is read on the click (ticket
 * #151, ADR 0009). Whether the row belongs to this tab's form is the caller's.
 */
export function offersFactPick(row: Pick<Row, 'field' | 'resolution'>): boolean {
  const { field, resolution } = row
  return resolution.tier === 'needs_input'
    && PICKABLE.has(field.kind)
    && resolution.key === null
    && resolution.answerId === null
    && resolution.source !== 'saved_answer' && resolution.source !== 'llm_reuse'
    && resolution.identifiedValue === undefined
    && (field.label ?? '').trim() !== ''
    && resolution.reason !== ACCOMMODATION_REASON
    && !asksAboutAccommodation(field.label)
}

/** What one click asks, and the row it is for as the click found it. */
export interface FactPickRequest {
  handle: FieldHandle
  label: string
  description?: string
  options: string[]
  /** A checkbox group: the model may pick a set (ticket #154). */
  multiple: boolean
  cvText?: string
  /** The row's edit when the click was made: a pick lands only while it is unchanged. */
  editAtClick: string | undefined
}

export type FactPickOutcome =
  | { kind: 'picked'; picks: { option: string; items: BasisItem[] }[] }
  | { kind: 'none'; missing?: string }
  | { kind: 'unchecked' }
  | { kind: 'failed'; error?: { kind: HostErrorKind; message: string } }
  | { kind: 'too_many' }
  /** The click's read reported no Options. */
  | { kind: 'no_options' }
  /** The click's read failed on the page, with the page's reason. */
  | { kind: 'read_failed'; reason: string }

/** What the page answered a read of one Field: its Options, or the page's reason it could not read them. */
export type FieldRead = { ok: true; options: string[] } | { ok: false; reason: string }

/**
 * One Field's read in a Fill report (ticket #34): its Options under
 * OPTIONS_READ, none when the Control showed none, or any other reason as a
 * failed read. Null when the report does not mention the Field.
 */
export function readOf(report: Pick<FillReport, 'filled' | 'failed'>, handle: FieldHandle): FieldRead | null {
  const mine = report.failed.find((f) => f.handle.frameId === handle.frameId && f.handle.fid === handle.fid)
  if (mine === undefined) return null
  return mine.reason === OPTIONS_READ ? { ok: true, options: mine.options ?? [] } : { ok: false, reason: mine.reason }
}

/**
 * Ask the Native host for the pick. Never throws: a lost or malformed reply is
 * a failed pick, and only a host error carries the error the banner shows.
 * Positions become wordings from the Options the request sent.
 */
export async function requestFactPick(port: HostPort | null | undefined, req: FactPickRequest): Promise<FactPickOutcome> {
  if (req.options.length > FACT_PICK_MAX_OPTIONS) return { kind: 'too_many' }
  if (port === null || port === undefined) return { kind: 'failed' }
  try {
    const r = await port.request('fact.pick', {
      label: req.label,
      ...(req.description === undefined ? {} : { description: req.description }),
      options: req.options,
      multiple: req.multiple,
      ...(req.cvText === undefined ? {} : { cvText: req.cvText }),
    })
    if (!r.ok) return { kind: 'failed', error: r.error }
    const parsed = FactPickResultSchema.safeParse(r.result)
    if (!parsed.success) return { kind: 'failed' }
    const result = parsed.data
    if (result.outcome === 'none') return result.missing === undefined || result.missing.trim() === '' ? { kind: 'none' } : { kind: 'none', missing: result.missing }
    if (result.outcome === 'unchecked') return { kind: 'unchecked' }
    const seen = new Set<number>()
    const picks: { option: string; items: BasisItem[] }[] = []
    for (const p of result.picks) {
      const option = req.options[p.position]
      // A position outside the Options sent is a reply the panel cannot show.
      if (option === undefined) return { kind: 'failed' }
      if (seen.has(p.position)) continue
      seen.add(p.position)
      picks.push({ option, items: p.basis })
    }
    // A single-choice Control takes one Option, a checkbox group at least one:
    // anything else is no pick the panel can show.
    const fits = req.multiple ? picks.length >= 1 : picks.length === 1
    return fits ? { kind: 'picked', picks } : { kind: 'failed' }
  } catch {
    return { kind: 'failed' }
  }
}

/**
 * Whether an outcome makes its row tried (ticket #152): the AI answered for it,
 * or the tool found it cannot ask. A failed request or a failed read does not,
 * so the row runs again once the problem clears.
 */
export function triesRow(outcome: FactPickOutcome): boolean {
  return outcome.kind !== 'failed' && outcome.kind !== 'read_failed'
}

/**
 * A pick's outcome on the row it was asked for, under the Option pick's
 * guards: same Scan, still Needs input, not filled, and the row's edit as the
 * click found it. A pick makes the row Proposed with the Option's wording and
 * its Basis; it replaces the edit the click was made over. Every other
 * outcome leaves the row Needs input with its own reason. An outcome that
 * lands and tries the row joins the row to the Session's tried Fact pick rows.
 */
export function landFactPick<S extends { epoch: number; resolutions: Resolution[]; edits: Record<string, string>; filledRefs: string[]; factPickTriedRefs: string[] }>(
  s: S, req: FactPickRequest, outcome: FactPickOutcome,
): S {
  const landed = landOutcome(s, req, outcome)
  if (landed === s || !triesRow(outcome)) return landed
  const ref = refOf(req.handle)
  return landed.factPickTriedRefs.includes(ref) ? landed : { ...landed, factPickTriedRefs: [...landed.factPickTriedRefs, ref] }
}

function landOutcome<S extends { epoch: number; resolutions: Resolution[]; edits: Record<string, string>; filledRefs: string[] }>(
  s: S, req: FactPickRequest, outcome: FactPickOutcome,
): S {
  if (s.epoch !== req.handle.epoch) return s
  const ref = refOf(req.handle)
  if (s.edits[ref] !== req.editAtClick || s.filledRefs.includes(ref)) return s
  const at = s.resolutions.findIndex((r) => refOf(r.handle) === ref)
  const current = s.resolutions[at]
  if (current === undefined || current.tier !== 'needs_input') return s
  const { basis: _basis, missing: _missing, ...rest } = current
  const resolutions = [...s.resolutions]
  if (outcome.kind === 'picked') {
    // A set is its wordings in page order, one per line, as the row's tick boxes write it.
    const value = req.multiple
      ? optionSetValue(req.options.filter((o) => outcome.picks.some((p) => p.option === o)))
      : outcome.picks[0]!.option
    resolutions[at] = { ...rest, tier: 'proposed', value, reason: FACT_PICK, basis: outcome.picks }
    const { [ref]: _edit, ...edits } = s.edits
    return { ...s, resolutions, edits }
  }
  resolutions[at] = outcome.kind === 'none'
    ? { ...rest, reason: FACT_PICK_NONE, ...(outcome.missing === undefined ? {} : { missing: outcome.missing }) }
    : { ...rest, reason: reasonOf(outcome) }
  return { ...s, resolutions }
}

/** The row's reason for an outcome that leaves it Needs input; a failed read keeps the page's own reason, as a Fill miss does. */
function reasonOf(outcome: Exclude<FactPickOutcome, { kind: 'picked' | 'none' }>): string {
  switch (outcome.kind) {
    case 'unchecked': return FACT_PICK_UNCHECKED
    case 'too_many': return FACT_PICK_TOO_MANY
    case 'no_options': return FACT_PICK_NO_OPTIONS
    case 'read_failed': return outcome.reason
    case 'failed': return FACT_PICK_FAILED
  }
}

/**
 * The Basis a checkbox group row shows for its current Value: for each Option
 * the AI picked that is still ticked, that Option's items, in page order. An
 * Option the user ticked by hand has none.
 */
export function groupBasisShown(
  resolution: Resolution, value: string, options: readonly string[], same: (a: string, b: string) => boolean,
): { option: string; items: BasisItem[] }[] {
  if (resolution.reason !== FACT_PICK) return []
  const ticked = optionSetLabels(value)
  return options.flatMap((option) => {
    if (!ticked.some((t) => same(t, option))) return []
    const items = resolution.basis?.find((b) => same(b.option, option))?.items ?? []
    return items.length === 0 ? [] : [{ option, items }]
  })
}

/** The Basis the row shows for its current Value: the picked Option's, while the Value is that Option. */
export function basisShown(resolution: Resolution, value: string, same: (a: string, b: string) => boolean): BasisItem[] {
  if (resolution.reason !== FACT_PICK) return []
  return resolution.basis?.find((b) => same(b.option, value))?.items ?? []
}
