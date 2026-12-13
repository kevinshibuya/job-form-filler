import type { Provider } from '@jff/shared'
import { log } from '../log.js'
import type { DriverRegistry, ProviderDriver, ProviderSpec } from './driver.js'

/**
 * One live driver per Provider (ticket #127), kept by the Provider's id. The
 * settings page and each Side panel run their own Native host, so the row a
 * driver was built from may have changed in another process: at each AI call
 * and each reading the caller hands the pool the rows as the database holds
 * them now. A changed kind, binary path, config home or sign-in choice stops
 * the old driver and builds a new one; a rename rebuilds nothing; a removed
 * Provider's driver is stopped.
 */
export interface ProviderPool {
  /** Stops the driver of every Provider not among `providers`. */
  sync(providers: readonly Provider[]): Promise<void>
  /** The Provider's live driver, built from its row now when it has none or
   *  its row changed since. */
  driverFor(provider: Provider): Promise<ProviderDriver>
  /** Stops every driver it holds. */
  stopAll(): Promise<void>
}

const specOf = (p: Provider): ProviderSpec => ({ kind: p.kind, binaryPath: p.binaryPath, configHome: p.configHome, auth: p.auth })

const sameSpec = (a: ProviderSpec, b: ProviderSpec): boolean =>
  a.kind === b.kind && a.binaryPath === b.binaryPath && a.configHome === b.configHome && a.auth === b.auth

async function stopQuietly(id: number, driver: ProviderDriver): Promise<void> {
  try { await driver.stop() } catch (e) { log('warn', 'a driver did not stop cleanly', { provider: id, message: String(e) }) }
}

export function createProviderPool(registry: DriverRegistry): ProviderPool {
  const live = new Map<number, { spec: ProviderSpec; driver: ProviderDriver }>()

  const drop = async (id: number): Promise<void> => {
    const held = live.get(id)
    if (held === undefined) return
    live.delete(id)
    await stopQuietly(id, held.driver)
  }

  return {
    async sync(providers) {
      const ids = new Set(providers.map((p) => p.id))
      await Promise.all([...live.keys()].filter((id) => !ids.has(id)).map(drop))
    },
    async driverFor(provider) {
      const spec = specOf(provider)
      const held = live.get(provider.id)
      if (held !== undefined && sameSpec(held.spec, spec)) return held.driver
      if (held !== undefined) {
        log('info', 'a Provider changed: its driver is rebuilt', { provider: provider.id })
        await drop(provider.id)
      }
      const driver = registry[spec.kind](spec)
      live.set(provider.id, { spec, driver })
      return driver
    },
    async stopAll() {
      await Promise.all([...live.keys()].map(drop))
    },
  }
}
