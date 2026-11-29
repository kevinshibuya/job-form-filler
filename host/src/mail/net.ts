import { MailError } from './account.js'

/**
 * The Native host's outbound network, in one function (spec #66). It is the
 * host's first network use, and it reaches Google's sign-in, token and Gmail
 * endpoints and nothing else. Tests pass their own `HttpCall`.
 */
export interface HttpRequest {
  method: 'GET' | 'POST'
  url: string
  headers: Record<string, string>
  body?: string
}

export interface HttpResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export type HttpCall = (req: HttpRequest) => Promise<HttpResponse>

/** Google's sign-in, token and Gmail endpoints: every origin the host may call. */
export const GOOGLE_ORIGINS: readonly string[] = [
  'https://accounts.google.com',
  'https://oauth2.googleapis.com',
  'https://gmail.googleapis.com',
]

/** A call to any other origin is refused before it leaves the host. */
export function googleOnly(call: HttpCall): HttpCall {
  return async (req) => {
    let origin: string
    try { origin = new URL(req.url).origin } catch { origin = '' }
    if (!GOOGLE_ORIGINS.includes(origin)) throw new MailError('process', `refused a call outside Google's endpoints: ${origin || 'not an address'}`)
    return call(req)
  }
}

/** How long one call to Google may take, before its body's upload time. */
export const CALL_TIMEOUT_MS = 30_000

/**
 * The slowest uplink a Send is given time for: 1 Mbit/s, in bytes per second.
 * A Resume near its 10 MB cap makes a message of about 13.7 MB, which takes
 * about 110 s at this rate (issue #87).
 */
export const UPLOAD_FLOOR_BYTES_PER_S = 125_000

/** The time a body of this many bytes takes to upload at the floor rate. */
export const uploadAllowanceMs = (bytes: number): number => Math.ceil((bytes / UPLOAD_FLOOR_BYTES_PER_S) * 1000)

/** How long a call with a body of this many bytes may take. */
export const callTimeoutMs = (bodyBytes: number): number => CALL_TIMEOUT_MS + uploadAllowanceMs(bodyBytes)

/** The real network: Node's fetch. */
export const realHttp: HttpCall = async (req) => {
  const timeoutMs = callTimeoutMs(req.body === undefined ? 0 : Buffer.byteLength(req.body, 'utf8'))
  const res = await fetch(req.url, {
    method: req.method, headers: req.headers, body: req.body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
  })
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: await res.text() }
}
