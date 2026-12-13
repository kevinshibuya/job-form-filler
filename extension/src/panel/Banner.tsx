import type { SelfCheck, SelfCheckProvider } from '@jff/shared'
import { openSettingsPage, settingsUrl } from '../settings/open'

// One shared shape for every banner state; only the colour pair changes.
const BANNER_BASE = 'my-2.5 rounded-md border px-2.5 py-2'
const BANNER_NEUTRAL = 'border-neutral-200 dark:border-neutral-700'
const BANNER_GOOD = 'border-green-600/50 bg-green-600/10 dark:border-green-400/50'
const BANNER_BAD = 'border-red-600/50 bg-red-600/10 dark:border-red-400/50'

/** A Provider works when it is installed and signed in. */
const works = (p: SelfCheckProvider): boolean => p.installed && p.signedIn

/** "A", "A and B", "A, B and C". */
const listNames = (names: readonly string[]): string =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`

/** What is wrong with a Provider, as one line that names it. */
const brokenLine = (p: SelfCheckProvider): string => `${p.name} is not working: ${p.detail}`

/**
 * The Self-check banner. It blocks nothing (spec #120, decision 59): with no
 * working Provider it says so and links to the Providers section of the
 * settings page; with one working and another not it shows a note naming the
 * broken one; with every Provider working its ready line names them.
 */
export function SelfCheckBanner({ check, error }: { check: SelfCheck | null; error: string | null }) {
  if (error !== null) {
    return (
      <div className={`${BANNER_BASE} ${BANNER_BAD} whitespace-pre-line`} role="status" data-jff-banner="error">
        <strong className="font-semibold">Host problem.</strong> {error}
      </div>
    )
  }
  if (check === null) {
    return (
      <div className={`${BANNER_BASE} ${BANNER_NEUTRAL} text-neutral-500 dark:text-neutral-400`} role="status" data-jff-banner="pending">
        Checking the local host…
      </div>
    )
  }

  const problems: string[] = []
  if (!check.node.ok) problems.push(`Node ${check.node.version} is too old. Install Node 20 or newer.`)
  if (!check.db.ok) problems.push(check.db.detail ?? `Database not writable at ${check.db.path}.`)
  if (problems.length > 0) {
    return (
      <div className={`${BANNER_BASE} ${BANNER_BAD}`} role="status" data-jff-banner="degraded">
        <strong className="font-semibold">Host not ready.</strong>
        <ul className="mt-1.5 list-disc pl-4">{problems.map((p) => <li className="my-0.5" key={p}>{p}</li>)}</ul>
      </div>
    )
  }

  const working = check.providers.filter(works)
  const broken = check.providers.filter((p) => !works(p))

  if (working.length === 0) {
    return (
      <div className={`${BANNER_BASE} ${BANNER_BAD}`} role="status" data-jff-banner="no-provider">
        <strong className="font-semibold">{check.providers.length === 0 ? 'No Provider is set up.' : 'No working Provider.'}</strong>
        {' '}Nothing can be mapped or drafted until one works.
        {broken.length > 0 && (
          <ul className="mt-1.5 list-disc pl-4">{broken.map((p) => <li className="my-0.5" key={p.id}>{brokenLine(p)}</li>)}</ul>
        )}
        <a
          href={settingsUrl('providers')} target="_blank" rel="noreferrer" data-jff-providers-link="1"
          className="mt-1.5 block text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
          onClick={(e) => { e.preventDefault(); void openSettingsPage('providers') }}
        >
          Set up a Provider in settings
        </a>
      </div>
    )
  }

  return (
    <div className={`${BANNER_BASE} ${BANNER_GOOD}`} role="status" data-jff-banner="ok">
      Host ready. Node {check.node.version}, {listNames(working.map((p) => p.name))} signed in.
      {broken.length > 0 && (
        <ul role="note" className="mt-1.5 list-disc pl-4 text-neutral-600 dark:text-neutral-300">
          {broken.map((p) => <li className="my-0.5" key={p.id}>{brokenLine(p)}</li>)}
        </ul>
      )}
    </div>
  )
}

export { BANNER_BASE, BANNER_BAD }
