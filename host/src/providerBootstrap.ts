import type Database from 'better-sqlite3'
import { PROVIDER_KINDS, type Provider, type ProviderKind } from '@jff/shared'
import type { AccountReading, DriverRegistry } from './ai/driver.js'
import { createBootstrapProviders, providersBootstrapped, type NewProvider } from './db/providers.js'
import { log } from './log.js'

/** The name a bootstrapped Provider gets; the user may rename it. */
export const BOOTSTRAP_NAMES: Readonly<Record<ProviderKind, string>> = { claude: 'Claude Code', codex: 'Codex' }

/** One kind's account, read through a driver built at its bootstrap path and
 *  stopped after. A reading that throws counts as not installed. */
async function readAt(registry: DriverRegistry, kind: ProviderKind, binaryPath: string): Promise<AccountReading> {
  const driver = registry[kind]({ kind, binaryPath, configHome: '', auth: 'signIn' })
  try {
    return await driver.readAccount()
  } catch (e) {
    return { installed: false, signedIn: false, detail: e instanceof Error ? e.message : String(e), accountType: null, plan: null }
  } finally {
    try { await driver.stop() } catch { /* a reading driver that will not stop is not the bootstrap's failure */ }
  }
}

/**
 * The first start after Providers landed (ticket #127): one Provider for each
 * kind whose CLI is installed and signed in at its bootstrap path in
 * `config.json`. A CLI installed and signed out gets none, because it would
 * take the structured Tasks' defaults and fail them; the log names it, and the
 * user adds it in settings once it is signed in. This runs once per database:
 * the marker it leaves keeps a user who removed every Provider from getting
 * them back, and it is checked again inside the transaction that writes.
 */
export async function bootstrapProviders(
  db: Database.Database,
  registry: DriverRegistry,
  paths: Readonly<Record<ProviderKind, string>>,
): Promise<Provider[]> {
  if (providersBootstrapped(db)) return []
  const readings = await Promise.all(PROVIDER_KINDS.map((kind) => readAt(registry, kind, paths[kind])))
  const found: NewProvider[] = []
  PROVIDER_KINDS.forEach((kind, i) => {
    const reading = readings[i]!
    if (reading.installed && reading.signedIn) {
      found.push({ kind, name: BOOTSTRAP_NAMES[kind], binaryPath: paths[kind], configHome: '', auth: 'signIn' })
      return
    }
    const why = reading.installed ? 'it is not signed in' : 'it was not found'
    log('warn', `first start: no Provider for the ${kind} CLI, because ${why}; add it in settings once it is signed in`, {
      kind, binaryPath: paths[kind], detail: reading.detail,
    })
  })
  const created = createBootstrapProviders(db, found)
  if (created.length > 0) log('info', 'first start: Providers created', { providers: created.map((p) => ({ id: p.id, kind: p.kind })) })
  return created
}
