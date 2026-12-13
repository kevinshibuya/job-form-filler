import type Database from 'better-sqlite3'
import type { AppliedChannel, SessionEnd, SessionRecord, SessionRecordParams } from '@jff/shared'
import { canonicalUrl } from '../canonicalUrl.js'

/*
 * Session records (spec #120, ticket #124): what the Native host keeps of each
 * Session the Side panel started, keyed by the durable id the panel gave it.
 * A Session with no recorded end is abandoned; closing a tab reports nothing.
 */

interface RawSession {
  id: string; started_at: string; url: string | null; canonical_url: string | null
  title: string | null; company: string | null; ats: string | null
  channel: AppliedChannel; ended: SessionEnd | null; ended_at: string | null
}

const toRecord = (r: RawSession): SessionRecord => ({
  id: r.id, startedAt: r.started_at, url: r.url, canonicalUrl: r.canonical_url,
  title: r.title, company: r.company, ats: r.ats, channel: r.channel,
  ended: r.ended, endedAt: r.ended_at,
})

export function getSessionRecord(db: Database.Database, id: string): SessionRecord | null {
  const r = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as RawSession | undefined
  return r === undefined ? null : toRecord(r)
}

/** A record for an id the Native host has not seen: what the request knows,
 *  started now when it does not say when. */
function insertBare(db: Database.Database, p: SessionRecordParams, now: string): void {
  const url = p.url ?? null
  db.prepare(
    `INSERT INTO sessions (id, started_at, url, canonical_url, title, company, ats, channel)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(p.id, p.startedAt ?? now, url, url === null ? null : canonicalUrl(url), p.title ?? null, p.company ?? null, p.ats ?? null, p.channel ?? 'form')
}

/** A bare record, started now, for an id the Native host has not seen
 *  (ticket #133): an AI call can arrive before the Session's record does. A
 *  later record request fills it in. */
export function ensureSession(db: Database.Database, id: string): void {
  if (getSessionRecord(db, id) === null) insertBare(db, { id }, new Date().toISOString())
}

/**
 * The upsert by id. A field the request does not carry keeps its stored
 * value; one it carries as null clears it. Once the Session has ended, only
 * its Company and title change: the end, and what it ended as, are final.
 */
export function recordSession(db: Database.Database, p: SessionRecordParams): SessionRecord {
  const tx = db.transaction((): SessionRecord => {
    const now = new Date().toISOString()
    const found = getSessionRecord(db, p.id)
    if (found === null) {
      insertBare(db, p, now)
    } else {
      const sets: string[] = []
      const values: unknown[] = []
      const set = (column: string, value: unknown): void => { sets.push(`${column} = ?`); values.push(value) }
      if (p.company !== undefined) set('company', p.company)
      if (p.title !== undefined) set('title', p.title)
      if (found.ended === null) {
        if (p.startedAt !== undefined) set('started_at', p.startedAt)
        if (p.url !== undefined) { set('url', p.url); set('canonical_url', canonicalUrl(p.url)) }
        if (p.ats !== undefined) set('ats', p.ats)
        if (p.channel !== undefined) set('channel', p.channel)
      }
      if (sets.length > 0) db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values, p.id)
    }
    return getSessionRecord(db, p.id)!
  })
  return tx.immediate()
}

/**
 * Records how a Session ended, inside the caller's transaction when it has
 * one. An id the Native host has not seen gets its record here, from what the
 * ending request knows. A Session that already ended keeps its end; the
 * Company and title the request carries still fill what the record lacks.
 * Throws when the record cannot be written, so the caller's transaction, and
 * the Applied job it created, rolls back with it.
 */
export function endSession(
  db: Database.Database,
  id: string,
  end: SessionEnd,
  known: { url?: string; company?: string | null; title?: string | null; channel?: AppliedChannel } = {},
): SessionRecord {
  const tx = db.transaction((): SessionRecord => {
    const now = new Date().toISOString()
    const found = getSessionRecord(db, id)
    if (found === null) {
      insertBare(db, {
        id,
        ...(known.url === undefined ? {} : { url: known.url }),
        ...(known.company == null ? {} : { company: known.company }),
        ...(known.title == null ? {} : { title: known.title }),
        ...(known.channel === undefined ? {} : { channel: known.channel }),
      }, now)
    }
    const changed = db.prepare(
      `UPDATE sessions SET
         company  = COALESCE(?, company),
         title    = COALESCE(?, title),
         channel  = CASE WHEN ended IS NULL AND ? IS NOT NULL THEN ? ELSE channel END,
         ended    = COALESCE(ended, ?),
         ended_at = COALESCE(ended_at, ?)
       WHERE id = ?`,
    ).run(known.company ?? null, known.title ?? null, known.channel ?? null, known.channel ?? null, end, now, id)
    if (changed.changes !== 1) throw new Error(`the Session ${id} could not be recorded as ${end}`)
    return getSessionRecord(db, id)!
  })
  return tx()
}
