import { useEffect, useRef, useState } from 'react'
import { LimitsListSchema, SessionUsageSchema, type LimitsList, type LimitWindow, type ModelTokens, type SessionUsage } from '@jff/shared'
import type { WatchedPort } from './port'
import { MUTED } from './ui'

/*
 * The Usage strip (spec #120, ticket #134): the current Session's Usage per
 * model and each Provider's Limit windows. Its anatomy is transcribed from T3
 * Code's Usage overlay (docs/design/usage-strip-anatomy.md).
 *
 * When it asks: Limit windows when it opens and on a click of refresh; the
 * Session's Usage when the Session changes and on refresh; both after the
 * port says a response reported an AI call. No timer asks.
 */

export interface UsageStripProps {
  port: WatchedPort
  /** The current Session's id; null with no Session, and no Usage is shown. */
  sessionId: string | null
  /** The clock the reset times count from. A test hands in a fixed one. */
  now?: () => number
}

type Limits = { state: 'reading' } | { state: 'failed' } | { state: 'read'; list: LimitsList }

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 3 })
/** A token figure as the strip writes it: short, three significant digits. */
const tokens = (n: number): string => COMPACT.format(n)

/** A single token figure is the sum of input, cached and output (spec #120, decision 52). */
const totalOf = (m: ModelTokens): number => m.input + m.cached + m.output

const LABELS: Record<LimitWindow['kind'], string> = { session: 'Session', weekly: 'Weekly', weeklyModel: 'Weekly' }
const labelOf = (w: LimitWindow): string => (w.kind === 'weeklyModel' ? `${LABELS.weeklyModel} · ${w.model ?? 'one model'}` : LABELS[w.kind])

/** The time to a reset in its two largest units, "2d 9h" or "4h 34m"; "now" once it is due. */
export function resetIn(resetsAt: string, now: number): string {
  const at = Date.parse(resetsAt)
  if (Number.isNaN(at)) return resetsAt
  const minutes = Math.ceil((at - now) / 60_000)
  if (minutes <= 0) return 'now'
  const d = Math.floor(minutes / 1440)
  const h = Math.floor((minutes % 1440) / 60)
  const m = minutes % 60
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

export function UsageStrip({ port, sessionId, now = Date.now }: UsageStripProps) {
  const [limits, setLimits] = useState<Limits>({ state: 'reading' })
  const [usage, setUsage] = useState<SessionUsage | null>(null)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  // Each answer is kept only when it is the newest asked for: an older one
  // that lands late does not overwrite a newer one.
  const asked = useRef({ limits: 0, usage: 0 })

  const askLimits = async (): Promise<void> => {
    const ticket = ++asked.current.limits
    const r = await port.request('limits.list', {})
    if (ticket !== asked.current.limits) return
    const parsed = r.ok ? LimitsListSchema.safeParse(r.result) : null
    setLimits(parsed?.success === true ? { state: 'read', list: parsed.data } : { state: 'failed' })
  }

  const askUsage = async (): Promise<void> => {
    const id = sessionRef.current
    const ticket = ++asked.current.usage
    if (id === null) { setUsage(null); return }
    const r = await port.request('usage.session', { id })
    if (ticket !== asked.current.usage) return
    const parsed = r.ok ? SessionUsageSchema.safeParse(r.result) : null
    setUsage(parsed?.success === true ? parsed.data : null)
  }

  // Limit windows when the strip opens, and both after every AI call the port reports.
  useEffect(() => {
    void askLimits()
    return port.onAiCall(() => { void askUsage(); void askLimits() })
  }, [port])

  // The Session's Usage whenever the Session changes: a reopened Side panel
  // shows what its Session already spent.
  useEffect(() => { void askUsage() }, [port, sessionId])

  const refresh = (): void => { void askUsage(); void askLimits() }

  return (
    <section className="mt-4 border-t border-neutral-200 pt-2 text-[13px] dark:border-neutral-700" data-jff-usage="1">
      <div className="flex items-center justify-between">
        <h2 className="m-0 text-[13px] font-semibold">Usage</h2>
        <button
          type="button" aria-label="Refresh usage" title="Refresh usage" onClick={refresh}
          className={`cursor-pointer rounded-md border-0 bg-transparent px-1.5 py-0.5 hover:text-blue-700 dark:hover:text-blue-300 ${MUTED}`}
        >
          ↻
        </button>
      </div>

      {sessionId !== null && usage !== null && (
        <div className="mt-1.5" data-jff-session-usage="1">
          {usage.models.length === 0
            ? <p className={`m-0 ${MUTED}`}>No AI calls in this Session yet.</p>
            : (
                <ul className="m-0 list-none divide-y divide-neutral-200 p-0 dark:divide-neutral-700">
                  {usage.models.map((m) => (
                    <li key={m.model} className="py-1" data-jff-usage-model={m.model}>
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate">{m.model}</span>
                        <span className="tabular-nums" data-jff-usage-total="1" title={`${totalOf(m).toLocaleString('en')} tokens`}>{tokens(totalOf(m))}</span>
                      </div>
                      <div className={`tabular-nums ${MUTED}`} data-jff-usage-parts="1">
                        {`input ${tokens(m.input)} · cached ${tokens(m.cached)} · output ${tokens(m.output)}`}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
        </div>
      )}

      {limits.state === 'reading' && <p className={`m-0 mt-1.5 ${MUTED}`}>Reading Limit windows…</p>}
      {limits.state === 'failed' && <p className={`m-0 mt-1.5 ${MUTED}`}>Limit windows could not be read.</p>}
      {limits.state === 'read' && limits.list.providers.map((p) => (
        <div key={p.id} className="mt-2.5" data-jff-limits-provider={String(p.id)}>
          <div className="font-medium" data-jff-limits-name="1">{p.name}</div>
          {p.limits.available
            ? p.limits.windows.map((w) => (
                <div key={`${w.kind}:${w.model ?? ''}`} className="mt-1" data-jff-limit-window={w.kind}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span data-jff-limit-label="1">{labelOf(w)}</span>
                    <span className="tabular-nums" data-jff-limit-used="1">{`${Math.round(w.usedShare * 100)}% used`}</span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700" aria-hidden="true">
                      <div className="h-full rounded-full bg-neutral-600 dark:bg-neutral-300" style={{ width: `${Math.round(w.usedShare * 100)}%` }} />
                    </div>
                    <span
                      className={`tabular-nums ${MUTED}`} data-jff-limit-reset="1"
                      title={`resets ${new Date(w.resetsAt).toLocaleString()}`}
                    >
                      {`↻ ${resetIn(w.resetsAt, now())}`}
                    </span>
                  </div>
                </div>
              ))
            : <p className={`m-0 ${MUTED}`}>{`unavailable: ${p.limits.reason}`}</p>}
        </div>
      ))}
    </section>
  )
}
