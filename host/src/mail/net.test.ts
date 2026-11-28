import { describe, it, expect } from 'vitest'
import { RESUME_FILE_MAX } from '@jff/shared'
import { buildMessage } from './mime.js'
import { CALL_TIMEOUT_MS, callTimeoutMs, uploadAllowanceMs } from './net.js'
import { sendDeadlineMs, SEND_TIMEOUT_MS } from './requests.js'

/**
 * How long a call to Google may take (issue #87). A small call keeps its 30 s.
 * A body gets the time it takes to upload at 1 Mbit/s on top, so a Resume near
 * its 10 MB cap clears on a slow uplink instead of being cut off at 30 s.
 */

/** The message a Resume at the cap makes, as the driver uploads it. */
const NEAR_CAP = buildMessage({
  from: { address: 'ada@example.com', displayName: 'Ada Lovelace' },
  to: 'jobs@example.org',
  subject: 'Application: Analyst',
  body: 'Hello,\n\nI would like to apply.\n\nBest regards,\nAda Lovelace',
  attachment: { name: 'Ada Lovelace - Resume.pdf', mimeType: 'application/pdf', data: Buffer.alloc(RESUME_FILE_MAX, 0x41) },
})
const NEAR_CAP_BYTES = Buffer.byteLength(NEAR_CAP, 'utf8')

describe('a call to Google', () => {
  it('with no body, or a small one, may take 30 s', () => {
    expect(callTimeoutMs(0)).toBe(CALL_TIMEOUT_MS)
    expect(callTimeoutMs(2_000)).toBeLessThanOrEqual(CALL_TIMEOUT_MS + 20)
  })

  it('with a body gets the time it takes to upload at 1 Mbit/s on top', () => {
    expect(uploadAllowanceMs(125_000)).toBe(1_000)
    expect(callTimeoutMs(1_250_000)).toBe(CALL_TIMEOUT_MS + 10_000)
  })

  it('carrying a Resume at the cap is a message of about 13.7 MB, given about 140 s', () => {
    expect(NEAR_CAP_BYTES).toBeGreaterThan(13_500_000)
    expect(NEAR_CAP_BYTES).toBeLessThan(14_000_000)
    const ms = callTimeoutMs(NEAR_CAP_BYTES)
    expect(ms).toBeGreaterThan(135_000)
    expect(ms).toBeLessThan(145_000)
  })
})

describe('the deadline of one Send', () => {
  it('is 2 minutes plus the Resume\'s upload time', () => {
    expect(sendDeadlineMs(0)).toBe(SEND_TIMEOUT_MS)
    expect(sendDeadlineMs(1_250_000)).toBe(SEND_TIMEOUT_MS + 10_000)
  })

  it('outlasts a token refresh and the upload of a message at the cap', () => {
    const resumeBase64 = Math.ceil(RESUME_FILE_MAX / 3) * 4
    expect(sendDeadlineMs(resumeBase64)).toBeGreaterThan(callTimeoutMs(0) + callTimeoutMs(NEAR_CAP_BYTES))
  })
})
