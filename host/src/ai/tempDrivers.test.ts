import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { REPLY_SCHEMAS } from './replySchemas.js'
import { ClaudeError } from '../llm/claudeCli.js'
import { CodexError } from '../llm/codexCli.js'
import { AiCallError, type ProviderSpec } from './driver.js'
import {
  cachedProbeAccount, createTempClaudeDriver, createTempCodexDriver, probeClaudeSignIn, probeCodexSignIn,
  realAuthCache, summariseProbeFailure, type TempAccountIo,
} from './tempDrivers.js'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('../log.js', () => ({ log: vi.fn() }))

const CLAUDE: ProviderSpec = { kind: 'claude', binaryPath: '/opt/homebrew/bin/claude', configHome: '', auth: 'signIn' }
const CODEX: ProviderSpec = { kind: 'codex', binaryPath: '/opt/homebrew/bin/codex', configHome: '', auth: 'signIn' }
const NOW = new Date('2026-07-27T12:00:00Z')

const io = (over: Partial<TempAccountIo> = {}): TempAccountIo =>
  ({ fileExists: () => true, readAuthCache: () => null, writeAuthEntry: vi.fn(), now: () => NOW, ...over })

const req = { task: 'mapping' as const, prompt: 'p', model: 'claude-opus-5-5', effort: null, schema: REPLY_SCHEMAS.mapping.json, timeoutMs: 240_000 }

describe('a temporary driver runs one attempt', () => {
  it('calls its runner once, with the runner\'s own retry off, and reports the requested model and unknown Usage', async () => {
    const complete = vi.fn(async () => ({ ok: 1 }))
    const driver = createTempClaudeDriver(CLAUDE, { io: io(), runner: { complete } })
    const out = await driver.run(req)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(complete.mock.calls[0]?.[0]).toBe('p')
    expect(complete.mock.calls[0]?.[2]).toEqual({ model: 'claude-opus-5-5', retryTransient: false, timeoutMs: 240_000 })
    expect(out).toMatchObject({ reply: { ok: 1 }, model: 'claude-opus-5-5', usage: { input: null, cached: null, output: null } })
  })

  it('hands the runner a check that takes any JSON, leaving the reply schema to the AI caller', async () => {
    const complete = vi.fn(async () => [])
    await createTempClaudeDriver(CLAUDE, { io: io(), runner: { complete } }).run(req)
    const check = complete.mock.calls[0]![1] as z.ZodType<unknown>
    expect(check.safeParse([{ not: 'a Mapping entry' }]).success).toBe(true)
  })

  it('leaves the budget to the runner when the call names none', async () => {
    const complete = vi.fn(async () => ({}))
    await createTempCodexDriver(CODEX, { io: io(), runner: { complete } }).run({ ...req, timeoutMs: null })
    expect(complete.mock.calls[0]![2]).toEqual({ model: 'claude-opus-5-5', retryTransient: false })
  })

  it('turns a runner failure into an AI call error of the same kind', async () => {
    const claude = createTempClaudeDriver(CLAUDE, { io: io(), runner: { complete: async () => { throw new ClaudeError('not_authed', 'out') } } })
    await expect(claude.run(req)).rejects.toMatchObject({ name: 'AiCallError', kind: 'not_authed', message: 'out' })
    const codex = createTempCodexDriver(CODEX, { io: io(), runner: { complete: async () => { throw new CodexError('timeout', 'slow') } } })
    const e = await codex.run(req).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(AiCallError)
    expect(e).toMatchObject({ kind: 'timeout' })
  })

  it('lists no models and reports its Limit windows as unavailable', async () => {
    const driver = createTempCodexDriver(CODEX, { io: io(), runner: { complete: vi.fn() } })
    expect(await driver.listModels()).toEqual([])
    expect(await driver.readLimits()).toMatchObject({ available: false })
    await expect(driver.stop()).resolves.toBeUndefined()
  })
})

describe('a temporary driver\'s account reading: the binary, then the cached sign-in probe', () => {
  const probe = (r: { ok: boolean; detail: string }) => vi.fn(async () => r)

  it('does not probe when the binary is missing', async () => {
    const p = probe({ ok: true, detail: 'ok' })
    const r = await cachedProbeAccount('claude', CLAUDE.binaryPath, io({ fileExists: () => false }), p)()
    expect(r).toMatchObject({ installed: false, signedIn: false, detail: 'not checked (claude CLI missing)' })
    expect(p).not.toHaveBeenCalled()
  })

  it('reuses a cached result younger than 12 hours', async () => {
    const p = probe({ ok: true, detail: 'fresh' })
    const r = await cachedProbeAccount('claude', CLAUDE.binaryPath,
      io({ readAuthCache: () => ({ claude: { ok: true, detail: 'cached', at: '2026-07-27T06:00:00Z' } }) }), p)()
    expect(p).not.toHaveBeenCalled()
    expect(r).toMatchObject({ installed: true, signedIn: true, detail: 'cached' })
  })

  it('re-probes when the cached result is older than 12 hours', async () => {
    const p = probe({ ok: true, detail: 'fresh' })
    const r = await cachedProbeAccount('claude', CLAUDE.binaryPath,
      io({ readAuthCache: () => ({ claude: { ok: true, detail: 'stale', at: '2026-07-26T06:00:00Z' } }) }), p)()
    expect(p).toHaveBeenCalledTimes(1)
    expect(r.detail).toBe('fresh')
  })

  it('reads its own vendor\'s entry, not the other\'s', async () => {
    const p = probe({ ok: true, detail: 'codex probed' })
    const r = await cachedProbeAccount('codex', CODEX.binaryPath,
      io({ readAuthCache: () => ({ claude: { ok: true, detail: 'cached claude', at: '2026-07-27T06:00:00Z' } }) }), p)()
    expect(p).toHaveBeenCalledTimes(1)
    expect(r.detail).toBe('codex probed')
  })

  it('caches a success under its own vendor, and never a failure', async () => {
    const writeAuthEntry = vi.fn()
    await cachedProbeAccount('codex', CODEX.binaryPath, io({ writeAuthEntry }), probe({ ok: true, detail: 'codex in' }))()
    expect(writeAuthEntry).toHaveBeenCalledWith('codex', { ok: true, detail: 'codex in', at: NOW.toISOString() })
    writeAuthEntry.mockClear()
    const r = await cachedProbeAccount('claude', CLAUDE.binaryPath, io({ writeAuthEntry }), probe({ ok: false, detail: 'not logged in' }))()
    expect(writeAuthEntry).not.toHaveBeenCalled()
    expect(r).toMatchObject({ installed: true, signedIn: false, detail: 'not logged in' })
  })
})

describe('realAuthCache', () => {
  const withFile = (fn: (path: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), 'jff-auth-'))
    try { fn(join(dir, 'authcheck.json')) } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  it('reads a legacy flat entry as the claude entry', () => withFile((path) => {
    writeFileSync(path, JSON.stringify({ ok: true, detail: 'legacy', at: '2026-07-27T06:00:00Z' }), 'utf8')
    const file = realAuthCache(path).readAuthCache()
    expect(file?.claude).toMatchObject({ ok: true, detail: 'legacy' })
    expect(file?.codex).toBeUndefined()
  }))

  it('returns null when the file is absent', () => {
    expect(realAuthCache('/nonexistent/authcheck.json').readAuthCache()).toBeNull()
  })

  it('writing both vendors keeps both: the second write does not drop the first', () => withFile((path) => {
    const cache = realAuthCache(path)
    cache.writeAuthEntry('claude', { ok: true, detail: 'claude in', at: 'x' })
    cache.writeAuthEntry('codex', { ok: true, detail: 'codex in', at: 'y' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      claude: { ok: true, detail: 'claude in', at: 'x' }, codex: { ok: true, detail: 'codex in', at: 'y' },
    })
  }))

  it('writing one vendor keeps the other vendor\'s stale entry', () => withFile((path) => {
    writeFileSync(path, JSON.stringify({ codex: { ok: true, detail: 'old codex', at: '2026-07-20T06:00:00Z' } }), 'utf8')
    realAuthCache(path).writeAuthEntry('claude', { ok: true, detail: 'claude in', at: 'x' })
    const file = realAuthCache(path).readAuthCache()
    expect(file?.claude).toMatchObject({ detail: 'claude in' })
    expect(file?.codex).toMatchObject({ detail: 'old codex' })
  }))
})

describe('summariseProbeFailure', () => {
  it('keeps the last ERROR line out of a page of codex retry noise', () => {
    const raw = [
      'Reading additional input from stdin...',
      'ERROR: Reconnecting... 4/5',
      'ERROR: Reconnecting... 5/5',
      'ERROR: unexpected status 404 Not Found, url: https://chatgpt.com/backend-api/codex/responses',
    ].join('\n')
    expect(summariseProbeFailure(raw)).toBe('unexpected status 404 Not Found, url: https://chatgpt.com/backend-api/codex/responses')
  })

  it('falls back to the last non-empty line when nothing is tagged ERROR', () => {
    expect(summariseProbeFailure('one\n\ntwo\n')).toBe('two')
  })

  it('caps a very long line', () => {
    const out = summariseProbeFailure('x'.repeat(500))
    expect(out.length).toBe(200)
    expect(out.endsWith('…')).toBe(true)
  })

  it('never returns an empty detail', () => {
    expect(summariseProbeFailure('   \n  \n')).toMatch(/no output/)
  })
})

describe('the sign-in probes', () => {
  it('give claude its own model, a 180s budget and a single attempt', async () => {
    const complete = vi.fn(async () => ({ ok: true }))
    await probeClaudeSignIn({ complete })()
    expect(complete.mock.calls[0]?.[2]).toEqual({ model: 'claude-opus-5-5', timeoutMs: 180_000, retryTransient: false })
  })

  it('give codex its own model, the same budget and a single attempt', async () => {
    const complete = vi.fn(async () => ({ ok: true }))
    await probeCodexSignIn({ complete })()
    expect(complete.mock.calls[0]?.[2]).toEqual({ model: 'gpt-6-luna', timeoutMs: 180_000, retryTransient: false })
  })

  it('read a rate-limited CLI as signed in, and a signed-out one as not', async () => {
    expect(await probeClaudeSignIn({ complete: async () => { throw new ClaudeError('rate_limit', 'x') } })()).toEqual({ ok: true, detail: 'logged in (rate limited right now)' })
    expect((await probeCodexSignIn({ complete: async () => { throw new CodexError('not_authed', 'x') } })()).ok).toBe(false)
  })

  it('summarise a noisy codex failure instead of shipping it whole', async () => {
    const complete = vi.fn(async () => { throw new Error('boot\nERROR: Reconnecting... 5/5\nERROR: unexpected status 404 Not Found') })
    const r = await probeCodexSignIn({ complete })()
    expect(r).toEqual({ ok: false, detail: 'unexpected status 404 Not Found' })
  })
})
