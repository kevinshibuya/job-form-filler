import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { TASK_NAMES, TASKS, type HostResponse, type ModelInfo, type Provider, type Task, type TaskAssignment } from '@jff/shared'
import { SettingsPage } from './SettingsPage'
import { installFakeBrowser } from './testing/fakeBrowser'

/**
 * The settings page's Model assignments section (spec #120, ticket #136),
 * rendered whole against a fake Native host. The fake keeps the user's chosen
 * assignments and works out the rest as the real host does when both kinds
 * of Provider exist: the two writers on the first Claude Provider's
 * `claude-opus-5-5`, every other Task on the first Codex Provider's
 * `gpt-6.2-sol`. Its third Provider's model list cannot be read.
 */

installFakeBrowser()

const provider = (id: number, kind: Provider['kind'], name: string): Provider =>
  ({ id, kind, name, binaryPath: `/opt/ada/bin/${kind}`, configHome: '', auth: 'signIn', createdAt: '2026-12-01T12:00:00.000Z' })

const PROVIDERS: Provider[] = [
  provider(1, 'claude', 'Claude Code'),
  provider(2, 'codex', 'Codex'),
  provider(3, 'claude', 'Claude work'),
]

const model = (id: string, displayName: string, efforts: string[], defaultEffort: string | null): ModelInfo =>
  ({ id, displayName, efforts, defaultEffort })

/** Each Provider's live model list, by kind. */
const MODELS: Record<Provider['kind'], ModelInfo[]> = {
  claude: [
    model('claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high', 'xhigh', 'max'], 'high'),
    model('claude-sonnet-5-5', 'Claude Sonnet 5.5', ['low', 'medium', 'high', 'max'], null),
  ],
  codex: [
    model('gpt-6.2-sol', 'GPT-6.2-Sol', ['low', 'medium', 'high', 'xhigh'], 'medium'),
    model('gpt-6-luna', 'GPT-6-Luna', ['low', 'medium'], 'low'),
  ],
}

const WRITERS: readonly Task[] = ['generate', 'applicationEmail']

type Chosen = { providerId: number; model: string; effort: string | null }
type Answer = (params: Record<string, unknown>) => { ok: true; result: unknown } | { ok: false; error: { kind: string; message: string } }

let requests: { method: string; params: Record<string, unknown> }[]
/** The assignments the user chose, as the fake host stores them. */
let chosen: Partial<Record<Task, Chosen>>
let answers: Record<string, Answer>

const named = (id: number): TaskAssignment['provider'] => {
  const p = PROVIDERS.find((x) => x.id === id)!
  return { id: p.id, name: p.name, kind: p.kind }
}

function assignment(task: Task): TaskAssignment {
  const c = chosen[task]
  if (c !== undefined) return { task, source: 'chosen', provider: named(c.providerId), model: c.model, effort: c.effort }
  return WRITERS.includes(task)
    ? { task, source: 'default', provider: named(1), model: 'claude-opus-5-5', effort: null }
    : { task, source: 'default', provider: named(2), model: 'gpt-6.2-sol', effort: null }
}

beforeEach(() => {
  history.replaceState(null, '', '/?jffFakeHost=1#models')
  requests = []
  chosen = {}
  answers = {
    'mail.status': () => ({ ok: true, result: { state: 'none' } }),
    'providers.list': () => ({ ok: true, result: { providers: PROVIDERS, bootstrapPaths: { claude: '/opt/ada/bin/claude', codex: '/opt/ada/bin/codex' } } }),
    'providers.models': ({ id }) => (id === 3
      ? { ok: false, error: { kind: 'process', message: 'the model list did not answer' } }
      : { ok: true, result: { models: MODELS[PROVIDERS.find((p) => p.id === id)!.kind] } }),
    'assignments.list': () => ({ ok: true, result: { assignments: TASKS.map(assignment) } }),
    'assignments.set': ({ task, providerId, model: m, effort }) => {
      chosen[task as Task] = { providerId: providerId as number, model: m as string, effort: effort as string | null }
      return { ok: true, result: assignment(task as Task) }
    },
    'assignments.reset': ({ task }) => {
      delete chosen[task as Task]
      return { ok: true, result: assignment(task as Task) }
    },
  }
  window.__jffHostBridge = async ({ requestId, method, params }): Promise<HostResponse> => {
    requests.push({ method, params: params as Record<string, unknown> })
    const answer = answers[method]
    if (answer === undefined) throw new Error(`no answer for ${method}`)
    return { requestId, ...answer(params as Record<string, unknown>) } as HostResponse
  }
})

afterEach(() => {
  delete window.__jffHostBridge
  history.replaceState(null, '', '/')
})

const section = (): HTMLElement => screen.getByRole('region', { name: 'Model assignments' })
const row = (task: Task): HTMLElement => within(section()).getByRole('group', { name: TASK_NAMES[task] })
const select = (task: Task, label: 'Provider' | 'Model' | 'Effort'): HTMLSelectElement => within(row(task)).getByLabelText(label)
const typed = (task: Task): HTMLInputElement => within(row(task)).getByLabelText('Model id')
/** The text of a select's choices, in order. */
const choices = (el: HTMLSelectElement): string[] => Array.from(el.options).map((o) => o.textContent!)
const sent = (method: string): Record<string, unknown>[] => requests.filter((r) => r.method === method).map((r) => r.params)
/** Whether a row is on its default or the user's choice, as the row says. */
const source = (task: Task): string | null | undefined => row(task).querySelector('[data-jff-assignment-source]')?.textContent
const reset = (task: Task): HTMLElement | null => within(row(task)).queryByRole('button', { name: 'Reset' })

/** The page at #models, once every row shows its model and every list is read. */
async function page(): Promise<void> {
  render(<SettingsPage />)
  await waitFor(() => expect(within(section()).getAllByRole('group')).toHaveLength(TASKS.length))
  await waitFor(() => expect(within(section()).queryAllByText('Reading models…')).toEqual([]))
}

/** Choose another value in a select, as a user does. */
const choose = (el: HTMLSelectElement, value: string): void => { fireEvent.change(el, { target: { value } }) }

describe('the Model assignments section', () => {
  it('opens at #models, after Providers in the nav', async () => {
    await page()
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toEqual(['Mail', 'Providers', 'Model assignments'])
    expect(within(nav).getByRole('link', { name: 'Model assignments' }).getAttribute('aria-current')).toBe('page')
  })

  it('lists the eight Tasks by their glossary names, each with its Provider, model and effort', async () => {
    chosen = { optionPick: { providerId: 3, model: 'claude-sonnet-5-5', effort: 'max' } }
    await page()
    const names = within(section()).getAllByRole('group').map((g) => g.getAttribute('aria-label'))
    expect(names).toEqual([
      'Fact extraction', 'Mapping', 'Option pick', 'Generation', 'Draft check',
      'Apply address pick', 'Application email', 'Application email check',
    ])
    expect([select('mapping', 'Provider').value, select('mapping', 'Model').value, select('mapping', 'Effort').value]).toEqual(['2', 'gpt-6.2-sol', ''])
    expect(select('mapping', 'Provider').selectedOptions[0]!.textContent).toBe('Codex')
    expect(select('mapping', 'Effort').selectedOptions[0]!.textContent).toBe('Default (medium)')
    expect([select('generate', 'Provider').value, select('generate', 'Model').value]).toEqual(['1', 'claude-opus-5-5'])
    // A chosen row on a Provider whose list cannot be read shows its model in the typed field.
    expect(select('optionPick', 'Provider').value).toBe('3')
    expect(typed('optionPick').value).toBe('claude-sonnet-5-5')
    expect(select('optionPick', 'Effort').value).toBe('max')
  })

  it('marks a row on its default as default, and a row the user changed as chosen with a reset', async () => {
    chosen = { mapping: { providerId: 1, model: 'claude-sonnet-5-5', effort: 'high' } }
    await page()
    await waitFor(() => expect(select('mapping', 'Model').value).toBe('claude-sonnet-5-5'))
    expect(source('factsExtract')).toBe('Default')
    expect(reset('factsExtract')).toBeNull()
    expect(source('mapping')).toBe('Chosen')
        expect(reset('mapping')).not.toBeNull()
  })
})

describe('changing a Task\'s Provider and model', () => {
  it('loads the chosen Provider\'s model list, and sends the assignment only when a model is chosen', async () => {
    await page()
    choose(select('mapping', 'Provider'), '1')
    await waitFor(() => expect(choices(select('mapping', 'Model'))).toEqual(['Choose a model', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Other model id…']))
    expect(sent('providers.models')).toContainEqual({ id: 1 })
    expect(sent('assignments.set')).toEqual([])
    choose(select('mapping', 'Model'), 'claude-sonnet-5-5')
    await waitFor(() => expect(sent('assignments.set')).toEqual([{ task: 'mapping', providerId: 1, model: 'claude-sonnet-5-5', effort: null }]))
    await waitFor(() => expect(source('mapping')).toBe('Chosen'))
    expect(select('mapping', 'Provider').value).toBe('1')
  })

  it('lets any Task go on any Provider', async () => {
    await page()
    choose(select('generate', 'Provider'), '2')
    await waitFor(() => expect(choices(select('generate', 'Model'))).toContain('GPT-6-Luna'))
    choose(select('generate', 'Model'), 'gpt-6-luna')
    await waitFor(() => expect(sent('assignments.set')).toEqual([{ task: 'generate', providerId: 2, model: 'gpt-6-luna', effort: null }]))
  })

  it('sends a typed model id as typed', async () => {
    await page()
    choose(select('mapping', 'Model'), '')
    expect(sent('assignments.set')).toEqual([])
    choose(select('mapping', 'Model'), 'other')
    fireEvent.change(typed('mapping'), { target: { value: 'gpt-6.3-sol-preview' } })
    fireEvent.keyDown(typed('mapping'), { key: 'Enter' })
    await waitFor(() => expect(sent('assignments.set')).toEqual([{ task: 'mapping', providerId: 2, model: 'gpt-6.3-sol-preview', effort: null }]))
    await waitFor(() => expect(typed('mapping').value).toBe('gpt-6.3-sol-preview'))
    expect(source('mapping')).toBe('Chosen')
  })
})

describe('the effort choices', () => {
  it('are the chosen model\'s supported efforts plus the model\'s default', async () => {
    await page()
    expect(choices(select('mapping', 'Effort'))).toEqual(['Default (medium)', 'low', 'medium', 'high', 'xhigh'])
    choose(select('mapping', 'Model'), 'gpt-6-luna')
    await waitFor(() => expect(choices(select('mapping', 'Effort'))).toEqual(['Default (low)', 'low', 'medium']))
  })

  it('name the default plainly when the runtime names no default effort', async () => {
    chosen = { mapping: { providerId: 1, model: 'claude-sonnet-5-5', effort: null } }
    await page()
    await waitFor(() => expect(choices(select('mapping', 'Effort'))).toEqual(['Default', 'low', 'medium', 'high', 'max']))
  })

  it('offer every effort for a typed model id', async () => {
    await page()
    choose(select('generate', 'Model'), 'other')
    fireEvent.change(typed('generate'), { target: { value: 'claude-opus-5-6' } })
    fireEvent.keyDown(typed('generate'), { key: 'Enter' })
    await waitFor(() => expect(sent('assignments.set')).toHaveLength(1))
    expect(choices(select('generate', 'Effort'))).toEqual(['Default', 'low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('send the chosen effort with the row\'s Provider and model', async () => {
    await page()
    choose(select('mapping', 'Effort'), 'high')
    await waitFor(() => expect(sent('assignments.set')).toEqual([{ task: 'mapping', providerId: 2, model: 'gpt-6.2-sol', effort: 'high' }]))
    await waitFor(() => expect(select('mapping', 'Effort').value).toBe('high'))
    choose(select('mapping', 'Effort'), '')
    await waitFor(() => expect(sent('assignments.set')[1]).toEqual({ task: 'mapping', providerId: 2, model: 'gpt-6.2-sol', effort: null }))
  })

  it('go back to the model\'s default when the new model lacks the chosen effort', async () => {
    chosen = { mapping: { providerId: 1, model: 'claude-opus-5-5', effort: 'xhigh' } }
    await page()
    await waitFor(() => expect(select('mapping', 'Effort').value).toBe('xhigh'))
    choose(select('mapping', 'Model'), 'claude-sonnet-5-5')
    await waitFor(() => expect(sent('assignments.set')).toEqual([{ task: 'mapping', providerId: 1, model: 'claude-sonnet-5-5', effort: null }]))
    await waitFor(() => expect(select('mapping', 'Effort').value).toBe(''))
  })

  it('keep the chosen effort when the new model supports it', async () => {
    chosen = { mapping: { providerId: 1, model: 'claude-opus-5-5', effort: 'max' } }
    await page()
    await waitFor(() => expect(select('mapping', 'Effort').value).toBe('max'))
    choose(select('mapping', 'Model'), 'claude-sonnet-5-5')
    await waitFor(() => expect(sent('assignments.set')).toEqual([{ task: 'mapping', providerId: 1, model: 'claude-sonnet-5-5', effort: 'max' }]))
  })
})

describe('resetting a row', () => {
  it('sends the reset, returns the row to its default and removes the reset control', async () => {
    chosen = { mapping: { providerId: 1, model: 'claude-sonnet-5-5', effort: 'high' } }
    await page()
    await waitFor(() => expect(reset('mapping')).not.toBeNull())
    fireEvent.click(reset('mapping')!)
    await waitFor(() => expect(sent('assignments.reset')).toEqual([{ task: 'mapping' }]))
    await waitFor(() => expect(select('mapping', 'Model').value).toBe('gpt-6.2-sol'))
    expect(select('mapping', 'Provider').value).toBe('2')
    expect(select('mapping', 'Effort').value).toBe('')
    expect(source('mapping')).toBe('Default')
    expect(reset('mapping')).toBeNull()
  })
})

describe('the same-model warning', () => {
  const warning = (task: Task): string | undefined =>
    within(row(task)).queryAllByRole('note').map((n) => n.textContent!).find((t) => /not independent/.test(t))

  it.each([
    ['reviewDraft', 'Generation'],
    ['applicationEmailCheck', 'Application email'],
  ] as const)('shows on %s when its Provider and model equal %s\'s', async (task, writer) => {
    chosen = { [task]: { providerId: 1, model: 'claude-opus-5-5', effort: 'low' } }
    await page()
    await waitFor(() => expect(warning(task)).toBeDefined())
    expect(warning(task)).toContain(writer)
  })

  it.each([
    ['reviewDraft', 'another model', { providerId: 1, model: 'claude-sonnet-5-5', effort: null }],
    ['reviewDraft', 'another Provider', { providerId: 3, model: 'claude-opus-5-5', effort: null }],
    ['applicationEmailCheck', 'another model', { providerId: 1, model: 'claude-sonnet-5-5', effort: null }],
    ['applicationEmailCheck', 'another Provider', { providerId: 3, model: 'claude-opus-5-5', effort: null }],
  ] as const)('does not show on %s on %s', async (task, _, c) => {
    chosen = { [task]: c }
    await page()
    await waitFor(() => expect(select(task, 'Provider').value).toBe(String(c.providerId)))
    expect(warning(task)).toBeUndefined()
  })

  it('appears when a change puts the Draft check on Generation\'s model, and blocks nothing', async () => {
    await page()
    expect(warning('reviewDraft')).toBeUndefined()
    choose(select('reviewDraft', 'Provider'), '1')
    await waitFor(() => expect(choices(select('reviewDraft', 'Model'))).toContain('Claude Opus 5.5'))
    choose(select('reviewDraft', 'Model'), 'claude-opus-5-5')
    await waitFor(() => expect(warning('reviewDraft')).toBeDefined())
    expect(select('reviewDraft', 'Effort').disabled).toBe(false)
    choose(select('reviewDraft', 'Effort'), 'low')
    await waitFor(() => expect(sent('assignments.set')).toHaveLength(2))
  })
})

describe('the section at a Task\'s anchor', () => {
  it('opens at #models/mapping with Mapping\'s row in view and marked', async () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = function (this: Element) { scrolled(this.getAttribute('aria-label')) }
    history.replaceState(null, '', '/?jffFakeHost=1#models/mapping')
    try {
      await page()
      const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
      expect(crumb.textContent).toBe('Settings/Model assignments')
      await waitFor(() => expect(row('mapping').getAttribute('aria-current')).toBe('true'))
      expect(TASKS.filter((t) => row(t).getAttribute('aria-current') === 'true')).toEqual(['mapping'])
      await waitFor(() => expect(scrolled).toHaveBeenCalledWith('Mapping'))
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })

  it('marks no row at #models', async () => {
    await page()
    expect(TASKS.filter((t) => row(t).getAttribute('aria-current') === 'true')).toEqual([])
  })
})

describe('a Provider whose model list cannot be read', () => {
  it('says so on the row and still takes a typed model id', async () => {
    await page()
    choose(select('mapping', 'Provider'), '3')
    await waitFor(() => expect(within(row('mapping')).getByText(/model list is unavailable/)).not.toBeNull())
    expect(within(row('mapping')).queryByLabelText('Model')).toBeNull()
    fireEvent.change(typed('mapping'), { target: { value: 'claude-opus-5-5' } })
    fireEvent.blur(typed('mapping'))
    await waitFor(() => expect(sent('assignments.set')).toEqual([{ task: 'mapping', providerId: 3, model: 'claude-opus-5-5', effort: null }]))
    expect(choices(select('mapping', 'Effort'))).toEqual(['Default', 'low', 'medium', 'high', 'xhigh', 'max'])
  })
})
