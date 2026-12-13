import { describe, it, expect } from 'vitest'
import type { EmailDraftParams } from '@jff/shared'
import { requestEmailDraft, SessionEmailDraftSchema } from './emailDraft'
import { readGenerateReply } from './generateReply'
import type { HostPort, PortResult } from './port'

/**
 * A Draft check that did not run (spec #120, ticket #129): the Native host's
 * reply says why and names the checker's Provider, for a Field's Draft and
 * for an Application email. The Side panel's parsing of both replies keeps it.
 */

const CHECK_FAILURE = { kind: 'rate_limit', message: 'at its limit', task: 'reviewDraft', provider: { id: 2, name: 'Codex (checker)' } } as const

function portAnswering(result: unknown): HostPort {
  return {
    request: async <T,>() => ({ ok: true, result }) as PortResult<T>,
    onDisconnect: () => undefined,
    disconnect: () => undefined,
  }
}

describe('a Field\'s Draft reply', () => {
  it('keeps the Draft and why its check did not run, with the checker\'s Provider', () => {
    expect(readGenerateReply({ draft: 'I wrote the first algorithm.', model: 'claude-opus-5-5', checkFailure: CHECK_FAILURE }))
      .toEqual({ draft: 'I wrote the first algorithm.', model: 'claude-opus-5-5', checkFailure: CHECK_FAILURE })
  })

  it('keeps the flagged sentences and the gap, and a reply with no model', () => {
    expect(readGenerateReply({ draft: 'Yes.', unsupportedClaims: ['Yes.'], missing: 'a start date' }))
      .toEqual({ draft: 'Yes.', unsupportedClaims: ['Yes.'], missing: 'a start date' })
  })

  it('is null when it carries no Draft', () => {
    expect(readGenerateReply({ model: 'claude-opus-5-5' })).toBeNull()
    expect(readGenerateReply(null)).toBeNull()
  })
})

describe('an Application email\'s reply', () => {
  const params: EmailDraftParams = { jobText: 'We are hiring an analyst.', company: 'Acme', title: 'Analyst', pageSubject: null }
  const email = {
    subject: 'Analyst application', body: 'Dear team,\n\nAda Lovelace', model: 'claude-opus-5-5', language: 'en',
    missingLinks: [], unsupportedClaims: [], unchecked: true,
    checkFailure: { ...CHECK_FAILURE, task: 'applicationEmailCheck' },
  }

  it('keeps why its check did not run, with the checker\'s Provider, and the Session keeps it too', async () => {
    const out = await requestEmailDraft(portAnswering(email), params)
    expect(out).toEqual({ kind: 'drafted', draft: email })
    if (out.kind !== 'drafted') return
    const kept = SessionEmailDraftSchema.parse({ ...out.draft, edited: false, pageSubject: null })
    expect(kept.checkFailure).toEqual(email.checkFailure)
  })
})
