import type { Task } from '@jff/shared'

/** Where the settings page lives in the extension's bundle. vite.config.ts
 *  registers this file as a build input, so its path does not move. */
export const SETTINGS_PATH = 'src/settings/index.html'

/**
 * A place on the settings page (spec #120, ticket #128). The part before the
 * slash names the section; `models/<task>` is one Task's row in the Model
 * assignments section. A section that has not arrived yet shows the page's
 * first section.
 */
export type SettingsAnchor = 'mail' | 'providers' | 'models' | `models/${Task}` | 'usage'

export const settingsUrl = (anchor?: SettingsAnchor): string =>
  chrome.runtime.getURL(SETTINGS_PATH) + (anchor === undefined ? '' : `#${anchor}`)

/** The section an address's hash names: the part before the slash, without
 *  the `#`. An empty hash names none. */
export const sectionOfHash = (hash: string): string => hash.replace(/^#/, '').split('/')[0] ?? ''

/**
 * Open the settings page in a full tab, or focus it when a tab already shows
 * it: the tab and its window both come to the front, and no second tab opens.
 * A tab on one of the page's anchors or with a query still counts as open.
 * Given an anchor, a new tab opens at it and an open tab moves to it; with
 * none, an open tab stays where it is.
 */
export async function openSettingsPage(anchor?: SettingsAnchor): Promise<void> {
  const page = settingsUrl()
  const open = (await chrome.tabs.query({})).find((t) => t.url !== undefined && t.url.split(/[?#]/)[0] === page)
  if (open?.id === undefined) {
    await chrome.tabs.create({ url: settingsUrl(anchor) })
    return
  }
  await chrome.tabs.update(open.id, anchor === undefined ? { active: true } : { active: true, url: settingsUrl(anchor) })
  if (open.windowId !== undefined) await chrome.windows.update(open.windowId, { focused: true })
}
