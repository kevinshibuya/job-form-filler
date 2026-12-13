import { useEffect, useState, type ReactNode } from 'react'
import { AssignmentsSection } from './AssignmentsSection'
import { MailSection } from './MailSection'
import { ProvidersSection } from './ProvidersSection'
import { HAIRLINE, MUTED, NAV_GROUND, PAGE_GROUND } from './look'
import { sectionOfHash } from './open'

/** A 16px line icon, as the reference's nav items carry. */
function MailIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.5" />
      <path d="M2.25 4.25 8 8.75l5.75-4.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** A 16px line icon for Providers: the reference's agent mark, a small robot head. */
function ProvidersIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <rect x="2.25" y="5.25" width="11.5" height="8" rx="2" />
      <path d="M8 5.25V2.75M6 9h.01M10 9h.01" strokeLinecap="round" />
    </svg>
  )
}

/** A 16px line icon for Model assignments: three rows, each set to a choice. */
function ModelsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M2.5 4h11M2.5 8h11M2.5 12h11" strokeLinecap="round" />
      <circle cx="10" cy="4" r="1.5" fill="currentColor" />
      <circle cx="5.5" cy="8" r="1.5" fill="currentColor" />
      <circle cx="11.5" cy="12" r="1.5" fill="currentColor" />
    </svg>
  )
}

interface Section {
  /** The section's anchor: `#mail` opens it, and so does `#mail/<anything>`. */
  id: string
  label: string
  icon: ReactNode
  content: () => ReactNode
}

/**
 * The page's sections, in nav order. Spec #66 adds Mail; specs B and C add
 * theirs here, and the nav, the breadcrumb and the anchor follow.
 */
const SECTIONS: readonly Section[] = [
  { id: 'mail', label: 'Mail', icon: <MailIcon />, content: () => <MailSection /> },
  { id: 'providers', label: 'Providers', icon: <ProvidersIcon />, content: () => <ProvidersSection /> },
  { id: 'models', label: 'Model assignments', icon: <ModelsIcon />, content: () => <AssignmentsSection /> },
]

/** The section the address's anchor names before its slash (`#models/mapping`
 *  is the Model assignments section), or the first section when the anchor
 *  names none of them. */
const sectionFromHash = (): Section =>
  SECTIONS.find((s) => s.id === sectionOfHash(location.hash)) ?? SECTIONS[0]!

/**
 * The extension's settings page, in a full tab. Its layout is transcribed in
 * `docs/design/settings-page-anatomy.md`: a nav column with a hairline at its
 * right, a top bar holding the breadcrumb, and one centred column for the
 * current section.
 */
export function SettingsPage() {
  const [current, setCurrent] = useState<Section>(sectionFromHash)

  useEffect(() => {
    const onHash = (): void => setCurrent(sectionFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => { document.title = `${current.label} · Settings · job-form-filler` }, [current])

  return (
    <div className={`flex min-h-screen ${PAGE_GROUND}`} data-jff-settings-root="1">
      <aside className={`w-60 shrink-0 border-0 border-r border-solid ${HAIRLINE} ${NAV_GROUND} px-2 py-3`}>
        <nav aria-label="Settings sections">
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {SECTIONS.map((s) => {
              const on = s.id === current.id
              return (
                <li key={s.id}>
                  <a
                    href={`#${s.id}`} aria-current={on ? 'page' : undefined}
                    className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-[15px] no-underline ${
                      on ? 'bg-neutral-200 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100' : `${MUTED} hover:text-neutral-900 dark:hover:text-neutral-100`}`}
                  >
                    {s.icon}
                    {s.label}
                  </a>
                </li>
              )
            })}
          </ul>
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className={`flex h-16 shrink-0 items-center border-0 border-b border-solid ${HAIRLINE} px-7`}>
          <nav aria-label="Breadcrumb" className="text-[15px]">
            <span className={MUTED}>Settings</span>
            <span className={`mx-2 ${MUTED}`} aria-hidden="true">/</span>
            <span aria-current="page">{current.label}</span>
          </nav>
        </header>
        <main className="flex-1 overflow-y-auto px-8 pt-10 pb-16">
          <section aria-label={current.label} className="mx-auto max-w-[850px]">
            {current.content()}
          </section>
        </main>
      </div>
    </div>
  )
}
