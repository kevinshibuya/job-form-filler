// Test-only. The browser tests' script for the scripted fake Provider (spec
// #120): what the fake answers each Task with, built from the options a test
// passes. The test bridge (e2e/hostBridge.ts) writes a module that calls this
// and exports the result, and names that module in JFF_FAKE_PROVIDER_SCRIPT
// for the test-only entry (host.mjs). Several answers are functions of the
// prompt, which is why the script is a module and not a data file.
import { appendFileSync, existsSync } from 'node:fs'
import { FIELD_KEYS } from '@jff/shared'
import { createGate } from './provider.mjs'

/** The Draft a normal run's Generation writes. */
export const BROWSER_DRAFT = 'I have shipped production TypeScript services for six years, mostly Node and Postgres. I would bring that to this team.'

/** The Application email body a normal run's writer returns. */
export const BROWSER_EMAIL_BODY = 'Hello,\n\nI would like to apply for this role. I have shipped production TypeScript services for six years, mostly Node and Postgres.'

/** Each failing run to the error kind every AI call fails with. */
const FAILURES = { signedOut: 'not_authed', atLimit: 'rate_limit', unusable: 'invalid_output' }

const TASKS = ['factsExtract', 'mapping', 'optionPick', 'applyAddressPick', 'generate', 'reviewDraft', 'applicationEmail', 'applicationEmailCheck']

const SIGNED_OUT = Object.freeze({ installed: true, signedIn: false, detail: 'not signed in (fake Provider)', accountType: null, plan: null })

/** The line of a prompt that lists `ref`, empty when none does. */
function lineOf(prompt, ref) {
  return prompt.split('\n').find((l) => l.includes(`ref=${ref} `)) ?? ''
}

/** The position of the first fenced `tag` in the prompt that contains `wanted`, case ignored, or null. */
function positionOf(prompt, tag, wanted) {
  const needle = (wanted ?? '').toLowerCase()
  if (needle === '') return null
  const listed = new RegExp(`^- position=(\\d+) <${tag}>([^\\n]*)</${tag}>$`, 'gm')
  for (const m of prompt.matchAll(listed)) {
    if (m[2].toLowerCase().includes(needle)) return Number(m[1])
  }
  return null
}

/** The draft a Draft check is shown: the text in the LAST open tag, since the
 *  prompt's preamble names the tag too. */
function draftUnderReview(prompt) {
  const open = '<draft_under_review>'
  const start = prompt.lastIndexOf(open)
  const end = prompt.indexOf('</draft_under_review>', start)
  return start >= 0 && end > start ? prompt.slice(start + open.length, end) : ''
}

/**
 * The fake Provider's script for a browser test.
 * @param {import('./browserScript.d.mts').BrowserScriptOptions} [opts]
 */
export function browserTestScript(opts = {}) {
  const run = opts.run ?? 'ok'
  const failure = FAILURES[run]
  if (failure !== undefined) {
    return {
      ...(run === 'signedOut' ? { account: SIGNED_OUT } : {}),
      tasks: Object.fromEntries(TASKS.map((task) => [task, { error: failure }])),
    }
  }

  // The held Mapping: the fake waits at this gate until the release file exists.
  let gate
  if (typeof opts.holdMappingUntil === 'string' && opts.holdMappingUntil !== '') {
    gate = createGate()
    const releaseFile = opts.holdMappingUntil
    const poll = setInterval(() => {
      if (!existsSync(releaseFile)) return
      clearInterval(poll)
      gate.release()
    }, 50)
    poll.unref()
  }

  return {
    tasks: {
      // Every Known key, and the Resume states none of them.
      factsExtract: { reply: Object.fromEntries(FIELD_KEYS.map((k) => [k, null])) },

      // One entry per Field the prompt names, in its order. A question about
      // the applicant's own experience is a Personal-fact Field, and every
      // other Field it matches to nothing a Prose Field: the full loop drafts
      // one of each. The salary run maps a salary-like Field to its Known key.
      mapping: ({ prompt }) => {
        const refs = [...prompt.matchAll(/ref=(\d+:\d+)/g)].map((m) => m[1])
        const entries = refs.map((ref) => {
          const line = lineOf(prompt, ref)
          if (run === 'salary' && /salary|compensation|pretens/i.test(line)) {
            return { ref, decision: 'known_key', knownKey: 'salary', answerId: null, fieldClass: null }
          }
          const fieldClass = /which versions/i.test(line) ? 'personal_fact' : 'prose'
          return { ref, decision: 'custom', knownKey: null, answerId: null, fieldClass }
        })
        return gate === undefined ? { reply: { entries } } : { reply: { entries }, gate }
      },

      // The first Option containing `pick`, none without it. Each pick asked
      // is written down, with the Options it was shown.
      optionPick: ({ prompt }) => {
        if (typeof opts.pickLog === 'string' && opts.pickLog !== '') {
          const options = [...prompt.matchAll(/^- position=\d+ <option>([^\n]*)<\/option>$/gm)].map((m) => m[1])
          appendFileSync(opts.pickLog, `${JSON.stringify({ options })}\n`, 'utf8')
        }
        return { reply: { position: positionOf(prompt, 'option', opts.pick) } }
      },

      // The first address containing `address`, none without it.
      applyAddressPick: ({ prompt }) => ({ reply: { position: positionOf(prompt, 'address', opts.address) } }),

      generate: { reply: { draft: BROWSER_DRAFT, missing: null } },

      // Both Draft checks pass: each hands back the draft it was shown.
      reviewDraft: ({ prompt }) => ({ reply: { draft: draftUnderReview(prompt), unsupported: [] } }),
      applicationEmailCheck: ({ prompt }) => ({ reply: { draft: draftUnderReview(prompt), unsupported: [] } }),

      // A subject always, and no link: a subject the page gave wins over it.
      applicationEmail: { reply: { subject: 'Application', body: BROWSER_EMAIL_BODY, links: [] } },
    },
  }
}
