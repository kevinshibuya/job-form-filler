import { describe, it, expect } from 'vitest'
import { TASKS } from '@jff/shared'

// Spec #120: the Task list is named once, in the shared package, and the
// extension reads the same list the Native host does.
describe('the Task list, from the extension', () => {
  it('imports the eight Tasks from the shared package', () => {
    expect(TASKS).toHaveLength(8)
    expect(TASKS).toContain('applicationEmailCheck')
  })
})
