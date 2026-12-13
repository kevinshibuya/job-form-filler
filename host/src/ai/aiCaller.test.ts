import { describe, it, expect, vi } from 'vitest'
import { FIELD_KEYS, TASKS, type Task } from '@jff/shared'
import { createClaudeRunner, type RunResult } from '../llm/claudeCli.js'
import { createCodexRunner, type CodexRunResult } from '../llm/codexCli.js'
import { DEFAULT_MODELS, resolveModels, type ResolvedModels } from '../llm/models.js'
import { aiAnswering } from '../testing/stubDriver.js'
import { RETRY_WAIT_MS, createAiCaller, isUnfitReply, type SleepFn } from './aiCaller.js'
import { AiCallError, UNKNOWN_USAGE, readLimitsSafely, type ProviderDriver, type ProviderKind, type RunRequest } from './driver.js'
import { createTempClaudeDriver, createTempCodexDriver, type TempAccountIo } from './tempDrivers.js'

// The AI caller (spec #120): a Task and a prompt in; the Task's model, the
// driver of its kind with the Task's reply schema, the retry of a transient
// failure, the reply checked against the schema, and the error mapped out.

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

function caller(opts: { claude?: Step[]; codex?: Step[]; models?: ResolvedModels } = {}) {
  const claude = scriptedDriver('claude', opts.claude)
  const codex = scriptedDriver('codex', opts.codex)
  const sleep = vi.fn<SleepFn>(async () => {})
  const ai = createAiCaller({ drivers: { claude: claude.driver, codex: codex.driver }, models: opts.models ?? resolveModels({}), sleep })
  return { ai, claude, codex, sleep }
}

const timeout = (): AiCallError => new AiCallError('timeout', 'the call ran past its budget')

describe('where a Task runs', () => {
  it('with no override, every Task runs on the model it runs on today, on the Claude Code CLI', async () => {
    const { ai, claude, codex } = caller()
    for (const task of TASKS) await ai.call(task, 'p')
    expect(claude.calls.map((c) => [c.task, c.model])).toEqual(TASKS.map((t) => [t, DEFAULT_MODELS[t]]))
    expect(codex.calls).toEqual([])
  })

  it('hands the driver the Task\'s name, the prompt, the Task\'s JSON Schema, the budget and no effort', async () => {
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

  it('a structured Task follows its model id\'s prefix: a gpt id runs on Codex', async () => {
    const structured: Task[] = ['factsExtract', 'mapping', 'optionPick', 'reviewDraft', 'applyAddressPick']
    const models = resolveModels(Object.fromEntries(structured.map((t) => [t, 'gpt-6.2-sol'])))
    const { ai, claude, codex } = caller({ models })
    for (const task of structured) await ai.call(task, 'p')
    expect(codex.calls.map((c) => [c.task, c.model])).toEqual(structured.map((t) => [t, 'gpt-6.2-sol']))
    expect(claude.calls).toEqual([])
  })

  it('Generation, Application email and Application email check run on the Claude Code CLI even with another id', async () => {
    const writers: Task[] = ['generate', 'applicationEmail', 'applicationEmailCheck']
    const models = resolveModels(Object.fromEntries(writers.map((t) => [t, 'gpt-6.2-sol'])))
    const { ai, claude, codex } = caller({ models })
    for (const task of writers) await ai.call(task, 'p')
    expect(claude.calls.map((c) => [c.task, c.model])).toEqual(writers.map((t) => [t, 'gpt-6.2-sol']))
    expect(codex.calls).toEqual([])
  })

  it('answers the reply and the model that served it', async () => {
    const { ai } = caller({ models: resolveModels({ reviewDraft: 'gpt-6.2-sol' }) })
    await expect(ai.call('reviewDraft', 'p')).resolves.toMatchObject({ value: { draft: 'from codex' }, model: 'gpt-6.2-sol' })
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
    const ai = createAiCaller({ drivers: { claude: claude.driver, codex: scriptedDriver('codex').driver }, models: resolveModels({}), sleep: async () => {} })
    const err = await ai.call('mapping', 'p').catch((e: unknown) => e)
    expect(claude.driver.run).toHaveBeenCalledTimes(2)
    expect(err).toBeInstanceOf(AiCallError)
    expect(err).toMatchObject({ kind: 'timeout', message: 'plain timeout', task: 'mapping', usage: { input: 3, cached: null, output: 1 } })
  })

  it('an error named AiCallError with a kind that is not one is passed through as it is', async () => {
    const odd = Object.assign(new Error('odd'), { name: 'AiCallError', kind: 'nonsense' })
    const claude = scriptedDriver('claude')
    claude.driver.run = vi.fn(async () => { throw odd })
    const ai = createAiCaller({ drivers: { claude: claude.driver, codex: scriptedDriver('codex').driver }, models: resolveModels({}), sleep: async () => {} })
    await expect(ai.call('mapping', 'p')).rejects.toBe(odd)
    expect(claude.driver.run).toHaveBeenCalledTimes(1)
  })

  it('an error that is not a driver failure is passed through and not retried', async () => {
    const claude = scriptedDriver('claude')
    claude.driver.run = vi.fn(async () => { throw new Error('boom') })
    const ai = createAiCaller({ drivers: { claude: claude.driver, codex: scriptedDriver('codex').driver }, models: resolveModels({}), sleep: async () => {} })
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

describe('a temporary driver is called once per attempt', () => {
  const io: TempAccountIo = { fileExists: () => true, readAuthCache: () => null, writeAuthEntry: () => {}, now: () => new Date(0) }

  it('one retried Mapping call spawns the Claude CLI twice, not four times', async () => {
    const results: RunResult[] = [
      { code: 0, stdout: '', stderr: '', timedOut: true },
      { code: 0, stdout: JSON.stringify({ result: '{"entries":[]}' }), stderr: '', timedOut: false },
    ]
    const run = vi.fn(async () => results.shift() ?? results[0]!)
    const runner = createClaudeRunner({ run, sleep: async () => {} })
    const spec = { kind: 'claude' as const, binaryPath: '/bin/claude', configHome: '', auth: 'signIn' as const }
    const codexSpec = { kind: 'codex' as const, binaryPath: '/bin/codex', configHome: '', auth: 'signIn' as const }
    const ai = createAiCaller({
      drivers: { claude: createTempClaudeDriver(spec, { io, runner }), codex: createTempCodexDriver(codexSpec, { io, runner: { complete: vi.fn() } }) },
      models: resolveModels({}),
      sleep: async () => {},
    })
    await expect(ai.call('mapping', 'p')).resolves.toMatchObject({ value: { entries: [] } })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('one retried Mapping call spawns the Codex CLI twice, not four times', async () => {
    const results: CodexRunResult[] = [
      { code: 0, output: '', stderr: '', timedOut: true },
      { code: 0, output: '{"entries":[]}', stderr: '', timedOut: false },
    ]
    const run = vi.fn(async () => results.shift() ?? results[0]!)
    const runner = createCodexRunner({ run, sleep: async () => {} })
    const spec = { kind: 'codex' as const, binaryPath: '/bin/codex', configHome: '', auth: 'signIn' as const }
    const claudeSpec = { kind: 'claude' as const, binaryPath: '/bin/claude', configHome: '', auth: 'signIn' as const }
    const ai = createAiCaller({
      drivers: { claude: createTempClaudeDriver(claudeSpec, { io, runner: { complete: vi.fn() } }), codex: createTempCodexDriver(spec, { io, runner }) },
      models: resolveModels({ mapping: 'gpt-6.2-sol' }),
      sleep: async () => {},
    })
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
