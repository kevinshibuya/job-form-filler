import type { HostErrorKind, Task } from '@jff/shared'
import type { AccountReading, LimitWindows, ModelInfo, ProviderDriver, RunRequest, Usage } from '../../src/ai/driver.js'

export declare const FAKE_PROVIDER_MARKER: 'jffFakeMail'

/** A wait the test opens: the fake holds at it until `release()`. */
export interface FakeGate {
  /** Settles when a call has reached the gate and is waiting at it. */
  readonly reached: Promise<void>
  readonly isReached: boolean
  release(): void
}

export declare function createGate(): FakeGate

/** What an entry may add to its reply or its error. */
export interface FakeExtras {
  /** Text emitted to the call's listener before the answer, one piece at a time. */
  text?: string[]
  /** The fake waits at this gate before the answer, or after `gateAfter` pieces of text. */
  gate?: FakeGate
  /** How many pieces of text go out before the gate. Absent: all of them. */
  gateAfter?: number
  /** Absent counts are unknown (null). */
  usage?: Partial<Usage>
}

export interface FakeReply extends FakeExtras {
  /** Returned as it is, once it fits the call's reply schema. One that does
   *  not fit fails the call as one the script does not cover. */
  reply: unknown
  /** The model that served. Absent: the model the call asked for. */
  model?: string
  /** Absent: the time the call took. */
  durationMs?: number
}

export interface FakeFailure extends FakeExtras {
  error: HostErrorKind
  message?: string
  /** How long the failed attempt took. Absent: the time the call took. */
  durationMs?: number
}

export type FakeOutcome = FakeReply | FakeFailure

/** One call as the fake received it. */
export interface FakeCall {
  task: Task
  prompt: string
  model: string
  effort: string | null
  /** The Task's reply schema, as JSON Schema. */
  schema: RunRequest['schema']
  /** The call's budget; null: the driver's own default. */
  timeoutMs: number | null
}

/**
 * What the fake answers a Task with: one outcome for every call, a sequence
 * of outcomes one per call, or a function of the call that returns one.
 */
export type FakeEntry =
  | FakeOutcome
  | FakeOutcome[]
  | ((call: FakeCall) => FakeOutcome | Promise<FakeOutcome>)

export interface FakeScript {
  tasks?: Partial<Record<Task, FakeEntry>>
  /** Absent: installed and signed in. */
  account?: AccountReading | (() => AccountReading | Promise<AccountReading>)
  /** Absent: no models. */
  models?: ModelInfo[] | (() => ModelInfo[] | Promise<ModelInfo[]>)
  /**
   * What the runtime answers when asked for its Limit windows: an array of
   * windows, or a function that returns one or throws. Anything else is a
   * broken answer, and the reading comes back unavailable. Absent: unavailable.
   */
  limits?: unknown
}

export type FakeReadingKind = 'account' | 'models' | 'limits'

export interface FakeProvider extends ProviderDriver {
  /** The script the fake answers from. A test may change it between calls. */
  script: FakeScript
  /** Every AI call it received, in order. */
  readonly calls: FakeCall[]
  /** Every reading it was asked for, in order. */
  readonly readings: FakeReadingKind[]
  /** What each call the script did not cover, or covered with a reply its
   *  schema does not accept, was told. */
  readonly uncovered: string[]
  /** How many times stop was called. */
  readonly stops: number
  /** The calls of one Task, in order. */
  callsOf(task: Task): FakeCall[]
}

/** Why `value` does not fit the JSON Schema `schema`, or null when it fits. */
export declare function misfit(schema: unknown, value: unknown, path?: string): string | null

export declare function createFakeProvider(script?: FakeScript, opts?: {
  /** Called with the message when a call is not covered by the script, or its
   *  scripted reply does not fit the call's reply schema, before the call fails. */
  onUncovered?: (message: string) => void
}): FakeProvider
