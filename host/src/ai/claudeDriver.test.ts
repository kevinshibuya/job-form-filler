import { describe, it, expect, vi } from 'vitest'
import { claudeEnv, createClaudeDriver, type ClaudeDriverDeps } from './claudeDriver.js'
import { UNKNOWN_USAGE, type ProviderSpec, type RunRequest } from './driver.js'
import { REPLY_SCHEMAS } from './replySchemas.js'
import { describeDriverContract } from '../testing/driverContract.js'
import { claudeTranscript, LIMITS_METHOD, messagesOf, replayQuery, type ReplayScript, type TranscriptLine } from '../testing/claudeReplay.js'

// The Claude Code driver (ticket #130) against the transcripts ticket #121
// recorded from the Claude Agent SDK. Every count below is worked out by hand
// from the transcript: input is what was read uncached (input plus cache
// creation), cached is what was read from cache, output includes thinking, and
// every model the call reports is added in.

/** An executable that exists, so the driver finds its runtime installed. */
const INSTALLED = process.execPath
const SPEC: ProviderSpec = { kind: 'claude', binaryPath: INSTALLED, configHome: '', auth: 'signIn' }

const request = (over: Partial<RunRequest> = {}): RunRequest => ({
  task: 'generate', prompt: 'Write the Draft for Ada Lovelace.', model: 'claude-sonnet-5-5', effort: null,
  schema: REPLY_SCHEMAS.generate.json, timeoutMs: null, ...over,
})

const driverOn = (replay: { query: ClaudeDriverDeps['query'] }, spec: Partial<ProviderSpec> = {}, deps: Partial<ClaudeDriverDeps> = {}) =>
  createClaudeDriver({ ...SPEC, ...spec }, { query: replay.query, env: { PATH: '/usr/bin' }, ...deps })

const isResult = (l: TranscriptLine): boolean => l.type === 'message' && l.message.type === 'result'

/** A transcript with its result message changed by `edit`. */
function withResult(name: string, edit: (result: Record<string, unknown>) => Record<string, unknown>): TranscriptLine[] {
  return claudeTranscript(name).map((l) => (isResult(l) && l.type === 'message' ? { ...l, message: edit({ ...l.message }) } : l))
}

/** A transcript whose call failed after it reported Usage: its result turned
 *  into an error of `subtype`, then the iterator's throw, as the SDK does. */
function failedAfterUsage(name: string, subtype: string): TranscriptLine[] {
  const lines = withResult(name, (r) => {
    const { structured_output: _dropped, ...rest } = r
    return { ...rest, subtype, is_error: true }
  })
  return [...lines, { type: 'throw', error: 'Claude Code returned an error result: the run ended' }]
}

/** The `success` transcript's main model alone, its Haiku title call removed. */
function oneModel(): TranscriptLine[] {
  return withResult('success', (r) => {
    const usage = r.modelUsage as Record<string, Record<string, number>>
    const sonnet = usage['claude-sonnet-5-5']!
    return { ...r, modelUsage: { 'claude-sonnet-5-5': { ...sonnet, cacheReadInputTokens: 400 } } }
  })
}

const textDeltas = (lines: TranscriptLine[], type: 'text_delta' | 'input_json_delta'): { pieces: string[]; last: number } => {
  const pieces: string[] = []
  let last = -1
  lines.forEach((l, i) => {
    if (l.type !== 'message' || l.message.type !== 'stream_event') return
    const delta = (l.message.event as { delta?: { type?: string; text?: string; partial_json?: string } }).delta
    if (delta?.type !== type) return
    pieces.push(type === 'text_delta' ? delta.text! : delta.partial_json!)
    last = i
  })
  return { pieces, last }
}

const resultOf = (name: string): Record<string, unknown> => messagesOf(claudeTranscript(name)).find((m) => m.type === 'result')!

/** Runs a call and says whether it has settled yet. */
function track<T>(p: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let done = false
  const promise = p.finally(() => { done = true })
  promise.catch(() => {})
  return { promise, settled: () => done }
}

describe('a Claude Code call', () => {
  it('returns the reply, the model that served it and its Usage from one model', async () => {
    const out = await driverOn(replayQuery(oneModel())).run(request())
    expect(out.reply).toBe(resultOf('success').result)
    expect(out.model).toBe('claude-sonnet-5-5')
    // 2 uncached + 618 written to the cache; 400 read from it; 97 out.
    expect(out.usage).toEqual({ input: 620, cached: 400, output: 97 })
  })

  it('adds a second model\'s tokens to the call\'s and names the model that produced the reply', async () => {
    const out = await driverOn(replayQuery(claudeTranscript('success'))).run(request())
    expect(out.model).toBe('claude-sonnet-5-5')
    // Sonnet: 2 + 618 in, 97 out. Haiku's title call: 1231 in, 23 out.
    expect(out.usage).toEqual({ input: 1851, cached: 0, output: 120 })
  })

  it('returns the structured reply, and the runtime was handed the Task\'s JSON Schema', async () => {
    const replay = replayQuery(claudeTranscript('schema'))
    const out = await driverOn(replay).run(request({ model: 'claude-opus-5-5' }))
    expect(out.reply).toEqual(resultOf('schema').structured_output)
    expect(out.reply).toMatchObject({ draft: expect.stringContaining('Example Engines') })
    expect(out.model).toBe('claude-opus-5-5')
    // Opus: 2 + 1223 in, 274 out. Haiku: 1314 in, 130 out.
    expect(out.usage).toEqual({ input: 2539, cached: 0, output: 404 })
    expect(replay.queries[0]!.params.options.outputFormat).toEqual({ type: 'json_schema', schema: REPLY_SCHEMAS.generate.json })
  })

  it('runs single turn with no tools and none of the user\'s settings, on the Provider\'s executable, with a fresh query each call', async () => {
    const replay = replayQuery(claudeTranscript('success'))
    const driver = driverOn(replay)
    await driver.run(request({ model: 'claude-opus-5-5', effort: 'high' }))
    await driver.run(request())
    expect(replay.queries).toHaveLength(2)
    const [first, second] = replay.queries.map((q) => q.params)
    expect(first!.prompt).toBe('Write the Draft for Ada Lovelace.')
    expect(first!.options).toMatchObject({
      tools: [], settingSources: [], strictMcpConfig: true, persistSession: false, maxTurns: 1,
      pathToClaudeCodeExecutable: INSTALLED, model: 'claude-opus-5-5', effort: 'high',
    })
    // No effort named: the model's own default, so the option is left out.
    expect(second!.options).not.toHaveProperty('effort')
    expect(replay.queries.every((q) => q.closed)).toBe(true)
  })
})

describe('the subprocess environment', () => {
  const parent = {
    PATH: '/usr/bin', HOME: '/home/ada', LANG: 'en_GB.UTF-8',
    ANTHROPIC_API_KEY: 'sk-parent', ANTHROPIC_AUTH_TOKEN: 'parent-token', CLAUDE_CODE_OAUTH_TOKEN: 'parent-oauth',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_BASE_URL: 'https://proxy.example.com',
    CLAUDE_CONFIG_DIR: '/home/ada/.claude-parent',
  }

  it('carries the parent\'s and the Provider\'s config home, and none of the variables that override a sign-in', async () => {
    const replay = replayQuery(claudeTranscript('success'))
    await driverOn(replay, { configHome: '/home/ada/.claude-two' }, { env: parent }).run(request())
    const env = replay.queries[0]!.params.options.env!
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/ada', LANG: 'en_GB.UTF-8', CLAUDE_CONFIG_DIR: '/home/ada/.claude-two' })
    for (const v of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_BASE_URL']) {
      expect(env, v).not.toHaveProperty(v)
    }
  })

  it('sets no config home when the Provider\'s is empty, even one the parent had', () => {
    const env = claudeEnv(parent, { ...SPEC, configHome: '' }, null)
    expect(env).not.toHaveProperty('CLAUDE_CONFIG_DIR')
    expect(env.PATH).toBe('/usr/bin')
  })

  it('passes an API key Provider its own key, never the parent\'s', async () => {
    const replay = replayQuery(claudeTranscript('success'))
    await driverOn(replay, { auth: 'apiKey' }, { env: parent, apiKey: async () => 'sk-provider' }).run(request())
    expect(replay.queries[0]!.params.options.env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-provider' })
  })

  it('reads the account in the same environment as a call', async () => {
    const replay = replayQuery(claudeTranscript('account'))
    await driverOn(replay, { configHome: '/home/ada/.claude-two' }, { env: parent }).readAccount()
    const env = replay.queries[0]!.params.options.env!
    expect(env.CLAUDE_CONFIG_DIR).toBe('/home/ada/.claude-two')
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
  })
})

describe('streamed text', () => {
  it('reaches the listener as it is written: with the end of the reply held back, the listener already has it', async () => {
    const lines = claudeTranscript('stream')
    const { pieces, last } = textDeltas(lines, 'text_delta')
    expect(pieces.length).toBeGreaterThan(1)
    const replay = replayQuery({ lines, holdBefore: (_l, i) => i === last + 1 })
    const heard: string[] = []
    const call = track(driverOn(replay).run(request({ onText: (t) => { heard.push(t) } })))
    await replay.held
    await vi.waitFor(() => { expect(heard.join('')).toBe(pieces.join('')) })
    expect(call.settled()).toBe(false)
    replay.release()
    const out = await call.promise
    expect(out.reply).toBe(pieces.join(''))
    expect(heard.join('')).toBe(pieces.join(''))
  })

  it('carries a schema-held reply as the partial JSON the model writes', async () => {
    const lines = claudeTranscript('schema')
    const heard: string[] = []
    const out = await driverOn(replayQuery(lines)).run(request({ onText: (t) => { heard.push(t) } }))
    expect(heard.join('')).toBe(textDeltas(lines, 'input_json_delta').pieces.join(''))
    expect(JSON.parse(heard.join(''))).toEqual(out.reply)
  })

  it('asks the runtime for partial messages only when someone listens', async () => {
    const replay = replayQuery(claudeTranscript('success'))
    await driverOn(replay).run(request())
    await driverOn(replay).run(request({ onText: () => {} }))
    expect(replay.queries.map((q) => q.params.options.includePartialMessages ?? false)).toEqual([false, true])
  })

  it('delivers nothing when the transcript has no partial text, and still returns the reply', async () => {
    const heard: string[] = []
    const out = await driverOn(replayQuery(claudeTranscript('success'))).run(request({ onText: (t) => { heard.push(t) } }))
    expect(heard).toEqual([])
    expect(out.reply).toBe(resultOf('success').result)
  })
})

describe('a failed call', () => {
  const failure = (lines: TranscriptLine[]) => driverOn(replayQuery(lines)).run(request()).then(() => null, (e: unknown) => e)

  /** The transcript with every human-readable text replaced, so only the
   *  structured error is left to classify by. */
  const scrubbed = (name: string): TranscriptLine[] => claudeTranscript(name).map((l) => {
    if (l.type === 'throw') return { ...l, error: 'Claude Code returned an error result: something happened' }
    if (l.type !== 'message') return l
    const m = l.message
    if (m.type === 'result') return { ...l, message: { ...m, result: 'something happened' } }
    if (m.type === 'assistant') {
      const inner = m.message as Record<string, unknown>
      return { ...l, message: { ...m, message: { ...inner, content: [{ type: 'text', text: 'something happened' }] } } }
    }
    return l
  })

  it('fails as not signed in from the signed-out transcript, by its structured error', async () => {
    expect(await failure(claudeTranscript('signed-out'))).toMatchObject({ name: 'AiCallError', kind: 'not_authed' })
    expect(await failure(scrubbed('signed-out'))).toMatchObject({ name: 'AiCallError', kind: 'not_authed' })
  })

  it('fails as at its limit from the at-limit transcript, by its structured error', async () => {
    expect(await failure(claudeTranscript('at-limit'))).toMatchObject({ name: 'AiCallError', kind: 'rate_limit' })
    expect(await failure(scrubbed('at-limit'))).toMatchObject({ name: 'AiCallError', kind: 'rate_limit' })
  })

  it('does not read a sign-in failure out of the message text', async () => {
    const lines = claudeTranscript('signed-out').map((l) => (
      l.type === 'message' && l.message.type === 'assistant' ? { ...l, message: { ...l.message, error: 'server_error' } } : l
    ))
    expect(await failure(lines)).toMatchObject({ name: 'AiCallError', kind: 'process' })
  })

  it('returns the Usage the call reported before it failed', async () => {
    const err = await failure(failedAfterUsage('success', 'error_during_execution'))
    expect(err).toMatchObject({ name: 'AiCallError', kind: 'process', usage: { input: 1851, cached: 0, output: 120 } })
  })

  it('fails as unusable output when the runtime gave up on the reply schema', async () => {
    const err = await failure(failedAfterUsage('schema', 'error_max_structured_output_retries'))
    expect(err).toMatchObject({ name: 'AiCallError', kind: 'invalid_output', usage: { input: 2539, cached: 0, output: 404 } })
  })

  it('fails as a process failure when the runtime stops with no result, its Usage unknown', async () => {
    const lines: TranscriptLine[] = [claudeTranscript('success')[0]!, { type: 'throw', error: 'Claude Code process exited with code 1' }]
    expect(await failure(lines)).toMatchObject({ name: 'AiCallError', kind: 'process', usage: UNKNOWN_USAGE })
  })

  it('fails as not installed when the Provider\'s executable is not there, and starts nothing', async () => {
    const replay = replayQuery(claudeTranscript('success'))
    const err = await driverOn(replay, { binaryPath: '/nonexistent/claude' }).run(request()).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'AiCallError', kind: 'not_installed' })
    expect(replay.queries).toHaveLength(0)
  })

  it('ends a call that passes its timeout and fails it as a timeout; the next call succeeds', async () => {
    const lines = claudeTranscript('success')
    const replay = replayQuery({ lines, holdBefore: isResult }, lines)
    const driver = driverOn(replay)
    const err = await driver.run(request({ timeoutMs: 30 })).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'AiCallError', kind: 'timeout' })
    expect(replay.queries[0]!.closed).toBe(true)
    await expect(driver.run(request({ timeoutMs: 5_000 }))).resolves.toMatchObject({ model: 'claude-sonnet-5-5' })
  })
})

describe('the account', () => {
  it('reads installed, signed in, the account type and plan, with no AI call', async () => {
    const replay = replayQuery(claudeTranscript('account'))
    const a = await driverOn(replay).readAccount()
    expect(a).toEqual({ installed: true, signedIn: true, detail: 'signed in', accountType: 'subscription', plan: 'redacted-plan' })
    const q = replay.queries[0]!
    expect(typeof q.params.prompt).not.toBe('string')
    expect(q.promptMessages).toEqual([])
    expect(q.yielded).toBe(0)
    expect(q.closed).toBe(true)
  })

  it('reads a signed-out home as installed and not signed in', async () => {
    const a = await driverOn(replayQuery(claudeTranscript('signed-out'))).readAccount()
    expect(a).toMatchObject({ installed: true, signedIn: false, accountType: null, plan: null })
  })

  it('reads a missing executable as not installed without starting it', async () => {
    const replay = replayQuery(claudeTranscript('account'))
    const a = await driverOn(replay, { binaryPath: '/nonexistent/claude' }).readAccount()
    expect(a).toMatchObject({ installed: false, signedIn: false })
    expect(replay.queries).toHaveLength(0)
  })
})

describe('the model list', () => {
  it('returns each model once with its supported efforts', async () => {
    const models = await driverOn(replayQuery(claudeTranscript('models'))).listModels()
    const ids = models.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).not.toContain('default')
    expect(models).toContainEqual({ id: 'claude-opus-5-5', displayName: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null })
    expect(models).toContainEqual({ id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: null })
    expect(models).toContainEqual({ id: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', efforts: [], defaultEffort: null })
  })
})

const LIMIT_WINDOWS = [
  { kind: 'session' as const, model: null, usedShare: 3.2 / 100, resetsAt: '2026-12-13T01:00:00.484Z' },
  { kind: 'weekly' as const, model: null, usedShare: 57.2 / 100, resetsAt: '2026-12-15T11:00:00.484Z' },
  { kind: 'weeklyModel' as const, model: 'Fable', usedShare: 41.6 / 100, resetsAt: '2026-12-15T11:00:00.484Z' },
]

/** The `limits` transcript with its answer changed by `edit`. */
function limitsAnswer(edit: (answer: Record<string, unknown>) => unknown): TranscriptLine[] {
  return claudeTranscript('limits').map((l) => (l.type === 'control' ? { ...l, result: edit(l.result as Record<string, unknown>) } : l))
}

describe('the Limit windows', () => {
  it('returns the session, weekly and model-scoped weekly windows', async () => {
    const replay = replayQuery(claudeTranscript('limits'))
    await expect(driverOn(replay).readLimits()).resolves.toEqual({ available: true, windows: LIMIT_WINDOWS })
    expect(replay.queries[0]!.yielded).toBe(0)
    expect(replay.queries[0]!.closed).toBe(true)
  })

  it('returns unavailable for a renamed field, a missing method, and a method that throws', async () => {
    const renamed = limitsAnswer((a) => {
      const limits = a.rate_limits as Record<string, unknown>
      const { limits: list, ...rest } = limits
      return { ...a, rate_limits: { ...rest, limit_list: list } }
    })
    const scripts: ReplayScript[] = [
      { lines: renamed },
      { lines: claudeTranscript('limits'), without: [LIMITS_METHOD] },
      { lines: claudeTranscript('success') },
    ]
    for (const script of scripts) {
      await expect(driverOn(replayQuery(script)).readLimits()).resolves.toMatchObject({ available: false, reason: expect.any(String) })
    }
  })

  it('returns unavailable when the account reports none, as an API key does', async () => {
    const none = limitsAnswer((a) => ({ ...a, rate_limits_available: false, rate_limits: null }))
    await expect(driverOn(replayQuery(none)).readLimits()).resolves.toMatchObject({ available: false })
  })

  it('does not ask for an API key Provider\'s', async () => {
    const replay = replayQuery(claudeTranscript('limits'))
    await expect(driverOn(replay, { auth: 'apiKey' }, { apiKey: async () => 'sk-provider' }).readLimits()).resolves.toMatchObject({ available: false })
    expect(replay.queries).toHaveLength(0)
  })
})

describe('stop', () => {
  it('ends a running call and closes its query', async () => {
    const lines = claudeTranscript('success')
    const replay = replayQuery({ lines, holdBefore: isResult })
    const driver = driverOn(replay)
    const call = track(driver.run(request()))
    await replay.held
    await driver.stop()
    await expect(call.promise).rejects.toMatchObject({ name: 'AiCallError' })
    expect(replay.queries[0]!.closed).toBe(true)
  })
})

/* ------------------------------------------------- the shared contract */

describeDriverContract('the Claude Code driver, on its recorded transcripts', {
  async success() {
    return {
      driver: driverOn(replayQuery(claudeTranscript('success'))),
      request: request(),
      expected: { reply: resultOf('success').result, model: 'claude-sonnet-5-5', usage: { input: 1851, cached: 0, output: 120 } },
    }
  },

  async streaming() {
    const lines = claudeTranscript('stream')
    const { pieces, last } = textDeltas(lines, 'text_delta')
    const replay = replayQuery({ lines, holdBefore: (_l, i) => i === last + 1 })
    return { driver: driverOn(replay), request: request(), pieces, release: () => replay.release() }
  },

  async failure(kind) {
    switch (kind) {
      case 'not_installed':
        return { driver: driverOn(replayQuery(claudeTranscript('success')), { binaryPath: '/nonexistent/claude' }), request: request(), usage: UNKNOWN_USAGE }
      case 'not_authed':
        return { driver: driverOn(replayQuery(claudeTranscript('signed-out'))), request: request(), usage: { input: 0, cached: 0, output: 0 } }
      case 'rate_limit':
        return { driver: driverOn(replayQuery(claudeTranscript('at-limit'))), request: request(), usage: { input: 0, cached: 0, output: 0 } }
      case 'timeout':
        return { driver: driverOn(replayQuery({ lines: claudeTranscript('success'), holdBefore: isResult })), request: request({ timeoutMs: 20 }), usage: UNKNOWN_USAGE }
      case 'invalid_output':
        return { driver: driverOn(replayQuery(failedAfterUsage('schema', 'error_max_structured_output_retries'))), request: request(), usage: { input: 2539, cached: 0, output: 404 } }
      case 'process':
        return { driver: driverOn(replayQuery(failedAfterUsage('success', 'error_during_execution'))), request: request(), usage: { input: 1851, cached: 0, output: 120 } }
    }
  },

  async account() {
    return driverOn(replayQuery(claudeTranscript('account')))
  },

  async models() {
    return driverOn(replayQuery(claudeTranscript('models')))
  },

  async limits() {
    return { driver: driverOn(replayQuery(claudeTranscript('limits'))), windows: LIMIT_WINDOWS }
  },

  async brokenLimits() {
    return [
      driverOn(replayQuery({ lines: claudeTranscript('limits'), without: [LIMITS_METHOD] })),
      driverOn(replayQuery(limitsAnswer(() => ({ percent: 40 })))),
      driverOn(replayQuery(limitsAnswer((a) => ({ ...a, rate_limits: { limits: [{ kind: 'session', percent: 'most' }] } })))),
    ]
  },

  async held() {
    return { driver: driverOn(replayQuery({ lines: claudeTranscript('success'), holdBefore: isResult })), request: request() }
  },
})
