import { describe, it, expect } from 'vitest'
import { FIELD_KEYS } from '@jff/shared'
import { aiOn, scriptedProvider } from '../testing/fakeAi.js'
import { aiAnswering } from '../testing/stubDriver.js'
import { resolveModels } from './models.js'
import { buildFactsExtractPrompt, runFactsExtract } from './factsExtract.js'

describe('buildFactsExtractPrompt', () => {
  const prompt = buildFactsExtractPrompt('CV BODY TEXT')

  it('carries the CV text and every fact key', () => {
    expect(prompt).toContain('CV BODY TEXT')
    for (const k of ['firstName', 'lastName', 'fullName', 'email', 'phone', 'location', 'linkedin', 'github', 'portfolio', 'workAuth', 'sponsorshipNeeded', 'relocate', 'salary', 'notice', 'earliestStart', 'remotePreference', 'pronouns', 'preferredName', 'city', 'region', 'country', 'currentCompany', 'currentTitle']) {
      expect(prompt).toContain(`- ${k}`)
    }
  })

  it('asks for null over guessing, and for every key', () => {
    expect(prompt).toMatch(/set a key to null rather than guess/i)
    expect(prompt).toMatch(/every key from the list and no other: a string where the text states it, null where it does not/)
    expect(prompt).not.toMatch(/omit a key/i)
  })
})

/** A reply with every Known key: null unless given. */
const facts = (stated: Record<string, string>): Record<string, string | null> =>
  ({ ...Object.fromEntries(FIELD_KEYS.map((k) => [k, null])), ...stated })

describe('runFactsExtract', () => {
  it('returns the stated keys with non-empty trimmed values, and stores nothing for a null key', async () => {
    const provider = scriptedProvider({ tasks: { factsExtract: { reply: facts({ email: 'ada@example.com', salary: ' R$ 18k ', github: '' }) } } })
    await expect(runFactsExtract(aiOn(provider, { models: resolveModels({ factsExtract: 'gpt-5.6-sol' }) }), 'CV')).resolves.toEqual({ email: 'ada@example.com', salary: 'R$ 18k' })
  })

  it('fails as unusable output on a reply that leaves a key out, as the Resume stated nothing of it', async () => {
    const { phone: _p, ...short } = facts({ email: 'ada@example.com' })
    await expect(runFactsExtract(aiAnswering(short).ai, 'CV')).rejects.toMatchObject({ name: 'AiCallError', kind: 'invalid_output', task: 'factsExtract' })
  })

  it('fails as unusable output on a reply with a key outside the set', async () => {
    await expect(runFactsExtract(aiAnswering(facts({ email: 'ada@example.com', ssn: '123' })).ai, 'CV')).rejects.toMatchObject({ kind: 'invalid_output' })
  })
})

describe('the five new Known keys', () => {
  it('the prompt names city, region and country apart from the location line, and the current company and title', () => {
    const prompt = buildFactsExtractPrompt('CV')
    expect(prompt).toMatch(/city, region, country/)
    expect(prompt).toMatch(/currentCompany, currentTitle/)
  })

  it('returns Values for the five keys when the Resume text holds them', async () => {
    const provider = scriptedProvider({
      tasks: {
        factsExtract: {
          reply: facts({
            fullName: 'Ada Lovelace', location: 'London, UK', city: 'London', region: 'Greater London', country: 'United Kingdom',
            currentCompany: ' Analytical Engines Ltd ', currentTitle: 'Mathematician',
          }),
        },
      },
    })
    await expect(runFactsExtract(aiOn(provider, { models: resolveModels({ factsExtract: 'gpt-6.1-sol' }) }), 'Ada Lovelace, Mathematician at Analytical Engines Ltd, London, United Kingdom'))
      .resolves.toEqual({
        fullName: 'Ada Lovelace', location: 'London, UK', city: 'London', region: 'Greater London', country: 'United Kingdom',
        currentCompany: 'Analytical Engines Ltd', currentTitle: 'Mathematician',
      })
  })
})
