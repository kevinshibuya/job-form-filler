// Test-only, outside the host's build. The Provider driver contract (spec
// #120, testing seam 3): the cases every driver passes, whatever runtime it
// reaches. A driver's test file calls describeDriverContract with a harness
// that primes the driver for each case: the fake Provider through its script,
// a real driver through its recorded transcripts.
import { describe, it, expect, vi } from 'vitest'
import type { HostErrorKind } from '@jff/shared'
import type { LimitWindow, ProviderDriver, RunRequest, RunResult, Usage } from '../ai/driver.js'

/** The error kinds a driver classifies its runtime's failures into. */
export const DRIVER_ERROR_KINDS = ['not_installed', 'not_authed', 'rate_limit', 'timeout', 'invalid_output', 'process'] as const satisfies readonly HostErrorKind[]
export type DriverErrorKind = (typeof DRIVER_ERROR_KINDS)[number]

export interface ContractCall {
  driver: ProviderDriver
  /** The call to run, without a listener: the case adds its own. */
  request: RunRequest<unknown>
}

export interface DriverContractHarness {
  /** A call that succeeds, and what it must return. */
  success(): Promise<ContractCall & { expected: { reply: unknown; model: string; usage: Usage } }>
  /** A call that emits `pieces` of reply text and then holds its reply until `release()`. */
  streaming(): Promise<ContractCall & { pieces: string[]; release(): void }>
  /** A call that fails with `kind`, and the Usage known when it failed. */
  failure(kind: DriverErrorKind): Promise<ContractCall & { usage: Usage }>
  /** A driver whose account can be read. */
  account(): Promise<ProviderDriver>
  /** A driver whose model list holds at least one model. */
  models(): Promise<ProviderDriver>
  /** A driver whose runtime answers these Limit windows. */
  limits(): Promise<{ driver: ProviderDriver; windows: LimitWindow[] }>
  /** One driver per kind of broken answer its runtime may give for Limit windows. */
  brokenLimits(): Promise<ProviderDriver[]>
  /** A call that does not finish by itself. */
  held(): Promise<ContractCall>
}

const isStringOrNull = (v: unknown): boolean => v === null || typeof v === 'string'

/** Runs a call and says whether it has settled yet. */
function track<T>(p: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let done = false
  const promise = p.finally(() => { done = true })
  promise.catch(() => {})
  return { promise, settled: () => done }
}

export function describeDriverContract(name: string, harness: DriverContractHarness): void {
  describe(`the Provider driver contract: ${name}`, () => {
    it('a successful call returns the reply, its Usage, its duration and the served model', async () => {
      const { driver, request, expected } = await harness.success()
      const out: RunResult<unknown> = await driver.run(request)
      expect(out.reply).toEqual(expected.reply)
      expect(out.model).toBe(expected.model)
      expect(out.usage).toEqual(expected.usage)
      expect(typeof out.durationMs).toBe('number')
      expect(out.durationMs).toBeGreaterThanOrEqual(0)
    })

    it('emitted text reaches the listener in order, the first piece while the call is still open', async () => {
      const { driver, request, pieces, release } = await harness.streaming()
      expect(pieces.length).toBeGreaterThan(1)
      const heard: string[] = []
      const call = track(driver.run({ ...request, onText: (t) => { heard.push(t) } }))
      // The reply is held: everything heard so far was heard while the call was open.
      await vi.waitFor(() => { expect(heard.join('')).toBe(pieces.join('')) })
      expect(heard.length).toBeGreaterThan(0)
      expect(call.settled()).toBe(false)
      release()
      await call.promise
      expect(heard.join('')).toBe(pieces.join(''))
    })

    for (const kind of DRIVER_ERROR_KINDS) {
      it(`a call that fails as ${kind} surfaces with its kind and the Usage that was known`, async () => {
        const { driver, request, usage } = await harness.failure(kind)
        const err = await driver.run(request).then(() => null, (e: unknown) => e)
        expect(err, 'the call did not fail').toBeInstanceOf(Error)
        expect(err).toMatchObject({ name: 'AiCallError', kind, usage })
      })
    }

    it('the account reading returns its shape', async () => {
      const a = await (await harness.account()).readAccount()
      expect(typeof a.installed).toBe('boolean')
      expect(typeof a.signedIn).toBe('boolean')
      expect(typeof a.detail).toBe('string')
      expect(isStringOrNull(a.accountType)).toBe(true)
      expect(isStringOrNull(a.plan)).toBe(true)
    })

    it('the model list returns its shape', async () => {
      const models = await (await harness.models()).listModels()
      expect(models.length).toBeGreaterThan(0)
      for (const m of models) {
        expect(typeof m.id).toBe('string')
        expect(typeof m.displayName).toBe('string')
        expect(Array.isArray(m.efforts) && m.efforts.every((e) => typeof e === 'string')).toBe(true)
        expect(isStringOrNull(m.defaultEffort)).toBe(true)
      }
    })

    it('the Limit windows reading returns the windows', async () => {
      const { driver, windows } = await harness.limits()
      await expect(driver.readLimits()).resolves.toEqual({ available: true, windows })
    })

    it('the Limit windows reading returns unavailable, and does not throw, when the runtime’s answer is broken', async () => {
      const drivers = await harness.brokenLimits()
      expect(drivers.length).toBeGreaterThan(0)
      for (const driver of drivers) {
        const r = await driver.readLimits()
        expect(r).toMatchObject({ available: false, reason: expect.any(String) })
      }
    })

    it('stop ends what was started', async () => {
      const { driver, request } = await harness.held()
      const call = track(driver.run(request))
      await new Promise((r) => setTimeout(r, 10))
      expect(call.settled(), 'the held call finished by itself').toBe(false)
      await driver.stop()
      await expect(call.promise).rejects.toMatchObject({ name: 'AiCallError' })
    })
  })
}
