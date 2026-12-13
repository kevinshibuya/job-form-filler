import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  PROVIDER_KINDS, ProvidersListSchema, ProviderSchema, SelfCheckSchema,
  type Provider, type ProviderKind, type ProvidersList, type SelfCheckProvider,
} from '@jff/shared'
import { createHostPort, type HostPort } from '../panel/port'
import { BTN } from '../panel/ui'
import { CARD, FIELD, FIELD_TEXT, H_SECTION, HAIRLINE, MUTED, TEXT_ACTION } from './look'
import { failure } from './signIn'

/*
 * The settings page's Providers section (spec #120, ticket #135), transcribed
 * in `docs/design/settings-page-anatomy.md` from T3 Code's Providers section:
 * one group in two panes, the Providers listed at the left and the chosen
 * one's rows at the right. A Provider's state is the Self-check's reading of
 * it, and the section runs the Self-check again after each change and on
 * "Check again".
 */

const KIND_NAME: Record<ProviderKind, string> = { claude: 'Claude Code', codex: 'Codex' }

const WARN = 'text-amber-700 dark:text-amber-400'
const ROW = `border-0 border-b border-solid ${HAIRLINE} px-5 py-4`

/** What the list's second line and the Status row say of a Provider. */
function stateOf(reading: SelfCheckProvider | undefined): { words: string; working: boolean; detail: string | null } {
  if (reading === undefined) return { words: 'Checking…', working: false, detail: null }
  if (reading.installed && reading.signedIn) {
    const known = [reading.accountType, reading.plan].filter((s): s is string => s !== null && s !== '')
    return { words: ['Signed in', ...known].join(' · '), working: true, detail: null }
  }
  return { words: reading.installed ? 'Signed out' : 'Not installed', working: false, detail: reading.detail }
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M8 3v10M3 8h10" strokeLinecap="round" />
    </svg>
  )
}

function RefreshIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M13.25 8a5.25 5.25 0 1 1-1.54-3.71" strokeLinecap="round" />
      <path d="M13.25 2.75v2.5h-2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** One row of the right pane: a title and its description at the left, one
 *  control at the right. */
function FieldRow({ label, htmlFor, description, children }: {
  label: string; htmlFor: string; description?: string; children: ReactNode
}) {
  return (
    <div className={`flex items-start gap-6 ${ROW}`}>
      <div className="min-w-0 flex-1">
        <label htmlFor={htmlFor} className="block text-[15px] font-medium">{label}</label>
        {description !== undefined && <p className={`mt-1 mb-0 text-[13px] ${MUTED}`}>{description}</p>}
      </div>
      <div className="w-56 shrink-0">{children}</div>
    </div>
  )
}

const RUNTIME = 'mt-6 mb-0 px-5 pt-4 pb-2 text-[17px] font-semibold'

const binaryHelp = (kind: ProviderKind): string => `Path to the ${KIND_NAME[kind]} binary this Provider runs.`
const CONFIG_HOME_HELP = 'The CLI\'s home and config directory, where its sign-in is kept. Empty is the CLI\'s own default.'
const CONFIG_HOME_EMPTY = 'CLI default'

/** A field that saves when it loses focus or on Enter, and keeps what the
 *  user typed when the save fails. */
function SavedField({ id, value, mono, onSave }: {
  id: string; value: string; mono: boolean; onSave: (next: string) => void
}) {
  const [text, setText] = useState(value)
  const commit = (): void => { if (text !== value) onSave(text) }
  return (
    <input
      id={id} type="text" value={text} spellCheck={false}
      placeholder={id.endsWith('config-home') ? CONFIG_HOME_EMPTY : undefined}
      className={mono ? FIELD : FIELD_TEXT}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') commit() }}
    />
  )
}

type Patch = { name?: string; binaryPath?: string; configHome?: string }

/** The chosen Provider's pane: its state, its name and its paths, and Remove. */
function ProviderPane({ provider, reading, busy, onEdit, onRemove }: {
  provider: Provider
  reading: SelfCheckProvider | undefined
  busy: boolean
  onEdit: (patch: Patch) => void
  onRemove: () => void
}) {
  const state = stateOf(reading)
  const id = `jff-provider-${provider.id}`
  return (
    <div data-jff-provider-pane={provider.id}>
      <div className="flex items-baseline gap-3 px-5 pt-4 pb-2">
        <h3 className="m-0 min-w-0 flex-1 truncate text-[17px] font-semibold">{provider.name}</h3>
        <span className={`text-[13px] ${MUTED}`}>{KIND_NAME[provider.kind]}</span>
      </div>
      <div className={ROW}>
        <p className="m-0 text-[15px] font-medium">Status</p>
        <p className={`mt-1 mb-0 text-[13px] ${state.working || reading === undefined ? MUTED : WARN}`} data-jff-provider-status="1">
          {state.words}
        </p>
        {state.detail !== null && <p className={`mt-1 mb-0 text-[13px] break-words ${MUTED}`}>{state.detail}</p>}
      </div>
      <FieldRow label="Display name" htmlFor={`${id}-name`}>
        <SavedField id={`${id}-name`} value={provider.name} mono={false} onSave={(name) => onEdit({ name })} />
      </FieldRow>
      <h4 className={RUNTIME}>Runtime</h4>
      <FieldRow label="Binary path" htmlFor={`${id}-binary-path`} description={binaryHelp(provider.kind)}>
        <SavedField id={`${id}-binary-path`} value={provider.binaryPath} mono onSave={(binaryPath) => onEdit({ binaryPath })} />
      </FieldRow>
      <FieldRow label="Config home" htmlFor={`${id}-config-home`} description={CONFIG_HOME_HELP}>
        <SavedField id={`${id}-config-home`} value={provider.configHome} mono onSave={(configHome) => onEdit({ configHome })} />
      </FieldRow>
      <div className="flex items-center gap-6 px-5 py-4">
        <p className={`m-0 flex-1 text-[13px] ${MUTED}`}>A Provider a Task is assigned to cannot be removed until the Task moves.</p>
        <button type="button" className={BTN} disabled={busy} onClick={onRemove}>Remove</button>
      </div>
    </div>
  )
}

interface Draft { kind: ProviderKind; name: string; binaryPath: string; configHome: string }

/** The add form, in the right pane. The name and the binary path start as the
 *  chosen kind's, and follow a change of kind until the user types in them. */
function AddPane({ bootstrapPaths, draft, setDraft, busy, onAdd }: {
  bootstrapPaths: ProvidersList['bootstrapPaths']
  draft: Draft
  setDraft: (d: Draft) => void
  busy: boolean
  onAdd: () => void
}) {
  const chooseKind = (kind: ProviderKind): void => {
    const old = draft.kind
    setDraft({
      ...draft, kind,
      name: draft.name === KIND_NAME[old] ? KIND_NAME[kind] : draft.name,
      binaryPath: draft.binaryPath === bootstrapPaths[old] ? bootstrapPaths[kind] : draft.binaryPath,
    })
  }
  const submit = (e: FormEvent): void => { e.preventDefault(); onAdd() }
  return (
    <form onSubmit={submit} aria-label="New provider" data-jff-provider-add="1">
      <div className="px-5 pt-4 pb-2">
        <h3 className="m-0 text-[17px] font-semibold">New provider</h3>
      </div>
      <FieldRow label="Kind" htmlFor="jff-provider-new-kind">
        <select
          id="jff-provider-new-kind" value={draft.kind} className={FIELD_TEXT}
          onChange={(e) => chooseKind(e.target.value as ProviderKind)}
        >
          {PROVIDER_KINDS.map((k) => <option key={k} value={k}>{KIND_NAME[k]}</option>)}
        </select>
      </FieldRow>
      <FieldRow label="Display name" htmlFor="jff-provider-new-name" description="Tells two Providers of one kind apart.">
        <input
          id="jff-provider-new-name" type="text" value={draft.name} className={FIELD_TEXT}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
      </FieldRow>
      <h4 className={RUNTIME}>Runtime</h4>
      <FieldRow label="Binary path" htmlFor="jff-provider-new-binary-path" description={binaryHelp(draft.kind)}>
        <input
          id="jff-provider-new-binary-path" type="text" value={draft.binaryPath} spellCheck={false} className={FIELD}
          onChange={(e) => setDraft({ ...draft, binaryPath: e.target.value })}
        />
      </FieldRow>
      <FieldRow label="Config home" htmlFor="jff-provider-new-config-home" description={CONFIG_HOME_HELP}>
        <input
          id="jff-provider-new-config-home" type="text" value={draft.configHome} spellCheck={false}
          placeholder={CONFIG_HOME_EMPTY} className={FIELD}
          onChange={(e) => setDraft({ ...draft, configHome: e.target.value })}
        />
      </FieldRow>
      <div className="flex justify-end px-5 py-4">
        <button type="submit" className={BTN} disabled={busy}>Add provider</button>
      </div>
    </form>
  )
}

/**
 * The Providers section: every Provider with its kind, its name and the
 * Self-check's reading of it, and the forms that add, edit and remove one.
 * A failed request's error shows under the title, and the forms keep what
 * the user typed.
 */
export function ProvidersSection() {
  const portRef = useRef<HostPort | null>(null)
  const port = (): HostPort => (portRef.current ??= createHostPort())
  const [list, setList] = useState<ProvidersList | null>(null)
  const [readings, setReadings] = useState<Map<number, SelfCheckProvider>>(new Map())
  const [chosen, setChosen] = useState<number | 'add' | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Only the newest Self-check's answer is shown. */
  const checkSeq = useRef(0)

  const runCheck = async (): Promise<void> => {
    const seq = ++checkSeq.current
    setChecking(true)
    const res = await port().request('selfCheck', {})
    if (seq !== checkSeq.current) return
    setChecking(false)
    if (!res.ok) { setError(failure(res.error)); return }
    const parsed = SelfCheckSchema.safeParse(res.result)
    if (parsed.success) setReadings(new Map(parsed.data.providers.map((p) => [p.id, p])))
  }

  const newDraft = (paths: ProvidersList['bootstrapPaths']): Draft =>
    ({ kind: 'claude', name: KIND_NAME.claude, binaryPath: paths.claude, configHome: '' })

  useEffect(() => {
    let live = true
    void port().request('providers.list', {}).then((res) => {
      if (!live) return
      if (!res.ok) { setError(failure(res.error)); return }
      const parsed = ProvidersListSchema.safeParse(res.result)
      if (!parsed.success) { setError('The Native host answered a Provider list this page cannot read.'); return }
      setList(parsed.data)
      setChosen(parsed.data.providers[0]?.id ?? 'add')
      setDraft(newDraft(parsed.data.bootstrapPaths))
    })
    void runCheck()
    return () => { live = false }
  }, [])

  useEffect(() => () => { portRef.current?.disconnect() }, [])

  const add = async (): Promise<void> => {
    if (draft === null) return
    if (draft.name.trim() === '' || draft.binaryPath.trim() === '') {
      setError('A Provider needs a name and a binary path.')
      return
    }
    setBusy(true)
    setError(null)
    const res = await port().request('providers.add', {
      kind: draft.kind, name: draft.name.trim(), binaryPath: draft.binaryPath.trim(), configHome: draft.configHome.trim(),
    })
    setBusy(false)
    const added = res.ok ? ProviderSchema.safeParse(res.result) : null
    if (!res.ok) { setError(failure(res.error)); return }
    if (added === null || !added.success) { setError('The Native host answered a Provider this page cannot read.'); return }
    setList((l) => (l === null ? l : { ...l, providers: [...l.providers, added.data] }))
    setChosen(added.data.id)
    if (list !== null) setDraft(newDraft(list.bootstrapPaths))
    void runCheck()
  }

  const edit = async (id: number, patch: Patch): Promise<void> => {
    const blank = (patch.name !== undefined && patch.name.trim() === '') || (patch.binaryPath !== undefined && patch.binaryPath.trim() === '')
    if (blank) { setError('A Provider needs a name and a binary path.'); return }
    setBusy(true)
    setError(null)
    const trimmed = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, (v as string).trim()]))
    const res = await port().request('providers.edit', { id, ...trimmed })
    setBusy(false)
    if (!res.ok) { setError(failure(res.error)); return }
    const edited = ProviderSchema.safeParse(res.result)
    if (!edited.success) { setError('The Native host answered a Provider this page cannot read.'); return }
    setList((l) => (l === null ? l : { ...l, providers: l.providers.map((p) => (p.id === id ? edited.data : p)) }))
    void runCheck()
  }

  const remove = async (id: number): Promise<void> => {
    setBusy(true)
    setError(null)
    const res = await port().request('providers.remove', { id })
    setBusy(false)
    if (!res.ok) { setError(failure(res.error)); return }
    const rest = list?.providers.filter((p) => p.id !== id) ?? []
    setList((l) => (l === null ? l : { ...l, providers: rest }))
    setChosen(rest[0]?.id ?? 'add')
  }

  const chosenProvider = list?.providers.find((p) => p.id === chosen)

  return (
    <div data-jff-providers="1">
      <div className="flex items-center gap-4">
        <h2 className={`${H_SECTION} flex-1`}>Providers</h2>
        <button
          type="button" className={`inline-flex items-center gap-1.5 ${TEXT_ACTION}`}
          disabled={checking} onClick={() => { setError(null); void runCheck() }}
        >
          <RefreshIcon />
          {checking ? 'Checking…' : 'Check again'}
        </button>
      </div>
      <p className={`mt-0 mb-4 ${MUTED}`}>
        A Provider uses the sign-in its CLI home already holds. The tool never signs in for you: sign in with the CLI
        in a terminal, then check again.
      </p>
      {error !== null && (
        <p role="alert" className="mt-0 mb-4 whitespace-pre-line text-red-700 dark:text-red-400">{error}</p>
      )}
      {list === null
        ? (error === null && <p className={`m-0 ${MUTED}`}>Reading the Providers…</p>)
        : (
          <div className={`${CARD} flex overflow-hidden`}>
            <ul aria-label="Providers" className={`m-0 w-[270px] shrink-0 list-none border-0 border-r border-solid ${HAIRLINE} p-0`}>
              {list.providers.map((p) => {
                const state = stateOf(readings.get(p.id))
                const on = p.id === chosen
                return (
                  <li key={p.id} className={`border-0 border-b border-solid ${HAIRLINE}`}>
                    <button
                      type="button" aria-current={on ? 'true' : undefined} data-jff-provider={p.id}
                      onClick={() => setChosen(p.id)}
                      className={`block w-full cursor-pointer border-0 px-5 py-4 text-left text-inherit ${
                        on ? 'bg-neutral-100 dark:bg-neutral-800' : 'bg-transparent hover:bg-neutral-50 dark:hover:bg-neutral-800/50'}`}
                    >
                      <span className="flex items-baseline gap-2">
                        <span className="min-w-0 truncate text-[15px] font-medium">{p.name}</span>
                        <span className={`shrink-0 text-[13px] ${MUTED}`}>{KIND_NAME[p.kind]}</span>
                      </span>
                      <span className={`mt-1 block text-[13px] ${state.working || !readings.has(p.id) ? MUTED : WARN}`}>{state.words}</span>
                      {state.detail !== null && (
                        <span className={`mt-0.5 block text-[13px] break-words ${MUTED}`}>{state.detail}</span>
                      )}
                    </button>
                  </li>
                )
              })}
              <li>
                <button
                  type="button" aria-current={chosen === 'add' ? 'true' : undefined} onClick={() => setChosen('add')}
                  className={`flex w-full cursor-pointer items-center gap-2 border-0 px-5 py-4 text-left text-[15px] text-inherit ${
                    chosen === 'add' ? 'bg-neutral-100 dark:bg-neutral-800' : 'bg-transparent hover:bg-neutral-50 dark:hover:bg-neutral-800/50'}`}
                >
                  <PlusIcon />
                  Add provider
                </button>
              </li>
            </ul>
            <div className="min-w-0 flex-1">
              {chosenProvider !== undefined && (
                <ProviderPane
                  key={chosenProvider.id} provider={chosenProvider} reading={readings.get(chosenProvider.id)} busy={busy}
                  onEdit={(patch) => { void edit(chosenProvider.id, patch) }}
                  onRemove={() => { void remove(chosenProvider.id) }}
                />
              )}
              {chosen === 'add' && draft !== null && (
                <AddPane bootstrapPaths={list.bootstrapPaths} draft={draft} setDraft={setDraft} busy={busy} onAdd={() => { void add() }} />
              )}
            </div>
          </div>
        )}
    </div>
  )
}
