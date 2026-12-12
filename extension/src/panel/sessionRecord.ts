import type { AppliedChannel, SessionRecordParams } from '@jff/shared'
import type { Session } from './sessions'

/**
 * The Session's record as the Native host keeps it (spec #120, ticket #124).
 * The channel is email once the Session has an Apply address: from then on it
 * applies by an Application email, whether sent or handed to the mail app.
 */
export const sessionChannel = (s: Session): AppliedChannel => (s.applyAddress !== null ? 'email' : 'form')

/** What `session.record` carries for this Session. The address is left out
 *  until the first Scan captured one, so the stored one is not cleared. */
export function sessionRecordOf(s: Session): SessionRecordParams {
  const company = s.company.trim()
  return {
    id: s.id,
    startedAt: new Date(s.createdAt).toISOString(),
    ...(s.startUrl === '' ? {} : { url: s.startUrl }),
    company: company === '' ? null : company,
    ats: s.ats,
    channel: sessionChannel(s),
  }
}

/**
 * Sends a Session's record when it starts and again when anything it carries
 * changes: the Company, the ATS, the channel or the start address. A write
 * that changes none of them sends nothing. A record the Native host did not
 * take is sent again at the Session's next write. A parked Session is
 * recorded as it stood; its detour changes nothing the record holds.
 */
export function createSessionRecorder(send: (params: SessionRecordParams) => Promise<boolean>): { observe(s: Session): void } {
  /** id → the record last sent for it, as JSON. */
  const sent = new Map<string, string>()
  return {
    observe(s) {
      const params = sessionRecordOf(s)
      const key = JSON.stringify(params)
      if (sent.get(s.id) === key) return
      sent.set(s.id, key)
      void send(params).then(
        (ok) => { if (!ok && sent.get(s.id) === key) sent.delete(s.id) },
        () => { if (sent.get(s.id) === key) sent.delete(s.id) },
      )
    },
  }
}
