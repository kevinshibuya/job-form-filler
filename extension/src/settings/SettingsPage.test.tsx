import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { SettingsPage } from './SettingsPage'
import { installFakeBrowser } from './testing/fakeBrowser'

/**
 * The settings page (spec #66, ticket #77), rendered whole on the fake browser:
 * a nav column of sections, a breadcrumb, and the current section's content.
 * Its sections are Mail, which with no Mail account is the wizard,
 * Providers (spec #120, ticket #135) and Model assignments (ticket #136).
 */

installFakeBrowser()

describe('the settings page', () => {
  it('renders its root with the Mail section current in the nav', async () => {
    render(<SettingsPage />)
    expect(document.querySelector('[data-jff-settings-root]')).not.toBeNull()
    const nav = screen.getByRole('navigation', { name: 'Settings sections' })
    const items = within(nav).getAllByRole('link')
    expect(items.map((a) => a.textContent)).toEqual(['Mail', 'Providers', 'Model assignments'])
    expect(items[0]!.getAttribute('aria-current')).toBe('page')
  })

  it('names the section in its breadcrumb and its tab title', async () => {
    render(<SettingsPage />)
    const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(crumb.textContent).toBe('Settings/Mail')
    await waitFor(() => expect(document.title).toBe('Mail · Settings · job-form-filler'))
  })

  it('shows the wizard in the Mail section when there is no Mail account', async () => {
    render(<SettingsPage />)
    const mail = screen.getByRole('region', { name: 'Mail' })
    await waitFor(() => expect(within(mail).getAllByRole('switch').length).toBeGreaterThan(0))
    expect(within(mail).getByRole('heading', { name: 'Create your Google client' })).not.toBeNull()
  })
})

/**
 * Anchors (spec #120, ticket #128): the page shows the section named before
 * the slash. An anchor whose section has not arrived yet shows the first
 * section, as an unknown anchor does.
 */
describe('the settings page at an anchor', () => {
  afterEach(() => { history.replaceState(null, '', '#') })

  const current = (): string | null =>
    within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText((_, el) => el?.getAttribute('aria-current') === 'page').textContent

  it('at #mail shows the Mail section', () => {
    history.replaceState(null, '', '#mail')
    render(<SettingsPage />)
    expect(current()).toBe('Mail')
    expect(screen.getByRole('region', { name: 'Mail' })).not.toBeNull()
  })

  it('at #mail/<anything> shows the section named before the slash', () => {
    history.replaceState(null, '', '#mail/account')
    render(<SettingsPage />)
    expect(current()).toBe('Mail')
  })

  it('at #providers shows the Providers section, with the canned host\'s Providers', async () => {
    history.replaceState(null, '', '#providers')
    render(<SettingsPage />)
    expect(current()).toBe('Providers')
    const providers = screen.getByRole('region', { name: 'Providers' })
    await waitFor(() => expect(within(within(providers).getByRole('list', { name: 'Providers' })).getAllByRole('button')
      .map((b) => b.getAttribute('data-jff-provider'))).toEqual(['1', '2', null]))
    expect(screen.queryByRole('region', { name: 'Mail' })).toBeNull()
  })

  it('at #models/mapping shows the Model assignments section, with the canned host\'s eight Tasks and Mapping marked', async () => {
    history.replaceState(null, '', '#models/mapping')
    render(<SettingsPage />)
    expect(current()).toBe('Model assignments')
    const models = screen.getByRole('region', { name: 'Model assignments' })
    await waitFor(() => expect(within(models).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'Fact extraction', 'Mapping', 'Option pick', 'Generation', 'Draft check',
      'Apply address pick', 'Application email', 'Application email check',
    ]))
    expect(within(models).getByRole('group', { name: 'Mapping' }).getAttribute('aria-current')).toBe('true')
    await waitFor(() => expect((within(within(models).getByRole('group', { name: 'Generation' })).getByLabelText('Model') as HTMLSelectElement).value)
      .toBe('claude-opus-5-5'))
  })

  it.each(['#usage', '#nowhere'])('at %s, whose section is not here yet, shows the first section', (hash) => {
    history.replaceState(null, '', hash)
    render(<SettingsPage />)
    expect(current()).toBe('Mail')
    expect(screen.getByRole('region', { name: 'Mail' })).not.toBeNull()
  })
})
