import type { SelfCheck } from '@jff/shared'
import type { AccountReading, ProviderDriver, ProviderKind } from './ai/driver.js'

export interface SelfCheckDeps {
  claudePath: string
  codexPath: string
  dbPath: string
  dbOk: () => boolean
  /** Set when the host refused the database (a file from a newer version of
   *  the tool): the reason, reported as the db check's detail. */
  dbRefusal?: string
  /** The driver of each kind; the Self-check reads only their accounts. */
  drivers: Readonly<Record<ProviderKind, Pick<ProviderDriver, 'readAccount'>>>
}

/** A reading that failed outright says so instead of failing the Self-check. */
async function readAccount(driver: Pick<ProviderDriver, 'readAccount'>): Promise<AccountReading> {
  try {
    return await driver.readAccount()
  } catch (e) {
    return { installed: false, signedIn: false, detail: e instanceof Error ? e.message : String(e), accountType: null, plan: null }
  }
}

/** Today's two per-CLI fields, from one kind's account reading. */
function cliFields(kind: ProviderKind, path: string, a: AccountReading): { cli: SelfCheck['claude']; auth: SelfCheck['auth'] } {
  return {
    cli: { ok: a.installed, path, detail: a.installed ? 'found' : `${kind} CLI not found at the configured path` },
    auth: { ok: a.signedIn, detail: a.detail },
  }
}

export async function selfCheck(deps: SelfCheckDeps): Promise<SelfCheck> {
  const major = Number(process.version.replace(/^v/, '').split('.')[0])
  const node = { ok: Number.isFinite(major) && major >= 20, version: process.version }

  // Both readings may be real CLI round-trips and the host handles requests
  // serially, so running them in sequence puts the panel's first scan behind
  // two of them. They are independent; run them together.
  const [claudeAccount, codexAccount] = await Promise.all([readAccount(deps.drivers.claude), readAccount(deps.drivers.codex)])
  const claude = cliFields('claude', deps.claudePath, claudeAccount)
  const codex = cliFields('codex', deps.codexPath, codexAccount)

  const db = deps.dbRefusal === undefined
    ? { ok: deps.dbOk(), path: deps.dbPath }
    : { ok: false, path: deps.dbPath, detail: deps.dbRefusal }
  return { node, claude: claude.cli, auth: claude.auth, codex: codex.cli, codexAuth: codex.auth, db }
}
