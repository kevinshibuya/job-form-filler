// Test-only, outside the host's build. A Provider driver that enforces
// nothing: it answers whatever reply it is given, whatever the Task's schema
// says. The tests of the Native host's own reply check go through it, so they
// prove that check and not the scripted fake Provider's, which refuses a
// reply its Task's schema does not accept.
import type { Task } from '@jff/shared'
import { createAiCaller, type AiCaller } from '../ai/aiCaller.js'
import { UNKNOWN_USAGE, readLimitsSafely, type ProviderDriver, type RunRequest } from '../ai/driver.js'
import { resolveModels } from '../llm/models.js'

/** The reply the stub answers: one for every call, or one per call of the request. */
export type StubReply = { reply: unknown } | ((req: RunRequest) => unknown)

export interface StubDriver extends ProviderDriver {
  /** Every request it received, in order. */
  readonly calls: RunRequest[]
}

export function stubDriver(answer: StubReply): StubDriver {
  const calls: RunRequest[] = []
  return {
    calls,
    async run(req) {
      calls.push(req)
      const reply = typeof answer === 'function' ? answer(req) : answer.reply
      return { reply, model: req.model, usage: UNKNOWN_USAGE, durationMs: 1 }
    },
    readAccount: async () => ({ installed: true, signedIn: true, detail: 'stub', accountType: null, plan: null }),
    listModels: async () => [],
    readLimits: () => readLimitsSafely(undefined),
    stop: async () => {},
  }
}

/** An AI caller whose every Provider is a stub answering `reply` as it is,
 *  or, given a function, what it returns for each request. */
export function aiAnswering(reply: unknown): { ai: AiCaller; driver: StubDriver; tasks: () => Task[] } {
  const driver = stubDriver(typeof reply === 'function' ? reply as (req: RunRequest) => unknown : { reply })
  const ai = createAiCaller({ drivers: { claude: driver, codex: driver }, models: resolveModels({}), sleep: async () => {} })
  return { ai, driver, tasks: () => driver.calls.map((c) => c.task) }
}
