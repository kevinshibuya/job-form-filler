import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { ClaudeError, createClaudeRunner, type CallOpts, type ClaudeRunner } from '../llm/claudeCli.js'
import { CodexError, createCodexRunner, type CodexRunner } from '../llm/codexCli.js'
import { log } from '../log.js'
import {
  AiCallError, UNKNOWN_USAGE,
  readLimitsSafely, type AccountReading, type DriverRegistry, type ProviderDriver, type ProviderKind, type ProviderSpec,
} from './driver.js'

/**
 * The two temporary drivers (spec #120): each wraps one of the existing
 * one-shot runners, called with its own retry turned off, since the AI caller
 * owns the retry now. They emit no text, report unknown Usage and the
 * requested model as the one that served, list no models, and report Limit
 * windows as unavailable. The Claude runner's single re-ask after an unusable
 * reply stays inside it and counts as one attempt; it re-asks for a reply
 * with no JSON in it, since the reply schema is the AI caller's to check.
 * Both go when the real drivers land.
 */

/** The sign-in probes' models: each driver's own, never a Task's. */
const CLAUDE_PROBE_MODEL = 'claude-opus-5-5'
const CODEX_PROBE_MODEL = 'gpt-6-luna'

const AUTH_CACHE_TTL_MS = 12 * 60 * 60 * 1000

/**
 * A sign-in probe asks for `{"ok":true}` and nothing else, so it needs nothing
 * like a real call's budget — but only the BANNER waits on it (the auto-scan
 * gate is bounded separately by HOST_WAIT_MS), and a probe killed early reports
 * a signed-in CLI as broken. A wrong red banner costs more than a late neutral
 * one, so the budget is generous and the saving comes from the single attempt:
 * worst case 180s, against the 482s a retried 240s spawn costs. Measured on
 * this machine: 15-20s idle, over 60s at load 12.
 */
const PROBE_OPTS = { timeoutMs: 180_000, retryTransient: false } as const

const PROBE_DETAIL_MAX = 200

/**
 * A failed probe's detail is rendered verbatim in the panel banner, and a
 * signed-out codex prints a page of websocket retries before it gives up. Keep
 * the last ERROR line — the one that says what actually failed — and cap it.
 * Callers log the full text first, so nothing is lost.
 */
export function summariseProbeFailure(raw: string): string {
  const lines = raw.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
  const errors = lines.filter((l) => /^ERROR:/i.test(l))
  const line = (errors.at(-1) ?? lines.at(-1) ?? 'the probe failed with no output')
    .replace(/^ERROR:\s*/i, '')
    .replace(/\s+/g, ' ')
  return line.length > PROBE_DETAIL_MAX ? `${line.slice(0, PROBE_DETAIL_MAX - 1)}…` : line
}

export interface AuthCacheEntry { ok: boolean; detail: string; at: string }
/** One entry per vendor. A legacy flat file (an AuthCacheEntry at the top
 *  level) is read as the claude entry. */
export interface AuthCacheFile { claude?: AuthCacheEntry; codex?: AuthCacheEntry }

/** What a temporary driver's account reading touches outside the process. */
export interface TempAccountIo {
  fileExists: (p: string) => boolean
  readAuthCache: () => AuthCacheFile | null
  /** Writes one vendor's entry and keeps the other's. */
  writeAuthEntry: (kind: ProviderKind, entry: AuthCacheEntry) => void
  now: () => Date
}

export type ProbeResult = { ok: boolean; detail: string }

/** One tiny real call: the only reliable signal that `claude` is logged in. */
export function probeClaudeSignIn(runner: ClaudeRunner): () => Promise<ProbeResult> {
  return async () => {
    try {
      await runner.complete('Reply with exactly {"ok":true}.', z.object({ ok: z.boolean() }), { model: CLAUDE_PROBE_MODEL, ...PROBE_OPTS })
      return { ok: true, detail: 'logged in' }
    } catch (e) {
      if (e instanceof ClaudeError && e.kind === 'not_authed') return { ok: false, detail: 'claude CLI is not logged in. Run `claude` once in a terminal.' }
      if (e instanceof ClaudeError && e.kind === 'rate_limit') return { ok: true, detail: 'logged in (rate limited right now)' }
      const raw = e instanceof Error ? e.message : String(e)
      log('warn', 'claude sign-in probe failed', { detail: raw })
      return { ok: false, detail: summariseProbeFailure(raw) }
    }
  }
}

/** The codex twin of probeClaudeSignIn. */
export function probeCodexSignIn(runner: CodexRunner): () => Promise<ProbeResult> {
  return async () => {
    try {
      await runner.complete('Reply with exactly {"ok":true}.', z.object({ ok: z.boolean() }), { model: CODEX_PROBE_MODEL, ...PROBE_OPTS })
      return { ok: true, detail: 'logged in' }
    } catch (e) {
      if (e instanceof CodexError && e.kind === 'not_authed') return { ok: false, detail: 'codex CLI is not logged in. Run `codex login` in a terminal.' }
      if (e instanceof CodexError && e.kind === 'rate_limit') return { ok: true, detail: 'logged in (rate limited right now)' }
      const raw = e instanceof Error ? e.message : String(e)
      log('warn', 'codex sign-in probe failed', { detail: raw })
      return { ok: false, detail: summariseProbeFailure(raw) }
    }
  }
}

/**
 * Today's check, as an account reading: the binary exists at its path, and the
 * sign-in probe passes, its success cached for 12 hours. A failure is never
 * cached: the user may sign in a second later.
 */
export function cachedProbeAccount(
  kind: ProviderKind, binaryPath: string, io: TempAccountIo, probe: () => Promise<ProbeResult>,
): () => Promise<AccountReading> {
  const reading = (installed: boolean, r: ProbeResult): AccountReading =>
    ({ installed, signedIn: r.ok, detail: r.detail, accountType: null, plan: null })
  return async () => {
    if (!io.fileExists(binaryPath)) return reading(false, { ok: false, detail: `not checked (${kind} CLI missing)` })
    const cached = io.readAuthCache()?.[kind]
    if (cached !== undefined && io.now().getTime() - new Date(cached.at).getTime() < AUTH_CACHE_TTL_MS) {
      return reading(true, cached)
    }
    const result = await probe()
    if (result.ok) io.writeAuthEntry(kind, { ...result, at: io.now().toISOString() })
    return reading(true, result)
  }
}

const ANY_JSON = z.unknown()

/** A runner with the shape both one-shot runners share. */
type OneShotRunner = ClaudeRunner | CodexRunner

/** One driver around one runner: one call of the runner is one attempt. */
function wrapRunner(runner: OneShotRunner, readAccount: () => Promise<AccountReading>): ProviderDriver {
  return {
    async run(req) {
      const started = Date.now()
      const opts: CallOpts = { model: req.model, retryTransient: false, ...(req.timeoutMs === null ? {} : { timeoutMs: req.timeoutMs }) }
      try {
        // The one-shot CLIs hold no reply to a schema: the runner finds the
        // JSON, and the AI caller checks it against the Task's schema.
        const reply = await runner.complete(req.prompt, ANY_JSON, opts)
        return { reply, model: req.model, usage: UNKNOWN_USAGE, durationMs: Date.now() - started }
      } catch (e) {
        if (e instanceof ClaudeError || e instanceof CodexError) throw new AiCallError(e.kind, e.message)
        throw e
      }
    },
    readAccount,
    listModels: async () => [],
    readLimits: () => readLimitsSafely(undefined),
    // The runners' processes are one per call and die with it.
    stop: async () => {},
  }
}

export interface TempDriverOpts {
  io: TempAccountIo
  /** The runner to wrap; absent, the one-shot runner at the spec's binary. */
  runner?: OneShotRunner
}

export function createTempClaudeDriver(spec: ProviderSpec, opts: TempDriverOpts): ProviderDriver {
  const runner = opts.runner ?? createClaudeRunner({ claudePath: spec.binaryPath })
  return wrapRunner(runner, cachedProbeAccount('claude', spec.binaryPath, opts.io, probeClaudeSignIn(runner)))
}

export function createTempCodexDriver(spec: ProviderSpec, opts: TempDriverOpts): ProviderDriver {
  const runner = opts.runner ?? createCodexRunner({ codexPath: spec.binaryPath })
  return wrapRunner(runner, cachedProbeAccount('codex', spec.binaryPath, opts.io, probeCodexSignIn(runner)))
}

/** The shipped registry: a temporary driver for each kind. */
export function tempRegistry(io: TempAccountIo): DriverRegistry {
  return {
    claude: (spec) => createTempClaudeDriver(spec, { io }),
    codex: (spec) => createTempCodexDriver(spec, { io }),
  }
}

/* --------------------------------------------------------- real IO wiring */

function readCacheFile(path: string): AuthCacheFile | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof raw !== 'object' || raw === null) return null
    // A legacy flat entry (ok + at at the top level) is the claude one.
    const flat = raw as Partial<AuthCacheEntry>
    if (typeof flat.ok === 'boolean' && typeof flat.at === 'string') return { claude: flat as AuthCacheEntry }
    return raw as AuthCacheFile
  } catch { return null }
}

/**
 * The sign-in cache file. Each write reads the file and keeps the other
 * vendor's entry; read and write are synchronous, so two account readings run
 * together cannot drop each other's entry.
 */
export function realAuthCache(path: string): Pick<TempAccountIo, 'readAuthCache' | 'writeAuthEntry'> {
  return {
    readAuthCache: () => readCacheFile(path),
    writeAuthEntry: (kind, entry) => {
      try {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, JSON.stringify({ ...readCacheFile(path), [kind]: entry }))
      } catch { /* best effort */ }
    },
  }
}

/** The shipped account IO for the temporary drivers. */
export function realTempAccountIo(authCachePath: string): TempAccountIo {
  return { fileExists: (p) => existsSync(p), now: () => new Date(), ...realAuthCache(authCachePath) }
}
