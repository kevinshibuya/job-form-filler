// Test-only, outside the host's build. A Router that sends every Task to one
// driver, on the model the Task's default names with both kinds of Provider
// present (providerDefaults.ts), unless the test names another, and no effort.
import type { Provider, Task } from '@jff/shared'
import type { Router } from '../ai/aiCaller.js'
import type { ProviderDriver } from '../ai/driver.js'
import { defaultAssignment } from '../providerDefaults.js'

/** One Provider of each kind, as the defaults read them. */
const BOTH_KINDS: Pick<Provider, 'id' | 'name' | 'kind'>[] = [
  { id: 1, name: 'Claude Code', kind: 'claude' },
  { id: 2, name: 'Codex', kind: 'codex' },
]

/** A model per Task that the test names in place of the default's. */
export type TaskModels = Partial<Record<Task, string>>

export function everyTaskOn(driver: ProviderDriver, models: TaskModels = {}): Router {
  return (task) => {
    const assigned = defaultAssignment(task, BOTH_KINDS)!
    return { provider: assigned.provider, driver, model: models[task] ?? assigned.model, effort: null }
  }
}
