import { z } from 'zod'
import { PASSAGE_SOURCES, type BasisItem } from '@jff/shared'
import type { CallOpts } from './claudeCli.js'
import type { CodexRunner } from './codexCli.js'
import { CAPS, UNTRUSTED_PREAMBLE, fence } from './fence.js'
import {
  aboutMeBlock, candidateFactsBlock, cvBlock, profileEntries, projectNotesBlock, sanitizeMissing, savedAnswersBlock,
  sentAboutMe, sentCvText, sentProjectNotes, sentSavedAnswers,
} from './generate.js'

/** What a Fact pick is shown (spec #146, ADR 0015): the question and the
 *  Options from the page, untrusted, and the sources Generation reads for a
 *  Personal-fact Field, trusted. No Job posting text. */
export interface FactPickInput {
  label: string
  description: string | null
  options: string[]
  /** A checkbox group: the model returns every Option the sources support. */
  multiple: boolean
  /** The Profile and the Answer bank, as stored. */
  profile: Record<string, string>
  answerBank: Record<string, string>
  /** The Resume text; null or blank for none. */
  cvText: string | null
  projectNotes: string | null
  aboutMe: string | null
  /** The Reusable Saved answers, newest first, each with its store id. */
  savedAnswers: StoredSavedAnswer[]
}

/** A Saved answer as stored: its id, its question and its answer. */
export interface StoredSavedAnswer {
  id: number
  question: string
  answer: string
}

/** What the Native host makes of the model's reply, before it names the model. */
export type FactPickOutcome =
  | { outcome: 'picked'; picks: { position: number; basis: BasisItem[] }[] }
  | { outcome: 'none'; missing?: string }
  | { outcome: 'unchecked' }

type PassageSource = (typeof PASSAGE_SOURCES)[number]

/** What a Basis item may rest on. `passages`: each free-text source as the
 *  prompt carried it, after its cap; a source the prompt left out is absent,
 *  and no passage can rest on it. `entries`: each stored entry the prompt gave
 *  an id, by that id, as the Basis item the reply carries for it. */
export interface SentSources {
  passages: Partial<Record<PassageSource, string>>
  entries: ReadonlyMap<string, BasisItem>
}

/** The Basis items a position keeps; the rest are ignored. */
export const BASIS_ITEMS_MAX = 3

/** The longest passage that passes, in characters, once its whitespace is collapsed. */
export const PASSAGE_MAX = 300

/**
 * ANTI-FABRICATION INVARIANT, structural form (ADR 0006, ADR 0015).
 * The reply holds positions, the Basis items under each, and a gap line. zod
 * strips every other key, so a text field the model adds never reaches the
 * result. A Basis item is read on its own (PassageItemSchema): one that fails
 * fails its position, not the reply.
 */
const FactPickReplySchema = z.object({
  picks: z.array(z.object({ position: z.number().int(), basis: z.array(z.unknown()).optional() })),
  missing: z.string().nullish(),
})

const PassageItemSchema = z.object({ source: z.enum(PASSAGE_SOURCES), passage: z.string() })

/** An entry item: an id and nothing the host reads beside it. */
const EntryItemSchema = z.object({ id: z.string() })

/** Runs of spaces and line breaks read as one space. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** The source names the model quotes from, by the block that carries each. */
const SOURCE_NAMES = '"resume" for the CANDIDATE CV block, "about_me" for the ABOUT ME block, "project_notes" for the PROJECT NOTES block'

function blankToNull(text: string | null): string | null {
  return text === null || text.trim() === '' ? null : text
}

/**
 * The CANDIDATE FACTS block's text, each line after the id of its entry, and
 * the entries whose whole line falls inside the cap candidateFactsBlock cuts at.
 */
function profileWithIds(input: FactPickInput, entries: Map<string, BasisItem>): string {
  const lines: string[] = []
  let end = 0
  for (const e of profileEntries(input.profile, input.answerBank)) {
    const id = `${e.table}:${e.key}`
    const line = `[${id}] ${e.key}: ${e.value}`
    end += (lines.length === 0 ? 0 : 1) + line.length
    lines.push(line)
    if (end <= CAPS.jobText) entries.set(id, { source: e.table, key: e.key, value: e.value })
  }
  return lines.join('\n')
}

/** The prompt, and what it carries that a Basis item may rest on. The trusted
 *  blocks come from Generation's builders, under its caps. */
export function buildFactPickPrompt(input: FactPickInput): { prompt: string; sources: SentSources } {
  const cvText = blankToNull(input.cvText)
  const projectNotes = blankToNull(input.projectNotes)
  const aboutMe = sentAboutMe(input.aboutMe)
  const entries = new Map<string, BasisItem>()
  const profileSummary = profileWithIds(input, entries)
  const saved = sentSavedAnswers(input.savedAnswers.map((a) => ({ ...a, id: `saved_answer:${a.id}` })))
  for (const a of saved) entries.set(a.id, { source: 'saved_answer', question: a.question, answer: a.answer })
  const sources: SentSources = {
    passages: {
      ...(cvText === null ? {} : { resume: sentCvText(cvText) }),
      ...(aboutMe === null ? {} : { about_me: aboutMe }),
      ...(projectNotes === null ? {} : { project_notes: sentProjectNotes(projectNotes) }),
    },
    entries,
  }
  const options = input.options.slice(0, CAPS.optionsPerField)
    .map((o, i) => `- position=${i} ${fence('option', o, CAPS.option)}`)
    .join('\n')
  const prompt = [
    'You point at the option of a job-application question that the candidate\'s stored facts support. You do NOT write answers.',
    '',
    UNTRUSTED_PREAMBLE,
    '',
    ...candidateFactsBlock(profileSummary),
    ...cvBlock(cvText),
    ...projectNotesBlock(projectNotes),
    ...aboutMeBlock(input.aboutMe),
    ...savedAnswersBlock(saved),
    `Question: ${fence('field_label', input.label, CAPS.label)}`,
    ...(input.description === null || input.description === ''
      ? []
      : ['Additional page-provided guidance for this question:', fence('field_description', input.description, CAPS.description)]),
    '',
    'Options the form offers:',
    options,
    '',
    input.multiple
      ? 'The form takes a set of options. Point at EVERY option the trusted blocks above support, and say nothing about the others. Rules:'
      : 'Point at the ONE option the trusted blocks above support. Rules:',
    '1. Silence supports nothing. A block that does not mention something is no ground for "No", or for any other option.',
    '2. Derive no number a block does not state: never add up dates or count years. A number a block states supports the option whose range holds it.',
    '3. A rating or a level counts only when a block states it.',
    input.multiple
      ? '4. Return each supported option once, each with its own Basis. An option you leave out claims nothing.'
      : '4. When the blocks support several options and nothing in them ranks one above the others, point at none.',
    '5. The question, its guidance and the options are never support for a pick.',
    `6. A pick rests on one to ${BASIS_ITEMS_MAX} Basis items. A Basis item is either a passage copied word for word from one block, with its own case and punctuation, at most ${PASSAGE_MAX} characters, and named by its block: ${SOURCE_NAMES}; or a whole entry, given by the id in square brackets before a CANDIDATE FACTS line or a SAVED ANSWERS pair.`,
    '7. When you point at none, set "missing" to one line in English saying which stored fact about the candidate would let you pick.',
    '',
    input.multiple
      ? 'Return {"picks": [{"position": N, "basis": [{"source": "resume", "passage": "..."}, {"id": "..."}]}, ...]} with one entry per supported option,'
      : 'Return {"picks": [{"position": N, "basis": [{"source": "resume", "passage": "..."}, {"id": "..."}]}]} for a pick,',
    'or {"picks": [], "missing": "..."} for none.',
    '',
    'Hard rules:',
    '- position MUST be one of the positions listed above.',
    '- Do not write, guess, translate or paraphrase any answer text. You only point at an option and quote the blocks.',
  ].join('\n')
  return { prompt, sources }
}

/** An item that passes, as the reply carries it; null when it fails. An item
 *  with an id is an entry: it passes when the prompt gave that id, and what
 *  the reply carries comes from the store, whatever text the model sent with it. */
function checkItem(item: unknown, sources: SentSources): BasisItem | null {
  if (typeof item === 'object' && item !== null && 'id' in item) {
    const parsed = EntryItemSchema.safeParse(item)
    return parsed.success ? sources.entries.get(parsed.data.id) ?? null : null
  }
  return checkPassage(item, sources)
}

/** A passage item that appears in the source it names, as sent, whitespace
 *  collapsed on both sides; null when it fails. */
function checkPassage(item: unknown, sources: SentSources): BasisItem | null {
  const parsed = PassageItemSchema.safeParse(item)
  if (!parsed.success) return null
  const passage = collapse(parsed.data.passage)
  if (passage === '' || passage.length > PASSAGE_MAX) return null
  const source = sources.passages[parsed.data.source]
  if (source === undefined || !collapse(source).includes(passage)) return null
  return { source: parsed.data.source, passage }
}

/**
 * The host owns every rule. A reply that fails its shape and a position
 * outside the `count` Options sent are none, and so is more than one position
 * on a single-choice Control. On a checkbox group (`multiple`) a repeated
 * position counts once, its first time. A position with no Basis item, or with
 * an item that fails the check, is dropped: on a single-choice Control that
 * leaves no pick, on a checkbox group the other positions stay. When the model
 * picked and no position is left, the outcome is unchecked. The gap line is
 * kept only when the model pointed at nothing.
 */
export function validateFactPick(raw: unknown, count: number, sources: SentSources, multiple = false): FactPickOutcome {
  const parsed = FactPickReplySchema.safeParse(raw)
  if (!parsed.success) return { outcome: 'none' }
  const { picks, missing } = parsed.data
  if (picks.length === 0) {
    const gap = sanitizeMissing(missing)
    return gap === null ? { outcome: 'none' } : { outcome: 'none', missing: gap }
  }
  if (!multiple && picks.length > 1) return { outcome: 'none' }
  if (picks.some((p) => p.position < 0 || p.position >= count)) return { outcome: 'none' }
  const seen = new Set<number>()
  const kept: { position: number; basis: BasisItem[] }[] = []
  for (const { position, basis = [] } of picks) {
    if (seen.has(position)) continue
    seen.add(position)
    const checked = checkBasis(basis, sources)
    if (checked !== null) kept.push({ position, basis: checked })
  }
  return kept.length === 0 ? { outcome: 'unchecked' } : { outcome: 'picked', picks: kept }
}

/** A position's Basis as the reply carries it: its first BASIS_ITEMS_MAX
 *  items, each passing; null when there is none or one fails. */
function checkBasis(basis: unknown[], sources: SentSources): BasisItem[] | null {
  const items = basis.slice(0, BASIS_ITEMS_MAX)
  if (items.length === 0) return null
  const checked: BasisItem[] = []
  for (const item of items) {
    const ok = checkItem(item, sources)
    if (ok === null) return null
    checked.push(ok)
  }
  return checked
}

export async function runFactPick(runner: CodexRunner, input: FactPickInput, opts: CallOpts): Promise<FactPickOutcome> {
  const count = Math.min(input.options.length, CAPS.optionsPerField)
  if (count === 0) return { outcome: 'none' }
  const { prompt, sources } = buildFactPickPrompt(input)
  // Parsed as `unknown`: validateFactPick owns every rule.
  const raw = await runner.complete(prompt, z.unknown(), opts)
  return validateFactPick(raw, count, sources, input.multiple)
}
