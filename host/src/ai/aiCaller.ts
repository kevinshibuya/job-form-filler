import type { FailedProvider, Provider, Task } from '@jff/shared'
import { AiCallError, asAiCallError, isTransient, type ProviderDriver, type RunResult, type Usage } from './driver.js'
import { REPLY_SCHEMAS, type TaskReply } from './replySchemas.js'

/** What a call site may add to a Task and a prompt. */
export interface AiCallContext {
  /** The call's budget; absent, the driver's own default. */
  timeoutMs?: number
  /** Reply text as it is written, from a driver that can stream. */
  onText?: (text: string) => void
}

export interface AiReply<T> {
  value: T
  /** The Provider the call ran on, for a failure found after it (ticket #129). */
  provider: FailedProvider
  /** The model that served the reply. */
  model: string
  usage: Usage
  durationMs: number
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
const SINGLE_ATTEMPT: ReadonlySet<Task> = new Set<Task>(['reviewDraft', 'applicationEmailCheck'])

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
}

const realSleep: SleepFn = (ms) => new Promise<void>((r) => setTimeout(r, ms))

export function createAiCaller(deps: AiCallerDeps): AiCaller {
  const sleep = deps.sleep ?? realSleep
  return {
    async call<K extends Task>(task: K, prompt: string, ctx: AiCallContext = {}): Promise<AiReply<TaskReply<K>>> {
      // Asked once: the retry stays on this Provider, even when the
      // assignment changes in between (ticket #129).
      const { driver, model, effort, provider: on } = await deps.route(task)
      const provider: FailedProvider = { id: on.id, name: on.name }
      const schema = REPLY_SCHEMAS[task]
      const attempts = SINGLE_ATTEMPT.has(task) ? 1 : 2
      let out: RunResult
      for (let attempt = 1; ; attempt++) {
        try {
          out = await driver.run({
            task, prompt, model, effort, schema: schema.json,
            timeoutMs: ctx.timeoutMs ?? null,
            ...(ctx.onText === undefined ? {} : { onText: ctx.onText }),
          })
          break
        } catch (e) {
          if (isTransient(e) && attempt < attempts) {
            await sleep(RETRY_WAIT_MS)
            continue
          }
          const err = asAiCallError(e)
          throw err === null ? e : new AiCallError(err.kind, err.message, err.usage, task, provider)
        }
      }
      // The runtime held the reply to the schema; the Native host checks it
      // all the same, since a runtime is not this code's to trust.
      const parsed = schema.validator.safeParse(out.reply)
      if (!parsed.success) {
        const detail = parsed.error.issues.slice(0, 3)
          .map((i) => `${i.path.length === 0 ? 'the reply' : i.path.join('.')}: ${i.message}`).join('; ')
        throw new UnfitReplyError(task, detail, out.usage, provider)
      }
      return { value: parsed.data as TaskReply<K>, provider, model: out.model, usage: out.usage, durationMs: out.durationMs }
    },
  }
}
