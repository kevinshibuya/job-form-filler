import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { HostResponse, Provider, SelfCheck } from '@jff/shared'
import { SettingsPage } from './SettingsPage'
import { installFakeBrowser } from './testing/fakeBrowser'

/**
 * The settings page's Providers section (spec #120, ticket #135), rendered
 * whole against a fake Native host that keeps its Providers in memory. Its
 * Self-check reads each Provider from where its binary path points: a path
 * the fake knows is installed and signed in with an account, a path it marks
 * signed out is installed but signed out, and any other path is not
 * installed.
 */

installFakeBrowser()

const BOOTSTRAP = { claude: '/opt/ada/bin/claude', codex: '/opt/ada/bin/codex' }

/** Binary paths the fake finds installed and signed in, with the account. */
const ACCOUNTS: Record<string, { accountType: string; plan: string }> = {
  '/opt/ada/bin/claude': { accountType: 'Claude account', plan: 'Max' },
  '/opt/ada/bin/codex': { accountType: 'ChatGPT account', plan: 'Plus' },
  '/opt/ada/bin/claude-fixed': { accountType: 'Claude account', plan: 'Team' },
}
/** Binary paths the fake finds installed but signed out. */
const SIGNED_OUT = new Set(['/opt/ada/bin/claude-out'])

type Answer = (params: Record<string, unknown>) => { ok: true; result: unknown } | { ok: false; error: { kind: string; message: string } }

let requests: { method: string; params: Record<string, unknown> }[]
let answers: Record<string, Answer>
/** What the fake Native host holds. */
let providers: Provider[]
/** The Tasks assigned to each Provider, by id. */
let assigned: Record<number, string[]>
let nextId: number

const provider = (id: number, kind: Provider['kind'], name: string, binaryPath: string, configHome = ''): Provider =>
  ({ id, kind, name, binaryPath, configHome, auth: 'signIn', createdAt: '2026-12-01T12:00:00.000Z' })

function check(): SelfCheck {
  return {
    node: { ok: true, version: 'v22.0.0' },
    db: { ok: true, path: '/tmp/ada.sqlite' },
    providers: providers.map((p) => {
      const account = ACCOUNTS[p.binaryPath]
      const base = { id: p.id, name: p.name, kind: p.kind }
      if (account !== undefined) return { ...base, installed: true, signedIn: true, detail: 'signed in', ...account }
      if (SIGNED_OUT.has(p.binaryPath)) {
        return { ...base, installed: true, signedIn: false, detail: 'Not logged in. Run claude and sign in.', accountType: null, plan: null }
      }
      return { ...base, installed: false, signedIn: false, detail: `no binary at ${p.binaryPath}`, accountType: null, plan: null }
    }),
  }
}

beforeEach(() => {
  history.replaceState(null, '', '/?jffFakeHost=1#providers')
  requests = []
  assigned = {}
  nextId = 3
  providers = [
    provider(1, 'claude', 'Claude Code', '/opt/ada/bin/claude'),
    provider(2, 'codex', 'Codex', '/opt/ada/bin/codex'),
  ]
  answers = {
    'mail.status': () => ({ ok: true, result: { state: 'none' } }),
    selfCheck: () => ({ ok: true, result: check() }),
    'providers.list': () => ({ ok: true, result: { providers, bootstrapPaths: BOOTSTRAP } }),
    'providers.add': (p) => {
      const added = provider(nextId++, p.kind as Provider['kind'], p.name as string, p.binaryPath as string, (p.configHome as string | undefined) ?? '')
      providers = [...providers, added]
      return { ok: true, result: added }
    },
    'providers.edit': ({ id, ...patch }) => {
      const at = providers.findIndex((p) => p.id === id)
      providers = providers.map((p) => (p.id === id ? { ...p, ...patch } : p))
      return { ok: true, result: providers[at] }
    },
    'providers.remove': ({ id }) => {
      const tasks = assigned[id as number] ?? []
      if (tasks.length > 0) {
        const name = providers.find((p) => p.id === id)!.name
        return { ok: false, error: { kind: 'bad_request', message: `"${name}" cannot be removed while Tasks are assigned to it: ${tasks.join(', ')}. Put them on another Provider or back on their default first.` } }
      }
      providers = providers.filter((p) => p.id !== id)
      return { ok: true, result: { removed: id } }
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

const section = (): HTMLElement => screen.getByRole('region', { name: 'Providers' })
const list = (): HTMLElement => within(section()).getByRole('list', { name: 'Providers' })
/** An element's text as a reader sees it: each piece of text once, spaced. */
function words(el: Element): string {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const parts: string[] = []
  for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) parts.push(n.textContent!)
  return parts.map((p) => p.trim()).filter((p) => p !== '').join(' ')
}
/** Each Provider's row in the list, as a reader sees it. */
const rows = (): string[] =>
  within(list()).queryAllByRole('button').map(words).filter((t) => t !== 'Add provider')
const row = (name: string): HTMLElement =>
  within(list()).getAllByRole('button').find((b) => b.textContent!.includes(name))!

async function page(): Promise<void> {
  render(<SettingsPage />)
  await waitFor(() => expect(rows().some((r) => r.includes('Signed in'))).toBe(true))
}

describe('the Providers section', () => {
  it('opens at #providers, between Mail and Model assignments in the nav', async () => {
    await page()
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toEqual(['Mail', 'Providers', 'Model assignments'])
    expect(within(nav).getByRole('link', { name: 'Providers' }).getAttribute('aria-current')).toBe('page')
  })

  it('lists each Provider with its name, its kind and its account when it is signed in', async () => {
    await page()
    expect(rows()).toEqual([
      'Claude Code Claude Code Signed in · Claude account · Max',
      'Codex Codex Signed in · ChatGPT account · Plus',
    ])
  })

  it('shows a signed-out Provider\'s state and its detail line', async () => {
    providers = [provider(1, 'claude', 'Ada work', '/opt/ada/bin/claude-out'), provider(2, 'codex', 'Codex', '/nowhere/codex')]
    render(<SettingsPage />)
    await waitFor(() => expect(rows()).toEqual([
      'Ada work Claude Code Signed out Not logged in. Run claude and sign in.',
      'Codex Codex Not installed no binary at /nowhere/codex',
    ]))
  })

  it('says a Provider uses the sign-in its CLI home holds, and the tool never signs in', async () => {
    await page()
    expect(section().textContent).toMatch(/uses the sign-in its CLI home already holds/)
    expect(section().textContent).toMatch(/never signs in for you/)
  })
})

const pane = (): HTMLElement => section().querySelector<HTMLElement>('[data-jff-provider-pane]')!
const addForm = (): HTMLElement => within(section()).getByRole('form', { name: 'New provider' })
const field = (scope: HTMLElement, label: string): HTMLInputElement => within(scope).getByLabelText(label)
const status = (): string => pane().querySelector('[data-jff-provider-status]')!.textContent!
const alertText = (): string => within(section()).getByRole('alert').textContent!
const sent = (method: string): Record<string, unknown>[] => requests.filter((r) => r.method === method).map((r) => r.params)

/** Type into a field and leave it, as a user moving to the next one does. */
function typeAndLeave(input: HTMLInputElement, text: string): void {
  fireEvent.change(input, { target: { value: text } })
  fireEvent.blur(input)
}

async function openAdd(): Promise<void> {
  await page()
  fireEvent.click(within(list()).getByRole('button', { name: 'Add provider' }))
  await waitFor(() => expect(addForm()).not.toBeNull())
}

describe('adding a Provider', () => {
  it('starts the binary path at the chosen kind\'s bootstrap path', async () => {
    await openAdd()
    expect(field(addForm(), 'Kind').value).toBe('claude')
    expect(field(addForm(), 'Binary path').value).toBe('/opt/ada/bin/claude')
    fireEvent.change(field(addForm(), 'Kind'), { target: { value: 'codex' } })
    expect(field(addForm(), 'Binary path').value).toBe('/opt/ada/bin/codex')
  })

  it('keeps a binary path the user typed when the kind changes', async () => {
    await openAdd()
    fireEvent.change(field(addForm(), 'Binary path'), { target: { value: '/home/ada/bin/claude' } })
    fireEvent.change(field(addForm(), 'Kind'), { target: { value: 'codex' } })
    expect(field(addForm(), 'Binary path').value).toBe('/home/ada/bin/claude')
  })

  it('sends its kind, name, binary path and config home, and lists the new Provider with its state', async () => {
    await openAdd()
    fireEvent.change(field(addForm(), 'Kind'), { target: { value: 'codex' } })
    fireEvent.change(field(addForm(), 'Display name'), { target: { value: 'Codex work' } })
    fireEvent.change(field(addForm(), 'Config home'), { target: { value: '/home/ada/.codex-work' } })
    fireEvent.click(within(addForm()).getByRole('button', { name: 'Add provider' }))
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(sent('providers.add')).toEqual([{ kind: 'codex', name: 'Codex work', binaryPath: '/opt/ada/bin/codex', configHome: '/home/ada/.codex-work' }])
    await waitFor(() => expect(rows()[2]).toBe('Codex work Codex Signed in · ChatGPT account · Plus'))
    expect(within(pane()).getByRole('heading', { name: 'Codex work' })).not.toBeNull()
  })

  it('sends an empty config home for the CLI\'s own default', async () => {
    await openAdd()
    fireEvent.change(field(addForm(), 'Display name'), { target: { value: 'Claude two' } })
    fireEvent.click(within(addForm()).getByRole('button', { name: 'Add provider' }))
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(sent('providers.add')).toEqual([{ kind: 'claude', name: 'Claude two', binaryPath: '/opt/ada/bin/claude', configHome: '' }])
  })

  it('a refused add shows the error and keeps what the user typed', async () => {
    answers['providers.add'] = () => ({ ok: false, error: { kind: 'db', message: 'database is locked' } })
    await openAdd()
    fireEvent.change(field(addForm(), 'Display name'), { target: { value: 'Ada spare' } })
    fireEvent.change(field(addForm(), 'Binary path'), { target: { value: '/home/ada/bin/claude' } })
    fireEvent.change(field(addForm(), 'Config home'), { target: { value: '/home/ada/.claude-spare' } })
    fireEvent.click(within(addForm()).getByRole('button', { name: 'Add provider' }))
    await waitFor(() => expect(alertText()).toBe('database is locked'))
    expect(rows()).toHaveLength(2)
    expect(field(addForm(), 'Display name').value).toBe('Ada spare')
    expect(field(addForm(), 'Binary path').value).toBe('/home/ada/bin/claude')
    expect(field(addForm(), 'Config home').value).toBe('/home/ada/.claude-spare')
  })
})

describe('editing a Provider', () => {
  it('a rename is saved when the field is left, and the list shows it', async () => {
    await page()
    typeAndLeave(field(pane(), 'Display name'), 'Ada personal')
    await waitFor(() => expect(rows()[0]).toBe('Ada personal Claude Code Signed in · Claude account · Max'))
    expect(sent('providers.edit')).toEqual([{ id: 1, name: 'Ada personal' }])
  })

  it('a changed binary path and config home are saved and shown', async () => {
    await page()
    fireEvent.click(row('Codex'))
    typeAndLeave(field(pane(), 'Binary path'), '/home/ada/bin/codex')
    await waitFor(() => expect(sent('providers.edit')).toHaveLength(1))
    typeAndLeave(field(pane(), 'Config home'), '/home/ada/.codex-work')
    await waitFor(() => expect(sent('providers.edit')).toHaveLength(2))
    expect(sent('providers.edit')).toEqual([
      { id: 2, binaryPath: '/home/ada/bin/codex' },
      { id: 2, configHome: '/home/ada/.codex-work' },
    ])
    fireEvent.click(row('Claude Code'))
    fireEvent.click(row('Codex'))
    expect(field(pane(), 'Binary path').value).toBe('/home/ada/bin/codex')
    expect(field(pane(), 'Config home').value).toBe('/home/ada/.codex-work')
  })

  it('leaving a field unchanged sends nothing', async () => {
    await page()
    fireEvent.blur(field(pane(), 'Binary path'))
    typeAndLeave(field(pane(), 'Display name'), 'Claude Code')
    typeAndLeave(field(pane(), 'Display name'), 'Ada Claude')
    await waitFor(() => expect(sent('providers.edit')).toEqual([{ id: 1, name: 'Ada Claude' }]))
  })

  it('a Provider not installed shows as signed in, with its account, once its binary path is corrected', async () => {
    providers = [provider(1, 'claude', 'Claude Code', '/opt/ada/bin/claude-old')]
    render(<SettingsPage />)
    await waitFor(() => expect(rows()).toEqual(['Claude Code Claude Code Not installed no binary at /opt/ada/bin/claude-old']))
    expect(status()).toBe('Not installed')
    typeAndLeave(field(pane(), 'Binary path'), '/opt/ada/bin/claude-fixed')
    await waitFor(() => expect(rows()).toEqual(['Claude Code Claude Code Signed in · Claude account · Team']))
    expect(status()).toBe('Signed in · Claude account · Team')
  })

  it('a refused edit shows the error and keeps what the user typed', async () => {
    answers['providers.edit'] = () => ({ ok: false, error: { kind: 'db', message: 'database is locked' } })
    await page()
    typeAndLeave(field(pane(), 'Binary path'), '/home/ada/bin/claude')
    await waitFor(() => expect(alertText()).toBe('database is locked'))
    expect(field(pane(), 'Binary path').value).toBe('/home/ada/bin/claude')
  })
})

describe('Check again', () => {
  it('runs the Self-check again and shows what it now finds', async () => {
    await page()
    expect(rows()[0]).toBe('Claude Code Claude Code Signed in · Claude account · Max')
    // The user signs the CLI out in a terminal; the page has not heard of it.
    providers = providers.map((p) => (p.id === 1 ? { ...p, binaryPath: '/opt/ada/bin/claude-out' } : p))
    fireEvent.click(within(section()).getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(rows()[0]).toBe('Claude Code Claude Code Signed out Not logged in. Run claude and sign in.'))
  })
})

describe('removing a Provider', () => {
  it('takes an unassigned one off the list', async () => {
    await page()
    fireEvent.click(row('Codex'))
    fireEvent.click(within(pane()).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(rows()).toEqual(['Claude Code Claude Code Signed in · Claude account · Max']))
    expect(sent('providers.remove')).toEqual([{ id: 2 }])
  })

  it('leaves one Tasks are assigned to on the list, and shows the Tasks the refusal named', async () => {
    assigned = { 2: ['Mapping', 'Draft check'] }
    await page()
    fireEvent.click(row('Codex'))
    fireEvent.click(within(pane()).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(alertText()).toMatch(/Tasks are assigned to it: Mapping, Draft check/))
    expect(rows()).toHaveLength(2)
    expect(within(pane()).getByRole('heading', { name: 'Codex' })).not.toBeNull()
  })

  it('removing the last one opens the add form', async () => {
    providers = [provider(1, 'claude', 'Claude Code', '/opt/ada/bin/claude')]
    await page()
    fireEvent.click(within(pane()).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(rows()).toEqual([]))
    expect(addForm()).not.toBeNull()
  })
})

describe('the Providers section with no Native host answer', () => {
  it('shows the error in the section', async () => {
    answers['providers.list'] = () => ({ ok: false, error: { kind: 'unreachable', message: '' } })
    render(<SettingsPage />)
    await waitFor(() => expect(alertText()).toMatch(/Local host unreachable/))
  })
})
