import { existsSync } from 'node:fs'
import type { EffortLevel, Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod/v3'
import type { HostErrorKind } from '@jff/shared'
import {
  AiCallError, UNKNOWN_USAGE, readLimitsSafely,
  type AccountReading, type LimitWindow, type LimitWindows, type ModelInfo, type ProviderDriver, type ProviderSpec, type RunRequest, type Usage,
} from './driver.js'

/**
 * The Claude Code driver (spec #120, ticket #130): a Claude Code Provider
 * reached through the Claude Agent SDK (ADR 0010), on what the research note
 * found (docs/research/provider-runtimes.md).
 *
 * Each AI call is one fresh query(): one attempt, single turn, no tools, none
 * of the user's settings, instructions, hooks or MCP servers, on the
 * Provider's installed executable. A fresh query costs about 0.1 s more than
 * a shared process and keeps every call single turn, so no process outlives
 * its call. The account, the model list and the Limit windows are read
 * through a query that never sends a prompt, so they spend no model turn.
 *
 * The SDK's query function is a dependency: the shipped entry hands in the
 * real one, and the tests replay recorded transcripts through a stand-in.
 */

export interface ClaudeQueryParams {
  prompt: string | AsyncIterable<SDKUserMessage>
  options: Options
}

/** What the driver uses of the SDK's Query. A control method may be missing:
 *  the usage method is experimental and may go away. */
export type ClaudeQueryHandle = AsyncIterable<unknown> & {
  close(): void
  accountInfo?: () => Promise<unknown>
  supportedModels?: () => Promise<unknown>
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (opts?: { skipBehaviors?: boolean }) => Promise<unknown>
}

export type ClaudeQuery = (params: ClaudeQueryParams) => ClaudeQueryHandle

export interface ClaudeDriverDeps {
  query: ClaudeQuery
  /** The parent's environment, which the subprocess carries. Default: process.env. */
  env?: Readonly<Record<string, string | undefined>>
  /** An API key Provider's key. Absent, such a Provider cannot run. */
  apiKey?: () => Promise<string | null>
}

/** A call that names no budget gets the one the one-shot runner had. */
const DEFAULT_TIMEOUT_MS = 240_000
/** A reading (account, models, limits) is a control request, not a turn. */
const READING_TIMEOUT_MS = 30_000

/**
 * Inherited variables that take the place of the Provider's own sign-in or
 * send the call elsewhere (research note, "Inherited environment variables").
 */
const OVERRIDING_VARIABLES = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR',
] as const

/**
 * The subprocess environment. The SDK's `env` replaces the environment rather
 * than adding to it, so this starts from the parent's, drops every variable
 * that would override the Provider's sign-in, then sets the Provider's config
 * home (none when it is empty: the CLI's own default) and, for an API key
 * Provider, its key. It also turns off the CLI's non-essential traffic, which
 * removes the session-title call a second model would otherwise make.
 */
export function claudeEnv(
  parent: Readonly<Record<string, string | undefined>>, spec: ProviderSpec, apiKey: string | null,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(parent)) if (v !== undefined) env[k] = v
  for (const k of OVERRIDING_VARIABLES) delete env[k]
  if (spec.configHome !== '') env.CLAUDE_CONFIG_DIR = spec.configHome
  if (apiKey !== null) env.ANTHROPIC_API_KEY = apiKey
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  return env
}

/* ------------------------------------------------- the runtime's messages */

const ModelUsageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadInputTokens: z.number(),
  cacheCreationInputTokens: z.number(),
})
const ResultUsageSchema = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_input_tokens: z.number(),
  cache_creation_input_tokens: z.number(),
})
const ResultSchema = z.object({
  type: z.literal('result'),
  subtype: z.string(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  usage: ResultUsageSchema.optional(),
  modelUsage: z.record(z.string(), ModelUsageSchema).optional(),
})
type ResultMessage = z.infer<typeof ResultSchema>

const AssistantSchema = z.object({
  type: z.literal('assistant'),
  error: z.string().optional(),
  message: z.object({ model: z.string().optional() }).passthrough(),
})
const RateLimitEventSchema = z.object({
  type: z.literal('rate_limit_event'),
  rate_limit_info: z.object({ status: z.string() }).passthrough(),
})
const InitSchema = z.object({ type: z.literal('system'), subtype: z.literal('init'), model: z.string() })
const StreamEventSchema = z.object({
  type: z.literal('stream_event'),
  event: z.object({
    type: z.string(),
    index: z.number().optional(),
    content_block: z.object({ type: z.string(), name: z.string().optional() }).passthrough().optional(),
    delta: z.object({ type: z.string(), text: z.string().optional(), partial_json: z.string().optional() }).passthrough().optional(),
  }).passthrough(),
})

/** The model the SDK writes on a message it made up itself, such as an error. */
const SYNTHETIC_MODEL = '<synthetic>'
/** The tool block that carries a schema-held reply. */
const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput'

/**
 * Usage under decision 44, summed over every model the call reports (decision
 * 45): input is what was read uncached, cache writes included; cached is what
 * was read from cache; output includes thinking. `result.usage` counts the
 * main model only, so it is used only when there is no per-model breakdown.
 */
function usageOf(result: ResultMessage): Usage {
  const perModel = Object.values(result.modelUsage ?? {})
  if (perModel.length > 0) {
    return perModel.reduce<Usage>((sum, m) => ({
      input: sum.input! + m.inputTokens + m.cacheCreationInputTokens,
      cached: sum.cached! + m.cacheReadInputTokens,
      output: sum.output! + m.outputTokens,
    }), { input: 0, cached: 0, output: 0 })
  }
  const u = result.usage
  if (u === undefined) return UNKNOWN_USAGE
  return { input: u.input_tokens + u.cache_creation_input_tokens, cached: u.cache_read_input_tokens, output: u.output_tokens }
}

/** The SDK's structured error on an assistant message, as an error kind. */
function kindOfAssistantError(error: string): HostErrorKind {
  switch (error) {
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'account_on_hold':
    case 'verification_required':
    case 'cloud_credential_error':
      return 'not_authed'
    case 'rate_limit':
    case 'billing_error':
      return 'rate_limit'
    case 'max_output_tokens':
      return 'invalid_output'
    default:
      return 'process'
  }
}

/** An error result's subtype, when no assistant error said more. */
function kindOfResultSubtype(subtype: string): HostErrorKind {
  return subtype === 'error_max_structured_output_retries' || subtype === 'error_max_turns' ? 'invalid_output' : 'process'
}

/* ----------------------------------------------------------- the driver */

/** A promise that settles when `ms` passes, with the handle to cancel it. */
function deadline(ms: number): { passed: Promise<'timeout'>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const passed = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), ms) })
  return { passed, cancel: () => clearTimeout(timer) }
}

/** A streaming prompt that never sends a message, until it is ended. */
function silentPrompt(): { prompt: AsyncIterable<SDKUserMessage>; end(): void } {
  let end!: () => void
  const ended = new Promise<void>((r) => { end = r })
  async function* prompt(): AsyncGenerator<SDKUserMessage, void> { await ended }
  return { prompt: prompt(), end: () => end() }
}

const AccountSchema = z.object({
  email: z.string().optional(),
  subscriptionType: z.string().optional(),
  tokenSource: z.string().optional(),
  apiKeySource: z.string().optional(),
  apiProvider: z.string().optional(),
}).passthrough()

const ModelRowSchema = z.object({
  value: z.string(),
  resolvedModel: z.string().optional(),
  displayName: z.string(),
  supportedEffortLevels: z.array(z.string()).optional(),
}).passthrough()

const LimitEntrySchema = z.object({
  kind: z.string(),
  percent: z.number(),
  percent_precise: z.number().nullable().optional(),
  resets_at: z.string(),
  scope: z.object({ model: z.object({ display_name: z.string() }).passthrough().nullable().optional() }).passthrough().nullable().optional(),
}).passthrough()
const UsageAnswerSchema = z.object({
  rate_limits_available: z.boolean(),
  rate_limits: z.object({ limits: z.array(LimitEntrySchema) }).passthrough().nullable(),
}).passthrough()

/** The usage method's limit kinds, as Limit window kinds. A kind this version
 *  does not know is left out rather than guessed at. */
const LIMIT_KINDS: Readonly<Record<string, LimitWindow['kind']>> = { session: 'session', weekly_all: 'weekly', weekly_scoped: 'weeklyModel' }

const NO_WINDOWS = 'this account reports no Limit windows'

/** The usage method's answer as Limit windows; null for a shape it does not read. */
function windowsOf(answer: unknown): LimitWindow[] | null | typeof NO_WINDOWS {
  const parsed = UsageAnswerSchema.safeParse(answer)
  if (!parsed.success) return null
  if (!parsed.data.rate_limits_available || parsed.data.rate_limits === null) return NO_WINDOWS
  const windows: LimitWindow[] = []
  for (const entry of parsed.data.rate_limits.limits) {
    const kind = LIMIT_KINDS[entry.kind]
    if (kind === undefined) continue
    const model = kind === 'weeklyModel' ? entry.scope?.model?.display_name ?? null : null
    if (kind === 'weeklyModel' && model === null) return null
    const resets = new Date(entry.resets_at)
    if (Number.isNaN(resets.getTime())) return null
    windows.push({ kind, model, usedShare: (entry.percent_precise ?? entry.percent) / 100, resetsAt: resets.toISOString() })
  }
  return windows
}

export function createClaudeDriver(spec: ProviderSpec, deps: ClaudeDriverDeps): ProviderDriver {
  const parentEnv = deps.env ?? process.env
  /** The cancel of every call still running, so stop can end them. */
  const running = new Set<(why: AiCallError) => void>()

  const installed = (): boolean => existsSync(spec.binaryPath)

  async function env(): Promise<Record<string, string>> {
    if (spec.auth !== 'apiKey') return claudeEnv(parentEnv, spec, null)
    const key = deps.apiKey === undefined ? null : await deps.apiKey()
    if (key === null || key === '') throw new AiCallError('not_authed', 'This Provider has no API key stored. Enter it again in settings.')
    return claudeEnv(parentEnv, spec, key)
  }

  /** What every query shares: no tools, no settings files (and so no MCP
   *  servers, hooks or instructions), one turn, nothing written to disk. */
  const baseOptions = async (): Promise<Options> => ({
    pathToClaudeCodeExecutable: spec.binaryPath,
    env: await env(),
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    maxTurns: 1,
  })

  /**
   * One reading through a query that never sends a prompt: the control
   * method, then close. It spends no model turn.
   */
  async function reading<T>(read: (q: ClaudeQueryHandle) => Promise<T>): Promise<T> {
    const silent = silentPrompt()
    const q = deps.query({ prompt: silent.prompt, options: await baseOptions() })
    const clock = deadline(READING_TIMEOUT_MS)
    try {
      const out = await Promise.race([read(q), clock.passed])
      if (out === 'timeout') throw new Error(`the runtime did not answer within ${READING_TIMEOUT_MS / 1000} s`)
      return out
    } finally {
      clock.cancel()
      silent.end()
      q.close()
    }
  }

  async function run(req: RunRequest): Promise<{ reply: unknown; model: string; usage: Usage; durationMs: number }> {
    if (!installed()) throw new AiCallError('not_installed', `Claude Code was not found at ${spec.binaryPath}.`)
    const started = Date.now()
    const listen = req.onText
    const options: Options = {
      ...await baseOptions(),
      model: req.model,
      ...(req.effort === null ? {} : { effort: req.effort as EffortLevel }),
      outputFormat: { type: 'json_schema', schema: req.schema as Record<string, unknown> },
      ...(listen === undefined ? {} : { includePartialMessages: true }),
    }
    const q = deps.query({ prompt: req.prompt, options })

    let result: ResultMessage | null = null
    let assistantError: string | null = null
    let rejected = false
    let servedBy: string | null = null
    let initModel: string | null = null
    /** Content block indexes whose deltas are the reply's text. */
    const replyBlocks = new Set<number>()

    const read = async (): Promise<void> => {
      for await (const raw of q) {
        const msg = raw as { type?: unknown }
        switch (msg.type) {
          case 'stream_event': {
            if (listen === undefined) break
            const parsed = StreamEventSchema.safeParse(raw)
            if (!parsed.success) break
            const { event } = parsed.data
            const index = event.index ?? -1
            if (event.type === 'content_block_start' && event.content_block !== undefined) {
              const block = event.content_block
              if (block.type === 'text' || (block.type === 'tool_use' && block.name === STRUCTURED_OUTPUT_TOOL)) replyBlocks.add(index)
            } else if (event.type === 'content_block_delta' && event.delta !== undefined && replyBlocks.has(index)) {
              // The reply as it is written: prose, or the partial JSON of a
              // schema-held reply, sent on at once.
              const text = event.delta.type === 'text_delta' ? event.delta.text : event.delta.type === 'input_json_delta' ? event.delta.partial_json : undefined
              if (text !== undefined && text !== '') listen(text)
            }
            break
          }
          case 'assistant': {
            const parsed = AssistantSchema.safeParse(raw)
            if (!parsed.success) break
            if (parsed.data.error !== undefined) assistantError = parsed.data.error
            const model = parsed.data.message.model
            if (model !== undefined && model !== SYNTHETIC_MODEL) servedBy = model
            break
          }
          case 'rate_limit_event': {
            const parsed = RateLimitEventSchema.safeParse(raw)
            if (parsed.success && parsed.data.rate_limit_info.status === 'rejected') rejected = true
            break
          }
          case 'system': {
            const parsed = InitSchema.safeParse(raw)
            if (parsed.success) initModel = parsed.data.model
            break
          }
          case 'result': {
            const parsed = ResultSchema.safeParse(raw)
            if (parsed.success) result = parsed.data
            break
          }
        }
        if (result !== null) return
      }
    }

    /** The call's failure, read from the runtime's structured errors. */
    const failure = (thrown: unknown): AiCallError => {
      const usage = result === null ? UNKNOWN_USAGE : usageOf(result)
      const detail = result?.result ?? (thrown instanceof Error ? thrown.message : String(thrown ?? 'the call ended with no result'))
      const kind: HostErrorKind = assistantError !== null ? kindOfAssistantError(assistantError)
        : rejected ? 'rate_limit'
        : result !== null ? kindOfResultSubtype(result.subtype)
        : 'process'
      return new AiCallError(kind, `Claude Code: ${detail}`, usage)
    }

    const budget = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const clock = deadline(budget)
    let cancel!: (why: AiCallError) => void
    const cancelled = new Promise<AiCallError>((r) => { cancel = r })
    running.add(cancel)
    try {
      let thrown: unknown = null
      const outcome = await Promise.race([
        read().then(() => 'done' as const, (e: unknown) => { thrown = e; return 'done' as const }),
        clock.passed,
        cancelled,
      ])
      if (outcome === 'timeout') {
        throw new AiCallError('timeout', `Claude Code did not answer within ${Math.round(budget / 1000)} s.`, UNKNOWN_USAGE)
      }
      if (outcome instanceof AiCallError) throw outcome
      const r = result as ResultMessage | null
      if (r === null || r.is_error === true || r.subtype !== 'success' || assistantError !== null) throw failure(thrown)
      return {
        reply: r.structured_output !== undefined ? r.structured_output : r.result,
        model: servedBy ?? initModel ?? req.model,
        usage: usageOf(r),
        durationMs: Date.now() - started,
      }
    } finally {
      running.delete(cancel)
      clock.cancel()
      q.close()
    }
  }

  return {
    run,

    async readAccount(): Promise<AccountReading> {
      const none = { accountType: null, plan: null }
      if (!installed()) return { installed: false, signedIn: false, detail: `Claude Code was not found at ${spec.binaryPath}.`, ...none }
      let answer: unknown
      try {
        answer = await reading(async (q) => {
          if (typeof q.accountInfo !== 'function') throw new Error('this runtime cannot read its account')
          return q.accountInfo()
        })
      } catch (e) {
        const why = e instanceof AiCallError ? e.message : `the account could not be read: ${e instanceof Error ? e.message : String(e)}`
        return { installed: true, signedIn: false, detail: why, ...none }
      }
      const parsed = AccountSchema.safeParse(answer)
      if (!parsed.success) return { installed: true, signedIn: false, detail: 'the account came back in a shape this version does not read', ...none }
      const a = parsed.data
      const signedIn = a.tokenSource !== 'none' && (a.email !== undefined || a.subscriptionType !== undefined || a.apiKeySource !== undefined)
      if (!signedIn) return { installed: true, signedIn: false, detail: 'not signed in. Run `claude` in a terminal and sign in.', ...none }
      return {
        installed: true,
        signedIn: true,
        detail: 'signed in',
        accountType: a.apiKeySource !== undefined ? 'apiKey' : a.subscriptionType !== undefined ? 'subscription' : null,
        plan: a.subscriptionType ?? null,
      }
    },

    async listModels(): Promise<ModelInfo[]> {
      if (!installed()) return []
      const rows = z.array(ModelRowSchema).parse(await reading(async (q) => {
        if (typeof q.supportedModels !== 'function') throw new Error('this runtime cannot list its models')
        return q.supportedModels()
      }))
      // Alias rows name the model they resolve to; the `default` alias only
      // repeats another row, so it comes last and loses to that row.
      const ordered = [...rows.filter((r) => r.value !== 'default'), ...rows.filter((r) => r.value === 'default')]
      const byId = new Map<string, ModelInfo>()
      for (const row of ordered) {
        const id = row.resolvedModel ?? row.value
        if (!byId.has(id)) byId.set(id, { id, displayName: row.displayName, efforts: row.supportedEffortLevels ?? [], defaultEffort: null })
      }
      return [...byId.values()]
    },

    async readLimits(): Promise<LimitWindows> {
      if (spec.auth === 'apiKey') return { available: false, reason: 'an API key has no Limit windows' }
      if (!installed()) return { available: false, reason: `Claude Code was not found at ${spec.binaryPath}` }
      let none = false
      const limits = await readLimitsSafely(async () => {
        const answer = await reading(async (q) => {
          const method = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
          if (typeof method !== 'function') throw new Error('this runtime has no method for them')
          return method.call(q, { skipBehaviors: true })
        })
        const windows = windowsOf(answer)
        if (windows === NO_WINDOWS) { none = true; return [] }
        return windows
      })
      return none ? { available: false, reason: NO_WINDOWS } : limits
    },

    async stop(): Promise<void> {
      const stopped = new AiCallError('process', 'The Native host stopped before Claude Code answered.')
      for (const cancel of [...running]) cancel(stopped)
      running.clear()
    },
  }
}
