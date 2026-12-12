import type { z } from 'zod'
import type { Task } from '@jff/shared'
import type { ResolvedModels } from '../llm/models.js'
import { AiCallError, asAiCallError, isTransient, type ProviderDriver, type ProviderKind, type Usage } from './driver.js'

/** What a call site may add to a Task, a prompt and a reply schema. */
export interface AiCallContext {
  /** The call's budget; absent, the driver's own default. */
  timeoutMs?: number
  /** Reply text as it is written, from a driver that can stream. */
  onText?: (text: string) => void
}

export interface AiReply<T> {
  value: T
  /** The model that served the reply. */
  model: string
  usage: Usage
  durationMs: number
}

/** The one module every AI call goes through (spec #120, decision 24). */
export interface AiCaller {
  call<T>(task: Task, prompt: string, schema: z.ZodType<T>, ctx?: AiCallContext): Promise<AiReply<T>>
}

export type SleepFn = (ms: number) => Promise<void>

/** The wait before the one retry of a transient failure, as the runners had it. */
export const RETRY_WAIT_MS = 2_000

/** The two writers' Tasks and the Application email's check run on the Claude
 *  Code CLI whatever their model id, as they did before the AI caller. */
const ALWAYS_ON_CLAUDE: ReadonlySet<Task> = new Set<Task>(['generate', 'applicationEmail', 'applicationEmailCheck'])

/** The two checks degrade on their first failure (ADR 0004): a second attempt
 *  costs more than an unchecked Draft. */
const SINGLE_ATTEMPT: ReadonlySet<Task> = new Set<Task>(['reviewDraft', 'applicationEmailCheck'])

/** A model id the Claude Code CLI runs. Anything else is Codex's. */
export function isClaudeModel(model: string): boolean {
  return model.startsWith('claude-')
}

/** The kind of Provider a Task runs on, given its model. */
export function kindFor(task: Task, model: string): ProviderKind {
  return ALWAYS_ON_CLAUDE.has(task) || isClaudeModel(model) ? 'claude' : 'codex'
}

export interface AiCallerDeps {
  /** The driver of each kind of Provider, as the Native host built them. */
  drivers: Readonly<Record<ProviderKind, ProviderDriver>>
  /** The model table with the `config.json` overrides applied. */
  models: ResolvedModels
  /** The wait before a retry. Injected so a test does not sleep. */
  sleep?: SleepFn
}

const realSleep: SleepFn = (ms) => new Promise<void>((r) => setTimeout(r, ms))

export function createAiCaller(deps: AiCallerDeps): AiCaller {
  const sleep = deps.sleep ?? realSleep
  return {
    async call<T>(task: Task, prompt: string, schema: z.ZodType<T>, ctx: AiCallContext = {}): Promise<AiReply<T>> {
      const model = deps.models[task]
      const driver = deps.drivers[kindFor(task, model)]
      const attempts = SINGLE_ATTEMPT.has(task) ? 1 : 2
      for (let attempt = 1; ; attempt++) {
        try {
          const out = await driver.run({
            task, prompt, model, effort: null, schema,
            timeoutMs: ctx.timeoutMs ?? null,
            ...(ctx.onText === undefined ? {} : { onText: ctx.onText }),
          })
          return { value: out.reply, model: out.model, usage: out.usage, durationMs: out.durationMs }
        } catch (e) {
          if (isTransient(e) && attempt < attempts) {
            await sleep(RETRY_WAIT_MS)
            continue
          }
          const err = asAiCallError(e)
          throw err === null ? e : new AiCallError(err.kind, err.message, err.usage, task)
        }
      }
    },
  }
}
