import { isUnfitReply, type AiCallContext, type AiCaller } from '../ai/aiCaller.js'
import type { TaskReply } from '../ai/replySchemas.js'
import { CAPS, UNTRUSTED_PREAMBLE, fence } from './fence.js'

/** What the Option pick is shown: the Field's label, the stored Value, the page's Options. */
export interface OptionPickInput {
  label: string
  value: string
  options: string[]
}

export function buildOptionPickPrompt(input: OptionPickInput): string {
  const options = input.options.slice(0, CAPS.optionsPerField)
    .map((o, i) => `- position=${i} ${fence('option', o, CAPS.option)}`)
    .join('\n')
  return [
    'You match a stored answer to one of the options a job-application form offers. You do NOT write answers.',
    '',
    UNTRUSTED_PREAMBLE,
    '',
    `Question: ${fence('field_label', input.label, CAPS.label)}`,
    `The applicant's stored answer: ${fence('stored_answer', input.value, CAPS.answer)}`,
    '',
    'Options the form offers:',
    options,
    '',
    'Return {"position": N} with N the position of the ONE option that says the same thing as the stored answer.',
    'Return {"position": null} when no option says it, when several could, or when the option would claim',
    'something the stored answer does not.',
    '',
    'Hard rules:',
    '- position MUST be one of the positions listed above, or null.',
    '- Do not write, guess, translate or paraphrase any answer text. You only point at an option.',
  ].join('\n')
}

/**
 * The position the reply points at, or null when it is none or outside the
 * `count` Options that were sent. ANTI-FABRICATION INVARIANT, structural form
 * (ADR 0006, ADR 0008): the reply schema (ai/replySchemas.ts) holds a
 * position and nothing else, so the model cannot answer text, and a position
 * is turned back into one of the Options the request carried, or none.
 */
export function validateOptionPick(reply: TaskReply<'optionPick'>, count: number): number | null {
  const { position } = reply
  return position !== null && position >= 0 && position < count ? position : null
}

export async function runOptionPick(ai: AiCaller, input: OptionPickInput, ctx: AiCallContext = {}): Promise<number | null> {
  const count = Math.min(input.options.length, CAPS.optionsPerField)
  if (count === 0) return null
  try {
    const { value } = await ai.call('optionPick', buildOptionPickPrompt(input), ctx)
    return validateOptionPick(value, count)
  } catch (e) {
    // A reply that does not fit its schema answers none, as one that points
    // outside the list does.
    if (isUnfitReply(e)) return null
    throw e
  }
}
