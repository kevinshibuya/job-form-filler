import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { HostRequest, HostResponse, LimitsList, SessionUsage } from '@jff/shared'
import { App } from './App'
import { watchAiCalls, type HostPort, type PortResult, type WatchedPort } from './port'
import { UsageStrip } from './UsageStrip'
import { field, installHeldMappingHost, mapped, release, resolution, rowOf, status } from './testing/heldMapping'

/**
 * The Usage strip (spec #120, ticket #134) at the extension unit seam: the
 * strip on the port the Side panel wraps its Native host in, a fake host
 * under it that records each request and answers by method. What a test
 * asserts is what the strip shows and which requests reached the host.
 */

const NOW = Date.parse('2026-12-12T18:26:00.000Z')

const CLAUDE_LIMITS: LimitsList['providers'][number] = {
  id: 1, name: 'Claude Code', kind: 'claude',
  limits: {
    available: true,
    windows: [
      { kind: 'session', model: null, usedShare: 0.11, resetsAt: '2026-12-12T23:00:00.000Z' },
      { kind: 'weekly', model: null, usedShare: 0.75, resetsAt: '2026-12-15T03:26:00.000Z' },
      { kind: 'weeklyModel', model: 'fable', usedShare: 0.734, resetsAt: '2026-12-15T04:26:00.000Z' },
    ],
  },
}
const CODEX_UNAVAILABLE: LimitsList['providers'][number] = {
  id: 2, name: 'Codex', kind: 'codex', limits: { available: false, reason: 'timed out' },
}

const TWO_MODELS: SessionUsage = {
  models: [
    { model: 'claude-opus-5-5', input: 120, cached: 300, output: 45 },
    { model: 'gpt-6.2-sol', input: 200, cached: 0, output: 80 },
  ],
  aiCalls: 3,
}

interface FakeHost {
  port: WatchedPort
  /** Every method the host received, in order. */
  sent: HostRequest['method'][]
  count(method: HostRequest['method']): number
}

/** A fake Native host under the watched port. `answers` gives a reply by method. */
function fakeHost(answers: Partial<Record<HostRequest['method'], PortResult<unknown>>> = {}): FakeHost {
  const sent: HostRequest['method'][] = []
  const inner: HostPort = {
    async request<T>(method: HostRequest['method']): Promise<PortResult<T>> {
      sent.push(method)
      const fallback: Partial<Record<HostRequest['method'], PortResult<unknown>>> = {
        'limits.list': { ok: true, result: { providers: [CLAUDE_LIMITS] } },
        'usage.session': { ok: true, result: TWO_MODELS },
      }
      return (answers[method] ?? fallback[method] ?? { ok: true, result: {} }) as PortResult<T>
    },
    onDisconnect() {},
    disconnect() {},
  }
  return { port: watchAiCalls(inner), sent, count: (m) => sent.filter((s) => s === m).length }
}

const strip = (): HTMLElement => document.querySelector('[data-jff-usage]') as HTMLElement
const usageRows = (): string[] =>
  [...document.querySelectorAll('[data-jff-usage-model]')].map((r) => r.textContent ?? '')
const windowRow = (label: string): HTMLElement =>
  [...document.querySelectorAll<HTMLElement>('[data-jff-limit-window]')].find((r) => r.querySelector('[data-jff-limit-label]')?.textContent === label)!
const providerBlock = (name: string): HTMLElement =>
  [...document.querySelectorAll<HTMLElement>('[data-jff-limits-provider]')].find((b) => b.querySelector('[data-jff-limits-name]')?.textContent === name)!

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('what the strip shows', () => {
  it('shows the Session\'s Usage per model, each figure the sum of input, cached and output, with the three parts', async () => {
    const host = fakeHost()
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await waitFor(() => { expect(usageRows()).toHaveLength(2) })
    const [opus, sol] = [...document.querySelectorAll<HTMLElement>('[data-jff-usage-model]')]
    expect(within(opus!).getByText('claude-opus-5-5')).toBeTruthy()
    expect(opus!.querySelector('[data-jff-usage-total]')?.textContent).toBe('465')
    expect(opus!.querySelector('[data-jff-usage-parts]')?.textContent).toBe('input 120 · cached 300 · output 45')
    expect(within(sol!).getByText('gpt-6.2-sol')).toBeTruthy()
    expect(sol!.querySelector('[data-jff-usage-total]')?.textContent).toBe('280')
  })

  it('writes a large figure short', async () => {
    const host = fakeHost({ 'usage.session': { ok: true, result: { models: [{ model: 'claude-opus-5-5', input: 4_000, cached: 1_200_000, output: 34_000 }], aiCalls: 1 } } })
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await waitFor(() => { expect(document.querySelector('[data-jff-usage-total]')?.textContent).toBe('1.24M') })
  })

  it('with no Session, shows the Limit windows and no Usage, and asks for none', async () => {
    const host = fakeHost()
    render(<UsageStrip port={host.port} sessionId={null} now={() => NOW} />)
    await waitFor(() => { expect(providerBlock('Claude Code')).toBeTruthy() })
    expect(document.querySelector('[data-jff-session-usage]')).toBeNull()
    expect(host.count('usage.session')).toBe(0)
  })

  it('labels a session window, a weekly window and a weekly window of one model, each with its share used and reset time', async () => {
    const host = fakeHost()
    render(<UsageStrip port={host.port} sessionId={null} now={() => NOW} />)
    await waitFor(() => { expect(providerBlock('Claude Code')).toBeTruthy() })
    const read = (label: string): [string | null | undefined, string | null | undefined] => {
      const row = windowRow(label)
      return [row.querySelector('[data-jff-limit-used]')?.textContent, row.querySelector('[data-jff-limit-reset]')?.textContent]
    }
    expect(read('Session')).toEqual(['11% used', '↻ 4h 34m'])
    expect(read('Weekly')).toEqual(['75% used', '↻ 2d 9h'])
    expect(read('Weekly · fable')).toEqual(['73% used', '↻ 2d 10h'])
  })

  it('shows an unavailable Provider with its reason, beside the others\' windows', async () => {
    const host = fakeHost({ 'limits.list': { ok: true, result: { providers: [CLAUDE_LIMITS, CODEX_UNAVAILABLE] } } })
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await waitFor(() => { expect(providerBlock('Codex')).toBeTruthy() })
    expect(providerBlock('Codex').textContent).toContain('unavailable: timed out')
    expect(providerBlock('Codex').querySelector('[data-jff-limit-window]')).toBeNull()
    expect(windowRow('Session')).toBeTruthy()
    await waitFor(() => { expect(usageRows()).toHaveLength(2) })
  })

  it('says so when the Limit windows request itself fails, and still shows the Usage', async () => {
    const host = fakeHost({ 'limits.list': { ok: false, error: { kind: 'unreachable', message: 'gone' } } })
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await waitFor(() => { expect(strip().textContent).toContain('Limit windows could not be read') })
    await waitFor(() => { expect(usageRows()).toHaveLength(2) })
  })
})

describe('when the strip asks', () => {
  it('asks for Limit windows once when it opens, and once more on a click of refresh', async () => {
    const host = fakeHost()
    render(<UsageStrip port={host.port} sessionId={null} now={() => NOW} />)
    await waitFor(() => { expect(providerBlock('Claude Code')).toBeTruthy() })
    expect(host.count('limits.list')).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }))
    await waitFor(() => { expect(host.count('limits.list')).toBe(2) })
  })

  it('after a response that reports two AI calls, asks once for the Session\'s Usage and once for Limit windows', async () => {
    const host = fakeHost({ generate: { ok: true, result: { draft: 'x' }, aiCalls: 2 } })
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await waitFor(() => { expect(usageRows()).toHaveLength(2) })
    const before = { usage: host.count('usage.session'), limits: host.count('limits.list') }
    await act(async () => { await host.port.request('generate', {}) })
    await waitFor(() => { expect(host.count('limits.list')).toBe(before.limits + 1) })
    expect(host.count('usage.session')).toBe(before.usage + 1)
  })

  it('after a response that reports no AI call, asks for neither', async () => {
    const host = fakeHost({ generate: { ok: true, result: { draft: 'x' }, aiCalls: 0 }, 'profile.get': { ok: true, result: {} } })
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await waitFor(() => { expect(usageRows()).toHaveLength(2) })
    const before = host.sent.length
    await act(async () => {
      await host.port.request('generate', {})
      await host.port.request('profile.get', {})
    })
    expect(host.sent.slice(before)).toEqual(['generate', 'profile.get'])
  })

  it('after a failure that names a Provider, asks for both', async () => {
    const host = fakeHost({
      'resolve.mapping': { ok: false, error: { kind: 'rate_limit', message: 'limit', task: 'mapping', provider: { id: 2, name: 'Codex' } } },
    })
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await waitFor(() => { expect(usageRows()).toHaveLength(2) })
    const before = host.sent.length
    await act(async () => { await host.port.request('resolve.mapping', {}) })
    await waitFor(() => { expect(host.sent.slice(before).sort()).toEqual(['limits.list', 'resolve.mapping', 'usage.session']) })
  })

  it('asks for nothing on its own while an hour passes in steps of five minutes, and refresh still asks after it', async () => {
    vi.useFakeTimers()
    const host = fakeHost()
    render(<UsageStrip port={host.port} sessionId="s-1" now={() => NOW} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(host.count('limits.list')).toBe(1)
    const before = host.sent.length
    for (let i = 0; i < 12; i++) await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000) })
    expect(host.sent.slice(before)).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(host.count('limits.list')).toBe(2)
  })
})

describe('in the Side panel', () => {
  const host = installHeldMappingHost()
  let received: string[]
  const count = (method: string): number => received.filter((m) => m === method).length
  const WHY = 'Why do you want this role?'

  beforeEach(() => {
    received = []
    host.fields = [field(0, WHY, { kind: 'textarea' })]
    host.mappingFor = (fields) => fields.map((f) => resolution(f, { fieldClass: 'prose' }))
    const base = window.__jffHostBridge!
    window.__jffHostBridge = async (req): Promise<HostResponse> => {
      received.push(req.method)
      if (req.method === 'generate') {
        return { requestId: req.requestId, ok: true, result: { draft: 'I would enjoy building analytical engines here.', model: 'claude-opus-5-5' }, aiCalls: 2 }
      }
      if (req.method === 'limits.list') return { requestId: req.requestId, ok: true, result: { providers: [CLAUDE_LIMITS] } }
      if (req.method === 'usage.session') return { requestId: req.requestId, ok: true, result: TWO_MODELS }
      return await base(req)
    }
  })

  it('sends one Limit windows request when it opens, and shows them', async () => {
    render(<App />)
    await waitFor(() => { expect(providerBlock('Claude Code')).toBeTruthy() })
    await waitFor(() => { expect(host.held).toHaveLength(1) })
    expect(count('limits.list')).toBe(1)
  })

  it('after a Generation that made two AI calls, sends one Usage request and one Limit windows request', async () => {
    render(<App />)
    await waitFor(() => { expect(host.held).toHaveLength(1) })
    await release(host, (h) => mapped(host, h))
    await waitFor(() => { expect(status()).toBe('done') })
    await waitFor(() => { expect(usageRows()).toHaveLength(2) })
    const before = { usage: count('usage.session'), limits: count('limits.list') }

    fireEvent.click(within(rowOf(WHY) as HTMLElement).getByRole('button', { name: 'Generate with AI' }))
    await waitFor(() => { expect(count('limits.list')).toBe(before.limits + 1) })
    expect(count('usage.session')).toBe(before.usage + 1)
  })
})
