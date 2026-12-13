// Test-only, outside the host's build. Replays a recorded Claude Agent SDK
// transcript (host/testing/transcripts/claude, ticket #121) through a stand-in
// for the SDK's query function, so the Claude driver's tests run on what the
// runtime really said. It records what each query was handed.
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ClaudeQuery, ClaudeQueryHandle, ClaudeQueryParams } from '../ai/claudeDriver.js'

/** One line of a transcript: a message the iterator yielded, a control
 *  method's answer, or the iterator's throw. */
export type TranscriptLine =
  | { type: 'message'; message: Record<string, unknown> }
  | { type: 'control'; method: string; result: unknown }
  | { type: 'throw'; error: string }

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../testing/transcripts/claude')

/** A recorded transcript by its case name, such as `success`. */
export function claudeTranscript(name: string): TranscriptLine[] {
  return readFileSync(resolve(DIR, `${name}.jsonl`), 'utf8')
    .split('\n').filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as TranscriptLine)
}

/** The messages a transcript's iterator yields, in order. */
export const messagesOf = (lines: readonly TranscriptLine[]): Record<string, unknown>[] =>
  lines.flatMap((l) => (l.type === 'message' ? [l.message] : []))

/** One query's script: the lines it replays, and where it stops until released. */
export interface ReplayScript {
  lines: readonly TranscriptLine[]
  /** The iterator waits before the first line this matches, until `release()`;
   *  `'end'` waits after the last line. A query closed while it waits ends. */
  holdBefore?: ((line: TranscriptLine, index: number) => boolean) | 'end'
  /** Control methods the handle lacks, as an older or newer runtime might. */
  without?: readonly string[]
}

export interface RecordedQuery {
  params: ClaudeQueryParams
  /** The user messages the query read from a streaming prompt. */
  promptMessages: unknown[]
  /** How many iterator messages were handed out. */
  yielded: number
  closed: boolean
}

export interface Replay {
  query: ClaudeQuery
  /** Every query made, in order. */
  readonly queries: RecordedQuery[]
  /** Lets every held query go on. */
  release(): void
  /** Resolves once a query has reached its hold. */
  held: Promise<void>
}

/**
 * A query function that answers its n-th call with the n-th script (the last
 * one repeats). The iterator yields the script's messages and throws where the
 * transcript threw; each control method answers its line's result.
 */
export function replayQuery(...scripts: (ReplayScript | readonly TranscriptLine[])[]): Replay {
  const queries: RecordedQuery[] = []
  let releaseAll!: () => void
  const released = new Promise<void>((r) => { releaseAll = r })
  let reachedHold!: () => void
  const held = new Promise<void>((r) => { reachedHold = r })

  const query: ClaudeQuery = (params) => {
    const raw = scripts[Math.min(queries.length, scripts.length - 1)]
    if (raw === undefined) throw new Error('replayQuery needs a script')
    const script: ReplayScript = Array.isArray(raw) ? { lines: raw as TranscriptLine[] } : raw as ReplayScript
    const rec: RecordedQuery = { params, promptMessages: [], yielded: 0, closed: false }
    queries.push(rec)

    let closeNow!: () => void
    const closing = new Promise<'closed'>((r) => { closeNow = () => r('closed') })

    // A streaming prompt is read as the CLI would read it, so a prompt that
    // sends a message shows up here.
    if (typeof params.prompt !== 'string') {
      const it = params.prompt[Symbol.asyncIterator]()
      void (async () => {
        for (;;) {
          const next = await Promise.race([it.next(), closing])
          if (next === 'closed' || next.done === true) return
          rec.promptMessages.push(next.value)
        }
      })()
    }

    const waitHold = async (): Promise<boolean> => {
      reachedHold()
      return (await Promise.race([released.then(() => 'go' as const), closing])) === 'go'
    }

    async function* run(): AsyncGenerator<unknown, void> {
      const lines = script.lines
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        if (typeof script.holdBefore === 'function' && script.holdBefore(line, i) && !(await waitHold())) return
        if (rec.closed) return
        if (line.type === 'throw') throw new Error(line.error)
        if (line.type === 'message') {
          rec.yielded++
          yield line.message
        }
      }
      if (script.holdBefore === 'end' && !(await waitHold())) return
    }

    const control = (method: string) => async () => {
      const line = script.lines.find((l): l is Extract<TranscriptLine, { type: 'control' }> => l.type === 'control' && l.method === method)
      if (line === undefined) throw new Error(`the transcript has no answer for ${method}`)
      return line.result
    }
    const handle: ClaudeQueryHandle = Object.assign(run(), {
      close: () => { rec.closed = true; closeNow() },
    })
    for (const method of ['accountInfo', 'supportedModels', LIMITS_METHOD]) {
      if (!(script.without ?? []).includes(method)) Object.assign(handle, { [method]: control(method) })
    }
    return handle
  }

  return { query, queries, release: () => releaseAll(), held }
}

export const LIMITS_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'
