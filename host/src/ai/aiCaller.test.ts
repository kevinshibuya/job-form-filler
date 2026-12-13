import { describe, it, expect, vi } from 'vitest'
import { FIELD_KEYS, TASKS, type Task } from '@jff/shared'
import { createCodexRunner, type CodexRunResult } from '../llm/codexCli.js'
import { everyTaskOn } from '../testing/route.js'
import { aiAnswering } from '../testing/stubDriver.js'
import { claudeTranscript, replayQuery, type TranscriptLine } from '../testing/claudeReplay.js'
import { createClaudeDriver } from './claudeDriver.js'
import { RETRY_WAIT_MS, createAiCaller, isUnfitReply, type Route, type SleepFn } from './aiCaller.js'
import { AiCallError, UNKNOWN_USAGE, readLimitsSafely, type ProviderDriver, type ProviderKind, type RunRequest } from './driver.js'
import { createTempCodexDriver, type TempAccountIo } from './tempDrivers.js'

// The AI caller (spec #120): a Task and a prompt in; the Task's Route (a
// Provider's driver, a model and an effort) with the Task's reply schema, the
// retry of a transient failure, the reply checked against the schema, and the
// error mapped out. Which Provider a Task's Route names is the router's
// (providerDefaults.test.ts).

type Step = 'answer' | AiCallError

/** One reply per Task that fits its schema, written out by hand. The
 *  `generate` draft names the kind of driver that answered. */
const fitting = (task: Task, kind: ProviderKind): unknown => ({
  factsExtract: Object.fromEntries(FIELD_KEYS.map((k) => [k, null])),
  mapping: { entries: [] },
  optionPick: { position: null },
  generate: { draft: `from ${kind}`, missing: null },
  reviewDraft: { draft: `from ${kind}`, unsupported: [] },
  applyAddressPick: { position: null },
  applicationEmail: { subject: null, body: `from ${kind}`, links: null },
  applicationEmailCheck: { draft: `from ${kind}`, unsupported: null },
})[task]

/** A driver that answers or fails in the order given, and records each call. */
function scriptedDriver(kind: ProviderKind, steps: Step[] = []) {
  const calls: RunRequest[] = []
  const driver: ProviderDriver = {
    async run(req) {
      calls.push(req)
      const step = steps.shift() ?? 'answer'
      if (step instanceof AiCallError) throw step
      return { reply: fitting(req.task, kind), model: req.model, usage: UNKNOWN_USAGE, durationMs: 1 }
    },
    readAccount: async () => ({ installed: true, signedIn: true, detail: 'ok', accountType: null, plan: null }),
    listModels: async () => [],
    readLimits: () => readLimitsSafely(undefined),
    stop: async () => {},
  }
  return { driver, calls }
}

/** An AI caller whose route sends every Task to the Claude Code driver, or to
 *  Codex for the Tasks named, with the model and effort given. */
function caller(opts: { claude?: Step[]; codex?: Step[]; onCodex?: Task[]; model?: string; effort?: string | null } = {}) {
  const claude = scriptedDriver('claude', opts.claude)
  const codex = scriptedDriver('codex', opts.codex)
  const sleep = vi.fn<SleepFn>(async () => {})
  const routed: Task[] = []
  const route = (task: Task): Route => {
    routed.push(task)
    const kind = opts.onCodex?.includes(task) === true ? 'codex' : 'claude'
    return {
      provider: { id: kind === 'claude' ? 1 : 2, name: kind, kind },
      driver: kind === 'claude' ? claude.driver : codex.driver,
      model: opts.model ?? `model-of-${task}`,
      effort: opts.effort ?? null,
    }
  }
  const ai = createAiCaller({ route, sleep })
  return { ai, claude, codex, sleep, routed }
}

const timeout = (): AiCallError => new AiCallError('timeout', 'the call ran past its budget')

describe('where a Task runs', () => {
  it('runs each Task on the driver, model and effort its Route names, asking the route once per call', async () => {
    const { ai, claude, codex, routed } = caller({ onCodex: ['mapping'], effort: 'high' })
    for (const task of TASKS) await ai.call(task, 'p')
    expect(routed).toEqual([...TASKS])
    expect(codex.calls.map((c) => [c.task, c.model, c.effort])).toEqual([['mapping', 'model-of-mapping', 'high']])
    expect(claude.calls.map((c) => c.task)).toEqual(TASKS.filter((t) => t !== 'mapping'))
  })

  it('hands the driver the Task\'s name, the prompt, the Task\'s JSON Schema, the budget and the Route\'s effort', async () => {
    const { ai, claude } = caller()
    await ai.call('optionPick', 'the prompt', { timeoutMs: 120_000 })
    expect(claude.calls[0]).toMatchObject({
      task: 'optionPick', prompt: 'the prompt', timeoutMs: 120_000, effort: null,
      schema: { type: 'object', properties: { position: { type: ['integer', 'null'] } }, required: ['position'], additionalProperties: false },
    })
  })

  it('hands each Task\'s driver that Task\'s own JSON Schema', async () => {
    const { ai, claude } = caller()
    await ai.call('generate', 'p')
    await ai.call('mapping', 'p')
    expect(claude.calls.map((c) => Object.keys(c.schema.properties as object))).toEqual([['draft', 'missing'], ['entries']])
  })

  it('answers the reply and the model that served it', async () => {
    const { ai } = caller({ onCodex: ['reviewDraft'], model: 'gpt-6.2-sol' })
    await expect(ai.call('reviewDraft', 'p')).resolves.toMatchObject({ value: { draft: 'from codex' }, model: 'gpt-6.2-sol' })
  })

  it('a route that finds nowhere to run fails the call with its error, and no driver is called', async () => {
    const claude = scriptedDriver('claude')
    const ai = createAiCaller({ route: () => { throw new AiCallError('not_installed', 'No Provider to run the mapping Task on', UNKNOWN_USAGE, 'mapping') } })
    await expect(ai.call('mapping', 'p')).rejects.toMatchObject({ kind: 'not_installed', task: 'mapping' })
    expect(claude.calls).toEqual([])
  })
})

describe('the retry of a transient failure', () => {
  it('a Mapping call that times out once and then answers is attempted twice on the same driver, after the injected wait', async () => {
    const { ai, claude, codex, sleep } = caller({ claude: [timeout(), 'answer'] })
    await expect(ai.call('mapping', 'p')).resolves.toMatchObject({ value: { entries: [] } })
    expect(claude.calls.map((c) => c.task)).toEqual(['mapping', 'mapping'])
    expect(codex.calls).toEqual([])
    expect(sleep.mock.calls).toEqual([[RETRY_WAIT_MS]])
  })

  it('a process failure gets the one retry too, and a second failure is the answer', async () => {
    const fail = (): AiCallError => new AiCallError('process', 'claude exited 1')
    const { ai, claude } = caller({ claude: [fail(), fail(), 'answer'] })
    await expect(ai.call('generate', 'p')).rejects.toMatchObject({ kind: 'process', task: 'generate' })
    expect(claude.calls).toHaveLength(2)
  })

  it('a Draft check that times out is attempted once', async () => {
    for (const task of ['reviewDraft', 'applicationEmailCheck'] as const) {
      const { ai, claude, sleep } = caller({ claude: [timeout(), 'answer'] })
      await expect(ai.call(task, 'p')).rejects.toMatchObject({ kind: 'timeout', task })
      expect(claude.calls).toHaveLength(1)
      expect(sleep).not.toHaveBeenCalled()
    }
  })

  it('a call that fails as signed out, or as at its limit, is attempted once', async () => {
    for (const kind of ['not_authed', 'rate_limit'] as const) {
      const { ai, claude, codex } = caller({ claude: [new AiCallError(kind, 'no'), 'answer'] })
      await expect(ai.call('mapping', 'p')).rejects.toMatchObject({ name: 'AiCallError', kind, task: 'mapping' })
      expect(claude.calls).toHaveLength(1)
      expect(codex.calls).toHaveLength(0)
    }
  })

  it('a driver failure matched by its name and kind, as a plain-module driver throws it, is retried and surfaces as an AiCallError with its Task and Usage', async () => {
    const plain = (kind: string) => Object.assign(new Error(`plain ${kind}`), { name: 'AiCallError', kind, usage: { input: 3, cached: null, output: 1 } })
    const claude = scriptedDriver('claude')
    claude.driver.run = vi.fn(async () => { throw plain('timeout') })
    const ai = createAiCaller({ route: everyTaskOn(claude.driver), sleep: async () => {} })
    const err = await ai.call('mapping', 'p').catch((e: unknown) => e)
    expect(claude.driver.run).toHaveBeenCalledTimes(2)
    expect(err).toBeInstanceOf(AiCallError)
    expect(err).toMatchObject({ kind: 'timeout', message: 'plain timeout', task: 'mapping', usage: { input: 3, cached: null, output: 1 } })
  })

  it('an error named AiCallError with a kind that is not one is passed through as it is', async () => {
    const odd = Object.assign(new Error('odd'), { name: 'AiCallError', kind: 'nonsense' })
    const claude = scriptedDriver('claude')
    claude.driver.run = vi.fn(async () => { throw odd })
    const ai = createAiCaller({ route: everyTaskOn(claude.driver), sleep: async () => {} })
    await expect(ai.call('mapping', 'p')).rejects.toBe(odd)
    expect(claude.driver.run).toHaveBeenCalledTimes(1)
  })

  it('an error that is not a driver failure is passed through and not retried', async () => {
    const claude = scriptedDriver('claude')
    claude.driver.run = vi.fn(async () => { throw new Error('boom') })
    const ai = createAiCaller({ route: everyTaskOn(claude.driver), sleep: async () => {} })
    await expect(ai.call('mapping', 'p')).rejects.toThrow('boom')
    expect(claude.driver.run).toHaveBeenCalledTimes(1)
  })
})

describe('the reply is checked against the Task\'s schema, through a driver that enforces nothing', () => {
  const FIT = { draft: 'I have built payment rails.', missing: null }

  it('a reply that fits is returned', async () => {
    const { ai } = aiAnswering(FIT)
    await expect(ai.call('generate', 'p')).resolves.toMatchObject({ value: FIT })
  })

  it.each([
    ['a missing property', { draft: 'I have built payment rails.' }],
    ['an extra property', { ...FIT, note: 'and more' }],
    ['a wrong type', { draft: 42, missing: null }],
    ['a list where an object belongs', [FIT]],
    ['an extra property one level down', null],
  ])('a reply with %s fails as unusable output, named for its Task, and is not retried', async (_name, reply) => {
    const task: Task = reply === null ? 'mapping' : 'generate'
    const answer = reply ?? { entries: [{ ref: '0:1', decision: 'custom', knownKey: null, answerId: null, fieldClass: null, value: 'Ada' }] }
    const { ai, driver } = aiAnswering(answer)
    const err = await ai.call(task, 'p').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AiCallError)
    expect(err).toMatchObject({ kind: 'invalid_output', task })
    expect(isUnfitReply(err)).toBe(true)
    expect(driver.calls).toHaveLength(1)
  })

  it('a runtime\'s own unusable output is not a reply that did not fit', async () => {
    const { ai } = caller({ claude: [new AiCallError('invalid_output', 'no JSON')] })
    const err = await ai.call('generate', 'p').catch((e: unknown) => e)
    expect(err).toMatchObject({ kind: 'invalid_output', message: 'no JSON' })
    expect(isUnfitReply(err)).toBe(false)
  })
})

describe('a driver is called once per attempt', () => {
  const io: TempAccountIo = { fileExists: () => true, readAuthCache: () => null, writeAuthEntry: () => {}, now: () => new Date(0) }

  it('one retried Mapping call starts two Claude queries, the first ended at its timeout', async () => {
    const isResult = (l: TranscriptLine): boolean => l.type === 'message' && l.message.type === 'result'
    const answered = claudeTranscript('schema').map((l) => (
      isResult(l) && l.type === 'message' ? { ...l, message: { ...l.message, structured_output: { entries: [] } } } : l
    ))
    const replay = replayQuery({ lines: answered, holdBefore: isResult }, answered)
    const spec = { kind: 'claude' as const, binaryPath: process.execPath, configHome: '', auth: 'signIn' as const }
    const ai = createAiCaller({ route: everyTaskOn(createClaudeDriver(spec, { query: replay.query, env: {} })), sleep: async () => {} })
    await expect(ai.call('mapping', 'p', { timeoutMs: 30 })).resolves.toMatchObject({ value: { entries: [] } })
    expect(replay.queries).toHaveLength(2)
    expect(replay.queries[0]!.closed).toBe(true)
  })

  it('one retried Mapping call spawns the Codex CLI twice, not four times', async () => {
    const results: CodexRunResult[] = [
      { code: 0, output: '', stderr: '', timedOut: true },
      { code: 0, output: '{"entries":[]}', stderr: '', timedOut: false },
    ]
    const run = vi.fn(async () => results.shift() ?? results[0]!)
    const runner = createCodexRunner({ run, sleep: async () => {} })
    const spec = { kind: 'codex' as const, binaryPath: '/bin/codex', configHome: '', auth: 'signIn' as const }
    const ai = createAiCaller({ route: everyTaskOn(createTempCodexDriver(spec, { io, runner })), sleep: async () => {} })
    await expect(ai.call('mapping', 'p')).resolves.toMatchObject({ value: { entries: [] } })
    expect(run).toHaveBeenCalledTimes(2)
  })
})

describe('reading Limit windows never throws', () => {
  it('a runtime call that throws reads as unavailable, with a reason', async () => {
    const r = await readLimitsSafely(async () => { throw new Error('the experimental method went away') })
    expect(r).toEqual({ available: false, reason: expect.stringContaining('the experimental method went away') })
  })

  it('a missing method reads as unavailable', async () => {
    expect(await readLimitsSafely(undefined)).toMatchObject({ available: false, reason: expect.any(String) })
  })

  it('a shape it does not recognise reads as unavailable', async () => {
    expect(await readLimitsSafely(async () => ({ percent: 40 }))).toMatchObject({ available: false, reason: expect.any(String) })
  })

  it('windows in the known shape are returned', async () => {
    const windows = [{ kind: 'session', model: null, usedShare: 0.4, resetsAt: '2026-12-12T18:00:00Z' }]
    expect(await readLimitsSafely(async () => windows)).toEqual({ available: true, windows })
  })
})
