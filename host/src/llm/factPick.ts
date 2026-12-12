import { z } from 'zod'
import { PASSAGE_SOURCES, type BasisItem } from '@jff/shared'
import type { CallOpts } from './claudeCli.js'
import type { CodexRunner } from './codexCli.js'
import { CAPS, UNTRUSTED_PREAMBLE, fence } from './fence.js'
import {
  aboutMeBlock, candidateFactsBlock, cvBlock, projectNotesBlock, sanitizeMissing, savedAnswersBlock,
  sentAboutMe, sentCvText, sentProjectNotes, type SavedAnswerPair,
} from './generate.js'

/** What a Fact pick is shown (spec #146, ADR 0015): the question and the
 *  Options from the page, untrusted, and the sources Generation reads for a
 *  Personal-fact Field, trusted. No Job posting text. */
export interface FactPickInput {
  label: string
  description: string | null
  options: string[]
  /** The Profile and the Answer bank, as buildProfileSummary writes them. */
  profileSummary: string
  /** The Resume text; null or blank for none. */
  cvText: string | null
  projectNotes: string | null
  aboutMe: string | null
  /** The Reusable Saved answers, newest first. */
  savedAnswers: SavedAnswerPair[]
}

/** What the Native host makes of the model's reply, before it names the model. */
export type FactPickOutcome =
  | { outcome: 'picked'; picks: { position: number; basis: BasisItem[] }[] }
  | { outcome: 'none'; missing?: string }
  | { outcome: 'unchecked' }

type PassageSource = (typeof PASSAGE_SOURCES)[number]

/** Each free-text source as the prompt carried it, after its cap. A source
 *  the prompt left out is absent, and no passage can rest on it. */
export type SentSources = Partial<Record<PassageSource, string>>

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

/** Runs of spaces and line breaks read as one space. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** The source names the model quotes from, by the block that carries each. */
const SOURCE_NAMES = '"resume" for the CANDIDATE CV block, "about_me" for the ABOUT ME block, "project_notes" for the PROJECT NOTES block'

function blankToNull(text: string | null): string | null {
  return text === null || text.trim() === '' ? null : text
}

/** The prompt, and each free-text source as it carries it. The trusted blocks
 *  come from Generation's builders, under its caps. */
export function buildFactPickPrompt(input: FactPickInput): { prompt: string; sources: SentSources } {
  const cvText = blankToNull(input.cvText)
  const projectNotes = blankToNull(input.projectNotes)
  const aboutMe = sentAboutMe(input.aboutMe)
  const sources: SentSources = {
    ...(cvText === null ? {} : { resume: sentCvText(cvText) }),
    ...(aboutMe === null ? {} : { about_me: aboutMe }),
    ...(projectNotes === null ? {} : { project_notes: sentProjectNotes(projectNotes) }),
  }
  const options = input.options.slice(0, CAPS.optionsPerField)
    .map((o, i) => `- position=${i} ${fence('option', o, CAPS.option)}`)
    .join('\n')
  const prompt = [
    'You point at the option of a job-application question that the candidate\'s stored facts support. You do NOT write answers.',
    '',
    UNTRUSTED_PREAMBLE,
    '',
    ...candidateFactsBlock(input.profileSummary),
    ...cvBlock(cvText),
    ...projectNotesBlock(projectNotes),
    ...aboutMeBlock(input.aboutMe),
    ...savedAnswersBlock(input.savedAnswers),
    `Question: ${fence('field_label', input.label, CAPS.label)}`,
    ...(input.description === null || input.description === ''
      ? []
      : ['Additional page-provided guidance for this question:', fence('field_description', input.description, CAPS.description)]),
    '',
    'Options the form offers:',
    options,
    '',
    'Point at the ONE option the trusted blocks above support. Rules:',
    '1. Silence supports nothing. A block that does not mention something is no ground for "No", or for any other option.',
    '2. Derive no number a block does not state: never add up dates or count years. A number a block states supports the option whose range holds it.',
    '3. A rating or a level counts only when a block states it.',
    '4. When the blocks support several options and nothing in them ranks one above the others, point at none.',
    '5. The question, its guidance and the options are never support for a pick.',
    `6. A pick rests on one to ${BASIS_ITEMS_MAX} passages, each copied word for word from one block, with its own case and punctuation, at most ${PASSAGE_MAX} characters, and named by its block: ${SOURCE_NAMES}.`,
    '7. When you point at none, set "missing" to one line in English saying which stored fact about the candidate would let you pick.',
    '',
    'Return {"picks": [{"position": N, "basis": [{"source": "resume", "passage": "..."}]}]} for a pick,',
    'or {"picks": [], "missing": "..."} for none.',
    '',
    'Hard rules:',
    '- position MUST be one of the positions listed above.',
    '- Do not write, guess, translate or paraphrase any answer text. You only point at an option and quote the blocks.',
  ].join('\n')
  return { prompt, sources }
}

/** A passage item that appears in the source it names, as sent, whitespace
 *  collapsed on both sides; null when it fails. */
function checkPassage(item: unknown, sources: SentSources): BasisItem | null {
  const parsed = PassageItemSchema.safeParse(item)
  if (!parsed.success) return null
  const passage = collapse(parsed.data.passage)
  if (passage === '' || passage.length > PASSAGE_MAX) return null
  const source = sources[parsed.data.source]
  if (source === undefined || !collapse(source).includes(passage)) return null
  return { source: parsed.data.source, passage }
}

/**
 * The host owns every rule. A reply that fails its shape, a position outside
 * the `count` Options sent and more than one position are none. A position
 * with no Basis item, or with an item that fails the check, is unchecked. The
 * gap line is kept only when the model pointed at nothing.
 */
export function validateFactPick(raw: unknown, count: number, sources: SentSources): FactPickOutcome {
  const parsed = FactPickReplySchema.safeParse(raw)
  if (!parsed.success) return { outcome: 'none' }
  const { picks, missing } = parsed.data
  if (picks.length === 0) {
    const gap = sanitizeMissing(missing)
    return gap === null ? { outcome: 'none' } : { outcome: 'none', missing: gap }
  }
  if (picks.length > 1) return { outcome: 'none' }
  const { position, basis = [] } = picks[0]!
  if (position < 0 || position >= count) return { outcome: 'none' }
  const kept = basis.slice(0, BASIS_ITEMS_MAX)
  if (kept.length === 0) return { outcome: 'unchecked' }
  const checked: BasisItem[] = []
  for (const item of kept) {
    const ok = checkPassage(item, sources)
    if (ok === null) return { outcome: 'unchecked' }
    checked.push(ok)
  }
  return { outcome: 'picked', picks: [{ position, basis: checked }] }
}

export async function runFactPick(runner: CodexRunner, input: FactPickInput, opts: CallOpts): Promise<FactPickOutcome> {
  const count = Math.min(input.options.length, CAPS.optionsPerField)
  if (count === 0) return { outcome: 'none' }
  const { prompt, sources } = buildFactPickPrompt(input)
  // Parsed as `unknown`: validateFactPick owns every rule.
  const raw = await runner.complete(prompt, z.unknown(), opts)
  return validateFactPick(raw, count, sources)
}
