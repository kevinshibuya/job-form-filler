import { test, expect, type Page } from '@playwright/test'
import { launchWithExtension, panelUrl, type LaunchedExtension } from './ext'
import { seedOnboardedProfile, seedResume } from './seed'
import { startFixtureServer } from './static-server'
import { startHost, type HostChild } from './hostBridge'

/**
 * The Fact pick in a real Chrome (spec #146, tickets #150 and #151): the
 * unpacked extension, the real Native host and the fake CLIs, on a
 * hand-written form with two questions about the applicant: a yes/no radio
 * group, and a dropdown that builds its Options only when it is opened. The
 * stand-in model answers the Fact pick from the passage the test gives it; the
 * Native host's own Basis check decides whether that passage reaches the row.
 */

const FORM = 'fact-pick-form.html'
const LABEL = 'Have you worked with TypeScript in production?'
/** The dropdown's question: the Scan sees it with no Options. */
const DROPDOWN = 'Which of these best describes your backend work?'
/** The Resume line the stand-in model quotes in the first test. */
const PASSAGE = 'Built the analytical engine compiler in TypeScript and ran it in production.'
/** A passage no seeded source holds. */
const INVENTED = 'Led the TypeScript migration at the Difference Engine Company.'
const RESUME_TEXT = ['Ada Lovelace', 'Software engineer, London', PASSAGE, 'Wrote the first published algorithm.'].join('\n')

const PROPOSED_LINE = 'The AI picked this from what you stored. Check what it rests on, then accept it or pick another.'
const UNCHECKED_LINE = 'The AI\'s pick could not be checked against what you stored. Pick one.'

/** Each test launches Chromium with the extension and a real host child; the
 *  per-assertion timeouts below are the behavioural budgets. */
test.describe.configure({ timeout: 240_000 })

/** `chrome.tabs` exists only in an extension context, so the lookup runs on
 *  an extension-origin page that does not mount the panel (full-loop.spec.ts). */
async function tabIdForUrl(ext: LaunchedExtension, needle: string): Promise<number> {
  const lookup = await ext.context.newPage()
  await lookup.goto(`chrome-extension://${ext.extensionId}/manifest.json`)
  const id = await lookup.evaluate(async (n) => {
    const tabs = await chrome.tabs.query({})
    return tabs.find((t) => (t.url ?? '').includes(n))?.id ?? null
  }, needle)
  await lookup.close()
  if (id === null) throw new Error(`no tab matching ${needle}`)
  return id
}

/** The form on a tab, a Resume that holds PASSAGE, and a panel bridged to the
 *  real host that has finished its auto-scan of that tab. */
async function scanned(ext: LaunchedExtension, host: HostChild, origin: string): Promise<{ target: Page; panel: Page }> {
  seedOnboardedProfile(host.dbPath)
  await seedResume(ext, {
    name: 'cv.txt',
    mimeType: 'text/plain',
    dataBase64: Buffer.from(RESUME_TEXT, 'utf8').toString('base64'),
    text: RESUME_TEXT,
  })
  const target = await ext.context.newPage()
  await target.goto(`${origin}/${FORM}`)
  const tabId = await tabIdForUrl(ext, FORM)
  const panel = await ext.context.newPage()
  await panel.exposeFunction('__jffHostBridge', (req: { requestId: string; method: string; params: unknown }) => host.request(req))
  await panel.goto(panelUrl(ext.extensionId, `?jffFakeHost=1&tabId=${tabId}`))
  await expect(panel.locator('[data-jff-banner="ok"]')).toBeVisible()
  // The auto-scan on open is the Scan; a second one would race it.
  await expect(panel.locator('[data-jff-status]')).toHaveAttribute('data-jff-status', 'done', { timeout: 60_000 })
  return { target, panel }
}

/** No Option of the radio group is selected on the page. */
async function nothingSelected(target: Page): Promise<void> {
  await expect(target.locator('#typescript_yes')).not.toBeChecked()
  await expect(target.locator('#typescript_no')).not.toBeChecked()
}

test('a radio group gets a Fact pick, and Accept selects the Option on the page', async () => {
  const fixtures = await startFixtureServer()
  const host = await startHost({ factPick: { option: 'Yes', passage: PASSAGE } })
  const ext = await launchWithExtension()
  try {
    const { target, panel } = await scanned(ext, host, fixtures.origin)
    const row = panel.locator('[data-jff-rows] li', { hasText: LABEL })

    // After the Scan: Needs input with the button, and nothing was asked.
    await expect(row).toHaveAttribute('data-jff-tier', 'needs_input')
    const pickButton = row.getByRole('button', { name: 'Pick with AI' })
    await expect(pickButton).toBeVisible()
    expect(host.factPicks()).toBe(0)

    // The click: Proposed with the Option the stand-in pointed at, and the
    // Basis line quotes the seeded Resume. The page is untouched.
    await pickButton.click()
    await expect(row).toHaveAttribute('data-jff-tier', 'proposed', { timeout: 60_000 })
    expect(host.factPicks()).toBe(1)
    await expect(row.locator('[data-jff-editor="segmented"] button[aria-pressed="true"]')).toHaveText(['Yes'])
    await expect(row).toContainText(PROPOSED_LINE)
    await expect(row.locator('[data-jff-basis] li')).toHaveText([`From your Resume: "${PASSAGE}"`])
    await expect(row.getByRole('button', { name: 'Pick with AI' })).toHaveCount(0)
    await nothingSelected(target)

    // Accept puts that Option on the page.
    await row.getByRole('button', { name: 'Accept' }).click()
    await expect(target.locator('#typescript_yes')).toBeChecked({ timeout: 30_000 })
    await expect(target.locator('#typescript_no')).not.toBeChecked()
    expect(host.picks()).toBe(0)
    expect(ext.consoleErrors).toEqual([])
  } finally {
    await ext.close()
    await host.stop()
    await fixtures.stop()
  }
})

test('a pick whose passage is in no source is not proposed', async () => {
  const fixtures = await startFixtureServer()
  const host = await startHost({ factPick: { option: 'Yes', passage: INVENTED } })
  const ext = await launchWithExtension()
  try {
    const { target, panel } = await scanned(ext, host, fixtures.origin)
    const row = panel.locator('[data-jff-rows] li', { hasText: LABEL })
    await expect(row).toHaveAttribute('data-jff-tier', 'needs_input')
    expect(host.factPicks()).toBe(0)

    await row.getByRole('button', { name: 'Pick with AI' }).click()
    // The stand-in model did pick; the Native host's Basis check dropped it.
    await expect(row).toContainText(UNCHECKED_LINE, { timeout: 60_000 })
    expect(host.factPicks()).toBe(1)
    await expect(row).toHaveAttribute('data-jff-tier', 'needs_input')
    await expect(row).not.toContainText(PROPOSED_LINE)
    await expect(row.locator('[data-jff-basis]')).toHaveCount(0)
    await expect(row.locator('[data-jff-editor="segmented"] button[aria-pressed="true"]')).toHaveCount(0)
    await expect(row.getByRole('button', { name: 'Pick with AI' })).toBeVisible()
    await nothingSelected(target)
    expect(ext.consoleErrors).toEqual([])
  } finally {
    await ext.close()
    await host.stop()
    await fixtures.stop()
  }
})

test('a dropdown that loads its Options on open is read on the click, and Accept commits the Option', async () => {
  const fixtures = await startFixtureServer()
  const host = await startHost({ factPick: { option: 'TypeScript', passage: PASSAGE } })
  const ext = await launchWithExtension()
  try {
    const { target, panel } = await scanned(ext, host, fixtures.origin)
    const row = panel.locator('[data-jff-rows] li', { hasText: DROPDOWN })
    const dropdown = target.locator('#backend')

    // After the Scan: Needs input with the button, the menu never opened, and nothing was asked.
    await expect(row).toHaveAttribute('data-jff-tier', 'needs_input')
    const pickButton = row.getByRole('button', { name: 'Pick with AI' })
    await expect(pickButton).toBeVisible()
    await expect(dropdown).toHaveAttribute('data-opens', '0')
    expect(host.factPicks()).toBe(0)

    // The click opens the menu to read it, then asks. The pick is Proposed
    // with its Basis, and the read committed nothing on the page.
    await pickButton.click()
    await expect(row).toHaveAttribute('data-jff-tier', 'proposed', { timeout: 60_000 })
    expect(host.factPicks()).toBe(1)
    await expect(dropdown).toHaveAttribute('data-opens', '1')
    await expect(row.locator('[data-jff-editor="picker"]')).toHaveValue('Mostly TypeScript')
    await expect(row.locator('datalist option')).toHaveCount(3)
    await expect(row).toContainText(PROPOSED_LINE)
    await expect(row.locator('[data-jff-basis] li')).toHaveText([`From your Resume: "${PASSAGE}"`])
    await expect(target.locator('#backend-menu')).toHaveCount(0)
    await expect(dropdown).toHaveValue('')

    // Accept commits that Option on the page.
    await row.getByRole('button', { name: 'Accept' }).click()
    await expect(dropdown).toHaveValue('Mostly TypeScript', { timeout: 30_000 })
    await expect(target.locator('#backend-menu')).toHaveCount(0)
    expect(host.picks()).toBe(0)
    expect(ext.consoleErrors).toEqual([])
  } finally {
    await ext.close()
    await host.stop()
    await fixtures.stop()
  }
})
