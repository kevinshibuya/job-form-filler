// Test-only, outside the host's build. The scripted fake Provider (spec #120)
// as a request test uses it: a call its script does not cover fails the test,
// naming the Task, even when the handler turns the failure into a response.
import { expect } from 'vitest'
import { FIELD_KEYS } from '@jff/shared'
import { createFakeProvider, type FakeProvider, type FakeScript } from '../../testing/jffFakeMail/provider.mjs'
import { createAiCaller, type AiCaller } from '../ai/aiCaller.js'
import type { TaskReply } from '../ai/replySchemas.js'
import { resolveModels, type ResolvedModels } from '../llm/models.js'

export type { FakeEntry, FakeOutcome, FakeProvider, FakeScript } from '../../testing/jffFakeMail/provider.mjs'
export { createGate } from '../../testing/jffFakeMail/provider.mjs'

/** The fake Provider for a test, answering from `script`. */
export function scriptedProvider(script: FakeScript = {}): FakeProvider {
  return createFakeProvider(script, { onUncovered: (message) => { expect.soft(null, message).toBeTruthy() } })
}

/** The AI caller a request test hands the handlers: every kind of Provider is
 *  the fake, on the model table (the defaults unless given), with a retry
 *  wait that does not sleep. */
export function aiOn(provider: FakeProvider, opts: { models?: ResolvedModels } = {}): AiCaller {
  return createAiCaller({
    drivers: { claude: provider, codex: provider },
    models: opts.models ?? resolveModels({}),
    sleep: async () => {},
  })
}

type MappingEntry = TaskReply<'mapping'>['entries'][number]

/** A Mapping reply in its schema's shape: the entries given, in one object,
 *  with each property an entry does not give set to null. */
export function mappingReply(
  entries: ReadonlyArray<Pick<MappingEntry, 'ref' | 'decision'> & Partial<MappingEntry>>,
): TaskReply<'mapping'> {
  return { entries: entries.map((e) => ({ knownKey: null, answerId: null, fieldClass: null, ...e })) }
}

/** A fact extraction reply in its schema's shape: the keys given, every other
 *  Known key null. */
export function factsReply(stated: Partial<Record<(typeof FIELD_KEYS)[number], string>> = {}): TaskReply<'factsExtract'> {
  return { ...(Object.fromEntries(FIELD_KEYS.map((k) => [k, null])) as TaskReply<'factsExtract'>), ...stated }
}
