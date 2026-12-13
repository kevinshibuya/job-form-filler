import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { TASKS, type AssignmentsList, type ResolveResult, type Task, type TaskAssignment } from '@jff/shared'
import { openDb } from './db/repos.js'
import {
  ANSWERS, GENERATE_REQUEST, MAPPING_REQUEST, addClaude, addCodex, okResult, providerHost,
} from './testing/providerHost.js'
import { mappingReply, type FakeScript } from './testing/fakeAi.js'

// The host log is a file under the real home directory: no test writes to it.
vi.mock('./log.js', () => ({ log: vi.fn() }))

/**
 * Model assignments (spec #120, ticket #129), at the Native host's request
 * seam: the handler on a database that holds the Providers, with the AI
 * caller the Native host builds, whose drivers are scripted fake Providers.
 * What a test asserts is what `assignments.list` answers and which
 * Provider's driver received the next AI call, on which model and effort.
 */

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jff-assignments-'))
  dirs.push(dir)
  return join(dir, 'db.sqlite')
}

const WRITERS: Task[] = ['generate', 'applicationEmail']

let db: Database.Database
beforeEach(() => { db = openDb(':memory:') })

async function listOf(host: ReturnType<typeof providerHost>): Promise<Record<Task, TaskAssignment>> {
  const { assignments } = okResult<AssignmentsList>(await host.send('assignments.list', {}))
  return Object.fromEntries(assignments.map((a) => [a.task, a])) as Record<Task, TaskAssignment>
}

describe('assignments.list', () => {
  it('with no stored assignment, shows every one of the eight Tasks on its default, marked as default, in the order of the Task list', async () => {
    const c = addClaude(db)
    const x = addCodex(db)
    const host = providerHost(db)
    const { assignments } = okResult<AssignmentsList>(await host.send('assignments.list', {}))
    expect(assignments.map((a) => a.task)).toEqual([...TASKS])
    for (const a of assignments) {
      const writer = WRITERS.includes(a.task)
      expect(a).toEqual({
        task: a.task, source: 'default', effort: null,
        provider: writer ? { id: c.id, name: c.name, kind: 'claude' } : { id: x.id, name: x.name, kind: 'codex' },
        model: writer ? 'claude-opus-5-5' : 'gpt-6.2-sol',
      })
    }
  })

  it('with no Provider, shows every Task on a default with no Provider and no model', async () => {
    const host = providerHost(db)
    const { assignments } = okResult<AssignmentsList>(await host.send('assignments.list', {}))
    expect(assignments).toEqual(TASKS.map((task) => ({ task, source: 'default', provider: null, model: null, effort: null })))
  })

  it('reads no account and builds no driver', async () => {
    addClaude(db)
    const host = providerHost(db)
    okResult(await host.send('assignments.list', {}))
    expect(host.built).toEqual([])
  })
})

describe('a Task runs where the user chose', () => {
  it('after Mapping is set to a Provider, a model and an effort, its next AI call runs there, and the list marks it chosen', async () => {
    const c = addClaude(db)
    const x = addCodex(db)
    const host = providerHost(db)
    const set = okResult<TaskAssignment>(await host.send('assignments.set', { task: 'mapping', providerId: c.id, model: 'claude-haiku-5-5', effort: 'low' }))
    expect(set).toEqual({ task: 'mapping', source: 'chosen', provider: { id: c.id, name: 'Claude Code', kind: 'claude' }, model: 'claude-haiku-5-5', effort: 'low' })

    okResult(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(host.callsOn(c)).toEqual([['mapping', 'claude-haiku-5-5', 'low']])
    expect(host.callsOn(x)).toEqual([])

    const list = await listOf(host)
    expect(list.mapping).toEqual(set)
    // Every other Task stays on its default.
    expect(TASKS.filter((t) => list[t].source === 'chosen')).toEqual(['mapping'])
  })

  it('a structured Task set to a Claude Code Provider and a writer set to a Codex Provider each run there', async () => {
    const c = addClaude(db)
    const x = addCodex(db)
    const host = providerHost(db)
    okResult(await host.send('assignments.set', { task: 'mapping', providerId: c.id, model: 'claude-sonnet-5-5', effort: null }))
    okResult(await host.send('assignments.set', { task: 'generate', providerId: x.id, model: 'gpt-6.2-sol', effort: 'high' }))

    okResult(await host.send('resolve.mapping', MAPPING_REQUEST))
    okResult(await host.send('generate', GENERATE_REQUEST))
    expect(host.callsOn(c)).toEqual([['mapping', 'claude-sonnet-5-5', null]])
    // The Draft check stays on its default, Codex.
    expect(host.callsOn(x)).toEqual([['generate', 'gpt-6.2-sol', 'high'], ['reviewDraft', 'gpt-6.2-sol', null]])
  })

  it('takes a typed model id that no list shows, stores it and passes it to the driver as typed', async () => {
    const c = addClaude(db)
    const host = providerHost(db, { scriptFor: () => ({ ...structuredClone(ANSWERS), models: [{ id: 'claude-opus-5-5', displayName: 'Opus', efforts: ['high'], defaultEffort: 'high' }] }) })
    okResult(await host.send('assignments.set', { task: 'generate', providerId: c.id, model: 'claude-opus-5-6-preview', effort: null }))
    okResult(await host.send('generate', GENERATE_REQUEST))
    expect(host.callsOn(c)[0]).toEqual(['generate', 'claude-opus-5-6-preview', null])
    expect((await listOf(host)).generate.model).toBe('claude-opus-5-6-preview')
  })

  it('setting a Task again replaces its assignment', async () => {
    const c = addClaude(db)
    const host = providerHost(db)
    okResult(await host.send('assignments.set', { task: 'generate', providerId: c.id, model: 'claude-sonnet-5-5', effort: 'low' }))
    okResult(await host.send('assignments.set', { task: 'generate', providerId: c.id, model: 'claude-opus-5-5', effort: 'max' }))
    okResult(await host.send('generate', GENERATE_REQUEST))
    expect(host.callsOn(c)[0]).toEqual(['generate', 'claude-opus-5-5', 'max'])
  })

  it('after a reset, the Task runs on its default again, and the list marks it default', async () => {
    const c = addClaude(db)
    const x = addCodex(db)
    const host = providerHost(db)
    okResult(await host.send('assignments.set', { task: 'mapping', providerId: c.id, model: 'claude-haiku-5-5', effort: 'low' }))
    const reset = okResult<TaskAssignment>(await host.send('assignments.reset', { task: 'mapping' }))
    expect(reset).toEqual({ task: 'mapping', source: 'default', provider: { id: x.id, name: 'Codex', kind: 'codex' }, model: 'gpt-6.2-sol', effort: null })

    okResult(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(host.callsOn(x)).toEqual([['mapping', 'gpt-6.2-sol', null]])
    expect(host.callsOn(c)).toEqual([])
    expect((await listOf(host)).mapping.source).toBe('default')
  })

  it('a reset of a Task that has no stored assignment changes nothing', async () => {
    addCodex(db)
    const host = providerHost(db)
    const before = await listOf(host)
    okResult(await host.send('assignments.reset', { task: 'optionPick' }))
    expect(await listOf(host)).toEqual(before)
  })

  it('an assignment written through another connection to the same database file applies to the next AI call', async () => {
    const path = tempDbPath()
    const mine = openDb(path)
    const other = openDb(path)
    const c = addClaude(mine)
    const x = addCodex(mine)
    const host = providerHost(mine)
    const there = providerHost(other)
    okResult(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(host.callsOn(x)).toEqual([['mapping', 'gpt-6.2-sol', null]])

    okResult(await there.send('assignments.set', { task: 'mapping', providerId: c.id, model: 'claude-sonnet-5-5', effort: 'medium' }))
    okResult(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(host.callsOn(c)).toEqual([['mapping', 'claude-sonnet-5-5', 'medium']])
    expect(host.callsOn(x)).toHaveLength(1)

    okResult(await there.send('assignments.reset', { task: 'mapping' }))
    okResult(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(host.callsOn(x)).toHaveLength(2)
    mine.close()
    other.close()
  })

  it('a Mapping call whose first attempt times out, with its assignment changed to another Provider before the retry, makes its second attempt on the first Provider', async () => {
    const c = addClaude(db)
    const x = addCodex(db)
    const codexScript: FakeScript = {
      tasks: { mapping: [{ error: 'timeout', message: 'the turn ran out of time' }, { reply: mappingReply([{ ref: '0:1', decision: 'custom' }]) }] },
    }
    const host = providerHost(db, {
      scriptFor: (spec) => spec.kind === 'codex' ? codexScript : structuredClone(ANSWERS),
      // The wait before the retry is when the user changes the assignment.
      sleep: async () => {
        okResult(await host.send('assignments.set', { task: 'mapping', providerId: c.id, model: 'claude-sonnet-5-5', effort: null }))
      },
    })
    const res = okResult<ResolveResult>(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(res.llmError).toBeNull()
    expect(host.callsOn(x)).toEqual([['mapping', 'gpt-6.2-sol', null], ['mapping', 'gpt-6.2-sol', null]])
    expect(host.callsOn(c)).toEqual([])

    // The change applies to the next AI call.
    okResult(await host.send('resolve.mapping', MAPPING_REQUEST))
    expect(host.callsOn(c)).toEqual([['mapping', 'claude-sonnet-5-5', null]])
  })
})

describe('assignments.set refuses', () => {
  it('a Provider that does not exist, an empty model id, an empty effort and a Task outside the list, and stores nothing', async () => {
    const c = addClaude(db)
    const host = providerHost(db)
    const before = await listOf(host)
    expect(await host.send('assignments.set', { task: 'mapping', providerId: c.id + 40, model: 'm', effort: null }))
      .toMatchObject({ ok: false, error: { kind: 'bad_request', message: expect.stringContaining(String(c.id + 40)) } })
    expect(await host.send('assignments.set', { task: 'mapping', providerId: c.id, model: '   ', effort: null }))
      .toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect(await host.send('assignments.set', { task: 'mapping', providerId: c.id, model: 'claude-sonnet-5-5', effort: '' }))
      .toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect(await host.send('assignments.set', { task: 'claudeAuthProbe', providerId: c.id, model: 'claude-sonnet-5-5', effort: null }))
      .toMatchObject({ ok: false, error: { kind: 'bad_request' } })
    expect(await listOf(host)).toEqual(before)
  })
})
