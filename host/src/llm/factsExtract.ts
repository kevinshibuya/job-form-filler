import { FIELD_KEYS } from '@jff/shared'
import type { AiCallContext, AiCaller } from '../ai/aiCaller.js'

/* The reply names every Known key and no other (ai/replySchemas.ts): the
 * closed-set anti-fabrication invariant, structurally enforced (B6). A key
 * the Resume does not state is null. */

export function buildFactsExtractPrompt(cvText: string): string {
  return [
    "You extract job-application facts from a candidate's resume text.",
    'The text is TRUSTED: the candidate uploaded it about themselves.',
    '',
    'RESUME TEXT:',
    cvText.slice(0, 12_000),
    '',
    'Map only what the text actually states onto these keys; set a key to null rather than guess:',
    ...FIELD_KEYS.map((k) => `- ${k}`),
    '',
    'Rules: short plain-string values. fullName/firstName/lastName exactly as written.',
    'email, phone, location, linkedin, github, portfolio only when literally present.',
    'location is the one-line place as written. city, region, country are its parts,',
    'each on its own, and only when the text names that part.',
    'currentCompany, currentTitle: the employer and job title of the current role only.',
    'workAuth, sponsorshipNeeded, relocate, salary, notice, earliestStart,',
    'remotePreference, pronouns only when the text states them explicitly.',
    '',
    'Return one JSON object with every key from the list and no other: a string where the text states it, null where it does not.',
  ].join('\n')
}

export async function runFactsExtract(ai: AiCaller, cvText: string, ctx: AiCallContext = {}): Promise<Record<string, string>> {
  const { value: record } = await ai.call('factsExtract', buildFactsExtractPrompt(cvText), ctx)
  const out: Record<string, string> = {}
  for (const k of FIELD_KEYS) {
    const v = record[k]
    if (v !== null && v.trim() !== '') out[k] = v.trim()
  }
  return out
}
