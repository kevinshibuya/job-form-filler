import { TASKS, type HostError, type HostErrorKind, type HostRequest, type HostResponse, type ModelInfo, type SelfCheck, type Task, type TaskAssignment } from '@jff/shared'

/** Compile-time test-seam flag, defined in vite.config.ts (and by vitest). A
 *  release build defines it false, which strips the fake port from the bundle. */
declare const __JFF_TEST_SEAM__: boolean

export const HOST_NAME = 'com.kevin.jobformfiller'

/** A failed request's error keeps the Task and the Provider of a failed AI
 *  call, as the Native host sent them (ticket #129). `aiCalls` is how many AI
 *  calls the request made, on a request that can make one (ticket #133). */
export type PortResult<T> =
  | { ok: true; result: T; aiCalls?: number }
  | { ok: false; error: HostError; aiCalls?: number }

/** A response as the port hands it on: its result or error, and its count of
 *  AI calls when the Native host sent one. */
function resultOf<T>(res: HostResponse): PortResult<T> {
  const counted = res.aiCalls === undefined ? {} : { aiCalls: res.aiCalls }
  return res.ok ? { ok: true, result: res.result as T, ...counted } : { ok: false, error: res.error, ...counted }
}

export interface HostPort {
  /** `requestId` is normally generated; the retrying wrapper passes the SAME id on its replay. */
  request<T>(method: HostRequest['method'], params: unknown, requestId?: string): Promise<PortResult<T>>
  onDisconnect(cb: () => void): void
  disconnect(): void
}

/** The spec's error table, rendered for a human. No spaced em-dashes. */
export const ERROR_COPY: Record<HostErrorKind, string> = {
  not_installed: 'AI helper not found. Check the host config path.',
  not_authed: 'AI helper not signed in. Run `claude` or `codex login` in a terminal, then retry.',
  rate_limit: 'Subscription rate limit. Retry later; fields are left as needs-input.',
  timeout: 'AI call failed. Retry or fill manually.',
  process: 'AI call failed. Retry or fill manually.',
  invalid_output: 'AI returned unusable output. Fields are left as needs-input.',
  db: 'Local database error. See ~/.job-form-filler/host.log.',
  bad_request: 'The panel sent something the host did not understand. Re-scan.',
  unreachable: 'Local host unreachable. Re-run the install script, then reopen Chrome.',
  no_provider: 'No AI Provider to run this on. Add one in settings, under Providers.',
}

type Pending = (r: PortResult<unknown>) => void

/**
 * A backstop, not a UX deadline. Every host call is bounded well under this
 * (240s per spawn, at most doubled by one retry, plus backoff), so a request
 * that passes it means the host process is wedged rather than slow. Without it
 * a wedged host leaves the panel on "Waiting for the local host…" forever,
 * with no way back other than closing it.
 */
const REQUEST_DEADLINE_MS = 600_000

export function createNativeHostPort(connect: () => chrome.runtime.Port = () => chrome.runtime.connectNative(HOST_NAME)): HostPort {
  const port = connect()
  const pending = new Map<string, Pending>()
  const disconnectCbs: (() => void)[] = []
  let alive = true

  port.onMessage.addListener((raw: unknown) => {
    const res = raw as HostResponse
    const resolve = pending.get(res?.requestId)
    if (resolve === undefined) return // a response we never asked for; ignore it
    pending.delete(res.requestId)
    resolve(resultOf(res))
  })

  port.onDisconnect.addListener(() => {
    // Reading lastError marks it handled; otherwise Chrome logs an
    // "Unchecked runtime.lastError" console error when no host is installed.
    // (typeof guard: unit tests drive this with a fake port and no chrome global.)
    if (typeof chrome !== 'undefined') void chrome.runtime.lastError
    alive = false
    for (const [, resolve] of pending) {
      resolve({ ok: false, error: { kind: 'unreachable', message: ERROR_COPY.unreachable } })
    }
    pending.clear()
    for (const cb of disconnectCbs) cb()
  })

  return {
    request<T>(method: HostRequest['method'], params: unknown, requestId: string = crypto.randomUUID()): Promise<PortResult<T>> {
      if (!alive) return Promise.resolve({ ok: false, error: { kind: 'unreachable', message: ERROR_COPY.unreachable } })
      return new Promise<PortResult<T>>((resolve) => {
        // A late response for a timed-out id finds no pending entry and is
        // ignored by the message listener, so the deadline needs no other guard.
        const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
          pending.delete(requestId)
          resolve({ ok: false, error: { kind: 'timeout', message: ERROR_COPY.timeout } })
        }, REQUEST_DEADLINE_MS)
        pending.set(requestId, ((r) => { clearTimeout(timer); resolve(r as PortResult<T>) }) as Pending)
        port.postMessage({ requestId, method, params })
      })
    },
    onDisconnect(cb) { disconnectCbs.push(cb) },
    disconnect() { alive = false; port.disconnect() },
  }
}

/**
 * One reconnect-and-replay on top of the native port. A request that dies with
 * `unreachable` is re-sent ONCE, with the SAME requestId, through a fresh port
 * (Chrome relaunches the host on connectNative). If the first attempt completed
 * host-side, request_log replays the ORIGINAL response — a paid claude call is
 * never run twice. onDisconnect subscribers are notified only when the retry
 * also fails, so a successful reconnect never flashes an error banner.
 *
 * Deliberate: this wrapper does NOT subscribe to the inner port's onDisconnect. An
 * IDLE host death is invisible to the user and the next request reconnects
 * transparently, so a banner there would be a false alarm. Subscribers fire only
 * when a live request could not be completed even after the reconnect.
 */
export function createRetryingHostPort(makePort: () => HostPort = () => createNativeHostPort()): HostPort {
  let inner = makePort()
  const disconnectCbs: (() => void)[] = []
  return {
    async request<T>(method: HostRequest['method'], params: unknown, requestId: string = crypto.randomUUID()): Promise<PortResult<T>> {
      const failed = inner
      const first = await failed.request<T>(method, params, requestId)
      if (first.ok || first.error.kind !== 'unreachable') return first
      // Reconnect ONCE per dead port, not once per in-flight request. Concurrent
      // requests all observe the same dead `inner` and must share the ONE
      // replacement: a second connectNative would launch a second host process and
      // break the single-SQLite-writer invariant. The dead port is disconnected
      // rather than dropped, so Chrome tears its child process down.
      if (inner === failed) {
        failed.disconnect()
        inner = makePort()
      }
      const second = await inner.request<T>(method, params, requestId)
      if (!second.ok && second.error.kind === 'unreachable') for (const cb of disconnectCbs) cb()
      return second
    },
    onDisconnect(cb) { disconnectCbs.push(cb) },
    disconnect() { inner.disconnect() },
  }
}

/** A port that says when a request's response reports an AI call. */
export interface WatchedPort extends HostPort {
  /** Calls `cb` after each response that reports at least one AI call, or a
   *  failure that names a Provider. Returns the unsubscribe. */
  onAiCall(cb: () => void): () => void
}

/**
 * The one place the Side panel learns that an AI call happened (ticket #134):
 * every request goes through this port, so whatever asks for Usage and Limit
 * windows after one listens here, and not at each place a request is sent.
 * A response that reports AI calls, or a failure that names the Provider it
 * failed on, tells the listeners once; anything else tells nobody.
 */
export function watchAiCalls(inner: HostPort): WatchedPort {
  const listeners = new Set<() => void>()
  return {
    async request<T>(method: HostRequest['method'], params: unknown, requestId?: string): Promise<PortResult<T>> {
      const r = await inner.request<T>(method, params, requestId)
      if ((r.aiCalls ?? 0) > 0 || (!r.ok && r.error.provider != null)) for (const cb of [...listeners]) cb()
      return r
    },
    onAiCall(cb) {
      const own = (): void => cb()
      listeners.add(own)
      return () => { listeners.delete(own) }
    },
    onDisconnect(cb) { inner.onDisconnect(cb) },
    disconnect() { inner.disconnect() },
  }
}

declare global {
  interface Window {
    /** Injected by the Playwright full-loop smoke to bridge to a REAL host child process. */
    __jffHostBridge?: (req: { requestId: string; method: string; params: unknown }) => Promise<HostResponse>
  }
}

const FAKE_SELF_CHECK: SelfCheck = {
  node: { ok: true, version: 'v20.0.0' },
  db: { ok: true, path: '(fake)' },
  providers: [
    { id: 1, name: 'Claude Code', kind: 'claude', installed: true, signedIn: true, detail: 'signed in', accountType: null, plan: null },
    { id: 2, name: 'Codex', kind: 'codex', installed: true, signedIn: true, detail: 'signed in', accountType: null, plan: null },
  ],
}

/** The canned models of each kind, with their efforts. */
const FAKE_MODELS: Record<'claude' | 'codex', ModelInfo[]> = {
  claude: [
    { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null },
    { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: null },
  ],
  codex: [{ id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' }],
}

const fakeProvider = (id: number): TaskAssignment['provider'] => {
  const p = FAKE_SELF_CHECK.providers.find((x) => x.id === id)!
  return { id: p.id, name: p.name, kind: p.kind }
}

/** A Task's default with both canned Providers: the writers on Claude, the rest on Codex. */
const fakeAssignment = (task: Task): TaskAssignment => (task === 'generate' || task === 'applicationEmail'
  ? { task, source: 'default', provider: fakeProvider(1), model: 'claude-opus-5-5', effort: null }
  : { task, source: 'default', provider: fakeProvider(2), model: 'gpt-6.2-sol', effort: null })

/** `assignments.set`'s answer: the row as the request chose it. */
function fakeChosen(params: unknown): TaskAssignment | null {
  const p = params as Partial<{ task: Task; providerId: number; model: string; effort: string | null }> | null
  if (p?.task === undefined || p.providerId === undefined || p.model === undefined) return null
  return { task: p.task, source: 'chosen', provider: fakeProvider(p.providerId), model: p.model, effort: p.effort ?? null }
}

/**
 * In-page stand-in for the native port. Two modes:
 *  - a Playwright test may install `window.__jffHostBridge`, in which case every
 *    request is forwarded to a real host process the test spawned;
 *  - otherwise it answers with harmless canned data so the panel can be rendered
 *    and clicked in a browser without any host installed.
 */
export function createFakeHostPort(): HostPort {
  return {
    async request<T>(method: HostRequest['method'], params: unknown, requestId: string = crypto.randomUUID()): Promise<PortResult<T>> {
      if (typeof window.__jffHostBridge === 'function') {
        return resultOf<T>(await window.__jffHostBridge({ requestId, method, params }))
      }
      const canned: Record<string, unknown> = {
        selfCheck: FAKE_SELF_CHECK,
        // O3: the canned persona is ONBOARDED — a complete profile — so the
        // seam-built panel (e2e foundation, dev clicking around) lands on the
        // normal flow, not the onboarding gate. Gate tests install their own
        // __jffHostBridge with an empty profile.
        'profile.get': { email: 'fake@example.com', phone: '+15550100', fullName: 'Fake User', country: 'Canada' },
        // A1: the canned persona has applied to NOTHING — the revisit badge
        // (Task 7) reads `applied` off this shape, so the miss must be an
        // explicit null, never a missing key answering {}.
        'applied.check': { applied: null, appliedByAddress: null },
        'applied.list': { jobs: [] },
        'applied.mark': { id: 0, url: '', canonicalUrl: '', company: null, jobTitle: null, markedAt: new Date(0).toISOString(), channel: 'form' },
        'applied.get': { id: 0, proseAnswers: [], emails: [] },
        'answerBank.get': {},
        // About me (spec #98): the canned persona wrote none, and a save
        // answers the text it was sent, as the real host does.
        'aboutMe.get': { text: '' },
        'aboutMe.set': { text: (params as { text?: unknown } | null)?.text ?? '' },
        'selector.get': { selector: null },
        'selector.clear': { cleared: false },
        // Resolution in two requests: the canned page has nothing to resolve,
        // so the first step leaves nothing pending and no Mapping is owed.
        'resolve.first': { epoch: 0, resolutions: [], pending: [] },
        'resolve.mapping': { epoch: 0, resolutions: [], llmError: null },
        // The model pick: the canned model finds no Option, so a miss stays a picker.
        'option.pick': { position: null },
        // The Apply address pick: the canned model picks none, so the panel lists the candidates.
        'applyAddress.pick': { position: null },
        // A Learned wording: the canned host keeps nothing.
        'wording.learn': { learned: false },
        generate: { draft: '' },
        // The Application email: a canned Draft, checked, that asks for no link.
        'email.draft': { subject: 'Application', body: 'Hello,\n\nFake Draft.\n\nBest regards,\nFake User', model: 'fake', language: 'en', missingLinks: [], unsupportedClaims: [], unchecked: false },
        save: { saved: 0 },
        'qa.list': { page: 0, done: true, items: [], omitted: 0 },
        // The Providers the canned Self-check reads, and the bootstrap paths.
        'providers.list': {
          providers: FAKE_SELF_CHECK.providers.map(({ id, kind, name }) => ({
            id, kind, name, binaryPath: `/usr/local/bin/${kind}`, configHome: '', auth: 'signIn', createdAt: new Date(0).toISOString(),
          })),
          bootstrapPaths: { claude: '/usr/local/bin/claude', codex: '/usr/local/bin/codex' },
        },
        // The Model assignments: every Task on its default for the two canned
        // Providers, and each Provider's models. A change answers the row as chosen.
        'assignments.list': { assignments: TASKS.map(fakeAssignment) },
        'assignments.set': fakeChosen(params),
        'assignments.reset': fakeAssignment(((params as { task?: Task } | null)?.task) ?? 'mapping'),
        'providers.models': { models: FAKE_MODELS[(params as { id?: number } | null)?.id === 2 ? 'codex' : 'claude'] },
        // The Mail account: the canned host has none, so the settings page shows the wizard.
        'mail.status': { state: 'none' },
        // Usage (ticket #134): the canned Session has made no AI call, and
        // the canned host reads no Limit windows.
        'usage.session': { models: [], aiCalls: 0 },
        'limits.list': { providers: [] },
        // A Capture: the canned host writes nothing and says so.
        'capture.save': { path: '(fake host: nothing saved)' },
      }
      return { ok: true, result: (canned[method] ?? {}) as T }
    },
    onDisconnect() { /* the fake never disconnects */ },
    disconnect() { /* no-op */ },
  }
}

export function createHostPort(search: string = location.search): HostPort {
  // The && is load-bearing: with __JFF_TEST_SEAM__ defined false at build time,
  // the whole branch (and createFakeHostPort with it) is dead-code-eliminated
  // from the release bundle. No runtime seam ships.
  if (__JFF_TEST_SEAM__ && new URLSearchParams(search).get('jffFakeHost') === '1') {
    return createFakeHostPort()
  }
  return createRetryingHostPort()
}

/** The copy for a host error, followed by the host's own message when it adds
 *  something — that message is what names the vendor ("codex CLI is not logged
 *  in"), which the vendor-neutral copy above deliberately does not. */
export function hostErrorText(error: { kind: HostErrorKind; message?: string }): string {
  const copy = ERROR_COPY[error.kind]
  const detail = (error.message ?? '').trim()
  if (detail === '' || detail === copy) return copy
  // A newline, not a spaced dash: this file forbids that dash in user copy
  // (see the note above ERROR_COPY), and the spec asked for a second line.
  // Long host details are clipped so a zod dump cannot flood the banner.
  const clipped = detail.length > 200 ? `${detail.slice(0, 200)}…` : detail
  return `${copy}\n${clipped}`
}
