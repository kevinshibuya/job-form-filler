import type Database from 'better-sqlite3'
import type { LimitsList, LimitWindows, Provider } from '@jff/shared'
import type { ProviderPool } from './ai/providerPool.js'
import { listProviders } from './db/providers.js'

/**
 * How long `limits.list` waits for one Provider's Limit windows. The real
 * drivers read them with a control request, not a model turn, so a reading
 * that has not answered by then is not going to. The Native host answers one
 * request at a time, so this is also the longest a Scan can wait behind it.
 */
export const LIMITS_READING_TIMEOUT_MS = 15_000

const unavailable = (reason: string): LimitWindows => ({ available: false, reason })

/** One Provider's reading, bounded: one that throws, or does not answer in
 *  time, is that Provider's unavailable. */
async function readBounded(pool: ProviderPool, provider: Provider, timeoutMs: number): Promise<LimitWindows> {
  // An API key has no subscription allowance: nothing is read (spec #120, decision 55).
  if (provider.auth === 'apiKey') return unavailable('an API key has no Limit windows')
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<LimitWindows>((done) => { timer = setTimeout(() => done(unavailable('timed out')), timeoutMs) })
  const reading = (async () => (await pool.driverFor(provider)).readLimits())()
    .catch((e: unknown) => unavailable(`the Limit windows could not be read: ${e instanceof Error ? e.message : String(e)}`))
  try {
    return await Promise.race([reading, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Every Provider's Limit windows (ticket #134), read together, in the order
 * the Providers were created. It is never part of an AI call's path, and no
 * Provider's failure fails the request.
 */
export async function readAllLimits(db: Database.Database, pool: ProviderPool, timeoutMs = LIMITS_READING_TIMEOUT_MS): Promise<LimitsList> {
  const providers = listProviders(db)
  await pool.sync(providers)
  return {
    providers: await Promise.all(providers.map(async (p) => ({
      id: p.id, name: p.name, kind: p.kind, limits: await readBounded(pool, p, timeoutMs),
    }))),
  }
}
