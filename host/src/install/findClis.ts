import type { ProviderKind } from '@jff/shared'

/*
 * The installer's CLI check (spec #120, decision 17; ticket #127): one CLI is
 * enough. The installer writes the path of each CLI it found to `config.json`
 * as that kind's bootstrap path, and the first start creates a Provider for
 * each one installed and signed in there.
 */

/** A CLI's path on this machine, or null when it is not found. */
export type CliLookup = (name: ProviderKind) => string | null

/** Each CLI's lookup through `command`: what it prints, trimmed; null for
 *  nothing printed or a failed command. */
export function shellLookup(exec: (command: string) => string): CliLookup {
  return (name) => {
    try {
      const out = exec(`command -v ${name}`).trim()
      return out === '' ? null : out
    } catch {
      return null
    }
  }
}

export function findClis(lookup: CliLookup): Record<ProviderKind, string | null> {
  return { claude: lookup('claude'), codex: lookup('codex') }
}

export interface CliCheck {
  /** 0 with at least one CLI found, 1 with neither. */
  exitCode: 0 | 1
  /** The `config.json` keys for the CLIs found; a CLI not found writes none. */
  paths: { claudePath?: string; codexPath?: string }
  /** One line per CLI not found, when the other was. */
  notes: string[]
  /** Why the installer stops, with neither found. */
  error: string | null
}

const PROVIDER_NAMES: Record<ProviderKind, string> = { claude: 'Claude Code', codex: 'Codex' }

export function checkClis(found: Record<ProviderKind, string | null>): CliCheck {
  if (found.claude === null && found.codex === null) {
    return {
      exitCode: 1, paths: {}, notes: [],
      error: 'Neither the `claude` nor the `codex` CLI was found on PATH. Install at least one and sign in to it, then re-run this script.',
    }
  }
  const paths: CliCheck['paths'] = {}
  const notes: string[] = []
  for (const kind of ['claude', 'codex'] as const) {
    const path = found[kind]
    if (path === null) {
      notes.push(`The \`${kind}\` CLI was not found on PATH, so no ${PROVIDER_NAMES[kind]} Provider is created. One CLI is enough; to add this one later, install it, sign in, and add it in settings.`)
      continue
    }
    if (kind === 'claude') paths.claudePath = path
    else paths.codexPath = path
  }
  return { exitCode: 0, paths, notes, error: null }
}
