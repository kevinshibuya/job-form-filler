import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ApplyAddressCandidate, EnumField } from '@jff/shared'
import { BROWSER_DRAFT, BROWSER_EMAIL_BODY, browserTestScript } from '../../testing/jffFakeMail/browserScript.mjs'
import { aiOn, scriptedProvider } from '../testing/fakeAi.js'
import { runApplyAddressPick } from '../llm/applyAddressPick.js'
import { draftApplicationEmail } from '../llm/applicationEmail.js'
import { runFactsExtract } from '../llm/factsExtract.js'
import { runGeneration, type FormAnswerInput } from '../llm/generate.js'
import { runMapping, type MappingInput } from '../llm/mapping.js'
import { runOptionPick } from '../llm/optionPick.js'
import { reviewDraft } from '../llm/reviewDraft.js'
import { asAiCallError } from './driver.js'

/**
 * The browser tests' script for the fake Provider, driven through the real
 * Tasks and their real prompts: an answer the browser tests rely on that a
 * prompt change would break shows up here first.
 */

const field = (fid: number, label: string): EnumField => ({
  frameId: 0, fid, epoch: 1, label, name: null, idAttr: null, kind: 'text',
  options: [], required: false, visible: true, currentValue: null, demographic: false,
})

const mappingInput: MappingInput = {
  fields: [field(1, 'Describe a hard bug you fixed'), field(2, 'Which versions of Node have you shipped?'), field(3, 'Expected salary')],
  jobText: 'Acme is hiring.', company: 'Acme', candidates: [],
}

const generationInput: FormAnswerInput = {
  question: 'Describe a hard bug you fixed', description: null, jobText: 'Acme is hiring.', company: 'Acme',
  profileSummary: 'Name: Ada Lovelace', cvText: null, projectNotes: null, aboutMe: null, references: [], savedAnswers: [],
}

const RELOCATE = ['Select...', 'No, I am not', 'Yes, I am open to relocating']

const JOBS: ApplyAddressCandidate = { address: 'address-1@example.org', contexts: [{ kind: 'mailto', linkText: 'Apply', subject: null }] }
const FOOTER: ApplyAddressCandidate = { address: 'address-2@example.org', contexts: [{ kind: 'text', sentence: 'Write to address-2@example.org.' }] }

const scratch = () => mkdtempSync(join(tmpdir(), 'jff-browser-script-'))
const on = (opts: Parameters<typeof browserTestScript>[0] = {}) => {
  const provider = scriptedProvider(browserTestScript(opts))
  return { provider, ai: aiOn(provider) }
}

describe('the browser tests\' fake Provider script', () => {
  it('a normal run maps one entry per Field, a Personal-fact Field and Prose Fields', async () => {
    const { ai } = on()
    const decisions = await runMapping(ai, mappingInput)
    expect([...decisions.entries()]).toEqual([
      ['0:1', { decision: 'custom', knownKey: null, answerId: null, fieldClass: 'prose' }],
      ['0:2', { decision: 'custom', knownKey: null, answerId: null, fieldClass: 'personal_fact' }],
      ['0:3', { decision: 'custom', knownKey: null, answerId: null, fieldClass: 'prose' }],
    ])
  })

  it('the salary run maps a salary-like Field to the salary Known key', async () => {
    const { ai } = on({ run: 'salary' })
    const decisions = await runMapping(ai, mappingInput)
    expect(decisions.get('0:3')).toMatchObject({ decision: 'known_key', knownKey: 'salary' })
    expect(decisions.get('0:1')).toMatchObject({ decision: 'custom' })
  })

  it('a normal run extracts no facts, writes a Draft and passes its Draft check unchanged', async () => {
    const { ai } = on()
    expect(await runFactsExtract(ai, 'Ada Lovelace, engineer.')).toEqual({})
    const out = await runGeneration(ai, generationInput)
    expect(out.draft).toBe(BROWSER_DRAFT)
    expect(await reviewDraft(ai, 'reviewDraft', generationInput, out.draft)).toMatchObject({ draft: BROWSER_DRAFT, unsupported: [] })
  })

  it('a normal run writes an Application email whose check passes, with a subject only when the page gives none', async () => {
    const { ai } = on()
    const input = {
      jobText: 'Acme is hiring.', company: 'Acme', title: 'Analyst at Acme', profileSummary: 'fullName: Ada Lovelace',
      cvText: null, projectNotes: null, aboutMe: null, pageSubject: null, language: 'en' as const, instruction: null,
    }
    const asked = await draftApplicationEmail(ai, input, { fullName: 'Ada Lovelace' })
    expect(asked).toMatchObject({ subject: 'Application', unchecked: false })
    expect(asked.body.startsWith(BROWSER_EMAIL_BODY)).toBe(true)
    const given = await draftApplicationEmail(ai, { ...input, pageSubject: 'Sollicitatie' }, { fullName: 'Ada Lovelace' })
    expect(given).toMatchObject({ subject: 'Sollicitatie', unchecked: false })
  })

  it('the Option pick answers the first Option containing the chosen text, and writes down each pick it was asked', async () => {
    const log = join(scratch(), 'picks.log')
    const { ai } = on({ pick: 'open to relocating', pickLog: log })
    expect(await runOptionPick(ai, { label: 'Are you open to relocation?', value: 'Yes', options: RELOCATE })).toBe(2)
    expect(readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as unknown)).toEqual([{ options: RELOCATE }])
  })

  it('the Option pick and the Apply address pick find none without a chosen text', async () => {
    const { ai } = on()
    expect(await runOptionPick(ai, { label: 'Are you open to relocation?', value: 'Yes', options: RELOCATE })).toBeNull()
    expect(await runApplyAddressPick(ai, { candidates: [FOOTER, JOBS], title: null, company: null, jobText: '' })).toBeNull()
  })

  it('the Apply address pick answers the first address containing the chosen text', async () => {
    const { ai } = on({ address: 'address-1' })
    expect(await runApplyAddressPick(ai, { candidates: [FOOTER, JOBS], title: null, company: null, jobText: '' })).toBe(1)
  })

  it('holds Mapping until the release file exists, and answers at once after', async () => {
    const release = join(scratch(), 'release-mapping')
    const { ai } = on({ holdMappingUntil: release })
    let settled = false
    const held = runMapping(ai, mappingInput).then((d) => { settled = true; return d })
    await new Promise((r) => setTimeout(r, 300))
    expect(settled).toBe(false)
    writeFileSync(release, '')
    expect((await held).size).toBe(3)
    expect((await runMapping(ai, mappingInput)).size).toBe(3)
  })

  it.each([
    ['signedOut', 'not_authed'],
    ['atLimit', 'rate_limit'],
    ['unusable', 'invalid_output'],
  ] as const)('the %s run fails every AI call as %s', async (run, kind) => {
    const { ai } = on({ run })
    const failures = await Promise.all([
      runMapping(ai, mappingInput).catch((e: unknown) => e),
      runGeneration(ai, generationInput).catch((e: unknown) => e),
    ])
    for (const e of failures) expect(asAiCallError(e)?.kind).toBe(kind)
  })

  it('the signedOut run reads the account as signed out; the others as signed in', async () => {
    expect(await on({ run: 'signedOut' }).provider.readAccount()).toMatchObject({ installed: true, signedIn: false })
    expect(await on({ run: 'atLimit' }).provider.readAccount()).toMatchObject({ installed: true, signedIn: true })
    expect(await on().provider.readAccount()).toMatchObject({ installed: true, signedIn: true })
  })
})
