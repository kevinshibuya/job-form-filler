import { describe, it, expect, afterEach, vi } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import DatabaseCtor from 'better-sqlite3'
import type { HostResponse, ProvidersList } from '@jff/shared'
import { MIGRATIONS } from './db/migrations.js'
import { getProfile, openDb, setProfile } from './db/repos.js'
import { encodeMessage, FrameReader } from './framing.js'
import { UNKNOWN_USAGE, readLimitsSafely, type DriverRegistry, type ProviderDriver, type ProviderSpec } from './ai/driver.js'
import { startHost, type HostDeps } from './startHost.js'
import { createFakeMailDriver } from '../testing/jffFakeMail/driver.mjs'
import { createFakeSecretStore } from '../testing/jffFakeMail/secretStore.mjs'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

const here = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(here, '../..')
const VITE_NODE = join(REPO, 'node_modules/vite-node/vite-node.mjs')
const ENTRY = resolve(here, 'index.ts')

const dirs: string[] = []
const children: ChildProcessWithoutNullStreams[] = []
afterEach(() => {
  for (const c of children.splice(0)) c.kill()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jff-host-'))
  dirs.push(dir)
  return dir
}

/** A database file a newer version of the tool wrote: one version past the
 *  last migration this Native host knows, with a Profile row in it. */
function newerDb(path: string): void {
  const db = openDb(path)
  setProfile(db, { email: 'ada@example.com' })
  db.pragma(`user_version = ${MIGRATIONS.length + 1}`)
  db.close()
}

function profileOnDisk(path: string): Record<string, string> {
  const db = new DatabaseCtor(path, { readonly: true })
  try { return getProfile(db) } finally { db.close() }
}

const selfCheckReq = { requestId: 'sc-1', method: 'selfCheck', params: {} }
const writeReq = { requestId: 'w-1', method: 'profile.set', params: { values: { firstName: 'Ada' } } }

/** A driver that says it is installed and signed in, answers every call, and
 *  records the specs it was built from and whether it was stopped. */
function fakeRegistry(events: string[]): { registry: DriverRegistry; built: ProviderSpec[] } {
  const built: ProviderSpec[] = []
  const factory = (spec: ProviderSpec): ProviderDriver => {
    built.push(spec)
    return {
      // A fact extraction reply: every key its schema names, null but the email.
      run: async (req) => ({ reply: { ...Object.fromEntries(Object.keys(req.schema.properties as object).map((k) => [k, null])), email: 'ada@example.com' }, model: req.model, usage: UNKNOWN_USAGE, durationMs: 1 }),
      readAccount: async () => ({ installed: true, signedIn: true, detail: `${spec.kind} in`, accountType: null, plan: null }),
      listModels: async () => [],
      readLimits: () => readLimitsSafely(undefined),
      stop: async () => {
        await new Promise((r) => setTimeout(r, 5))
        events.push(`stop ${spec.kind}`)
      },
    }
  }
  return { registry: { claude: factory, codex: factory }, built }
}

/** startHost on in-memory streams, its dependencies faked except the database. */
function startInProcess(dbPath: string): {
  send: (req: unknown) => Promise<HostResponse>
  exit: ReturnType<typeof vi.fn>
  input: PassThrough
  events: string[]
  built: ProviderSpec[]
} {
  const input = new PassThrough()
  const reader = new FrameReader()
  const waiting = new Map<string, (r: HostResponse) => void>()
  const events: string[] = []
  const exit = vi.fn((code: number) => { events.push(`exit ${code}`) })
  const { registry, built } = fakeRegistry(events)
  const deps: HostDeps = {
    config: {
      claudePath: '/nonexistent/claude', codexPath: '/nonexistent/codex', projectsPaths: [], dbPath,
      authCachePath: '/nonexistent/auth.json', capturesDir: '/nonexistent/captures',
      privateStringsPath: '/nonexistent/private-strings.txt'
    },
    openDb: (path) => openDb(path),
    drivers: registry,
    sleep: async () => {},
    mail: { driver: createFakeMailDriver(), secrets: createFakeSecretStore() },
    input,
    output: {
      write: (frame: Buffer) => {
        for (const msg of reader.push(frame)) {
          const res = msg as HostResponse
          waiting.get(res.requestId)?.(res)
        }
      },
    },
    exit,
  }
  startHost(deps)
  return {
    input,
    exit,
    events,
    built,
    send: (req) => new Promise((ok) => {
      waiting.set((req as { requestId: string }).requestId, ok)
      input.write(encodeMessage(req))
    }),
  }
}

describe('startHost', () => {
  it('answers requests from its input on its output, against the database it opened', async () => {
    const dbPath = join(tempHome(), 'db.sqlite')
    const host = startInProcess(dbPath)
    const res = await host.send(writeReq)
    expect(res).toMatchObject({ requestId: 'w-1', ok: true, result: { firstName: 'Ada' } })
    expect(profileOnDisk(dbPath)).toEqual({ firstName: 'Ada' })

    host.input.end()
    await vi.waitFor(() => expect(host.exit).toHaveBeenCalledWith(0))
  })

  it('before its first request, creates a Provider for each CLI signed in at its config path; builds a driver per Provider at its first AI call, and stops every one before it exits', async () => {
    const host = startInProcess(join(tempHome(), 'db.sqlite'))
    const listed = await host.send({ requestId: 'pl-1', method: 'providers.list', params: {} })
    expect((listed as { result: ProvidersList }).result.providers.map((p) => [p.kind, p.name, p.binaryPath, p.configHome, p.auth])).toEqual([
      ['claude', 'Claude Code', '/nonexistent/claude', '', 'signIn'],
      ['codex', 'Codex', '/nonexistent/codex', '', 'signIn'],
    ])
    // The bootstrap read each kind's account through a driver it then stopped.
    expect(host.built.map((s) => s.kind).sort()).toEqual(['claude', 'codex'])
    expect([...host.events].sort()).toEqual(['stop claude', 'stop codex'])

    // Fact extraction is a structured Task: with both kinds, it runs on Codex.
    await host.send({ requestId: 'fx-0', method: 'facts.extract', params: { cvText: 'Ada Lovelace, ada@example.com' } })
    expect(host.built.slice(2)).toEqual([{ kind: 'codex', binaryPath: '/nonexistent/codex', configHome: '', auth: 'signIn' }])

    host.input.end()
    await vi.waitFor(() => expect(host.exit).toHaveBeenCalledWith(0))
    expect(host.events.slice(2)).toEqual(['stop codex', 'exit 0'])
  })

  it('answers an AI call through its drivers, and a Self-check from their account readings', async () => {
    const host = startInProcess(join(tempHome(), 'db.sqlite'))
    const facts = await host.send({ requestId: 'fx-1', method: 'facts.extract', params: { cvText: 'Ada Lovelace, ada@example.com' } })
    expect(facts).toMatchObject({ ok: true, result: { email: 'ada@example.com' } })
    const check = await host.send(selfCheckReq)
    expect(check).toMatchObject({
      ok: true,
      result: { providers: [
        { kind: 'claude', name: 'Claude Code', installed: true, signedIn: true, detail: 'claude in' },
        { kind: 'codex', name: 'Codex', installed: true, signedIn: true, detail: 'codex in' },
      ] },
    })
  })

  it('stays up on a database from a newer version: the Self-check says why and a write is refused', async () => {
    const dbPath = join(tempHome(), 'db.sqlite')
    newerDb(dbPath)
    const host = startInProcess(dbPath)

    const check = await host.send(selfCheckReq)
    expect(check).toMatchObject({ ok: true, result: { db: { ok: false, path: dbPath } } })
    expect((check as { result: { db: { detail: string } } }).result.db.detail).toMatch(/newer version of the tool/)

    const write = await host.send(writeReq)
    expect(write).toMatchObject({ ok: false, error: { kind: 'db' } })
    expect((write as { error: { message: string } }).error.message).toMatch(/newer version of the tool/)
    expect(profileOnDisk(dbPath)).toEqual({ email: 'ada@example.com' })
    expect(host.exit).not.toHaveBeenCalled()
  })
})

/* ------------------------------------------------ the shipped entry, live */

function spawnEntry(home: string): {
  child: ChildProcessWithoutNullStreams
  request: (req: unknown) => Promise<HostResponse>
} {
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    claudePath: join(home, 'no-claude'), codexPath: join(home, 'no-codex'), dbPath: join(home, 'db.sqlite'),
  }))
  // HOME too: the host log lives under the home directory.
  const child = spawn(process.execPath, [VITE_NODE, ENTRY], {
    cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, JFF_HOME: home, HOME: home },
  })
  children.push(child)
  const reader = new FrameReader()
  const waiting = new Map<string, (r: HostResponse) => void>()
  child.stdout.on('data', (chunk: Buffer) => {
    for (const msg of reader.push(chunk)) {
      const res = msg as HostResponse
      waiting.get(res.requestId)?.(res)
    }
  })
  return {
    child,
    request: (req) => new Promise((ok) => {
      waiting.set((req as { requestId: string }).requestId, ok)
      child.stdin.write(encodeMessage(req))
    }),
  }
}

describe('the Native host process', () => {
  it('stays up on a database from a newer version, answers the Self-check and refuses a write', async () => {
    const home = tempHome()
    const dbPath = join(home, 'db.sqlite')
    newerDb(dbPath)
    const { child, request } = spawnEntry(home)

    const check = await request(selfCheckReq)
    expect(check).toMatchObject({ ok: true, result: { db: { ok: false, path: dbPath } } })
    expect((check as { result: { db: { detail: string } } }).result.db.detail).toMatch(/newer version of the tool/)

    const write = await request(writeReq)
    expect(write).toMatchObject({ ok: false, error: { kind: 'db' } })
    expect(child.exitCode).toBeNull()
    expect(profileOnDisk(dbPath)).toEqual({ email: 'ada@example.com' })

    const exited = new Promise<number | null>((ok) => child.on('exit', ok))
    child.stdin.end()
    expect(await exited).toBe(0)
  }, 60_000)

  it('reads a Claude Code Provider\'s account through the Agent SDK for its Self-check', async () => {
    const { child, request } = spawnEntry(tempHome())
    // An executable that is not Claude Code: the SDK starts it, and it exits
    // before it answers, so the account cannot be read.
    const added = await request({ requestId: 'pa-1', method: 'providers.add', params: { kind: 'claude', name: 'Claude Code', binaryPath: '/usr/bin/false' } })
    expect(added).toMatchObject({ ok: true })

    const check = await request(selfCheckReq)
    expect(check).toMatchObject({ ok: true, result: { providers: [{ kind: 'claude', installed: true, signedIn: false }] } })
    const detail = (check as { result: { providers: { detail: string }[] } }).result.providers[0]!.detail
    expect(detail).toMatch(/could not be read: Claude Code process exited/)

    const exited = new Promise<number | null>((ok) => child.on('exit', ok))
    child.stdin.end()
    expect(await exited).toBe(0)
  }, 60_000)
})
