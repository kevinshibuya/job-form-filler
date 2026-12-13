import { useEffect, useRef, useState } from 'react'
import {
  AssignmentsListSchema, isTask, ProviderModelsSchema, ProvidersListSchema, TASK_NAMES, TaskAssignmentSchema,
  type ModelInfo, type Provider, type Task, type TaskAssignment,
} from '@jff/shared'
import { createHostPort, type HostPort } from '../panel/port'
import { CARD, FIELD, FIELD_TEXT, H_SECTION, HAIRLINE, MUTED, TEXT_ACTION } from './look'
import { failure } from './signIn'

/*
 * The settings page's Model assignments section (spec #120, ticket #136),
 * transcribed in `docs/design/settings-page-anatomy.md` from the Models part
 * of T3 Code's Providers section. One row per Task: its Provider, its model
 * from that Provider's live list or typed, and its effort. A row is the
 * Task's default until the user chooses, and a chosen row can be reset.
 */

const WARN = 'text-amber-700 dark:text-amber-400'

/** An outline dropdown: the words field without its full width. */
const SELECT = FIELD_TEXT.replace('w-full ', '')

/** A Checker and the writer whose text it reads again. */
const CHECKED: Partial<Record<Task, Task>> = { reviewDraft: 'generate', applicationEmailCheck: 'applicationEmail' }

/** Every effort, offered for a typed model id when the Provider's own list
 *  cannot say which efforts it knows. */
const EVERY_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/** The Model choice that opens the field for a typed id. */
const OTHER = 'other'

/** A Provider's model list, as this page last read it. */
type ModelList =
  | { state: 'loading' }
  | { state: 'read'; models: ModelInfo[] }
  | { state: 'unavailable'; reason: string }

/** A Task's Provider changed and its model not yet chosen: nothing is sent. */
type Pending = { providerId: number }

/** The efforts a typed model id offers: every effort the Provider's listed
 *  models know, in the order they first appear, or the fixed list when the
 *  Provider lists none. */
function everyEffort(list: ModelList | undefined): string[] {
  const known = list?.state === 'read' ? [...new Set(list.models.flatMap((m) => m.efforts))] : []
  return known.length > 0 ? known : [...EVERY_EFFORT]
}

/** The efforts a model offers: its supported efforts, or every effort for a
 *  typed id. Null: the model is not in the Provider's list. */
const effortsOf = (list: ModelList | undefined, model: string): { efforts: string[]; defaultEffort: string | null } => {
  const info = list?.state === 'read' ? list.models.find((m) => m.id === model) : undefined
  return info === undefined
    ? { efforts: everyEffort(list), defaultEffort: null }
    : { efforts: info.efforts, defaultEffort: info.defaultEffort }
}

/** The Task a `#models/<task>` anchor names, or null. */
function taskOfHash(hash: string): Task | null {
  const [section, task] = hash.replace(/^#/, '').split('/')
  return section === 'models' && task !== undefined && isTask(task) ? task : null
}

/** A field for a typed model id: sent on Enter or when it loses focus. */
function TypedModel({ value, disabled, onSend }: { value: string; disabled: boolean; onSend: (model: string) => void }) {
  const [text, setText] = useState(value)
  useEffect(() => { setText(value) }, [value])
  const commit = (): void => {
    const model = text.trim()
    if (model !== '' && model !== value) onSend(model)
  }
  return (
    <input
      type="text" aria-label="Model id" value={text} spellCheck={false} disabled={disabled}
      placeholder="Type a model id" className={FIELD}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') commit() }}
    />
  )
}

/** One Task's row: its name and whether it is the default, then its Provider,
 *  model and effort. */
function AssignmentRow({ row, providers, lists, pending, warnAgainst, marked, busy, onProvider, onSet, onReset }: {
  row: TaskAssignment
  providers: Provider[]
  lists: Map<number, ModelList>
  pending: Pending | undefined
  /** The writer whose Provider and model this Checker's row equals, if any. */
  warnAgainst: Task | null
  marked: boolean
  busy: boolean
  onProvider: (providerId: number) => void
  onSet: (providerId: number, model: string, effort: string | null) => void
  onReset: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [other, setOther] = useState(false)
  useEffect(() => { if (marked) ref.current?.scrollIntoView?.({ block: 'center' }) }, [marked])

  const providerId = pending?.providerId ?? row.provider?.id ?? null
  const model = pending === undefined ? row.model : null
  const list = providerId === null ? undefined : lists.get(providerId)
  const listed = list?.state === 'read' ? list.models : []
  const typedId = model !== null && list?.state === 'read' && !listed.some((m) => m.id === model)
  const showTyped = list?.state === 'unavailable' || (list?.state === 'read' && (other || typedId))
  const { efforts, defaultEffort } = model === null ? { efforts: [], defaultEffort: null } : effortsOf(list, model)
  const effortChoices = row.effort !== null && pending === undefined && !efforts.includes(row.effort) ? [...efforts, row.effort] : efforts

  /** A new model keeps the row's effort when the model supports it. */
  const send = (next: string): void => {
    if (providerId === null) return
    const keep = row.effort !== null && effortsOf(list, next).efforts.includes(row.effort)
    setOther(false)
    onSet(providerId, next, keep ? row.effort : null)
  }

  const modelValue = model === null ? '' : (other || typedId ? OTHER : model)

  return (
    <div
      ref={ref} role="group" aria-label={TASK_NAMES[row.task]}
      aria-current={marked ? 'true' : undefined} data-jff-assignment={row.task}
      className={`border-0 border-b border-solid ${HAIRLINE} px-5 py-4 last:border-b-0 ${marked ? 'bg-neutral-100 dark:bg-neutral-800' : ''}`}
    >
      <div className="flex items-start gap-6">
        <div className="w-48 shrink-0">
          <p className="m-0 text-[15px] font-medium">{TASK_NAMES[row.task]}</p>
          <p className={`mt-1 mb-0 text-[13px] ${MUTED}`}>
            <span data-jff-assignment-source="1">{row.source === 'default' ? 'Default' : 'Chosen'}</span>
            {row.source === 'chosen' && (
              <>
                <span aria-hidden="true"> · </span>
                <button type="button" className={TEXT_ACTION} disabled={busy} onClick={onReset}>Reset</button>
              </>
            )}
          </p>
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-2">
          <select
            aria-label="Provider" className={`${SELECT} w-40`} disabled={busy}
            value={providerId === null ? '' : String(providerId)}
            onChange={(e) => { setOther(false); onProvider(Number(e.target.value)) }}
          >
            {providerId === null && <option value="">No Provider</option>}
            {providers.map((p) => <option key={p.id} value={String(p.id)}>{p.name}</option>)}
          </select>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {list?.state !== 'unavailable' && (
              <select
                aria-label="Model" className={FIELD_TEXT} disabled={busy || list?.state !== 'read'} value={list?.state === 'read' ? modelValue : ''}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === OTHER) setOther(true)
                  else if (v !== '') send(v)
                }}
              >
                {list?.state !== 'read' && <option value="">{providerId === null ? 'No model' : 'Reading models…'}</option>}
                {list?.state === 'read' && model === null && <option value="">Choose a model</option>}
                {listed.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
                {list?.state === 'read' && <option value={OTHER}>Other model id…</option>}
              </select>
            )}
            {showTyped && <TypedModel value={model ?? ''} disabled={busy} onSend={send} />}
          </div>
          <select
            aria-label="Effort" className={`${SELECT} w-36`} disabled={busy || model === null || providerId === null}
            value={pending === undefined ? (row.effort ?? '') : ''}
            onChange={(e) => {
              if (providerId === null || model === null) return
              onSet(providerId, model, e.target.value === '' ? null : e.target.value)
            }}
          >
            <option value="">{defaultEffort === null ? 'Default' : `Default (${defaultEffort})`}</option>
            {effortChoices.map((e) => <option key={e} value={e}>{e}</option>)}
          </select>
        </div>
      </div>
      {list?.state === 'unavailable' && (
        <p role="note" className={`mt-2 mb-0 text-[13px] ${MUTED}`}>
          The model list is unavailable: {list.reason}. Type a model id.
        </p>
      )}
      {warnAgainst !== null && (
        <p role="note" className={`mt-2 mb-0 text-[13px] ${WARN}`}>
          Same Provider and model as {TASK_NAMES[warnAgainst]}: this second reading is not independent.
        </p>
      )}
    </div>
  )
}

/**
 * The Model assignments section: every Task with the Provider, model and
 * effort it runs on. A failed request's error shows under the title.
 */
export function AssignmentsSection() {
  const portRef = useRef<HostPort | null>(null)
  const port = (): HostPort => (portRef.current ??= createHostPort())
  const [providers, setProviders] = useState<Provider[]>([])
  const [rows, setRows] = useState<TaskAssignment[] | null>(null)
  const [lists, setLists] = useState<Map<number, ModelList>>(new Map())
  const [pending, setPending] = useState<Partial<Record<Task, Pending>>>({})
  const [busy, setBusy] = useState<Task | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [marked, setMarked] = useState<Task | null>(() => taskOfHash(location.hash))
  /** The Providers whose list was asked for, so each is asked once. */
  const asked = useRef(new Set<number>())

  const loadModels = (id: number): void => {
    if (asked.current.has(id)) return
    asked.current.add(id)
    setLists((m) => new Map(m).set(id, { state: 'loading' }))
    void port().request('providers.models', { id }).then((res) => {
      const parsed = res.ok ? ProviderModelsSchema.safeParse(res.result) : null
      const next: ModelList = !res.ok
        ? { state: 'unavailable', reason: failure(res.error).replace(/\.$/, '') }
        : parsed?.success === true
          ? { state: 'read', models: parsed.data.models }
          : { state: 'unavailable', reason: 'the Native host answered a list this page cannot read' }
      setLists((m) => new Map(m).set(id, next))
    })
  }

  useEffect(() => {
    let live = true
    void Promise.all([port().request('providers.list', {}), port().request('assignments.list', {})]).then(([p, a]) => {
      if (!live) return
      if (!p.ok) { setError(failure(p.error)); return }
      if (!a.ok) { setError(failure(a.error)); return }
      const list = ProvidersListSchema.safeParse(p.result)
      const assignments = AssignmentsListSchema.safeParse(a.result)
      if (!list.success || !assignments.success) { setError('The Native host answered Model assignments this page cannot read.'); return }
      setProviders(list.data.providers)
      setRows(assignments.data.assignments)
      for (const id of new Set(assignments.data.assignments.flatMap((r) => (r.provider === null ? [] : [r.provider.id])))) loadModels(id)
    })
    return () => { live = false }
  }, [])

  useEffect(() => {
    const onHash = (): void => setMarked(taskOfHash(location.hash))
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => () => { portRef.current?.disconnect() }, [])

  const settle = (task: Task, res: Awaited<ReturnType<HostPort['request']>>): void => {
    setBusy(null)
    if (!res.ok) { setError(failure(res.error)); return }
    const parsed = TaskAssignmentSchema.safeParse(res.result)
    if (!parsed.success) { setError('The Native host answered an assignment this page cannot read.'); return }
    setRows((rs) => rs?.map((r) => (r.task === task ? parsed.data : r)) ?? rs)
    setPending((p) => { const { [task]: _, ...rest } = p; return rest })
  }

  const set = async (task: Task, providerId: number, model: string, effort: string | null): Promise<void> => {
    setBusy(task)
    setError(null)
    settle(task, await port().request('assignments.set', { task, providerId, model, effort }))
  }

  const reset = async (task: Task): Promise<void> => {
    setBusy(task)
    setError(null)
    settle(task, await port().request('assignments.reset', { task }))
  }

  /** A Provider other than the row's waits for its model; the row's own
   *  Provider puts the row back as it is stored. */
  const chooseProvider = (task: Task, providerId: number): void => {
    const own = byTask.get(task)?.provider?.id === providerId
    setPending((p) => { const { [task]: _, ...rest } = p; return own ? rest : { ...rest, [task]: { providerId } } })
    loadModels(providerId)
  }

  const byTask = new Map(rows?.map((r) => [r.task, r]))
  /** The writer a Checker's row matches on Provider and model, if any. */
  const sameAsWriter = (row: TaskAssignment): Task | null => {
    const writer = CHECKED[row.task]
    const w = writer === undefined ? undefined : byTask.get(writer)
    if (writer === undefined || w === undefined || row.provider === null || w.provider === null || row.model === null) return null
    return w.provider.id === row.provider.id && w.model === row.model ? writer : null
  }

  return (
    <div data-jff-assignments="1">
      <h2 className={H_SECTION}>Model assignments</h2>
      <p className={`mt-0 mb-4 ${MUTED}`}>
        The Provider, model and effort each Task runs on. A Task you have not changed follows the Providers you have,
        and a change is used from the next AI call on.
      </p>
      {error !== null && (
        <p role="alert" className="mt-0 mb-4 whitespace-pre-line text-red-700 dark:text-red-400">{error}</p>
      )}
      {rows === null
        ? (error === null && <p className={`m-0 ${MUTED}`}>Reading the Model assignments…</p>)
        : (
          <div className={CARD}>
            {rows.map((row) => (
              <AssignmentRow
                key={row.task} row={row} providers={providers} lists={lists} pending={pending[row.task]}
                warnAgainst={sameAsWriter(row)} marked={marked === row.task} busy={busy === row.task}
                onProvider={(id) => chooseProvider(row.task, id)}
                onSet={(id, model, effort) => { void set(row.task, id, model, effort) }}
                onReset={() => { void reset(row.task) }}
              />
            ))}
          </div>
        )}
    </div>
  )
}
