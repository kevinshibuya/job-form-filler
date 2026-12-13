import type Database from 'better-sqlite3'
import { TASKS, isTask, type Task } from '@jff/shared'

/*
 * Model assignments (spec #120, ticket #129): only what the user chose. A
 * Task with no row runs on its default, worked out at each AI call
 * (providerDefaults.ts). Read at each AI call, so a change made by another
 * Native host process applies to the next one.
 */

export interface StoredAssignment {
  task: Task
  providerId: number
  model: string
  /** null: the model's own default effort. */
  effort: string | null
}

interface RawAssignment { task: string; provider_id: number; model: string; effort: string | null }

const toAssignment = (r: RawAssignment): StoredAssignment =>
  ({ task: r.task as Task, providerId: r.provider_id, model: r.model, effort: r.effort })

/** The Task's stored assignment, or null when it runs on its default. */
export function getAssignment(db: Database.Database, task: Task): StoredAssignment | null {
  const r = db.prepare('SELECT task, provider_id, model, effort FROM model_assignments WHERE task = ?').get(task) as RawAssignment | undefined
  return r === undefined ? null : toAssignment(r)
}

/** Every stored assignment of a Task this version knows. */
export function listAssignments(db: Database.Database): StoredAssignment[] {
  return (db.prepare('SELECT task, provider_id, model, effort FROM model_assignments ORDER BY task').all() as RawAssignment[])
    .filter((r) => isTask(r.task)).map(toAssignment)
}

/** Stores the Task's assignment in place of any it had. The Provider must
 *  exist: the foreign key refuses one that does not. */
export function setAssignment(db: Database.Database, a: StoredAssignment, now: Date = new Date()): void {
  db.prepare(
    `INSERT INTO model_assignments (task, provider_id, model, effort, assigned_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (task) DO UPDATE SET provider_id = excluded.provider_id, model = excluded.model,
       effort = excluded.effort, assigned_at = excluded.assigned_at`,
  ).run(a.task, a.providerId, a.model, a.effort, now.toISOString())
}

/** Puts the Task back on its default. */
export function resetAssignment(db: Database.Database, task: Task): void {
  db.prepare('DELETE FROM model_assignments WHERE task = ?').run(task)
}

/** The Tasks assigned to a Provider, in the order of the Task list. */
export function tasksAssignedTo(db: Database.Database, providerId: number): Task[] {
  const assigned = new Set((db.prepare('SELECT task FROM model_assignments WHERE provider_id = ?').all(providerId) as { task: string }[]).map((r) => r.task))
  return TASKS.filter((t) => assigned.has(t))
}
