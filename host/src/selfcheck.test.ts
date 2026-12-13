import { describe, it, expect, vi } from 'vitest'
import type { AccountReading } from './ai/driver.js'
import { createTempClaudeDriver, createTempCodexDriver, type TempAccountIo } from './ai/tempDrivers.js'
import { selfCheck, type SelfCheckDeps } from './selfcheck.js'

// The Self-check reads each kind's account through its driver (spec #120) and
// keeps today's four per-CLI fields.

const reading = (r: Partial<AccountReading>): AccountReading =>
  ({ installed: true, signedIn: true, detail: 'logged in', accountType: null, plan: null, ...r })

const driverReading = (r: Partial<AccountReading>) => ({ readAccount: vi.fn(async () => reading(r)) })

const base: Omit<SelfCheckDeps, 'drivers'> = {
  claudePath: '/opt/homebrew/bin/claude',
  codexPath: '/opt/homebrew/bin/codex',
  dbPath: '/tmp/jff-test.sqlite',
  dbOk: () => true,
}

const signedIn = { claude: driverReading({}), codex: driverReading({}) }

describe('selfCheck', () => {
  it('reports node ok on the current runtime (the plan pins Node >= 20)', async () => {
    const r = await selfCheck({ ...base, drivers: signedIn })
    expect(r.node.ok).toBe(true)
    expect(r.node.version).toBe(process.version)
  })

  it('reports a refused database with the reason, whatever the connection says', async () => {
    const r = await selfCheck({
      ...base, drivers: signedIn,
      dbRefusal: 'The database comes from a newer version of the tool (schema version 9; this Native host knows up to 1).',
    })
    expect(r.db).toEqual({
      ok: false, path: base.dbPath,
      detail: 'The database comes from a newer version of the tool (schema version 9; this Native host knows up to 1).',
    })
  })

  it('with drivers that report installed and signed in, says so without a CLI on the machine', async () => {
    const r = await selfCheck({
      ...base, claudePath: '/nonexistent/claude', codexPath: '/nonexistent/codex',
      drivers: { claude: driverReading({ detail: 'claude in' }), codex: driverReading({ detail: 'codex in' }) },
    })
    expect(r).toMatchObject({
      claude: { ok: true, path: '/nonexistent/claude', detail: 'found' },
      auth: { ok: true, detail: 'claude in' },
      codex: { ok: true, path: '/nonexistent/codex', detail: 'found' },
      codexAuth: { ok: true, detail: 'codex in' },
      db: { ok: true, path: base.dbPath },
    })
  })

  it('takes each per-CLI field from its own kind\'s driver', async () => {
    const r = await selfCheck({
      ...base,
      drivers: {
        claude: driverReading({ signedIn: false, detail: 'claude CLI is not logged in. Run `claude` once in a terminal.' }),
        codex: driverReading({ installed: false, signedIn: false, detail: 'not checked (codex CLI missing)' }),
      },
    })
    expect(r.claude).toEqual({ ok: true, path: base.claudePath, detail: 'found' })
    expect(r.auth).toEqual({ ok: false, detail: 'claude CLI is not logged in. Run `claude` once in a terminal.' })
    expect(r.codex).toEqual({ ok: false, path: base.codexPath, detail: 'codex CLI not found at the configured path' })
    expect(r.codexAuth).toEqual({ ok: false, detail: 'not checked (codex CLI missing)' })
  })

  it('reports a kind with no Provider as missing and not signed in, saying to add one in settings, and reads the other', async () => {
    const claude = driverReading({ detail: 'claude in' })
    const r = await selfCheck({ ...base, drivers: { claude, codex: null } })
    expect(r.claude).toEqual({ ok: true, path: base.claudePath, detail: 'found' })
    expect(r.auth).toEqual({ ok: true, detail: 'claude in' })
    expect(r.codex).toEqual({ ok: false, path: base.codexPath, detail: expect.stringMatching(/no codex Provider.*settings/i) })
    expect(r.codexAuth).toEqual({ ok: false, detail: expect.stringMatching(/no codex Provider/i) })
  })

  it('reads both accounts together', async () => {
    let release!: () => void
    const gate = new Promise<void>((ok) => { release = ok })
    const claude = { readAccount: vi.fn(async () => { await gate; return reading({}) }) }
    const codex = driverReading({})
    const pending = selfCheck({ ...base, drivers: { claude, codex } })
    await vi.waitFor(() => expect(codex.readAccount).toHaveBeenCalledTimes(1))
    release()
    await expect(pending).resolves.toMatchObject({ auth: { ok: true } })
  })

  it('reports an account reading that threw as not installed, with its message', async () => {
    const r = await selfCheck({
      ...base,
      drivers: { claude: { readAccount: async () => { throw new Error('the runtime crashed') } }, codex: driverReading({}) },
    })
    expect(r.claude.ok).toBe(false)
    expect(r.auth).toEqual({ ok: false, detail: 'the runtime crashed' })
  })
})

describe('the Self-check over the temporary drivers: today\'s values', () => {
  const io = (over: Partial<TempAccountIo> = {}): TempAccountIo => ({
    fileExists: () => true, readAuthCache: () => null, writeAuthEntry: vi.fn(), now: () => new Date('2026-07-27T12:00:00Z'), ...over,
  })
  const ok = { complete: vi.fn(async () => ({ ok: true })) }

  it('reports a missing claude as not found and does not probe it', async () => {
    const complete = vi.fn(async () => ({ ok: true }))
    const files = io({ fileExists: (p) => p !== base.claudePath })
    const r = await selfCheck({
      ...base,
      drivers: {
        claude: createTempClaudeDriver({ kind: 'claude', binaryPath: base.claudePath, configHome: '', auth: 'signIn' }, { io: files, runner: { complete } }),
        codex: createTempCodexDriver({ kind: 'codex', binaryPath: base.codexPath, configHome: '', auth: 'signIn' }, { io: files, runner: ok }),
      },
    })
    expect(r.claude).toEqual({ ok: false, path: base.claudePath, detail: 'claude CLI not found at the configured path' })
    expect(r.auth).toEqual({ ok: false, detail: 'not checked (claude CLI missing)' })
    expect(r.codexAuth).toEqual({ ok: true, detail: 'logged in' })
    expect(complete).not.toHaveBeenCalled()
  })
})
