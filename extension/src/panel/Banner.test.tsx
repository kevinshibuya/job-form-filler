import { describe, it, expect, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { SelfCheck, SelfCheckProvider } from '@jff/shared'
import { App } from './App'
import { SelfCheckBanner } from './Banner'
import { field, installHeldMappingHost } from './testing/heldMapping'

/**
 * The Self-check banner (spec #120, ticket #128) reads each Provider the
 * Native host reported. It blocks nothing: with no working Provider it says
 * so and links to the Providers section of the settings page; with one
 * working and another not it adds a note naming the broken one.
 */

const host = installHeldMappingHost()

const EXT = 'chrome-extension://jffextensionid/'
const SETTINGS = `${EXT}src/settings/index.html`

let created: string[]
beforeEach(() => {
  created = []
  const chrome = (globalThis as unknown as { chrome: Record<string, Record<string, unknown>> }).chrome
  chrome.runtime!.getURL = (path: string) => `${EXT}${path.replace(/^\//, '')}`
  const query = chrome.tabs!.query as (q?: unknown) => Promise<{ url?: string }[]>
  // No settings tab is open: a link to the page creates one.
  chrome.tabs!.query = async (q?: unknown) => (await query(q)).filter((t) => t.url?.startsWith(EXT) !== true)
  chrome.tabs!.create = async ({ url }: { url: string }) => { created.push(url); return { id: 100, url, windowId: 2 } }
})

const provider = (p: Partial<SelfCheckProvider>): SelfCheckProvider => ({
  id: 1, name: 'Claude Code', kind: 'claude', installed: true, signedIn: true, detail: 'signed in', accountType: null, plan: null, ...p,
})
const claude = provider({})
const codex = provider({ id: 2, name: 'Codex', kind: 'codex' })
const codexSignedOut = provider({ id: 2, name: 'Codex', kind: 'codex', signedIn: false, detail: 'not signed in: run `codex login` in a terminal' })

const check = (providers: SelfCheckProvider[], over: Partial<SelfCheck> = {}): SelfCheck => ({
  node: { ok: true, version: 'v22.0.0' }, db: { ok: true, path: '(fake)' }, providers, ...over,
})

const banner = (): HTMLElement => screen.getByRole('status')

describe('SelfCheckBanner', () => {
  it('with every Provider working, its ready line names each one', () => {
    render(<SelfCheckBanner check={check([claude, codex])} error={null} />)
    expect(banner().getAttribute('data-jff-banner')).toBe('ok')
    expect(banner().textContent).toMatch(/Host ready/)
    expect(banner().textContent).toMatch(/Claude Code/)
    expect(banner().textContent).toMatch(/Codex/)
  })

  it('with one working Provider and one signed out, shows a note that names the signed-out one and says what is wrong', () => {
    render(<SelfCheckBanner check={check([claude, codexSignedOut])} error={null} />)
    const note = within(banner()).getByRole('note')
    expect(note.textContent).toMatch(/Codex/)
    expect(note.textContent).toMatch(/not signed in: run `codex login` in a terminal/)
    expect(note.textContent).not.toMatch(/Claude Code/)
    expect(banner().textContent).toMatch(/Host ready/)
  })

  it('with no working Provider, says so and its link opens the settings page at #providers', async () => {
    render(<SelfCheckBanner check={check([provider({ installed: false, signedIn: false, detail: 'claude CLI not found' }), codexSignedOut])} error={null} />)
    expect(banner().getAttribute('data-jff-banner')).toBe('no-provider')
    expect(banner().textContent).toMatch(/No working Provider/i)
    expect(banner().textContent).toMatch(/claude CLI not found/)
    const link = within(banner()).getByRole('link')
    expect(link.getAttribute('href')).toBe(`${SETTINGS}#providers`)
    fireEvent.click(link)
    await waitFor(() => expect(created).toEqual([`${SETTINGS}#providers`]))
  })

  it('with no Provider at all, says so and links to the Providers section', async () => {
    render(<SelfCheckBanner check={check([])} error={null} />)
    expect(banner().getAttribute('data-jff-banner')).toBe('no-provider')
    expect(banner().textContent).toMatch(/No Provider/i)
    fireEvent.click(within(banner()).getByRole('link'))
    await waitFor(() => expect(created).toEqual([`${SETTINGS}#providers`]))
  })

  it("shows the host's reason when it refused the database", () => {
    const reason = 'The database comes from a newer version of the tool (schema version 9; this Native host knows up to 1).'
    render(<SelfCheckBanner check={check([claude], { db: { ok: false, path: '(fake)', detail: reason } })} error={null} />)
    expect(screen.getByText(reason)).toBeTruthy()
  })

  it('falls back to "not writable" when an older host gives no reason', () => {
    render(<SelfCheckBanner check={check([claude], { db: { ok: false, path: '(fake)' } })} error={null} />)
    expect(screen.getByText('Database not writable at (fake).')).toBeTruthy()
  })
})

describe('the Side panel with one Provider signed out', () => {
  it('shows the note and still scans', async () => {
    host.selfCheck = check([claude, codexSignedOut])
    host.fields = [field(0, 'Why us?')]
    render(<App />)
    await waitFor(() => expect(document.querySelector('[data-jff-banner] [role="note"]')?.textContent).toMatch(/Codex/))
    await waitFor(() => expect(host.scans).toBeGreaterThan(0))
    const scan = await screen.findByRole('button', { name: 'Scan' })
    await waitFor(() => expect((scan as HTMLButtonElement).disabled).toBe(false))
  })
})
