import { describe, it, expect, vi } from 'vitest'
import { checkClis, findClis, shellLookup } from './findClis.js'

// The installer's CLI check (ticket #127): one CLI is enough. It succeeds with
// either one found and names the other; it fails only with neither.

const lookupOf = (paths: Partial<Record<'claude' | 'codex', string>>) => (name: 'claude' | 'codex'): string | null => paths[name] ?? null

describe('checkClis', () => {
  it('passes with both found, and writes both paths', () => {
    const r = checkClis(findClis(lookupOf({ claude: '/opt/tools/bin/claude', codex: '/opt/tools/bin/codex' })))
    expect(r).toEqual({ exitCode: 0, paths: { claudePath: '/opt/tools/bin/claude', codexPath: '/opt/tools/bin/codex' }, notes: [], error: null })
  })

  it('passes with only claude found, writes its path alone, and names codex as not found', () => {
    const r = checkClis(findClis(lookupOf({ claude: '/opt/tools/bin/claude' })))
    expect(r.exitCode).toBe(0)
    expect(r.paths).toEqual({ claudePath: '/opt/tools/bin/claude' })
    expect(r.error).toBeNull()
    expect(r.notes).toHaveLength(1)
    expect(r.notes[0]).toMatch(/`codex`.*not found/)
    expect(r.notes[0]).not.toMatch(/`claude`/)
  })

  it('passes with only codex found, writes its path alone, and names claude as not found', () => {
    const r = checkClis(findClis(lookupOf({ codex: '/opt/tools/bin/codex' })))
    expect(r.exitCode).toBe(0)
    expect(r.paths).toEqual({ codexPath: '/opt/tools/bin/codex' })
    expect(r.notes).toHaveLength(1)
    expect(r.notes[0]).toMatch(/`claude`.*not found/)
  })

  it('fails with neither found, and names both', () => {
    const r = checkClis(findClis(lookupOf({})))
    expect(r.exitCode).toBe(1)
    expect(r.paths).toEqual({})
    expect(r.error).toMatch(/`claude`/)
    expect(r.error).toMatch(/`codex`/)
  })
})

describe('shellLookup', () => {
  it('answers the path a login shell prints, trimmed, and null for nothing or a failure', () => {
    const exec = vi.fn((cmd: string): string => {
      if (cmd === 'command -v claude') return '/opt/tools/bin/claude\n'
      if (cmd === 'command -v codex') throw new Error('exit 1')
      return ''
    })
    const lookup = shellLookup(exec)
    expect(lookup('claude')).toBe('/opt/tools/bin/claude')
    expect(lookup('codex')).toBeNull()
    expect(shellLookup(() => '  \n')('claude')).toBeNull()
  })
})
