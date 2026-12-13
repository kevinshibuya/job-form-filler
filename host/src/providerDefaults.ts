import type Database from 'better-sqlite3'
import type { Provider, Task } from '@jff/shared'
import type { Route, Router } from './ai/aiCaller.js'
import { AiCallError, UNKNOWN_USAGE } from './ai/driver.js'
import type { ProviderPool } from './ai/providerPool.js'
import { listProviders } from './db/providers.js'

/*
 * Defaults (spec #120, decision 19; ticket #127): the Provider, model and
 * effort a Task runs on, worked out from the Providers that exist at the time
 * of the AI call. Whether a Provider is signed in right now plays no part: a
 * Task whose Provider is signed out fails with it, and never moves (ADR 0011).
 */

/** The two writers. Every other Task is a structured Task. */
const WRITERS: ReadonlySet<Task> = new Set<Task>(['generate', 'applicationEmail'])

export const CLAUDE_WRITER_MODEL = 'claude-opus-5-5'
export const CLAUDE_STRUCTURED_MODEL = 'claude-sonnet-5-5'
export const CODEX_MODEL = 'gpt-6.2-sol'

export interface Assignment<P> {
  provider: P
  model: string
  /** null: the model's own default effort. A default names none. */
  effort: string | null
}

/**
 * A Task's default on the Providers given, in any order:
 * - both kinds: the structured Tasks on gpt-6.2-sol, the writers on claude-opus-5-5;
 * - Claude Code only: the structured Tasks on claude-sonnet-5-5, the writers on claude-opus-5-5;
 * - Codex only: gpt-6.2-sol everywhere.
 * Of two Providers of the kind a default needs, the one created first. Null
 * when there is no Provider.
 */
export function defaultAssignment<P extends Pick<Provider, 'id' | 'kind'>>(task: Task, providers: readonly P[]): Assignment<P> | null {
  const first = (kind: Provider['kind']): P | undefined =>
    providers.filter((p) => p.kind === kind).sort((a, b) => a.id - b.id)[0]
  const claude = first('claude')
  const codex = first('codex')
  const writer = WRITERS.has(task)
  if (claude !== undefined && (writer || codex === undefined)) {
    return { provider: claude, model: writer ? CLAUDE_WRITER_MODEL : CLAUDE_STRUCTURED_MODEL, effort: null }
  }
  if (codex !== undefined) return { provider: codex, model: CODEX_MODEL, effort: null }
  return null
}

/**
 * The Native host's router: at each AI call it reads the Providers as the
 * database holds them now, stops the drivers of removed ones, works out the
 * Task's default and hands back that Provider's live driver.
 */
export function createProviderRouter(db: Database.Database, pool: ProviderPool): Router {
  return async (task: Task): Promise<Route> => {
    const providers = listProviders(db)
    await pool.sync(providers)
    const assigned = defaultAssignment(task, providers)
    if (assigned === null) {
      throw new AiCallError('not_installed', `No Provider to run the ${task} Task on: add one in settings, under Providers.`, UNKNOWN_USAGE, task)
    }
    return { ...assigned, driver: await pool.driverFor(assigned.provider) }
  }
}
