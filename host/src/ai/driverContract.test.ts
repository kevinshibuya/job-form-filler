import { createFakeProvider, createGate, type FakeScript } from '../../testing/jffFakeMail/provider.mjs'
import { describeDriverContract } from '../testing/driverContract.js'
import type { RunRequest } from './driver.js'
import { REPLY_SCHEMAS } from './replySchemas.js'

// The Provider driver contract (spec #120, testing seam 3), run against the
// scripted fake Provider. The real drivers run the same cases on their
// recorded transcripts.

const request = (over: Partial<RunRequest> = {}): RunRequest => ({
  task: 'generate', prompt: 'Write the Draft for Ada Lovelace.', model: 'claude-opus-5-5', effort: null,
  schema: REPLY_SCHEMAS.generate.json, timeoutMs: null, ...over,
})

const fake = (script: FakeScript) => createFakeProvider(script)

describeDriverContract('the scripted fake Provider', {
  async success() {
    const usage = { input: 120, cached: 30, output: 45 }
    return {
      driver: fake({ tasks: { generate: { reply: { draft: 'Hello.', missing: null }, model: 'claude-opus-5-5', usage, durationMs: 900 } } }),
      request: request(),
      expected: { reply: { draft: 'Hello.', missing: null }, model: 'claude-opus-5-5', usage },
    }
  },

  async streaming() {
    const gate = createGate()
    const pieces = ['I have ', 'built ', 'payment rails.']
    return {
      driver: fake({ tasks: { generate: { reply: { draft: pieces.join(''), missing: null }, text: pieces, gate } } }),
      request: request(),
      pieces,
      release: () => gate.release(),
    }
  },

  async failure(kind) {
    const usage = { input: 50, cached: null, output: 3 }
    return { driver: fake({ tasks: { generate: { error: kind, usage } } }), request: request(), usage }
  },

  async account() {
    return fake({ account: { installed: true, signedIn: true, detail: 'signed in', accountType: 'subscription', plan: 'pro' } })
  },

  async models() {
    return fake({ models: [{ id: 'claude-opus-5-5', displayName: 'Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }] })
  },

  async limits() {
    const windows = [
      { kind: 'session' as const, model: null, usedShare: 0.4, resetsAt: '2026-12-12T18:00:00Z' },
      { kind: 'weeklyModel' as const, model: 'claude-opus-5-5', usedShare: 0.1, resetsAt: '2026-12-17T00:00:00Z' },
    ]
    return { driver: fake({ limits: windows }), windows }
  },

  async brokenLimits() {
    return [
      fake({ limits: () => { throw new Error('the experimental method went away') } }),
      fake({ limits: { percent: 40 } }),
      fake({ limits: [{ kind: 'monthly', model: null, usedShare: 2, resetsAt: 7 }] }),
    ]
  },

  async held() {
    return { driver: fake({ tasks: { generate: { reply: { draft: 'never', missing: null }, gate: createGate() } } }), request: request() }
  },
})
