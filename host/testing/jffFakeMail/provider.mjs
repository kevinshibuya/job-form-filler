// Test-only. The scripted fake Provider driver (spec #120): a Provider driver
// that reaches no AI runtime, for the request tests and the browser test. A
// script says, per Task, what it answers; the fake records every call and
// every reading it was asked for. It is plain JavaScript so a plain Node
// process can import it, and it lives in the directory whose name is the
// build proof's marker: an import of it from shipped code carries the marker
// into host/dist.
export const FAKE_PROVIDER_MARKER = 'jffFakeMail'

const LIMIT_KINDS = ['session', 'weekly', 'weeklyModel']

const SIGNED_IN = Object.freeze({ installed: true, signedIn: true, detail: 'signed in (fake Provider)', accountType: null, plan: null })

/**
 * A failed AI call, shaped as host/src/ai/driver.ts's AiCallError and matched
 * by its name and kind, so this module needs no import from the host.
 */
function aiCallError(kind, message, usage, task = null) {
  return Object.assign(new Error(message), { name: 'AiCallError', kind, usage, task })
}

const usageOf = (u = {}) => ({ input: u.input ?? null, cached: u.cached ?? null, output: u.output ?? null })

/** Lets the caller's code run before the fake goes on, so emitted text reaches
 *  the listener while the call is still open. */
const tick = () => new Promise((r) => setImmediate(r))

/** A wait the test opens: the fake holds at it until `release()`. */
export function createGate() {
  let release
  let reach
  const released = new Promise((r) => { release = r })
  const reached = new Promise((r) => { reach = r })
  const gate = {
    reached,
    isReached: false,
    release: () => release(),
    /** The fake's side: mark the gate reached and wait for it to open. */
    _wait() {
      gate.isReached = true
      reach()
      return released
    },
  }
  return gate
}

function isWindow(w) {
  return typeof w === 'object' && w !== null &&
    LIMIT_KINDS.includes(w.kind) &&
    (w.model === null || typeof w.model === 'string') &&
    typeof w.usedShare === 'number' && w.usedShare >= 0 && w.usedShare <= 1 &&
    typeof w.resetsAt === 'string'
}

/**
 * A fake Provider driver answering from `script` (see provider.d.mts). A call
 * the script does not cover calls `opts.onUncovered` with a message naming
 * its Task, then fails with an error that is not an AI call error.
 */
export function createFakeProvider(script = {}, opts = {}) {
  const positions = new Map()
  /** The stop of every call still open. */
  const open = new Set()

  function uncovered(task, why) {
    const message = `the fake Provider's script ${why} for Task "${task}"`
    fake.uncovered.push(message)
    opts.onUncovered?.(message)
    return new Error(message)
  }

  async function outcomeFor(call) {
    const entry = fake.script.tasks?.[call.task]
    if (entry === undefined) throw uncovered(call.task, 'has no entry')
    if (typeof entry === 'function') return await entry(call)
    if (!Array.isArray(entry)) return entry
    const at = positions.get(call.task) ?? 0
    positions.set(call.task, at + 1)
    if (at >= entry.length) throw uncovered(call.task, `has ${entry.length} answer(s) and this is call ${at + 1}`)
    return entry[at]
  }

  const fake = {
    script,
    calls: [],
    readings: [],
    uncovered: [],
    stops: 0,
    callsOf: (task) => fake.calls.filter((c) => c.task === task),

    async run(req) {
      const started = Date.now()
      const call = { task: req.task, prompt: req.prompt, model: req.model, effort: req.effort, schema: req.schema, timeoutMs: req.timeoutMs ?? null }
      fake.calls.push(call)
      let stop
      const stopped = new Promise((_, reject) => { stop = () => reject(aiCallError('process', 'the fake Provider was stopped', usageOf())) })
      stopped.catch(() => {})
      open.add(stop)
      const orStop = (p) => Promise.race([p, stopped])
      try {
        const outcome = await orStop(outcomeFor({ ...call }))
        const text = outcome.text ?? []
        const gateAfter = outcome.gate === undefined ? -1 : (outcome.gateAfter ?? text.length)
        for (let i = 0; i <= text.length; i++) {
          if (i === gateAfter) await orStop(outcome.gate._wait())
          if (i === text.length) break
          await orStop(tick())
          req.onText?.(text[i])
        }
        await orStop(tick())
        if ('error' in outcome) {
          throw aiCallError(outcome.error, outcome.message ?? `scripted ${outcome.error}`, usageOf(outcome.usage))
        }
        return {
          reply: outcome.reply,
          model: outcome.model ?? req.model,
          usage: usageOf(outcome.usage),
          durationMs: outcome.durationMs ?? Date.now() - started,
        }
      } finally {
        open.delete(stop)
      }
    },

    async readAccount() {
      fake.readings.push('account')
      const a = fake.script.account
      return { ...(typeof a === 'function' ? await a() : a ?? SIGNED_IN) }
    },

    async listModels() {
      fake.readings.push('models')
      const m = fake.script.models
      return (typeof m === 'function' ? await m() : m ?? []).map((x) => ({ ...x, efforts: [...x.efforts] }))
    },

    /** Never throws: a broken answer from the runtime reads as unavailable. */
    async readLimits() {
      fake.readings.push('limits')
      const l = fake.script.limits
      if (l === undefined) return { available: false, reason: 'the fake Provider\'s script gives no Limit windows' }
      let raw
      try {
        raw = typeof l === 'function' ? await l() : l
      } catch (e) {
        return { available: false, reason: `the Limit windows could not be read: ${e instanceof Error ? e.message : String(e)}` }
      }
      return Array.isArray(raw) && raw.every(isWindow)
        ? { available: true, windows: raw.map((w) => ({ ...w })) }
        : { available: false, reason: 'the Limit windows came back in a shape this version does not read' }
    },

    /** Ends every call still open: each fails as a process failure. */
    async stop() {
      fake.stops++
      for (const s of [...open]) s()
      open.clear()
    },
  }
  return fake
}
