import type Database from 'better-sqlite3'
import type { HostResponse, Provider } from '@jff/shared'
import { createAiCaller, type SleepFn } from './ai/aiCaller.js'
import { PROVIDER_KINDS, type DriverRegistry, type ProviderDriver, type ProviderKind } from './ai/driver.js'
import { createProviderPool, type ProviderPool } from './ai/providerPool.js'
import type { HostConfig } from './config.js'
import { DatabaseTooNew } from './db/migrations.js'
import { listProviders } from './db/providers.js'
import { openDbReadOnly } from './db/repos.js'
import { encodeMessage, FrameReader, MessageTooLarge } from './framing.js'
import { handleRaw, type HandlerDeps } from './handlers.js'
import { log } from './log.js'
import type { MailAccountDriver } from './mail/account.js'
import { createMailRequests } from './mail/requests.js'
import type { SecretStore } from './mail/secretStore.js'
import { bootstrapProviders } from './providerBootstrap.js'
import { createProviderRouter } from './providerDefaults.js'
import { selfCheck } from './selfcheck.js'

/** Everything the Native host runs on. The shipped entry (index.ts) builds the
 *  real ones; a test passes its own. */
export interface HostDeps {
  config: HostConfig
  /** Opens the database at a path, migrated. Throws DatabaseTooNew for a file
   *  a newer version of the tool wrote. */
  openDb: (path: string) => Database.Database
  /** Each kind of Provider to the factory of its driver: the Native host
   *  builds one driver per Provider from its row. The shipped entry passes
   *  the real registry; a test, and the test-only entry, pass their own. */
  drivers: DriverRegistry
  /** The AI caller's wait before a retry. Absent, a real timer. */
  sleep?: SleepFn
  /** The Mail account: its driver and where its secrets live. The shipped
   *  entry passes the Gmail driver and the Keychain; a test passes fakes. */
  mail: { driver: MailAccountDriver; secrets: SecretStore }
  /** Native messaging frames in. */
  input: NodeJS.ReadableStream
  /** Native messaging frames out, and nothing else. */
  output: { write: (frame: Buffer) => unknown }
  exit: (code: number) => void
}

/**
 * Opens the database, then answers each frame on `input` with one on `output`,
 * one request at a time, until `input` ends. A database a newer version of the
 * tool wrote is refused, and the host stays up: the Self-check says why and
 * every other request answers the same reason, so the Side panel shows it
 * instead of an unreachable Native host.
 */
export function startHost(deps: HostDeps): void {
  const { config, output } = deps
  const { db, refusal } = openOrRefuse(deps.openDb, config.dbPath)
  const pool = createProviderPool(deps.drivers)
  const bootstrapPaths: Record<ProviderKind, string> = { claude: config.claudePath, codex: config.codexPath }

  const handlerDeps: HandlerDeps = {
    db, config,
    ai: createAiCaller({ route: createProviderRouter(db, pool), ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }) }),
    pool,
    mail: createMailRequests(deps.mail),
    ...(refusal === undefined ? {} : { dbRefusal: refusal }),
    selfCheckFn: async () => {
      const first = await firstOfEachKind(db, pool)
      return selfCheck({
        drivers: { claude: first.claude?.driver ?? null, codex: first.codex?.driver ?? null },
        claudePath: first.claude?.provider.binaryPath ?? bootstrapPaths.claude,
        codexPath: first.codex?.provider.binaryPath ?? bootstrapPaths.codex,
        dbPath: config.dbPath,
        dbOk: () => { try { db.prepare('SELECT 1').get(); return true } catch { return false } },
        ...(refusal === undefined ? {} : { dbRefusal: refusal }),
      })
    },
  }

  const write = (res: HostResponse): void => {
    try {
      output.write(encodeMessage(res))
    } catch (e) {
      if (e instanceof MessageTooLarge) {
        output.write(encodeMessage({
          requestId: res.requestId, ok: false,
          error: { kind: 'process', message: 'response exceeded the 1MB cap; this method must paginate' },
        } satisfies HostResponse))
        return
      }
      log('error', 'failed to write response', { message: String(e) })
    }
  }

  const reader = new FrameReader()
  // Serialize handling so SQLite never sees concurrent writers from one port.
  // The first start's Provider bootstrap goes first: no request is answered
  // before it. A refused database is never written, so it gets none.
  let queue: Promise<void> = refusal !== undefined ? Promise.resolve() : bootstrapProviders(db, deps.drivers, bootstrapPaths)
    .then(() => {}, (e: unknown) => { log('error', 'the Provider bootstrap failed', { message: String(e) }) })

  deps.input.on('data', (chunk: Buffer) => {
    for (const raw of reader.push(chunk)) {
      queue = queue.then(async () => { write(await handleRaw(handlerDeps, raw)) })
    }
  })
  // Nobody is left to answer: every driver is stopped, which ends any call in
  // hand, and then the process exits.
  deps.input.on('end', () => {
    log('info', 'stdin closed, exiting')
    void pool.stopAll().finally(() => deps.exit(0))
  })
  log('info', 'host started', { dbPath: config.dbPath, refused: refusal !== undefined })
}

/**
 * Each kind's first Provider and its live driver, read from the database now,
 * after the drivers of removed Providers are stopped. A database that cannot
 * be read (one a newer version wrote) has none.
 */
async function firstOfEachKind(
  db: Database.Database, pool: ProviderPool,
): Promise<Partial<Record<ProviderKind, { provider: Provider; driver: ProviderDriver }>>> {
  let providers: Provider[]
  try { providers = listProviders(db) } catch { providers = [] }
  await pool.sync(providers)
  const out: Partial<Record<ProviderKind, { provider: Provider; driver: ProviderDriver }>> = {}
  for (const kind of PROVIDER_KINDS) {
    const provider = providers.find((p) => p.kind === kind)
    if (provider !== undefined) out[kind] = { provider, driver: await pool.driverFor(provider) }
  }
  return out
}

function openOrRefuse(
  open: HostDeps['openDb'],
  path: string,
): { db: Database.Database; refusal?: string } {
  try {
    return { db: open(path) }
  } catch (e) {
    if (!(e instanceof DatabaseTooNew)) throw e
    log('error', 'database refused', { path, found: e.found, known: e.known })
    return { db: openDbReadOnly(path), refusal: e.message }
  }
}
