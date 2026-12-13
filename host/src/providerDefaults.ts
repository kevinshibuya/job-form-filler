import type Database from 'better-sqlite3'
import { TASK_NAMES, type AssignmentSource, type Provider, type Task } from '@jff/shared'
import type { Route, Router } from './ai/aiCaller.js'
import { AiCallError, UNKNOWN_USAGE } from './ai/driver.js'
import type { ProviderPool } from './ai/providerPool.js'
import { getAssignment, type StoredAssignment } from './db/modelAssignments.js'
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

export interface EffectiveAssignment extends Assignment<Provider> {
  source: AssignmentSource
}

/** The Providers and the Task's stored assignment, read together, so the
 *  assignment's Provider is among the Providers read. */
function readTask(db: Database.Database, task: Task): { providers: Provider[]; stored: StoredAssignment | null } {
  return db.transaction(() => ({ providers: listProviders(db), stored: getAssignment(db, task) }))()
}

/**
 * Where a Task runs now (ticket #129): its stored Model assignment, or else
 * its default on the Providers given. Null when it has neither. A stored
 * assignment whose Provider is not among them throws: the Task never moves
 * to a default by itself.
 */
export function effectiveAssignment(task: Task, providers: readonly Provider[], stored: StoredAssignment | null): EffectiveAssignment | null {
  if (stored !== null) {
    const provider = providers.find((p) => p.id === stored.providerId)
    if (provider === undefined) {
      throw new AiCallError('no_provider', `The ${TASK_NAMES[task]} Task is assigned to a Provider that no longer exists: assign it again in settings.`, UNKNOWN_USAGE, task)
    }
    return { provider, model: stored.model, effort: stored.effort, source: 'chosen' }
  }
  const fallback = defaultAssignment(task, providers)
  return fallback === null ? null : { ...fallback, source: 'default' }
}

/** A Task's effective assignment, read from the database now. */
export function readEffectiveAssignment(db: Database.Database, task: Task): EffectiveAssignment | null {
  const { providers, stored } = readTask(db, task)
  return effectiveAssignment(task, providers, stored)
}

/**
 * The Native host's router: at each AI call it reads the Providers and the
 * Task's Model assignment as the database holds them now, stops the drivers
 * of removed Providers, and hands back the live driver of the Provider the
 * assignment, or else the default, names. It never picks another one.
 */
export function createProviderRouter(db: Database.Database, pool: ProviderPool): Router {
  return async (task: Task): Promise<Route> => {
    const { providers, stored } = readTask(db, task)
    await pool.sync(providers)
    const assigned = effectiveAssignment(task, providers, stored)
    if (assigned === null) {
      throw new AiCallError('no_provider', `No Provider to run the ${TASK_NAMES[task]} Task on: add one in settings, under Providers.`, UNKNOWN_USAGE, task)
    }
    return { provider: assigned.provider, model: assigned.model, effort: assigned.effort, driver: await pool.driverFor(assigned.provider) }
  }
}
