import { z } from 'zod/v3'
import { HOST_ERROR_KINDS, type AiFailure, type FailedProvider, type HostErrorKind, type ModelInfo, type ProviderKind, type Task } from '@jff/shared'
import type { JsonSchema } from './replySchemas.js'

/**
 * The Provider driver (spec #120): the one interface the Native host uses to
 * reach a kind of Provider. A driver is built for one Provider and does five
 * things: run one AI call, read the account, list the models, read the Limit
 * windows, and stop.
 */

export { PROVIDER_KINDS, type ModelInfo, type ProviderKind } from '@jff/shared'

/** What a driver is built from. An empty config home means the CLI's own default. */
export interface ProviderSpec {
  kind: ProviderKind
  binaryPath: string
  configHome: string
  auth: 'signIn' | 'apiKey'
}

/** Token counts, each null when the runtime did not say. */
export interface Usage {
  input: number | null
  cached: number | null
  output: number | null
}
export const UNKNOWN_USAGE: Usage = Object.freeze({ input: null, cached: null, output: null })

export interface RunRequest {
  task: Task
  prompt: string
  model: string
  /** null: the model's own default effort. */
  effort: string | null
  /** The Task's reply schema, as the JSON Schema the runtime holds the reply to. */
  schema: JsonSchema
  /** null: the driver's own default budget. */
  timeoutMs: number | null
  /** Called with reply text as it is written, by a driver that can. */
  onText?: (text: string) => void
}

export interface RunResult {
  /** As the runtime returned it: the AI caller checks it against the Task's schema. */
  reply: unknown
  /** The model that served the reply. */
  model: string
  usage: Usage
  durationMs: number
}

export interface AccountReading {
  installed: boolean
  signedIn: boolean
  detail: string
  accountType: string | null
  plan: string | null
}

export const LimitWindowSchema = z.object({
  kind: z.enum(['session', 'weekly', 'weeklyModel']),
  /** Set for a weekly window of one named model. */
  model: z.string().nullable(),
  /** 0 to 1. */
  usedShare: z.number().min(0).max(1),
  resetsAt: z.string(),
})
export type LimitWindow = z.infer<typeof LimitWindowSchema>

export type LimitWindows =
  | { available: true; windows: LimitWindow[] }
  | { available: false; reason: string }

export interface ProviderDriver {
  /** One attempt. Never retries. A failure throws an AiCallError. */
  run(req: RunRequest): Promise<RunResult>
  readAccount(): Promise<AccountReading>
  listModels(): Promise<ModelInfo[]>
  /** Never throws: see readLimitsSafely. */
  readLimits(): Promise<LimitWindows>
  /** Ends every process the driver started. */
  stop(): Promise<void>
}

export type DriverFactory = (spec: ProviderSpec) => ProviderDriver
/** Each kind of Provider to the factory that builds its driver. */
export type DriverRegistry = Readonly<Record<ProviderKind, DriverFactory>>

/**
 * A failed AI call: one of the existing error kinds, whatever Usage was
 * known, and how long the attempt took when the driver says. The AI caller
 * names its Task and the Provider it ran on (ticket #129); a driver's own
 * error names neither, since a driver does not know which Provider it was
 * built for.
 */
export class AiCallError extends Error {
  constructor(
    readonly kind: HostErrorKind,
    message: string,
    readonly usage: Usage = UNKNOWN_USAGE,
    readonly task: Task | null = null,
    readonly provider: FailedProvider | null = null,
    /** null: the driver did not say; the AI caller times the attempt itself. */
    readonly durationMs: number | null = null,
  ) {
    super(message)
    this.name = 'AiCallError'
  }
}

/**
 * A failed AI call of `task` as a reply describes it, the same way wherever it
 * surfaces (ticket #129). A failure that is no AiCallError is a process
 * failure on no known Provider.
 */
export function describeFailure(e: unknown, task: Task): AiFailure {
  const err = asAiCallError(e)
  if (err === null) return { kind: 'process', message: e instanceof Error ? e.message : String(e), task, provider: null }
  return { kind: err.kind, message: err.message, task: err.task ?? task, provider: err.provider }
}

/**
 * A driver's failure as an AiCallError. Matched by its name and kind as well
 * as by its class, so a test driver written as a plain module (host/testing)
 * can throw one without importing this file, as a MailError is matched.
 * Anything else is null.
 */
export function asAiCallError(e: unknown): AiCallError | null {
  if (e instanceof AiCallError) return e
  if (!(e instanceof Error) || e.name !== 'AiCallError') return null
  const { kind, usage, task, provider, durationMs } = e as {
    kind?: unknown; usage?: Partial<Usage>; task?: Task | null; provider?: FailedProvider | null; durationMs?: unknown
  }
  if (typeof kind !== 'string' || !(HOST_ERROR_KINDS as readonly string[]).includes(kind)) return null
  const known: Usage = { input: usage?.input ?? null, cached: usage?.cached ?? null, output: usage?.output ?? null }
  const took = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null
  return new AiCallError(kind as HostErrorKind, e.message, known, task ?? null, provider ?? null, took)
}

/** The two failures one more attempt may cure. */
export function isTransient(e: unknown): boolean {
  const err = asAiCallError(e)
  return err !== null && (err.kind === 'timeout' || err.kind === 'process')
}

const WindowsSchema = z.array(LimitWindowSchema)

/**
 * A driver's Limit windows reading, made safe: an exception, a missing method
 * or a shape this does not recognise becomes unavailable with a short reason.
 * Reading Limit windows never fails a Task (spec #120, decision 54).
 */
export async function readLimitsSafely(read: (() => Promise<unknown>) | undefined): Promise<LimitWindows> {
  if (typeof read !== 'function') return { available: false, reason: 'this Provider does not report its Limit windows' }
  let raw: unknown
  try {
    raw = await read()
  } catch (e) {
    return { available: false, reason: `the Limit windows could not be read: ${e instanceof Error ? e.message : String(e)}` }
  }
  const parsed = WindowsSchema.safeParse(raw)
  return parsed.success
    ? { available: true, windows: parsed.data }
    : { available: false, reason: 'the Limit windows came back in a shape this version does not read' }
}
