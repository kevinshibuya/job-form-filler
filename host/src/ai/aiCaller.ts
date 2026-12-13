import type { FailedProvider, Provider, Task } from '@jff/shared'
import type { AiCallLog, AiCallRecord } from '../db/aiCalls.js'
import { log } from '../log.js'
import { AiCallError, asAiCallError, isTransient, UNKNOWN_USAGE, type ProviderDriver, type RunResult, type Usage } from './driver.js'
import { REPLY_SCHEMAS, type TaskReply } from './replySchemas.js'

/** What a call site may add to a Task and a prompt. */
export interface AiCallContext {
  /** The call's budget; absent, the driver's own default. */
  timeoutMs?: number
  /** Reply text as it is written, from a driver that can stream. */
  onText?: (text: string) => void
  /** The Session the call is made in (ticket #133). Absent: outside a Session. */
  sessionId?: string
  /** A writer's call asks for a Draft in place of one already held. Read on
   *  a writer's call only. */
  regeneration?: boolean
  /** Told of each attempt that reaches a Provider, so a request can say how
   *  many AI calls it made. */
  onAttempt?: () => void
}

export interface AiReply<T> {
  value: T
  /** The Provider the call ran on, for a failure found after it (ticket #129). */
  provider: FailedProvider
  /** The model that served the reply. */
  model: string
  usage: Usage
  durationMs: number
  /** Marks a check's AI call as having flagged something the reply the user
   *  saw carries (ticket #133). Does nothing on any other Task. */
  markFlagged(): void
}

/** The one module every AI call goes through (spec #120, decision 24). It
 *  hands the driver the Task's reply schema and checks the reply against it. */
export interface AiCaller {
  call<K extends Task>(task: K, prompt: string, ctx?: AiCallContext): Promise<AiReply<TaskReply<K>>>
}

/**
 * A reply that does not fit its Task's schema: the unusable-output error,
 * marked so the three Tasks that answer none instead (Mapping and the two
 * picks) can tell it from a runtime's own unusable output.
 */
export class UnfitReplyError extends AiCallError {
  constructor(task: Task, detail: string, usage: Usage, provider: FailedProvider) {
    super('invalid_output', `the ${task} reply did not fit its schema: ${detail}`, usage, task, provider)
  }
}

export function isUnfitReply(e: unknown): e is UnfitReplyError {
  return e instanceof UnfitReplyError
}

export type SleepFn = (ms: number) => Promise<void>

/** The wait before the one retry of a transient failure, as the runners had it. */
export const RETRY_WAIT_MS = 2_000

/** The two checks degrade on their first failure (ADR 0004): a second attempt
 *  costs more than an unchecked Draft. */
const CHECKS: ReadonlySet<Task> = new Set<Task>(['reviewDraft', 'applicationEmailCheck'])

/** The two writers, whose calls the log marks as regenerations or not. */
const WRITERS: ReadonlySet<Task> = new Set<Task>(['generate', 'applicationEmail'])

/** Where one AI call runs: a Provider, its live driver, a model and an effort. */
export interface Route {
  provider: Pick<Provider, 'id' | 'name' | 'kind'>
  driver: ProviderDriver
  model: string
  /** null: the model's own default effort. */
  effort: string | null
}

/** Works out a Task's Route at the time of its AI call. A Task with nowhere
 *  to run throws an AiCallError that says so. */
export type Router = (task: Task) => Route | Promise<Route>

export interface AiCallerDeps {
  /** Where each Task runs, asked once per AI call: its retry stays on the
   *  same driver and model. The Native host's router reads the Providers
   *  from the database (providerDefaults.ts). */
  route: Router
  /** The wait before a retry. Injected so a test does not sleep. */
  sleep?: SleepFn
  /** Where each AI call is logged (ticket #133). Absent: nowhere. A failed
   *  write is noted in the host log and never fails the call. */
  log?: AiCallLog
  /** The clock an attempt is timed by when its driver does not say. */
  now?: () => number
}

const realSleep: SleepFn = (ms) => new Promise<void>((r) => setTimeout(r, ms))

/** An attempt's outcome, as its row records it. */
type Outcome = Pick<AiCallRecord, 'model' | 'usage' | 'durationMs' | 'errorKind' | 'flagged'>

export function createAiCaller(deps: AiCallerDeps): AiCaller {
  const sleep = deps.sleep ?? realSleep
  const now = deps.now ?? Date.now
  const callLog = deps.log

  /** Writes one row. Logging never fails an AI call: a failed write is noted
   *  and the call goes on. */
  const write = (record: AiCallRecord): number | null => {
    if (callLog === undefined) return null
    try {
      return callLog.write(record)
    } catch (e) {
      log('warn', 'an AI call could not be logged', { task: record.task, message: e instanceof Error ? e.message : String(e) })
      return null
    }
  }

  return {
    async call<K extends Task>(task: K, prompt: string, ctx: AiCallContext = {}): Promise<AiReply<TaskReply<K>>> {
      // Asked once: the retry stays on this Provider, even when the
      // assignment changes in between (ticket #129).
      const { driver, model, effort, provider: on } = await deps.route(task)
      const provider: FailedProvider = { id: on.id, name: on.name }
      const schema = REPLY_SCHEMAS[task]
      const attempts = CHECKS.has(task) ? 1 : 2
      // Each attempt that reaches the Provider is its own AI call and its own
      // row (ticket #133), with its own start and duration.
      const row = (at: string, o: Outcome): number | null => write({
        at, sessionId: ctx.sessionId ?? null, task,
        provider: { id: on.id, name: on.name, kind: on.kind }, effort,
        regeneration: WRITERS.has(task) ? ctx.regeneration === true : null,
        ...o,
      })
      const failed = (at: string, started: number, e: unknown): void => {
        const err = asAiCallError(e)
        row(at, {
          model, usage: err?.usage ?? UNKNOWN_USAGE, durationMs: err?.durationMs ?? now() - started,
          // A failure that is no AiCallError is a process failure, as
          // describeFailure reads it.
          errorKind: err?.kind ?? 'process', flagged: null,
        })
      }
      let out: RunResult
      let at: string
      for (let attempt = 1; ; attempt++) {
        const started = now()
        at = new Date(started).toISOString()
        ctx.onAttempt?.()
        try {
          out = await driver.run({
            task, prompt, model, effort, schema: schema.json,
            timeoutMs: ctx.timeoutMs ?? null,
            ...(ctx.onText === undefined ? {} : { onText: ctx.onText }),
          })
          break
        } catch (e) {
          failed(at, started, e)
          if (isTransient(e) && attempt < attempts) {
            await sleep(RETRY_WAIT_MS)
            continue
          }
          const err = asAiCallError(e)
          throw err === null ? e : new AiCallError(err.kind, err.message, err.usage, task, provider, err.durationMs)
        }
      }
      // The runtime held the reply to the schema; the Native host checks it
      // all the same, since a runtime is not this code's to trust.
      const parsed = schema.validator.safeParse(out.reply)
      const served = { model: out.model, usage: out.usage, durationMs: out.durationMs }
      if (!parsed.success) {
        row(at, { ...served, errorKind: 'invalid_output', flagged: null })
        const detail = parsed.error.issues.slice(0, 3)
          .map((i) => `${i.path.length === 0 ? 'the reply' : i.path.join('.')}: ${i.message}`).join('; ')
        throw new UnfitReplyError(task, detail, out.usage, provider)
      }
      const id = row(at, { ...served, errorKind: null, flagged: CHECKS.has(task) ? false : null })
      const markFlagged = (): void => {
        if (id === null || callLog === undefined || !CHECKS.has(task)) return
        try {
          callLog.markFlagged(id)
        } catch (e) {
          log('warn', 'an AI call could not be marked flagged', { task, message: e instanceof Error ? e.message : String(e) })
        }
      }
      return { value: parsed.data as TaskReply<K>, provider, ...served, markFlagged }
    },
  }
}

/**
 * The AI caller as one request sees it (ticket #133): every call it makes
 * carries `base`, the request's Session and its marks, under whatever the
 * call site adds. Each attempt is told to the request's `onAttempt` too.
 */
export function withCallContext(ai: AiCaller, base: AiCallContext): AiCaller {
  return {
    call: (task, prompt, ctx = {}) => {
      const onAttempt = base.onAttempt === undefined || ctx.onAttempt === undefined
        ? base.onAttempt ?? ctx.onAttempt
        : () => { base.onAttempt!(); ctx.onAttempt!() }
      return ai.call(task, prompt, { ...base, ...ctx, ...(onAttempt === undefined ? {} : { onAttempt }) })
    },
  }
}
