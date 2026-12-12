import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { createFakeProvider, createGate, type FakeScript } from '../../testing/jffFakeMail/provider.mjs'
import type { RunRequest } from './driver.js'

// The scripted fake Provider driver (spec #120, ticket #123): what a test
// scripts is what the fake answers, and the fake records what it was asked.

const Reply = z.object({ ok: z.boolean() })

const request = (over: Partial<RunRequest<unknown>> = {}): RunRequest<unknown> => ({
  task: 'mapping', prompt: 'Map these Fields.', model: 'gpt-6.2-sol', effort: null, schema: Reply, timeoutMs: null, ...over,
})

/** The fake with a hook that keeps what an uncovered call was told. */
function fakeWith(script: FakeScript) {
  const told: string[] = []
  return { fake: createFakeProvider(script, { onUncovered: (m) => { told.push(m) } }), told }
}

describe('The fake Provider answers what the script says', () => {
  it('returns a scripted reply, with the served model, Usage and duration it was given', async () => {
    const { fake } = fakeWith({ tasks: { mapping: { reply: { ok: true }, model: 'gpt-6-luna', usage: { input: 10, cached: 2, output: 5 }, durationMs: 1234 } } })
    await expect(fake.run(request())).resolves.toEqual({ reply: { ok: true }, model: 'gpt-6-luna', usage: { input: 10, cached: 2, output: 5 }, durationMs: 1234 })
  })

  it('names the model the call asked for as the one that served, and unknown Usage, when the entry says neither', async () => {
    const { fake } = fakeWith({ tasks: { mapping: { reply: { ok: true } } } })
    const out = await fake.run(request({ model: 'claude-sonnet-5-5' }))
    expect(out.model).toBe('claude-sonnet-5-5')
    expect(out.usage).toEqual({ input: null, cached: null, output: null })
    expect(out.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('fails a call with a scripted error kind, its message and the Usage the entry gives', async () => {
    const { fake } = fakeWith({ tasks: { mapping: { error: 'rate_limit', message: 'at its limit', usage: { input: 7 } } } })
    await expect(fake.run(request())).rejects.toMatchObject({
      name: 'AiCallError', kind: 'rate_limit', message: 'at its limit', usage: { input: 7, cached: null, output: null },
    })
  })

  it('answers a sequence in order, one entry per call', async () => {
    const { fake, told } = fakeWith({ tasks: { mapping: [{ error: 'timeout' }, { reply: { ok: true } }, { reply: { ok: false } }] } })
    await expect(fake.run(request())).rejects.toMatchObject({ kind: 'timeout' })
    await expect(fake.run(request())).resolves.toMatchObject({ reply: { ok: true } })
    await expect(fake.run(request())).resolves.toMatchObject({ reply: { ok: false } })
    expect(told).toEqual([])
  })

  it('keeps one place in the sequence per Task', async () => {
    const { fake } = fakeWith({ tasks: { mapping: [{ reply: 'm1' }, { reply: 'm2' }], optionPick: [{ reply: 'o1' }] } })
    expect((await fake.run(request({ task: 'mapping' }))).reply).toBe('m1')
    expect((await fake.run(request({ task: 'optionPick' }))).reply).toBe('o1')
    expect((await fake.run(request({ task: 'mapping' }))).reply).toBe('m2')
  })

  it('hands a function entry the call’s Task, prompt, model and effort, and answers what it returns', async () => {
    const seen: unknown[] = []
    const { fake } = fakeWith({
      tasks: {
        optionPick: (call) => {
          seen.push({ task: call.task, prompt: call.prompt, model: call.model, effort: call.effort })
          return call.prompt.includes('fail') ? { error: 'invalid_output' } : { reply: { echo: call.prompt } }
        },
      },
    })
    await expect(fake.run(request({ task: 'optionPick', prompt: 'pick one', model: 'gpt-6-luna', effort: 'high' }))).resolves.toMatchObject({ reply: { echo: 'pick one' } })
    await expect(fake.run(request({ task: 'optionPick', prompt: 'fail now' }))).rejects.toMatchObject({ kind: 'invalid_output' })
    expect(seen).toEqual([
      { task: 'optionPick', prompt: 'pick one', model: 'gpt-6-luna', effort: 'high' },
      { task: 'optionPick', prompt: 'fail now', model: 'gpt-6.2-sol', effort: null },
    ])
  })

  it('reads a change to the script at the next call', async () => {
    const { fake } = fakeWith({ tasks: { mapping: { reply: 1 } } })
    expect((await fake.run(request())).reply).toBe(1)
    fake.script.tasks = { mapping: { reply: 2 } }
    expect((await fake.run(request())).reply).toBe(2)
  })
})

describe('A call the script does not cover', () => {
  it('fails, and tells the test which Task it was', async () => {
    const { fake, told } = fakeWith({ tasks: { mapping: { reply: { ok: true } } } })
    await expect(fake.run(request({ task: 'generate' }))).rejects.toThrow(/generate/)
    expect(told).toHaveLength(1)
    expect(told[0]).toMatch(/generate/)
    expect(fake.uncovered).toEqual(told)
  })

  it('includes a call past the end of a sequence', async () => {
    const { fake, told } = fakeWith({ tasks: { reviewDraft: [{ reply: 1 }] } })
    await fake.run(request({ task: 'reviewDraft' }))
    await expect(fake.run(request({ task: 'reviewDraft' }))).rejects.toThrow(/reviewDraft/)
    expect(told[0]).toMatch(/reviewDraft/)
  })

  it('fails with an error no caller reads as a Provider’s error kind', async () => {
    const { fake } = fakeWith({})
    const err = await fake.run(request()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).name).not.toBe('AiCallError')
  })
})

describe('Emitted text and gates', () => {
  it('has three pieces with the listener while the call holds at a gate, and returns the reply once it is released', async () => {
    const gate = createGate()
    const { fake } = fakeWith({ tasks: { generate: { reply: { draft: 'abc' }, text: ['a', 'b', 'c'], gate } } })
    const heard: string[] = []
    let settled = false
    const call = fake.run(request({ task: 'generate', onText: (t) => { heard.push(t) } })).finally(() => { settled = true })
    await gate.reached
    expect(heard).toEqual(['a', 'b', 'c'])
    expect(settled).toBe(false)
    gate.release()
    await expect(call).resolves.toMatchObject({ reply: { draft: 'abc' } })
  })

  it('holds between two pieces of text when the gate comes after the first', async () => {
    const gate = createGate()
    const { fake } = fakeWith({ tasks: { generate: { reply: 'done', text: ['one ', 'two'], gate, gateAfter: 1 } } })
    const heard: string[] = []
    const call = fake.run(request({ task: 'generate', onText: (t) => { heard.push(t) } }))
    await gate.reached
    expect(heard).toEqual(['one '])
    gate.release()
    await call
    expect(heard).toEqual(['one ', 'two'])
  })

  it('emits a failing entry’s text before it fails', async () => {
    const { fake } = fakeWith({ tasks: { generate: { error: 'process', text: ['partial'] } } })
    const heard: string[] = []
    await expect(fake.run(request({ task: 'generate', onText: (t) => { heard.push(t) } }))).rejects.toMatchObject({ kind: 'process' })
    expect(heard).toEqual(['partial'])
  })
})

describe('The fake’s record', () => {
  it('lists each call with its Task, prompt, model, effort, reply schema and budget, in order', async () => {
    const { fake } = fakeWith({ tasks: { mapping: { reply: 1 }, generate: { reply: 2 } } })
    const other = z.object({ draft: z.string() })
    await fake.run(request())
    await fake.run(request({ task: 'generate', prompt: 'Write it.', model: 'claude-opus-5-5', effort: 'high', schema: other, timeoutMs: 240_000 }))
    expect(fake.calls).toEqual([
      { task: 'mapping', prompt: 'Map these Fields.', model: 'gpt-6.2-sol', effort: null, schema: Reply, timeoutMs: null },
      { task: 'generate', prompt: 'Write it.', model: 'claude-opus-5-5', effort: 'high', schema: other, timeoutMs: 240_000 },
    ])
    expect(fake.callsOf('generate').map((c) => c.prompt)).toEqual(['Write it.'])
  })

  it('records a call that failed and one the script did not cover', async () => {
    const { fake } = fakeWith({ tasks: { mapping: { error: 'timeout' } } })
    await fake.run(request()).catch(() => {})
    await fake.run(request({ task: 'optionPick' })).catch(() => {})
    expect(fake.calls.map((c) => c.task)).toEqual(['mapping', 'optionPick'])
  })

  it('lists each account, model list and Limit windows reading it was asked for', async () => {
    const { fake } = fakeWith({})
    await fake.readAccount()
    await fake.readLimits()
    await fake.listModels()
    await fake.readAccount()
    expect(fake.readings).toEqual(['account', 'limits', 'models', 'account'])
  })
})

describe('The readings', () => {
  it('returns the scripted account, model list and Limit windows', async () => {
    const account = { installed: true, signedIn: false, detail: 'signed out', accountType: 'pro', plan: null }
    const models = [{ id: 'gpt-6.2-sol', displayName: 'Sol', efforts: ['low', 'high'], defaultEffort: 'high' }]
    const windows = [{ kind: 'weekly', model: null, usedShare: 0.25, resetsAt: '2026-12-14T00:00:00Z' }]
    const { fake } = fakeWith({ account, models, limits: windows })
    await expect(fake.readAccount()).resolves.toEqual(account)
    await expect(fake.listModels()).resolves.toEqual(models)
    await expect(fake.readLimits()).resolves.toEqual({ available: true, windows })
  })

  it('reads as installed and signed in, with no models and no Limit windows, when the script says nothing', async () => {
    const { fake } = fakeWith({})
    await expect(fake.readAccount()).resolves.toMatchObject({ installed: true, signedIn: true })
    await expect(fake.listModels()).resolves.toEqual([])
    await expect(fake.readLimits()).resolves.toMatchObject({ available: false })
  })
})

describe('stop', () => {
  it('ends a call held at a gate, and counts the stop', async () => {
    const gate = createGate()
    const { fake } = fakeWith({ tasks: { generate: { reply: 1, gate } } })
    const call = fake.run(request({ task: 'generate' }))
    await gate.reached
    await fake.stop()
    await expect(call).rejects.toMatchObject({ name: 'AiCallError', kind: 'process' })
    expect(fake.stops).toBe(1)
  })
})

describe('A plain Node process', () => {
  it('imports the fake and runs a call with no TypeScript loader', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const url = new URL(`file://${resolve(here, '../../testing/jffFakeMail/provider.mjs')}`).href
    const script = `
      const { createFakeProvider } = await import(${JSON.stringify(url)});
      const fake = createFakeProvider({ tasks: { mapping: { reply: { ok: true } } } });
      const out = await fake.run({ task: 'mapping', prompt: 'p', model: 'm', effort: null, schema: null, timeoutMs: null });
      process.stdout.write(JSON.stringify(out.reply));
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
    expect(out).toBe('{"ok":true}')
  })
})
