import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { log } from './log.js'

/**
 * What `config.json` holds (ticket #127): the bootstrap path of each CLI, the
 * project notes paths and the database path. The Providers themselves live in
 * the database; a bootstrap path is where the first start looks for a CLI, and
 * what the settings form starts from.
 */
export interface HostConfig {
  /** The Claude Code CLI's bootstrap path. */
  claudePath: string
  /** The Codex CLI's bootstrap path. */
  codexPath: string
  /** B2c: absolute paths to local project notes read into the generation
   *  prompt (capped; missing/unreadable paths skipped silently). */
  projectsPaths: string[]
  dbPath: string
  authCachePath: string
  /** Where accepted Captures are written (spec #41). Not overridable from
   *  config.json: a Capture stays in the app directory. */
  capturesDir: string
  /** The private-strings file a Capture is cleaned against; the guard's own
   *  file. Absent means nothing of the user's to replace. */
  privateStringsPath: string
}

// JFF_HOME lets the e2e harness point a host process at a throwaway directory.
export const HOME_DIR = process.env.JFF_HOME ?? join(homedir(), '.job-form-filler')

export function loadConfig(): HostConfig {
  const defaults: HostConfig = {
    claudePath: 'claude',
    codexPath: 'codex',
    projectsPaths: [],
    dbPath: join(HOME_DIR, 'db.sqlite'),
    authCachePath: join(HOME_DIR, 'authcheck.json'),
    capturesDir: join(HOME_DIR, 'captures'),
    // The same file, and the same override, the guard reads (scripts/check-private.mjs).
    privateStringsPath: process.env.JFF_PRIVATE_STRINGS ?? join(HOME_DIR, 'private-strings.txt'),
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(join(HOME_DIR, 'config.json'), 'utf8'))
    const cfg = raw as (Partial<HostConfig> & { models?: unknown }) | null
    // Model overrides no longer name a Provider (spec #120): a Task runs on
    // its Model assignment, and the old entry is not carried over.
    if (cfg?.models !== undefined) {
      log('warn', 'config.json: the models entry is ignored; a Task runs on the Providers in settings', { file: join(HOME_DIR, 'config.json') })
    }
    return {
      claudePath: typeof cfg?.claudePath === 'string' ? cfg.claudePath : defaults.claudePath,
      codexPath: typeof cfg?.codexPath === 'string' ? cfg.codexPath : defaults.codexPath,
      projectsPaths: Array.isArray(cfg?.projectsPaths)
        ? cfg.projectsPaths.filter((p): p is string => typeof p === 'string')
        : defaults.projectsPaths,
      dbPath: typeof cfg?.dbPath === 'string' ? cfg.dbPath : defaults.dbPath,
      authCachePath: defaults.authCachePath,
      capturesDir: defaults.capturesDir,
      privateStringsPath: defaults.privateStringsPath,
    }
  } catch {
    return defaults
  }
}
