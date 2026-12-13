import { describe, it, expect, beforeEach } from 'vitest'
import { openSettingsPage, sectionOfHash, settingsUrl } from './open'

/**
 * Opening the settings page at a place (spec #120, ticket #128). A link
 * names an anchor: `#providers`, `#models`, `#models/<task>`, `#usage` or
 * `#mail`. With no settings tab open, one opens at it; with one open, that tab
 * moves to the anchor and comes to the front, and no second tab opens.
 */

const EXT = 'chrome-extension://jffextensionid/'
const SETTINGS = `${EXT}src/settings/index.html`

interface FakeTab { id: number; url: string; active: boolean; windowId: number }
let tabs: FakeTab[]
let created: string[]
let updates: [number, { active?: boolean; url?: string }][]
let focusedWindows: number[]

beforeEach(() => {
  tabs = [{ id: 7, url: 'https://jobs.example.com/apply', active: true, windowId: 1 }]
  created = []
  updates = []
  focusedWindows = []
  ;(globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { getURL: (path: string) => `${EXT}${path.replace(/^\//, '')}` },
    tabs: {
      query: async () => tabs,
      create: async ({ url }: { url: string }) => {
        created.push(url)
        const tab = { id: 100 + created.length, url, active: true, windowId: 1 }
        tabs.push(tab)
        return tab
      },
      update: async (id: number, props: { active?: boolean; url?: string }) => {
        updates.push([id, props])
        const tab = tabs.find((t) => t.id === id)!
        if (props.url !== undefined) tab.url = props.url
        return tab
      },
    },
    windows: {
      update: async (id: number, props: { focused?: boolean }) => {
        if (props.focused === true) focusedWindows.push(id)
        return { id }
      },
    },
  }
})

describe('the section an anchor names', () => {
  it.each([['#mail', 'mail'], ['#models/mapping', 'models'], ['#models', 'models'], ['#usage', 'usage'], ['', '']])('%s names %s', (hash, section) => {
    expect(sectionOfHash(hash)).toBe(section)
  })
})

describe('openSettingsPage at an anchor', () => {
  it('names the anchor in the settings URL', () => {
    expect(settingsUrl('models/mapping')).toBe(`${SETTINGS}#models/mapping`)
    expect(settingsUrl()).toBe(SETTINGS)
  })

  it('with no settings tab open, creates one at the anchor', async () => {
    await openSettingsPage('models/mapping')
    expect(created).toEqual([`${SETTINGS}#models/mapping`])
    expect(updates).toEqual([])
  })

  it('with a settings tab open at #mail, moves that tab to the anchor and brings it to the front, and opens no second tab', async () => {
    tabs.push({ id: 55, url: `${SETTINGS}#mail`, active: false, windowId: 2 })
    await openSettingsPage('models/mapping')
    expect(created).toEqual([])
    expect(updates).toEqual([[55, { active: true, url: `${SETTINGS}#models/mapping` }]])
    expect(tabs.find((t) => t.id === 55)!.url).toBe(`${SETTINGS}#models/mapping`)
    expect(focusedWindows).toEqual([2])
  })

  it('with no anchor, brings an open settings tab to the front where it is', async () => {
    tabs.push({ id: 55, url: `${SETTINGS}#mail`, active: false, windowId: 2 })
    await openSettingsPage()
    expect(created).toEqual([])
    expect(updates).toEqual([[55, { active: true }]])
    expect(tabs.find((t) => t.id === 55)!.url).toBe(`${SETTINGS}#mail`)
  })
})
