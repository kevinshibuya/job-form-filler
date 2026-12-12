import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnumField, FieldKey, Resolution } from '@jff/shared'
import { sessionKey } from '../sessionKey'
import { buildSaveItems } from './save'
import {
  answerKey, answerKeysByRef, capForStorage, createSessionStore, draftGaps, keptProseAnswers, MAX_PERSISTED_OPTIONS,
  mergeMapping, newSession, parseStoredSession, projectAnswers, rememberAnswer, SESSION_VERSION, settleWaiting,
  type Session,
} from './sessions'

interface Hold { on: boolean; release: () => void }

/** Deferrable fake area: `holdNextGet`/`holdNextSet` park the NEXT get/set on a
 *  promise until `release()` — how the lock tests interleave a second store
 *  call mid-flight. Tests `await drain()` after starting the in-flight op so
 *  the hold is actually armed before releasing. */
function fakeArea(): {
  rows: Record<string, unknown>
  area: Parameters<typeof createSessionStore>[0]
  failNextSet: { on: boolean }
  holdNextGet: Hold
  holdNextSet: Hold
} {
  const rows: Record<string, unknown> = {}
  const failNextSet = { on: false }
  const holdNextGet: Hold = { on: false, release: () => {} }
  const holdNextSet: Hold = { on: false, release: () => {} }
  const gate = async (h: Hold): Promise<void> => {
    if (!h.on) return
    h.on = false
    await new Promise<void>((r) => { h.release = r })
  }
  const area = {
    get: vi.fn(async (q: string | string[] | null) => {
      await gate(holdNextGet)
      if (q === null) return { ...rows }
      const keys = Array.isArray(q) ? q : [q]
      return Object.fromEntries(keys.filter((k) => k in rows).map((k) => [k, rows[k]]))
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      await gate(holdNextSet)
      if (failNextSet.on) { failNextSet.on = false; throw new Error('QUOTA_BYTES quota exceeded') }
      Object.assign(rows, items)
    }),
    remove: vi.fn(async (keys: string | string[]) => { for (const k of [keys].flat()) delete rows[k] }),
  } as unknown as Parameters<typeof createSessionStore>[0]
  return { rows, area, failNextSet, holdNextGet, holdNextSet }
}

/** Spin the microtask queue until an in-flight store call has reached its held
 *  get/set before the test releases it. (Two turns, as first drafted, is one
 *  short: enqueueing on the store lock costs a turn of its own before the
 *  operation body even starts, so a mutate whose held write follows a storage
 *  READ arms on turn 3. Releasing a hold that is not yet armed hits the no-op
 *  `release` and wedges the test, so this over-spins on purpose — a hold that
 *  IS armed never resolves on its own, making extra turns free.) */
const drain = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const field = (fid: number, options: string[] = []): EnumField => ({
  frameId: 0, fid, epoch: 1, label: `F${fid}`, name: null, idAttr: null, kind: 'combobox',
  options, required: false, visible: true, currentValue: null, demographic: false,
})

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('sessions module (S1/S6)', () => {
  it('save is debounced latest-wins; flush writes NOW', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 500)
    const s = newSession(7, 'https://jobs.acme.com/apply')
    store.save({ ...s, company: 'v1' })
    store.save({ ...s, company: 'v2' })
    expect(rows[sessionKey(7)]).toBeUndefined()
    await vi.advanceTimersByTimeAsync(500)
    expect((rows[sessionKey(7)] as Session).company).toBe('v2')
    store.save({ ...s, company: 'v3' })
    await store.flush()
    expect((rows[sessionKey(7)] as Session).company).toBe('v3')
  })

  it('load round-trips; a version-mismatched row is dropped; corrupt rows never throw', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    const s = newSession(7, 'https://jobs.acme.com/apply')
    store.save(s)
    await store.flush()
    expect(await store.load(7)).toMatchObject({ tabId: 7, site: 'acme.com', version: SESSION_VERSION })
    rows[sessionKey(8)] = { ...s, tabId: 8, version: 99 }
    expect(await store.load(8)).toBeNull()
    rows[sessionKey(9)] = 'garbage'
    expect(await store.load(9)).toBeNull()
  })

  it('a row whose CONTAINERS are right but whose contents are junk is dropped, not exploded on', async () => {
    // F13: `Array.isArray` said yes to `fields: [1, 2, 3]`, so a row like this
    // parsed — and the first thing to touch it was capForStorage's
    // `f.options.length`, throwing SYNCHRONOUSLY inside `save`, from a React
    // event handler. Spec: a corrupt row drops to fresh state, never crashes
    // the panel. The proof is both halves: null out, and no throw from the
    // consumer that used to die.
    const s = newSession(7, 'https://jobs.acme.com/apply')
    for (const bad of [
      { ...s, fields: [1, 2, 3] },
      { ...s, fields: [{ frameId: 0, fid: 0, label: 'Email' }] },   // no options array
      { ...s, resolutions: ['nope'] },
      { ...s, frameReports: [null] },
      { ...s, filledRefs: [0] },
      { ...s, generatedRefs: [{}] },
    ]) {
      expect(parseStoredSession(bad)).toBeNull()
    }
    // …and the throw the parse now stands in front of is real, not hypothetical.
    expect(() => capForStorage({ ...s, fields: [1, 2, 3] } as unknown as Session)).toThrow()
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    rows[sessionKey(9)] = { ...s, tabId: 9, fields: [1, 2, 3] }
    expect(await store.load(9)).toBeNull()
  })

  it('remove cancels the pending debounced write', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 500)
    store.save(newSession(7, 'https://a.com'))
    await store.remove(7)
    await vi.advanceTimersByTimeAsync(1000)
    expect(rows[sessionKey(7)]).toBeUndefined()
  })

  it('prune drops sessions whose tab is gone', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(1, 'https://a.com')); store.save(newSession(2, 'https://b.com'))
    await store.flush()
    await store.prune(new Set([2]))
    expect(Object.keys(rows)).toEqual([sessionKey(2)])
  })

  it('persisted options are capped at 100 per field; the in-memory session is untouched', () => {
    const big = newSession(7, 'https://a.com')
    big.fields = [field(0, Array.from({ length: 250 }, (_, i) => `o${i}`))]
    const capped = capForStorage(big)
    expect(capped.fields[0]!.options.length).toBe(MAX_PERSISTED_OPTIONS)
    expect(big.fields[0]!.options.length).toBe(250)
  })

  it('the cap applies through save AND mutate — pending and stored rows always agree', async () => {
    // A background scan settle (Task 16) writes via mutate; without capping at
    // BOTH entries, a pending-first load could surface an uncapped row.
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    await store.mutate(7, (s) => (s === null ? null : {
      ...s, fields: [field(0, Array.from({ length: 250 }, (_, i) => `o${i}`))],
    }))
    expect((rows[sessionKey(7)] as Session).fields[0]!.options.length).toBe(MAX_PERSISTED_OPTIONS)
    expect((await store.load(7))!.fields[0]!.options.length).toBe(MAX_PERSISTED_OPTIONS)
  })

  it('quota failure evicts the oldest PARKED session (warning the user) and retries; never the one being written', async () => {
    const { rows, area, failNextSet } = fakeArea()
    const warn = vi.fn()
    const store = createSessionStore(area, 0, { onWarn: warn })
    const oldParked = { ...newSession(1, 'https://old.com'), parked: true, createdAt: 100 }
    const newerParked = { ...newSession(2, 'https://newer.com'), parked: true, createdAt: 200 }
    store.save(oldParked); store.save(newerParked)
    await store.flush()
    failNextSet.on = true
    store.save(newSession(7, 'https://active.com'))
    await store.flush()
    expect(rows[sessionKey(1)]).toBeUndefined()      // oldest parked evicted
    expect(rows[sessionKey(2)]).toBeDefined()
    expect(rows[sessionKey(7)]).toBeDefined()        // the write landed on retry
    expect(warn).toHaveBeenCalled()                  // eviction is data loss: never silent
  })

  it('eviction never targets the session of a tab whose Side panel is open, even when parked', async () => {
    const { rows, area, failNextSet } = fakeArea()
    const store = createSessionStore(area, 0, { openPanelTabIds: async () => new Set([1, 3]) })
    store.save({ ...newSession(1, 'https://old.com'), parked: true, createdAt: 100 })
    store.save({ ...newSession(2, 'https://newer.com'), parked: true, createdAt: 200 })
    store.save({ ...newSession(3, 'https://older.com'), parked: true, createdAt: 50 })
    await store.flush()
    failNextSet.on = true
    store.save(newSession(7, 'https://active.com'))
    await store.flush()
    expect(rows[sessionKey(1)]).toBeDefined()        // its panel is open: protected
    expect(rows[sessionKey(3)]).toBeDefined()        // another open panel: protected too
    expect(rows[sessionKey(2)]).toBeUndefined()      // the oldest unprotected parked row goes instead
    expect(rows[sessionKey(7)]).toBeDefined()
  })

  it('evicts nothing when the open panels cannot be known: the write waits in pending and warns', async () => {
    // A wrong guess removes a Session another panel is showing. A row that
    // waits in pending only risks not surviving a close.
    const { rows, area, failNextSet } = fakeArea()
    const warn = vi.fn()
    const store = createSessionStore(area, 0, { onWarn: warn, openPanelTabIds: async () => null })
    store.save({ ...newSession(1, 'https://old.com'), parked: true, createdAt: 100 })
    await store.flush()
    failNextSet.on = true
    store.save(newSession(7, 'https://active.com'))
    await store.flush()
    expect(rows[sessionKey(1)]).toBeDefined()
    expect(rows[sessionKey(7)]).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    await store.flush()
    expect(rows[sessionKey(7)]).toBeDefined()
  })

  it('quota failure with NO parked candidate warns, keeps the row PENDING, and the next flush retries it', async () => {
    const { rows, area, failNextSet } = fakeArea()
    const warn = vi.fn()
    const store = createSessionStore(area, 0, { onWarn: warn })
    failNextSet.on = true
    store.save(newSession(7, 'https://active.com'))
    await expect(store.flush()).resolves.toBeUndefined() // never throws
    expect(rows[sessionKey(7)]).toBeUndefined()          // deferred, not stored yet…
    expect(warn).toHaveBeenCalledTimes(1)                // …and VISIBLY so
    await store.flush()                                  // area recovered: retry lands
    expect(rows[sessionKey(7)]).toBeDefined()
  })

  it('a quota failure inside mutate parks the merged row in pending and resolves the CAPPED row, never null', async () => {
    // Contract pin, NOT a behaviour change: on the deferral arm nothing was
    // written and `fn` did not drop, so null would be a lie. Task 16 re-projects
    // the display from this return value, and a null there reads as "dropped" —
    // it would blank a panel whose row is merely waiting for the retry.
    const { rows, area, failNextSet } = fakeArea()
    const warn = vi.fn()
    const store = createSessionStore(area, 0, { onWarn: warn })
    store.save(newSession(7, 'https://a.com'))
    await store.flush()

    failNextSet.on = true    // no parked candidate exists, so eviction cannot rescue it
    const written = await store.mutate(7, (s) => (s === null ? null : {
      ...s, jobText: 'from-settle', fields: [field(0, Array.from({ length: 250 }, (_, i) => `o${i}`))],
    }))

    expect(written).not.toBeNull()
    expect(written!.jobText).toBe('from-settle')
    // …and it is the row that WOULD have been stored — capForStorage'd, not fn's raw return.
    expect(written!.fields[0]!.options.length).toBe(MAX_PERSISTED_OPTIONS)
    expect(warn).toHaveBeenCalledTimes(1)                              // deferral is never silent
    expect((rows[sessionKey(7)] as Session).jobText).toBe('')          // nothing reached storage…
    await store.flush()
    expect((rows[sessionKey(7)] as Session).jobText).toBe('from-settle') // …it parked in pending
  })

  it('load during a pending debounced write sees the pending value (read-your-writes)', async () => {
    const { area } = fakeArea()
    const store = createSessionStore(area, 500)
    store.save({ ...newSession(7, 'https://a.com'), company: 'pending-co' })
    expect((await store.load(7))!.company).toBe('pending-co')
  })

  it('two concurrent mutates for one tab both land (serialized, never last-writer-wins)', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    await Promise.all([
      store.mutate(7, (s) => (s === null ? null : { ...s, filledRefs: [...s.filledRefs, 'a'] })),
      store.mutate(7, (s) => (s === null ? null : { ...s, generatedRefs: [...s.generatedRefs, 'b'] })),
    ])
    const row = rows[sessionKey(7)] as Session
    expect(row.filledRefs).toContain('a')
    expect(row.generatedRefs).toContain('b')
  })

  it('mutate reads the PENDING row, writes through, and supersedes the stale debounce', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 500)
    store.save({ ...newSession(7, 'https://a.com'), company: 'from-display' })   // debounced, unflushed
    await store.mutate(7, (s) => (s === null ? null : { ...s, jobText: 'from-settle' }))
    const row = rows[sessionKey(7)] as Session
    expect(row.company).toBe('from-display')  // the mutate SAW the pending row
    expect(row.jobText).toBe('from-settle')   // …and wrote through immediately
    await vi.advanceTimersByTimeAsync(1000)   // the old debounce must not clobber it
    expect((rows[sessionKey(7)] as Session).jobText).toBe('from-settle')
  })

  it('mutate on a missing session with fn returning null writes nothing and resolves null (the drop arm)', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    await expect(store.mutate(42, (s) => s)).resolves.toBeNull()  // s === null → null → no write
    expect(rows[sessionKey(42)]).toBeUndefined()
  })

  it('mutate notifies onWrite with the written row (the display re-projection hook)', async () => {
    const { area } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    const writes: [number, Session][] = []
    const off = store.onWrite((tabId, s) => writes.push([tabId, s]))
    const written = await store.mutate(7, (s) => (s === null ? null : { ...s, jobText: 'x' }))
    expect(written!.jobText).toBe('x')
    expect(writes.some(([t, s]) => t === 7 && s.jobText === 'x')).toBe(true)
    off()
  })

  it('remove during an in-flight mutate wins — the row is never resurrected', async () => {
    const { rows, area, holdNextGet } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    holdNextGet.on = true
    const m = store.mutate(7, (s) => (s === null ? null : { ...s, jobText: 'late' }))
    await drain()
    const r = store.remove(7)   // enqueues BEHIND the in-flight mutate on the store lock
    holdNextGet.release()
    await Promise.all([m, r])
    expect(rows[sessionKey(7)]).toBeUndefined()  // the remove ran last: no resurrection
    // …and the tab is TOMBSTONED: even a later mutate that tries to rebuild the
    // session from scratch is refused.
    await expect(store.mutate(7, (s) => s ?? newSession(7))).resolves.toBeNull()
    expect(rows[sessionKey(7)]).toBeUndefined()
  })

  it('save after remove is dropped — a dead tab is never resurrected (tombstone)', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    // The SAME session object throughout: what a stale displayed-state save
    // carries after the tab closed is the session that was removed, not a fresh
    // one (nothing mints a session for a tab that is gone).
    const s = newSession(7, 'https://a.com')
    store.save(s)
    await store.flush()
    await store.remove(7)
    store.save({ ...s, company: 'late write' })
    await store.flush()
    expect(rows[sessionKey(7)]).toBeUndefined()
  })

  it('a tombstone buries the REMOVED session only — a new one on the same LIVE tab persists', async () => {
    // `remove` is not a dead-tab-only path: Task 14's lifecycle table calls it for
    // Mark applied and Discard, on a tab that is still alive. A PERMANENT tombstone
    // made every later application in that tab memory-only (and made `mutate`
    // answer null, which Task 16 would misread as "dropped").
    //
    // The clock is FROZEN here (fake timers), so this is also the SAME-MILLISECOND
    // case: Mark applied → `remove` resolves → an onCommitted for that tab lands
    // in the same tick and lazily creates the next session. Nothing is hand-stamped
    // — the sessions are minted in the real order, and the store's strictly
    // increasing stamps are what have to tell them apart.
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    const first = newSession(7, 'https://a.com')
    store.save(first)
    await store.flush()

    await store.remove(7)                     // Mark applied on a tab that is still open
    expect(rows[sessionKey(7)]).toBeUndefined()

    // The removed session itself may never come back…
    store.save({ ...first, company: 'resurrected' })
    await store.flush()
    expect(rows[sessionKey(7)]).toBeUndefined()
    await expect(store.mutate(7, (s) => (s === null ? null : { ...s, company: 'zombie' }))).resolves.toBeNull()

    // …but the NEXT application in that same tab is a different session, and it
    // must persist exactly like any other.
    const second = newSession(7, 'https://b.com')
    store.save(second)
    await store.flush()
    expect((rows[sessionKey(7)] as Session).startUrl).toBe('https://b.com')

    const written = await store.mutate(7, (s) => (s === null ? null : { ...s, company: 'Globex' }))
    expect(written?.company).toBe('Globex')
    expect((rows[sessionKey(7)] as Session).company).toBe('Globex')
  })

  it('a session whose stamp TIES the removal is the NEWER one — a tie is never buried', async () => {
    // Which way an EQUAL pair falls is not symmetric: burying is unrecoverable
    // (only `save` lifts a tombstone, and burying is exactly what drops the save),
    // while treating a tie as newer can at worst persist one row a moment longer.
    // Every stamp being distinct is what makes that safe — an OLDER session can
    // never tie, because the removal's own stamp came after it.
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    await store.remove(7)
    // Under a frozen clock the stamps are consecutive integers, so the one the
    // removal just consumed is exactly one below the next one handed out.
    const removedAt = newSession(0).createdAt - 1
    store.save({ ...newSession(7, 'https://b.com'), createdAt: removedAt })
    await store.flush()
    expect((rows[sessionKey(7)] as Session).startUrl).toBe('https://b.com')
  })

  it('flush ABSORBS a dead storage area — a fire-and-forget caller cannot float a rejection', async () => {
    // chrome.storage rejects on an INVALIDATED extension context, and the panel
    // dispatches `flush` with `void` on exactly the two paths that run while the
    // context is going away (the cross-site park, the pagehide handler). It also
    // `await`s it inside `swapTo`, from a `void`ed handler. Both are only safe
    // because flush resolves whatever storage does — that is the invariant here;
    // the `.catch` sinks at those call sites are belt-and-braces over it.
    const { area } = fakeArea()
    const mocks = area as unknown as { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }
    const store = createSessionStore(area, 500)
    store.save(newSession(7, 'https://a.com'))
    const dead = async (): Promise<never> => { throw new Error('Extension context invalidated.') }
    mocks.get.mockImplementation(dead)
    mocks.set.mockImplementation(dead)
    mocks.remove.mockImplementation(dead)
    await expect(store.flush()).resolves.toBeUndefined()
  })

  it('a mutation the callback DROPS keeps the debounced row instead of discarding it', async () => {
    // The drop arm is routine: a background subframe navigation (ad/chat iframes
    // navigate constantly), a stale-generation settling write, a rejected
    // snapshotPush. `mutate` takes the pending row out of the debounce buffer
    // BEFORE it knows whether fn will write — so a drop used to delete an unsaved
    // edit outright, leaving storage on the OLDER row and losing the edit at the
    // next rehydrate.
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 500)
    const s = newSession(7, 'https://a.com')
    store.save({ ...s, company: 'stored' })
    await store.flush()
    store.save({ ...s, company: 'edited' })      // debounced, not yet written
    await expect(store.mutate(7, () => null)).resolves.toBeNull()
    await vi.advanceTimersByTimeAsync(500)
    expect((rows[sessionKey(7)] as Session).company).toBe('edited')
    // …and read-your-writes still holds for it.
    expect((await store.load(7))?.company).toBe('edited')
  })

  it('flush during an in-flight mutate does not clobber it', async () => {
    const { rows, area, holdNextSet } = fakeArea()
    const store = createSessionStore(area, 500)
    store.save({ ...newSession(7, 'https://a.com'), company: 'old' })   // pending, unflushed
    holdNextSet.on = true
    const m = store.mutate(7, (s) => (s === null ? null : { ...s, jobText: 'from-settle' }))
    await drain()
    const f = store.flush()     // must serialize behind the mutate's held write
    holdNextSet.release()
    await Promise.all([m, f])
    const row = rows[sessionKey(7)] as Session
    expect(row.company).toBe('old')             // the pending content the mutate consumed…
    expect(row.jobText).toBe('from-settle')     // …never clobbered back by the flush
  })

  it('load issued during an in-flight mutate observes the mutated row', async () => {
    const { area, holdNextSet } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    holdNextSet.on = true
    const m = store.mutate(7, (s) => (s === null ? null : { ...s, jobText: 'mutated' }))
    await drain()
    const l = store.load(7)     // enqueued on the same lock: sees the result
    holdNextSet.release()
    const [, row] = await Promise.all([m, l])
    expect(row!.jobText).toBe('mutated')
  })

  it('the INVERSE interleaving: a mutate arriving during an in-flight flush reads the flushed row and wins', async () => {
    // The mutate-first case above is not enough — a naive implementation that
    // only serializes mutates passes it. Here the stale-looking write is the
    // FLUSH, already in flight when the mutate arrives.
    const { rows, area, holdNextSet } = fakeArea()
    const store = createSessionStore(area, 500)
    store.save({ ...newSession(7, 'https://a.com'), company: 'from-display' })  // pending
    holdNextSet.on = true
    const f = store.flush()     // the save-flush write is now in flight (held)
    await drain()
    const m = store.mutate(7, (s) => (s === null ? null : { ...s, jobText: 'from-settle' }))
    holdNextSet.release()
    await Promise.all([f, m])
    const row = rows[sessionKey(7)] as Session
    expect(row.company).toBe('from-display')  // the mutate read the FLUSHED row…
    expect(row.jobText).toBe('from-settle')   // …and the mutate's result is what stands
  })

  it('remove during an in-flight flush wins — the row is deleted, not resurrected', async () => {
    const { rows, area, holdNextSet } = fakeArea()
    const store = createSessionStore(area, 500)
    store.save(newSession(7, 'https://a.com'))
    holdNextSet.on = true
    const f = store.flush()
    await drain()
    const r = store.remove(7)   // queues behind the held write on the store lock
    holdNextSet.release()
    await Promise.all([f, r])
    expect(rows[sessionKey(7)]).toBeUndefined()
  })

  it('one flush lands every pending tab independently', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 500)
    store.save({ ...newSession(1, 'https://a.com'), company: 'one' })
    store.save({ ...newSession(2, 'https://b.com'), company: 'two' })
    await store.flush()
    expect((rows[sessionKey(1)] as Session).company).toBe('one')
    expect((rows[sessionKey(2)] as Session).company).toBe('two')
  })

  it('an onWrite subscriber may call back into the store without deadlock (fresh link)', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    let reentered: Promise<Session | null> | null = null
    const off = store.onWrite((tabId, s) => {
      if (tabId === 7 && s.jobText === 'first' && reentered === null) {
        // Same-tab reentrancy: this enqueues a FRESH lock link — notification
        // happens after the first link released, so this must not deadlock.
        reentered = store.mutate(7, (x) => (x === null ? null : { ...x, company: 'second' }))
      }
    })
    await store.mutate(7, (s) => (s === null ? null : { ...s, jobText: 'first' }))
    await drain()
    await reentered
    expect((rows[sessionKey(7)] as Session).company).toBe('second')
    off()
  })

  it('prune ignores foreign jff:snap rows sharing the storage area', async () => {
    const { rows, area } = fakeArea()
    const store = createSessionStore(area, 0)
    rows['jff:snap:7:0'] = { epoch: 1, values: { 0: 'x' } }
    store.save(newSession(7, 'https://a.com'))
    await store.flush()
    await store.prune(new Set<number>())
    expect(rows['jff:snap:7:0']).toBeDefined()   // snapshot rows are not ours to prune
    expect(rows[sessionKey(7)]).toBeUndefined()
  })

  it('answerKey is normalizeQuestion — accent/hyphen/case insensitive', () => {
    expect(answerKey('E-mail')).toBe(answerKey('email'))
    expect(answerKey('Por quê?')).toBe(answerKey('por que'))
  })
})

describe('label-keyed answer carry (S4)', () => {
  const labelled = (fid: number, label: string | null): EnumField => ({
    frameId: 0, fid, epoch: 1, label, name: null, idAttr: null, kind: 'text',
    options: [], required: false, visible: true, currentValue: null, demographic: false,
  })
  const resolutionFor = (fid: number, key: FieldKey | null = null): Resolution => ({
    handle: { frameId: 0, fid, epoch: 1 }, tier: 'needs_input', value: null,
    source: null, key, answerId: null, reason: 'custom',
  })
  const sessionOf = (over: Partial<Session>): Session => ({ ...newSession(7, 'https://jobs.acme.com/apply'), ...over })

  const WHY = 'Why do you want to work here?'

  it('answerKeysByRef keeps only labels EXACTLY ONE field on the page claims', () => {
    const index = answerKeysByRef([
      labelled(0, 'Phone'), labelled(1, 'phone'),   // twins: neither may own the key
      labelled(2, 'E-mail'), labelled(3, null), labelled(4, '   '),
    ])
    expect(index.get('0:2')).toBe(answerKey('email'))
    expect([...index.keys()]).toEqual(['0:2'])
  })

  it('rememberAnswer keys by the NORMALIZED label and carries the resolution fieldKey', () => {
    const s = sessionOf({ fields: [labelled(0, 'E-mail')], resolutions: [resolutionFor(0, 'email')] })
    expect(rememberAnswer(s, '0:0', 'ada@example.com', 'user').answers).toEqual({
      email: { value: 'ada@example.com', provenance: 'user', fieldKey: 'email' },
    })
  })

  it('rememberAnswer refuses an unlabelled field and a duplicated label (never-guess, write side)', () => {
    const s = sessionOf({
      fields: [labelled(0, 'Phone'), labelled(1, 'Phone'), labelled(2, null)],
      resolutions: [resolutionFor(0), resolutionFor(1), resolutionFor(2)],
    })
    expect(rememberAnswer(s, '0:0', '+1 555 0100', 'user').answers).toEqual({})
    expect(rememberAnswer(s, '0:1', '+1 555 0100', 'user').answers).toEqual({})
    expect(rememberAnswer(s, '0:2', 'orphan', 'user').answers).toEqual({})
  })

  it('rememberAnswer DELETES the entry when the box is cleared', () => {
    const s = sessionOf({
      fields: [labelled(0, 'E-mail')],
      resolutions: [resolutionFor(0, 'email')],
      answers: { email: { value: 'ada@example.com', provenance: 'user', fieldKey: 'email' } },
    })
    expect(rememberAnswer(s, '0:0', '', 'user').answers).toEqual({})
  })

  it('projectAnswers re-attaches by label and drops EVERY ref-keyed assertion', () => {
    const s = sessionOf({
      fields: [labelled(0, WHY)],
      resolutions: [resolutionFor(0)],
      answers: { [answerKey(WHY)]: { value: 'Because reasons', provenance: 'user', fieldKey: null } },
      edits: { '0:0': 'Because reasons' },
      filledRefs: ['0:0'], generatedRefs: ['0:0'],
      snapshot: { '0:0': 'from the page' },
      reuseOverrides: { '0:0': 'company_specific' },
      election: { frameId: 0, score: 3, url: null },
      attachedUploads: ['Resume/CV'],
    })
    // Step 2 re-enumerates: the same question is ref 0:1 now, and 0:0 is new.
    const next = projectAnswers(s, [labelled(0, 'Anything else?'), labelled(1, WHY)], [resolutionFor(0), resolutionFor(1)], {})
    expect(next.edits).toEqual({ '0:1': 'Because reasons' })   // and NOTHING for the new label
    expect(next.filledRefs).toEqual([])
    expect(next.generatedRefs).toEqual([])
    expect(next.snapshot).toEqual({})
    expect(next.reuseOverrides).toEqual({})
    expect(next.election).toBeNull()
    expect(next.attachedUploads).toEqual([])
    expect(next.answers).toEqual(s.answers)                    // the carry itself rides on
  })

  it('projectAnswers re-enters generatedRefs for a carried DRAFT only', () => {
    const s = sessionOf({
      answers: {
        [answerKey(WHY)]: { value: 'A drafted answer', provenance: 'generated', fieldKey: null },
        [answerKey('Salary expectation')]: { value: '90000', provenance: 'user', fieldKey: null },
      },
    })
    const next = projectAnswers(s, [labelled(0, 'Salary expectation'), labelled(1, WHY)], [resolutionFor(0), resolutionFor(1)], {})
    expect(next.edits).toEqual({ '0:0': '90000', '0:1': 'A drafted answer' })
    expect(next.generatedRefs).toEqual(['0:1'])
  })

  it('committedEdits outrank the projection — the row keeps speaking the page language', () => {
    const s = sessionOf({
      answers: { [answerKey('Country')]: { value: 'bra', provenance: 'user', fieldKey: null } },
    })
    const next = projectAnswers(s, [labelled(0, 'Country')], [resolutionFor(0)], { '0:0': 'Brazil' })
    expect(next.edits).toEqual({ '0:0': 'Brazil' })
  })

  it('the fieldKey fallback rescues a relabelled field ONLY when exactly one answer claims the key', () => {
    const one = sessionOf({
      answers: { email: { value: 'ada@example.com', provenance: 'user', fieldKey: 'email' } },
    })
    expect(projectAnswers(one, [labelled(0, 'Email address')], [resolutionFor(0, 'email')], {}).edits)
      .toEqual({ '0:0': 'ada@example.com' })

    const ambiguous = sessionOf({
      answers: {
        email: { value: 'ada@example.com', provenance: 'user', fieldKey: 'email' },
        'work email': { value: 'ada@work.example.com', provenance: 'user', fieldKey: 'email' },
      },
    })
    expect(projectAnswers(ambiguous, [labelled(0, 'Email address')], [resolutionFor(0, 'email')], {}).edits).toEqual({})
    // A keyless new resolution never reaches the fallback at all.
    expect(projectAnswers(one, [labelled(0, 'Email address')], [resolutionFor(0)], {}).edits).toEqual({})
  })

  it('duplicated labels on the NEW page receive nothing — fieldKey fallback included', () => {
    const s = sessionOf({
      answers: { email: { value: 'ada@example.com', provenance: 'user', fieldKey: 'email' } },
    })
    const next = projectAnswers(
      s,
      // 'E-mail' and 'Email' normalize to ONE key: twins, so neither may own it —
      // and a twin forfeits the fieldKey fallback too, or the ambiguity just walks
      // in through the other door.
      [labelled(0, 'E-mail'), labelled(1, 'Email'), labelled(2, null)],
      [resolutionFor(0, 'email'), resolutionFor(1, 'email'), resolutionFor(2, 'email')],
      {},
    )
    expect(next.edits).toEqual({})
  })
})

describe('mergeMapping: the second Resolution step lands on projected rows', () => {
  const labelled = (fid: number, label: string): EnumField => ({
    frameId: 0, fid, epoch: 1, label, name: null, idAttr: null, kind: 'text',
    options: [], required: false, visible: true, currentValue: null, demographic: false,
  })
  const res = (fid: number, patch: Partial<Resolution> = {}): Resolution => ({
    handle: { frameId: 0, fid, epoch: 1 }, tier: 'needs_input', value: null,
    source: null, key: null, answerId: null, reason: 'custom', ...patch,
  })
  const fields = [labelled(0, 'First name'), labelled(1, 'Email address'), labelled(2, 'Why us?')]
  const base = (over: Partial<Session> = {}): Session => ({
    ...newSession(7, 'https://jobs.example.com/apply'),
    fields,
    resolutions: [res(0, { tier: 'auto', value: 'Ada', source: 'profile' })],
    edits: { '0:0': 'Ada' },
    ...over,
  })
  const pending = new Set(['0:1', '0:2'])

  it('adds the pending rows and leaves an edit made on a first-step row alone', () => {
    const merged = mergeMapping(base({ edits: { '0:0': 'Augusta' } }), pending, [res(1), res(2)], {})
    expect(merged.resolutions.map((r) => r.handle.fid)).toEqual([0, 1, 2])
    expect(merged.edits).toEqual({ '0:0': 'Augusta' })
  })

  it('takes the Mapping Fill for a pending ref in the page words', () => {
    const merged = mergeMapping(base(), pending, [res(1, { tier: 'auto', value: 'ada@example.com' }), res(2)], { '0:1': 'ada@example.com' })
    expect(merged.edits['0:1']).toBe('ada@example.com')
  })

  it('runs the fieldKey carry once Mapping names the key', () => {
    const s = base({ answers: { 'e mail': { value: 'ada@example.com', provenance: 'user', fieldKey: 'email' } } })
    const merged = mergeMapping(s, pending, [res(1, { key: 'email' }), res(2)], {})
    expect(merged.edits['0:1']).toBe('ada@example.com')
    expect(merged.edits['0:2']).toBeUndefined()
  })

  it('takes every pending ref out of waiting, and leaves no row waiting', () => {
    const merged = mergeMapping(base({ waiting: ['0:1', '0:2'] }), pending, [res(1), res(2)], {})
    expect(merged.waiting).toEqual([])
  })

  it('never touches a ref that was not pending', () => {
    const merged = mergeMapping(base(), pending, [res(0, { value: 'OTHER' }), res(1), res(2)], { '0:0': 'OTHER' })
    expect(merged.edits['0:0']).toBe('Ada')
    expect(merged.resolutions.filter((r) => r.handle.fid === 0)).toEqual([res(0, { tier: 'auto', value: 'Ada', source: 'profile' })])
  })
})

describe('waiting rows: Fields the first step left for Mapping', () => {
  const labelled = (fid: number, label: string): EnumField => ({
    frameId: 0, fid, epoch: 1, label, name: null, idAttr: null, kind: 'text',
    options: [], required: false, visible: true, currentValue: null, demographic: false,
  })
  const filled: Resolution = {
    handle: { frameId: 0, fid: 0, epoch: 1 }, tier: 'auto', value: 'Ada',
    source: 'profile', key: 'firstName', answerId: null, reason: 'recognizer',
  }
  const waitingSession = (): Session => ({
    ...newSession(7, 'https://jobs.example.com/apply'),
    fields: [labelled(0, 'First name'), labelled(1, 'Why us?'), labelled(2, 'Salary expectation')],
    resolutions: [filled],
    waiting: ['0:1', '0:2'],
    lastOutcome: { kind: 'matching', filled: 1, alreadyOnPage: 0, proposed: 0, needsInput: 0, waiting: 2 },
  })

  it('a new Session has nothing waiting', () => {
    expect(newSession(7).waiting).toEqual([])
  })

  it('a stored row from before waiting rows existed reads as nothing waiting', () => {
    const { waiting: _gone, ...old } = newSession(7)
    expect(parseStoredSession(old)?.waiting).toEqual([])
  })

  it('a stored row whose waiting list is not a list of refs is refused', () => {
    expect(parseStoredSession({ ...newSession(7), waiting: [1, 2] })).toBeNull()
  })

  it('settles every waiting row as Needs input with the reason, and none stays waiting', () => {
    const settled = settleWaiting(waitingSession(), 'mapping-lost')
    expect(settled.waiting).toEqual([])
    expect(settled.resolutions).toHaveLength(3)
    for (const fid of [1, 2]) {
      const r = settled.resolutions.find((x) => x.handle.fid === fid)!
      expect(r.tier).toBe('needs_input')
      expect(r.reason).toBe('mapping-lost')
      expect(r.value).toBeNull()
      expect(r.key).toBeNull()
    }
    // What the first step decided is left as it was.
    expect(settled.resolutions.find((x) => x.handle.fid === 0)).toEqual(filled)
  })

  it('settles a waiting question about accommodation needs with its own reason, so it offers no Generation', () => {
    const s: Session = {
      ...waitingSession(),
      fields: [labelled(0, 'First name'), labelled(1, 'Do you need any accommodation?'), labelled(2, 'Salary expectation')],
    }
    const settled = settleWaiting(s, 'mapping-lost')
    expect(settled.resolutions.find((x) => x.handle.fid === 1)).toMatchObject({ tier: 'needs_input', reason: 'accommodation' })
    expect(settled.resolutions.find((x) => x.handle.fid === 2)).toMatchObject({ tier: 'needs_input', reason: 'mapping-lost' })
  })

  it('moves the waiting count into the Needs input count of the stored status line', () => {
    expect(settleWaiting(waitingSession(), 'mapping-lost').lastOutcome)
      .toEqual({ kind: 'done', filled: 1, alreadyOnPage: 0, proposed: 0, needsInput: 2 })
  })

  it('never adds a second Resolution for a ref that already has one', () => {
    const s = { ...waitingSession(), waiting: ['0:0', '0:1'] }
    const settled = settleWaiting(s, 'mapping-lost')
    expect(settled.resolutions.filter((r) => r.handle.fid === 0)).toEqual([filled])
  })

  it('returns a Session with nothing waiting unchanged', () => {
    const s = { ...waitingSession(), waiting: [] }
    expect(settleWaiting(s, 'mapping-lost')).toBe(s)
  })
})

describe('Draft warnings ride the Session', () => {
  it('a new Session has none', () => {
    expect(newSession(7).draftWarnings).toEqual({})
  })

  it('a stored row from before Draft warnings existed reads as none', () => {
    const { draftWarnings: _gone, ...old } = newSession(7)
    expect(parseStoredSession(old)?.draftWarnings).toEqual({})
  })

  it('a stored row keeps its Draft warnings', () => {
    const s = { ...newSession(7), draftWarnings: { '0:1': ['I do not need any accommodations.'] } }
    expect(parseStoredSession(s)?.draftWarnings).toEqual({ '0:1': ['I do not need any accommodations.'] })
  })

  it('a stored row whose Draft warnings are not lists of sentences is refused', () => {
    expect(parseStoredSession({ ...newSession(7), draftWarnings: { '0:1': [1] } })).toBeNull()
    expect(parseStoredSession({ ...newSession(7), draftWarnings: ['x'] })).toBeNull()
  })

  it('a re-scan drops them with the refs they were keyed by', () => {
    const s = { ...newSession(7), draftWarnings: { '0:1': ['I do not need any accommodations.'] } }
    expect(projectAnswers(s, [], [], {}).draftWarnings).toEqual({})
  })
})

describe('A Draft\'s gap rides its answer record (ticket #103)', () => {
  const labelled = (fid: number, label: string): EnumField => ({
    frameId: 0, fid, epoch: 1, label, name: null, idAttr: null, kind: 'text',
    options: [], required: false, visible: true, currentValue: null, demographic: false,
  })
  const resolutionFor = (fid: number): Resolution => ({
    handle: { frameId: 0, fid, epoch: 1 }, tier: 'needs_input', value: null,
    source: null, key: null, answerId: null, reason: 'custom', fieldClass: 'personal_fact',
  })
  const ON_SITE = 'Can you work on site one day a week?'
  const DRAFT = 'Nothing I stored says whether I can work on site.'
  const GAP = 'Whether you can work on site one day a week.'
  const drafted = (): Session => {
    const s = { ...newSession(7), fields: [labelled(0, ON_SITE)], resolutions: [resolutionFor(0)] }
    return rememberAnswer({ ...s, edits: { '0:0': DRAFT } }, '0:0', DRAFT, 'generated', 'opus', GAP)
  }

  it('keeps the gap with the Draft on the question\'s record, and names it by the row', () => {
    const s = drafted()
    expect(s.answers[answerKey(ON_SITE)]?.draft).toEqual({ text: DRAFT, model: 'opus', missing: GAP })
    expect(draftGaps(s)).toEqual({ '0:0': { text: DRAFT, missing: GAP } })
  })

  it('a Draft with no gap names none', () => {
    const s = { ...newSession(7), fields: [labelled(0, ON_SITE)], resolutions: [resolutionFor(0)] }
    expect(draftGaps(rememberAnswer(s, '0:0', DRAFT, 'generated', 'opus'))).toEqual({})
  })

  it('the user\'s edit keeps the Draft and its gap, so the edit is told apart from it', () => {
    const s = rememberAnswer(drafted(), '0:0', 'Yes, on Tuesdays.', 'user')
    expect(s.answers[answerKey(ON_SITE)]?.value).toBe('Yes, on Tuesdays.')
    expect(draftGaps(s)).toEqual({ '0:0': { text: DRAFT, missing: GAP } })
  })

  it('a new Draft replaces the record, gap included', () => {
    const clean = rememberAnswer(drafted(), '0:0', 'Yes, I can.', 'generated', 'opus')
    expect(draftGaps(clean)).toEqual({})
    const other = rememberAnswer(drafted(), '0:0', 'Another draft.', 'generated', 'opus', 'Which day suits you.')
    expect(draftGaps(other)).toEqual({ '0:0': { text: 'Another draft.', missing: 'Which day suits you.' } })
  })

  it('survives a Scan that gives the question another ref, and a reload', () => {
    const next = projectAnswers(drafted(), [labelled(0, 'Anything else?'), labelled(1, ON_SITE)], [resolutionFor(0), resolutionFor(1)], {})
    expect(next.edits['0:1']).toBe(DRAFT)
    expect(draftGaps(next)).toEqual({ '0:1': { text: DRAFT, missing: GAP } })
    expect(draftGaps(parseStoredSession(JSON.parse(JSON.stringify(next)))!)).toEqual({ '0:1': { text: DRAFT, missing: GAP } })
  })

  describe('on a row that owns no answer key (review of PR #112, finding 2)', () => {
    // Two Fields of the page share the label, so neither owns its record.
    const twins = (): Session => ({
      ...newSession(7), fields: [labelled(0, ON_SITE), labelled(1, ON_SITE)], resolutions: [resolutionFor(0), resolutionFor(1)],
    })

    it('keeps the gap by the row, so the line shows and Save answers skips the row', () => {
      const s = rememberAnswer({ ...twins(), edits: { '0:0': DRAFT } }, '0:0', DRAFT, 'generated', 'opus', GAP)
      expect(s.answers).toEqual({})
      expect(draftGaps(s)).toEqual({ '0:0': { text: DRAFT, missing: GAP } })
      const items = buildSaveItems({
        fields: s.fields, resolutions: s.resolutions, panelEdits: s.edits, snapshot: {}, company: 'Acme',
        gapDrafts: Object.fromEntries(Object.entries(draftGaps(s)).map(([ref, g]) => [ref, g.text])),
      })
      expect(items).toEqual([])
    })

    it('a new Draft with no gap clears it, and the user\'s own write leaves it to the text comparison', () => {
      const gapped = rememberAnswer(twins(), '0:0', DRAFT, 'generated', 'opus', GAP)
      expect(draftGaps(rememberAnswer(gapped, '0:0', 'Yes, I can.', 'user'))).toEqual({ '0:0': { text: DRAFT, missing: GAP } })
      expect(draftGaps(rememberAnswer(gapped, '0:0', 'Yes, I can.', 'generated', 'opus'))).toEqual({})
    })

    it('goes with the page on a re-scan, and survives a reload', () => {
      const gapped = rememberAnswer(twins(), '0:0', DRAFT, 'generated', 'opus', GAP)
      expect(draftGaps(parseStoredSession(JSON.parse(JSON.stringify(gapped)))!)).toEqual({ '0:0': { text: DRAFT, missing: GAP } })
      expect(projectAnswers(gapped, [], [], {}).keylessGaps).toEqual({})
      expect(parseStoredSession({ ...gapped, keylessGaps: { '0:0': { text: DRAFT } } })).toBeNull()
    })
  })

  it('a stored gap that is not text names none', () => {
    const s = drafted()
    const key = answerKey(ON_SITE)
    const bad = { ...s, answers: { [key]: { ...s.answers[key]!, draft: { text: DRAFT, model: null, missing: 3 } } } }
    expect(draftGaps(parseStoredSession(bad)!)).toEqual({})
  })
})

describe('attached uploads ride the Session (#37)', () => {
  it('a new Session has none', () => {
    expect(newSession(7).attachedUploads).toEqual([])
  })

  it('a stored row from before attached uploads were read has none, and a malformed list is refused', () => {
    const { attachedUploads: _gone, ...old } = newSession(7)
    expect(parseStoredSession(old)?.attachedUploads).toEqual([])
    expect(parseStoredSession({ ...newSession(7), attachedUploads: [1] })).toBeNull()
  })
})

describe('the Resume uploaded once per page load rides the Session (#49)', () => {
  it('a new Session has it unset, and a re-enumeration clears it with the page it described', () => {
    expect(newSession(7).resumeUploaded).toBe(false)
    expect(projectAnswers({ ...newSession(7), resumeUploaded: true }, [], [], {}).resumeUploaded).toBe(false)
  })

  it('a stored row from before it was kept has it unset, and a malformed flag is refused', () => {
    const { resumeUploaded: _gone, ...old } = newSession(7)
    expect(parseStoredSession(old)?.resumeUploaded).toBe(false)
    expect(parseStoredSession({ ...newSession(7), resumeUploaded: true })?.resumeUploaded).toBe(true)
    expect(parseStoredSession({ ...newSession(7), resumeUploaded: 'yes' })).toBeNull()
  })
})

describe('the Scan\'s ATS rides the Session (spec #41)', () => {
  it('a new Session is generic', () => {
    expect(newSession(7).ats).toBe('generic')
  })

  it('keeps the ATS a Session was stored with', () => {
    expect(parseStoredSession({ ...newSession(7), ats: 'lever' })?.ats).toBe('lever')
  })

  it('a Session saved without an ATS loads as generic', () => {
    const { ats: _gone, ...old } = newSession(7)
    expect(parseStoredSession(old)?.ats).toBe('generic')
  })

  it('an ATS the list does not name loads as generic, and a value that is no string is refused', () => {
    expect(parseStoredSession({ ...newSession(7), ats: 'teamtailor' })?.ats).toBe('generic')
    expect(parseStoredSession({ ...newSession(7), ats: 3 })).toBeNull()
  })
})

describe('An answer on a row that offers Generation is stamped with its kind (ticket #107)', () => {
  const PROSE = 'Why do you want to work here?'
  const FACT = 'Which versions of the analytical engine have you worked with?'
  const UNLABELLED = 'Can you work on site one day a week?'
  const CHOICE = 'How did you hear about us?'
  const KEYED = 'Phone'
  const ACCOMMODATION = 'Do you need any accommodation for the interview?'
  const fieldOf = (fid: number, label: string, patch: Partial<EnumField> = {}): EnumField => ({
    frameId: 0, fid, epoch: 1, label, name: null, idAttr: null, kind: 'text',
    options: [], required: false, visible: true, currentValue: null, demographic: false, ...patch,
  })
  const needsInput = (fid: number, patch: Partial<Resolution> = {}): Resolution => ({
    handle: { frameId: 0, fid, epoch: 1 }, tier: 'needs_input', value: null,
    source: null, key: null, answerId: null, reason: 'custom', ...patch,
  })
  const page = (): Session => ({
    ...newSession(7),
    fields: [
      fieldOf(0, PROSE, { kind: 'textarea' }), fieldOf(1, FACT), fieldOf(2, UNLABELLED, { kind: 'textarea' }),
      fieldOf(3, CHOICE, { kind: 'select', options: ['A friend', 'A job board'] }), fieldOf(4, KEYED), fieldOf(5, ACCOMMODATION, { kind: 'textarea' }),
    ],
    resolutions: [
      needsInput(0, { fieldClass: 'prose' }), needsInput(1, { fieldClass: 'personal_fact' }), needsInput(2),
      needsInput(3, { fieldClass: 'personal_fact' }), needsInput(4, { key: 'phone', reason: 'recognizer:no-stored-value' }),
      needsInput(5, { fieldClass: 'personal_fact', reason: 'accommodation' }),
    ],
  })
  const answered = (): Session => [
    ['0:0', 'I read the analytical engine notes.'], ['0:1', 'The first and the second.'], ['0:2', 'Yes, on Tuesdays.'],
    ['0:3', 'A friend'], ['0:4', '+1 555 0100'], ['0:5', 'None needed.'],
  ].reduce((s, [ref, value]) => rememberAnswer(s, ref!, value!, 'user'), page())

  it('stamps a Prose row prose, a Personal-fact text row personal fact, and a text row with no label personal fact', () => {
    const s = answered()
    expect(s.answers[answerKey(PROSE)]?.prose).toEqual({ question: PROSE, kind: 'prose' })
    expect(s.answers[answerKey(FACT)]?.prose).toEqual({ question: FACT, kind: 'personal_fact' })
    expect(s.answers[answerKey(UNLABELLED)]?.prose).toEqual({ question: UNLABELLED, kind: 'personal_fact' })
  })

  it('stamps no answer on a choice Control, a keyed Field or an accommodation row', () => {
    const s = answered()
    for (const label of [CHOICE, KEYED, ACCOMMODATION]) {
      expect(s.answers[answerKey(label)]?.value).toBeTruthy()
      expect(s.answers[answerKey(label)]?.prose).toBeUndefined()
    }
    expect(keptProseAnswers(s).map((a) => a.question)).toEqual([PROSE, FACT, UNLABELLED])
  })

  it('keeps each stamped answer with its kind and marks, a Draft\'s included', () => {
    const drafted = rememberAnswer(answered(), '0:1', 'The first.', 'generated', 'claude-opus-5-5')
    const edited = rememberAnswer(drafted, '0:1', 'The first and the second.', 'user')
    expect(keptProseAnswers(edited)).toEqual([
      { question: PROSE, text: 'I read the analytical engine notes.', aiDrafted: false, edited: false, model: null, kind: 'prose' },
      { question: FACT, text: 'The first and the second.', aiDrafted: true, edited: true, model: 'claude-opus-5-5', kind: 'personal_fact' },
      { question: UNLABELLED, text: 'Yes, on Tuesdays.', aiDrafted: false, edited: false, model: null, kind: 'personal_fact' },
    ])
  })

  it('keeps an answer stamped on an earlier step with its kind once its row is gone', () => {
    const next = projectAnswers(answered(), [fieldOf(0, 'Upload your Resume', { kind: 'file' })], [needsInput(0)], {})
    expect(next.fields.map((f) => f.label)).not.toContain(FACT)
    expect(keptProseAnswers(next)).toContainEqual(
      { question: FACT, text: 'The first and the second.', aiDrafted: false, edited: false, model: null, kind: 'personal_fact' },
    )
  })

  it('reads a stamp written before the kind as prose', () => {
    const s: Session = {
      ...newSession(7),
      answers: { [answerKey(PROSE)]: { value: 'Because of the engines.', provenance: 'user', fieldKey: null, prose: { question: PROSE } } },
    }
    const reloaded = parseStoredSession(JSON.parse(JSON.stringify(s)))!
    expect(keptProseAnswers(reloaded)).toEqual([
      { question: PROSE, text: 'Because of the engines.', aiDrafted: false, edited: false, model: null, kind: 'prose' },
    ])
  })
})

describe('a Session has a durable id (spec #120)', () => {
  it('gives each new Session its own id, kept across a round trip through storage', async () => {
    const a = newSession(7, 'https://jobs.acme.com/apply')
    const b = newSession(7, 'https://jobs.acme.com/apply')
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(b.id).not.toBe(a.id)
    const { area } = fakeArea()
    const store = createSessionStore(area, 0)
    store.save(a)
    await store.flush()
    expect((await store.load(7))?.id).toBe(a.id)
  })

  it('keeps the id through a parked detour, a projected re-Scan and a settled wait', () => {
    const s = newSession(7, 'https://jobs.acme.com/apply')
    const parked = { ...s, parked: true }
    const home = { ...parked, parked: false }
    const rescanned = projectAnswers(home, [field(0)], [], {})
    expect(s.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(rescanned.id).toBe(s.id)
    expect(settleWaiting({ ...rescanned, waiting: ['0:0'] }, 'lost').id).toBe(s.id)
  })

  it('gives a stored Session without an id one when it is loaded, and the next load returns the same id', async () => {
    const { rows, area } = fakeArea()
    const { id: _none, ...old } = newSession(7, 'https://jobs.acme.com/apply')
    rows[sessionKey(7)] = old
    const first = await createSessionStore(area, 0).load(7)
    expect(first?.id).toMatch(/^[0-9a-f-]{36}$/)
    expect((rows[sessionKey(7)] as Session).id).toBe(first!.id)
    // Another panel's store reads the same storage.
    expect((await createSessionStore(area, 0).load(7))?.id).toBe(first!.id)
    expect((await createSessionStore(area, 0).load(7))?.tabId).toBe(7)
  })

  it('drops a stored row whose id is not text', () => {
    expect(parseStoredSession({ ...newSession(7, 'https://jobs.acme.com/apply'), id: 42 })).toBeNull()
    expect(parseStoredSession({ ...newSession(7, 'https://jobs.acme.com/apply'), id: '' })).toBeNull()
  })
})
