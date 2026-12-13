import type { SelfCheck } from '@jff/shared'
import type { AccountReading, ProviderDriver, ProviderKind } from './ai/driver.js'

export interface SelfCheckDeps {
  /** The binary path of each kind's Provider, or its bootstrap path when it has none. */
  claudePath: string
  codexPath: string
  dbPath: string
  dbOk: () => boolean
  /** Set when the host refused the database (a file from a newer version of
   *  the tool): the reason, reported as the db check's detail. */
  dbRefusal?: string
  /** The driver of each kind's first Provider, or null when the kind has no
   *  Provider. The Self-check reads only their accounts. Until the Self-check
   *  reports each Provider (spec #120, decision 57), it keeps today's per-CLI
   *  fields. */
  drivers: Readonly<Record<ProviderKind, Pick<ProviderDriver, 'readAccount'> | null>>
}

/** A reading that failed outright says so instead of failing the Self-check. */
async function readAccount(kind: ProviderKind, driver: Pick<ProviderDriver, 'readAccount'> | null): Promise<AccountReading> {
  if (driver === null) {
    return { installed: false, signedIn: false, detail: `no ${kind} Provider: add one in settings`, accountType: null, plan: null }
  }
  try {
    return await driver.readAccount()
  } catch (e) {
    return { installed: false, signedIn: false, detail: e instanceof Error ? e.message : String(e), accountType: null, plan: null }
  }
}

/** Today's two per-CLI fields, from one kind's account reading. */
function cliFields(kind: ProviderKind, path: string, a: AccountReading, hasProvider: boolean): { cli: SelfCheck['claude']; auth: SelfCheck['auth'] } {
  const missing = hasProvider ? `${kind} CLI not found at the configured path` : a.detail
  return {
    cli: { ok: a.installed, path, detail: a.installed ? 'found' : missing },
    auth: { ok: a.signedIn, detail: a.detail },
  }
}

export async function selfCheck(deps: SelfCheckDeps): Promise<SelfCheck> {
  const major = Number(process.version.replace(/^v/, '').split('.')[0])
  const node = { ok: Number.isFinite(major) && major >= 20, version: process.version }

  // Both readings may be real CLI round-trips and the host handles requests
  // serially, so running them in sequence puts the panel's first scan behind
  // two of them. They are independent; run them together.
  const [claudeAccount, codexAccount] = await Promise.all([readAccount('claude', deps.drivers.claude), readAccount('codex', deps.drivers.codex)])
  const claude = cliFields('claude', deps.claudePath, claudeAccount, deps.drivers.claude !== null)
  const codex = cliFields('codex', deps.codexPath, codexAccount, deps.drivers.codex !== null)

  const db = deps.dbRefusal === undefined
    ? { ok: deps.dbOk(), path: deps.dbPath }
    : { ok: false, path: deps.dbPath, detail: deps.dbRefusal }
  return { node, claude: claude.cli, auth: claude.auth, codex: codex.cli, codexAuth: codex.auth, db }
}
