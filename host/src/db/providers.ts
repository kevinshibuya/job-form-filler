import type Database from 'better-sqlite3'
import type { Provider, ProviderAuth, ProviderKind, Task } from '@jff/shared'
import { tasksAssignedTo } from './modelAssignments.js'

/*
 * Providers (spec #120, ticket #127): each AI account the tool runs AI calls
 * on. The id is the order of creation: a default runs on the Provider of its
 * kind created first.
 */

interface RawProvider {
  id: number; kind: ProviderKind; name: string; binary_path: string
  config_home: string; auth: ProviderAuth; created_at: string
}

const toProvider = (r: RawProvider): Provider => ({
  id: r.id, kind: r.kind, name: r.name, binaryPath: r.binary_path,
  configHome: r.config_home, auth: r.auth, createdAt: r.created_at,
})

/** Every Provider, in the order they were created. */
export function listProviders(db: Database.Database): Provider[] {
  return (db.prepare('SELECT * FROM providers ORDER BY id').all() as RawProvider[]).map(toProvider)
}

export function getProvider(db: Database.Database, id: number): Provider | null {
  const r = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as RawProvider | undefined
  return r === undefined ? null : toProvider(r)
}

export interface NewProvider {
  kind: ProviderKind
  name: string
  binaryPath: string
  /** Empty: the CLI's own default. */
  configHome: string
  auth: ProviderAuth
}

export function addProvider(db: Database.Database, p: NewProvider, now: Date = new Date()): Provider {
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO providers (kind, name, binary_path, config_home, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(p.kind, p.name, p.binaryPath, p.configHome, p.auth, now.toISOString())
  return getProvider(db, Number(lastInsertRowid))!
}

export type ProviderPatch = Partial<Pick<NewProvider, 'name' | 'binaryPath' | 'configHome' | 'auth'>>

/** Changes what the patch carries; the rest keeps its value. Null when no
 *  Provider has the id. */
export function editProvider(db: Database.Database, id: number, patch: ProviderPatch): Provider | null {
  const columns: Record<keyof ProviderPatch, string> = { name: 'name', binaryPath: 'binary_path', configHome: 'config_home', auth: 'auth' }
  const sets: string[] = []
  const values: unknown[] = []
  for (const key of Object.keys(columns) as (keyof ProviderPatch)[]) {
    if (patch[key] === undefined) continue
    sets.push(`${columns[key]} = ?`)
    values.push(patch[key])
  }
  if (sets.length > 0) db.prepare(`UPDATE providers SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
  return getProvider(db, id)
}

export type RemoveOutcome =
  | { removed: true }
  | { removed: false; missing: true }
  /** Refused: these Tasks are assigned to it (ticket #129). */
  | { removed: false; missing: false; assignedTo: Task[] }

/**
 * Removes a Provider no Task is assigned to. The check and the delete share
 * one transaction that takes the write lock first, so an assignment another
 * Native host writes in between cannot be left pointing at nothing.
 */
export function removeProvider(db: Database.Database, id: number): RemoveOutcome {
  const tx = db.transaction((): RemoveOutcome => {
    const assignedTo = tasksAssignedTo(db, id)
    if (assignedTo.length > 0) return { removed: false, missing: false, assignedTo }
    return db.prepare('DELETE FROM providers WHERE id = ?').run(id).changes === 1 ? { removed: true } : { removed: false, missing: true }
  })
  return tx.immediate()
}

/** Whether the first-start bootstrap has run on this database. */
export function providersBootstrapped(db: Database.Database): boolean {
  return db.prepare('SELECT 1 FROM providers_bootstrap WHERE id = 1').get() !== undefined
}

/**
 * The bootstrap's write: the Providers given and the marker, in one
 * transaction that takes the write lock first and checks the marker again
 * inside it, so of two Native hosts that start at the same moment only the
 * first creates them. Answers the Providers it created: none when the marker
 * was already there.
 */
export function createBootstrapProviders(db: Database.Database, found: readonly NewProvider[], now: Date = new Date()): Provider[] {
  const tx = db.transaction((): Provider[] => {
    if (providersBootstrapped(db)) return []
    const created = found.map((p) => addProvider(db, p, now))
    db.prepare('INSERT INTO providers_bootstrap (id, at) VALUES (1, ?)').run(now.toISOString())
    return created
  })
  return tx.immediate()
}
