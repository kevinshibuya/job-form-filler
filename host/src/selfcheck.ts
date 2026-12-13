import type Database from 'better-sqlite3'
import type { Provider, SelfCheck, SelfCheckProvider } from '@jff/shared'
import type { AccountReading, ProviderDriver } from './ai/driver.js'
import type { ProviderPool } from './ai/providerPool.js'
import { listProviders } from './db/providers.js'

/**
 * How long the Self-check waits for one Provider's account reading. The real
 * drivers read the account for free; a temporary driver's reading is still
 * the sign-in probe, a model call whose own budget is 180s (tempDrivers.ts).
 * The bound matches it so a slow probe on a loaded machine is not reported as
 * broken; it is there for a reading that never answers.
 */
export const ACCOUNT_READING_TIMEOUT_MS = 180_000

/** One Provider and the driver its account is read through. */
export interface ProviderUnderCheck {
  provider: Pick<Provider, 'id' | 'name' | 'kind'>
  driver: Pick<ProviderDriver, 'readAccount'>
}

export interface SelfCheckDeps {
  dbPath: string
  dbOk: () => boolean
  /** Set when the host refused the database (a file from a newer version of
   *  the tool): the reason, reported as the db check's detail. */
  dbRefusal?: string
  /** Every Provider, in the order they were created. */
  providers: readonly ProviderUnderCheck[]
  /** The bound on each account reading. Absent: ACCOUNT_READING_TIMEOUT_MS. */
  timeoutMs?: number
}

const notWorking = (detail: string): AccountReading =>
  ({ installed: false, signedIn: false, detail, accountType: null, plan: null })

/** One account reading, bounded: one that throws or does not answer in time
 *  says so instead of failing the Self-check. */
async function readBounded(driver: ProviderUnderCheck['driver'], timeoutMs: number): Promise<AccountReading> {
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<AccountReading>((done) => { timer = setTimeout(() => done(notWorking('timed out')), timeoutMs) })
  try {
    return await Promise.race([
      driver.readAccount().catch((e: unknown) => notWorking(e instanceof Error ? e.message : String(e))),
      timedOut,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The Self-check (spec #120, decision 57): the Node version, the database,
 * and each Provider as its account reading finds it. It asks for no AI call.
 * The readings run together, since the host answers requests one at a time
 * and the panel's first Scan waits behind this one.
 */
export async function selfCheck(deps: SelfCheckDeps): Promise<SelfCheck> {
  const major = Number(process.version.replace(/^v/, '').split('.')[0])
  const node = { ok: Number.isFinite(major) && major >= 20, version: process.version }

  const timeoutMs = deps.timeoutMs ?? ACCOUNT_READING_TIMEOUT_MS
  const providers = await Promise.all(deps.providers.map(async ({ provider, driver }): Promise<SelfCheckProvider> => {
    const a = await readBounded(driver, timeoutMs)
    return {
      id: provider.id, name: provider.name, kind: provider.kind,
      installed: a.installed, signedIn: a.signedIn, detail: a.detail, accountType: a.accountType, plan: a.plan,
    }
  }))

  const db = deps.dbRefusal === undefined
    ? { ok: deps.dbOk(), path: deps.dbPath }
    : { ok: false, path: deps.dbPath, detail: deps.dbRefusal }
  return { node, db, providers }
}

export interface HostSelfCheckOpts {
  db: Database.Database
  pool: ProviderPool
  dbPath: string
  dbRefusal?: string
  timeoutMs?: number
}

/**
 * The Native host's Self-check: the Providers as the database holds them now,
 * each read through its live driver, after the drivers of removed Providers
 * are stopped. A database that cannot be read (one a newer version wrote) has
 * no Providers to report.
 */
export function createSelfCheck(opts: HostSelfCheckOpts): () => Promise<SelfCheck> {
  const { db, pool } = opts
  return async () => {
    let rows: Provider[]
    try { rows = listProviders(db) } catch { rows = [] }
    await pool.sync(rows)
    const providers = await Promise.all(rows.map(async (provider) => ({ provider, driver: await pool.driverFor(provider) })))
    return selfCheck({
      providers,
      dbPath: opts.dbPath,
      dbOk: () => { try { db.prepare('SELECT 1').get(); return true } catch { return false } },
      ...(opts.dbRefusal === undefined ? {} : { dbRefusal: opts.dbRefusal }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    })
  }
}
