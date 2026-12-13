import type Database from 'better-sqlite3'
import type { HostErrorKind, ModelTokens, Provider, SessionUsage, Task } from '@jff/shared'
import type { Usage } from '../ai/driver.js'
import { ensureSession } from './sessionRecords.js'

/*
 * The Usage log (spec #120, ticket #133): one row per AI call, meaning each
 * attempt that reached a Provider. It holds counts and names, never a prompt
 * or a reply.
 */

/** One AI call as the AI caller logs it. */
export interface AiCallRecord {
  /** When the attempt started, as an ISO time. */
  at: string
  /** null: made outside a Session. */
  sessionId: string | null
  task: Task
  /** As the Provider stood at the time of the call. */
  provider: Pick<Provider, 'id' | 'name' | 'kind'>
  /** The model that served, or the one asked for when the call failed. */
  model: string
  /** null: the model's own default effort. */
  effort: string | null
  usage: Usage
  durationMs: number
  /** null when the call succeeded. */
  errorKind: HostErrorKind | null
  /** Set on a writer's call only. */
  regeneration: boolean | null
  /** Set on a check's call that succeeded only: false until marked. */
  flagged: boolean | null
}

/** Where the AI caller writes its rows. */
export interface AiCallLog {
  /** Writes the row, and a bare record for a Session the Native host has not
   *  seen. Answers the row's id. */
  write(record: AiCallRecord): number
  /** Marks a check's AI call as having flagged something the user saw. */
  markFlagged(id: number): void
}

const bit = (b: boolean | null): number | null => (b === null ? null : b ? 1 : 0)

export function createAiCallLog(db: Database.Database): AiCallLog {
  const write = db.transaction((r: AiCallRecord): number => {
    if (r.sessionId !== null) ensureSession(db, r.sessionId)
    const out = db.prepare(
      `INSERT INTO ai_calls (at, session_id, task, provider_id, provider_name, provider_kind, model, effort,
                             input_tokens, cached_tokens, output_tokens, duration_ms, ok, error_kind, regeneration, flagged)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      r.at, r.sessionId, r.task, r.provider.id, r.provider.name, r.provider.kind, r.model, r.effort,
      r.usage.input, r.usage.cached, r.usage.output, Math.round(r.durationMs),
      r.errorKind === null ? 1 : 0, r.errorKind, bit(r.regeneration), bit(r.flagged),
    )
    return Number(out.lastInsertRowid)
  })
  return {
    write: (r) => write.immediate(r),
    markFlagged: (id) => { db.prepare('UPDATE ai_calls SET flagged = 1 WHERE id = ? AND flagged IS NOT NULL').run(id) },
  }
}

/**
 * The two ways the log is read: one Session's rows, through the Session
 * index, and a time range, through the time index. Named parameters:
 * `@sessionId`, and `@from` (included) to `@to` (excluded) as ISO times.
 */
export const AI_CALL_QUERIES = {
  ofSession: `SELECT model, input_tokens, cached_tokens, output_tokens FROM ai_calls WHERE session_id = @sessionId`,
  between: `SELECT * FROM ai_calls WHERE at >= @from AND at < @to ORDER BY at`,
} as const

/** A Session's tokens per model and its number of AI calls, failed ones
 *  included. A count no call reported adds nothing. */
export function readSessionUsage(db: Database.Database, sessionId: string): SessionUsage {
  const rows = db.prepare(AI_CALL_QUERIES.ofSession).all({ sessionId }) as
    { model: string; input_tokens: number | null; cached_tokens: number | null; output_tokens: number | null }[]
  const byModel = new Map<string, ModelTokens>()
  for (const r of rows) {
    const t = byModel.get(r.model) ?? { model: r.model, input: 0, cached: 0, output: 0 }
    t.input += r.input_tokens ?? 0
    t.cached += r.cached_tokens ?? 0
    t.output += r.output_tokens ?? 0
    byModel.set(r.model, t)
  }
  return { models: [...byModel.values()], aiCalls: rows.length }
}
