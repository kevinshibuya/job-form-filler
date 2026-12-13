import { describe, it, expect } from 'vitest'
import { TASKS, isTask } from './index.js'

describe('the Task list', () => {
  it('names the eight Tasks, and no sign-in probe', () => {
    expect([...TASKS].sort()).toEqual([
      'applicationEmail', 'applicationEmailCheck', 'applyAddressPick', 'factsExtract',
      'generate', 'mapping', 'optionPick', 'reviewDraft',
    ])
    expect(isTask('claudeAuthProbe')).toBe(false)
    expect(isTask('codexAuthProbe')).toBe(false)
  })
})
