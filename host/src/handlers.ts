import type Database from 'better-sqlite3'
import {
  ABOUT_ME_MAX, FACT_MAX_CHARS, HostRequestSchema, isFieldKey, isProfileKey, normalizeFactValue, TASK_NAMES, TASKS, toStoredText,
  type FieldKey, type GenerateResult, type HostError, type HostErrorKind, type HostMethod, type HostRequest, type HostResponse, type Provider,
  type ResolveParams, type SelfCheck, type Task, type TaskAssignment,
} from '@jff/shared'
import { saveCapture } from './capture.js'
import { paginate } from './chunk.js'
import type { HostConfig } from './config.js'
import {
  checkApplied, checkAppliedByAddress, getAboutMe, getAnswerBank, getAppliedTexts, getCachedResponse, getProfile, getSelector, clearSelector,
  insertApplication, listAllAnswers, listApplied, listReferenceAnswers, listReusableAnswersNewestFirst,
  markApplied, putCachedResponse, saveLearnedMapping, saveSelector, setAboutMe, setAnswerBank,
  setProfile, upsertAnswer,
} from './db/repos.js'
import { endSession, recordSession } from './db/sessionRecords.js'
import { readSessionUsage } from './db/aiCalls.js'
import { readAllLimits } from './limits.js'
import { addProvider, editProvider, getProvider, listProviders, removeProvider } from './db/providers.js'
import { resetAssignment, setAssignment } from './db/modelAssignments.js'
import { withCallContext, type AiCaller } from './ai/aiCaller.js'
import { AiCallError, describeFailure } from './ai/driver.js'
import type { ProviderPool } from './ai/providerPool.js'
import { readEffectiveAssignment } from './providerDefaults.js'
import { buildProfileSummary, runGeneration, sanitizeDraft, type FormAnswerInput } from './llm/generate.js'
import { readProjectNotes } from './llm/projects.js'
import { reviewDraft } from './llm/reviewDraft.js'
import { claimsInDraft } from './llm/draftCheck.js'
import { runFactsExtract } from './llm/factsExtract.js'
import { runOptionPick } from './llm/optionPick.js'
import { runApplyAddressPick } from './llm/applyAddressPick.js'
import { draftApplicationEmail } from './llm/applicationEmail.js'
import { postingLanguage } from './postingLanguage.js'
import { learnWording } from './resolve/learnedWordings.js'
import { detectLanguage, normalizeQuestion } from './resolve/normalize.js'
import { resolveFirst, resolveMapping, type WaterfallDeps } from './resolve/waterfall.js'
import { log } from './log.js'
import { asMailError } from './mail/account.js'
import type { MailRequests } from './mail/requests.js'


// A fact is one line. Normalise every incoming value, then refuse anything still
// over the cap rather than truncating: a value that long is prose that took a
// wrong turn, and silently storing half of it is worse than saying no.
// A key with a typed form stores its canonical text or is refused
// (shared/src/typedValues.ts). Callers have already checked every key is a
// Known key. Returns the cleaned map, or the error message for the first refusal.
function shapeFactValues(values: Record<string, string>): Record<string, string> | string {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(values)) {
    const n = normalizeFactValue(v)
    if (n.length > FACT_MAX_CHARS) return `fact value over ${FACT_MAX_CHARS} characters: ${k}`
    const stored = toStoredText(k as FieldKey, n)
    if (!stored.ok) return stored.reason
    out[k] = stored.text
  }
  return out
}

export interface HandlerDeps {
  db: Database.Database
  /** Every AI call goes through it, naming its Task (spec #120). */
  ai: AiCaller
  config: HostConfig
  selfCheckFn: () => Promise<SelfCheck>
  /** Set when the database was refused (a newer version of the tool wrote it):
   *  every request but the Self-check answers this reason and touches nothing,
   *  and `db` is a read-only handle. */
  dbRefusal?: string
  /** The Mail account requests. A host built without them refuses `mail.` requests. */
  mail?: MailRequests
  /** The live driver of each Provider, which the model list is read through.
   *  A host built without it refuses `providers.models`. */
  pool?: ProviderPool
  /** The bound on each Provider's Limit windows reading. Absent:
   *  LIMITS_READING_TIMEOUT_MS. */
  limitsTimeoutMs?: number
}

/** No request whose method starts with this is ever replayed from the request
 *  log (spec #66): each one acts on the Mail account or reads its state now. */
const NEVER_REPLAYED = 'mail.'

/** The requests that can make an AI call. Each answers how many it made
 *  (ticket #133), and logs them against the Session it names, if any. */
const AI_METHODS: ReadonlySet<HostMethod> = new Set<HostMethod>([
  'resolve.mapping', 'generate', 'facts.extract', 'option.pick', 'applyAddress.pick', 'email.draft',
])

/**
 * A request that can make an AI call, computed with the AI caller scoped to
 * it: each AI call carries the request's Session and its regeneration mark,
 * and the response says how many AI calls the request made, failed ones
 * included. A replayed response made none, and is answered as it was stored.
 */
async function computeCounted(deps: HandlerDeps, req: HostRequest): Promise<HostResponse> {
  let aiCalls = 0
  const { sessionId, regeneration } = req.params as { sessionId?: string; regeneration?: boolean }
  const ai = withCallContext(deps.ai, {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(regeneration === undefined ? {} : { regeneration }),
    onAttempt: () => { aiCalls++ },
  })
  const response = await compute({ ...deps, ai }, req)
  return { ...response, aiCalls }
}

const waterfallDeps = (deps: HandlerDeps): WaterfallDeps =>
  ({ db: deps.db, ai: deps.ai, mappingTimeoutMs: 240_000 })

const ok = (requestId: string, result: unknown): HostResponse => ({ requestId, ok: true, result })
const fail = (requestId: string, kind: HostErrorKind, message: string, about: Pick<HostError, 'task' | 'provider'> = {}): HostResponse =>
  ({ requestId, ok: false, error: { kind, message, ...about } })

/** A Task's effective Model assignment as settings reads it (ticket #129). */
function assignmentRow(db: Database.Database, task: Task): TaskAssignment {
  const a = readEffectiveAssignment(db, task)
  if (a === null) return { task, source: 'default', provider: null, model: null, effort: null }
  const { id, name, kind } = a.provider
  return { task, source: a.source, provider: { id, name, kind }, model: a.model, effort: a.effort }
}

const noProviderWithId = (requestId: string, id: number): HostResponse => fail(requestId, 'bad_request', `no Provider has the id ${id}`)

/** Why a Provider's removal is refused: the Tasks assigned to it, by name. */
function assignedRefusal(p: Provider | null, tasks: readonly Task[]): string {
  const names = tasks.map((t) => TASK_NAMES[t]).join(', ')
  const who = p === null ? 'This Provider' : `"${p.name}"`
  return `${who} cannot be removed while ${tasks.length === 1 ? 'a Task is' : 'Tasks are'} assigned to it: ${names}. ` +
    'Put them on another Provider or back on their default first.'
}

export async function handleRequest(deps: HandlerDeps, req: HostRequest): Promise<HostResponse> {
  // Before the replay lookup: a refused database is not read either.
  if (deps.dbRefusal !== undefined && req.method !== 'selfCheck') return fail(req.requestId, 'db', deps.dbRefusal)

  if (req.method.startsWith(NEVER_REPLAYED)) return compute(deps, req)

  // Idempotency: a repeated requestId replays the stored SUCCESS verbatim so a
  // dropped connection re-fetches rather than re-running a paid claude call.
  const cached = safe(() => getCachedResponse(deps.db, req.requestId))
  if (cached.ok && cached.value !== null) {
    try { return JSON.parse(cached.value) as HostResponse } catch { /* fall through and recompute */ }
  }

  const response = AI_METHODS.has(req.method) ? await computeCounted(deps, req) : await compute(deps, req)
  if (response.ok) {
    const stored = safe(() => putCachedResponse(deps.db, req.requestId, JSON.stringify(response)))
    if (!stored.ok) log('warn', 'could not cache response', { requestId: req.requestId })
  }
  return response
}

/** A request as it arrives on stdin: parsed against the schema, refused as a
 *  bad_request when it does not fit, handled when it does. */
export async function handleRaw(deps: HandlerDeps, raw: unknown): Promise<HostResponse> {
  const parsed = HostRequestSchema.safeParse(raw)
  if (parsed.success) return handleRequest(deps, parsed.data)
  const requestId = typeof (raw as { requestId?: unknown })?.requestId === 'string'
    ? (raw as { requestId: string }).requestId : 'unknown'
  return fail(requestId, 'bad_request', parsed.error.message)
}

/** One log line per Resolution request, naming the Scan's ATS (spec #41) so a
 *  log reads without the page. The ATS is logged and nothing branches on it:
 *  every ATS gets the same answer. A request with none is generic. */
function logResolution(method: 'resolve.first' | 'resolve.mapping', params: ResolveParams): void {
  log('info', method, { ats: params.ats ?? 'generic', epoch: params.epoch, fields: params.fields.length })
}

/** Until the API key ticket lands, a Provider uses the sign-in its config
 *  home holds (spec #120). */
const API_KEY_NOT_YET = 'An API key Provider is not available yet: a Provider uses the sign-in its CLI already holds.'

const noMail = (requestId: string): HostResponse => fail(requestId, 'process', 'this Native host has no Mail account driver')

function safe<T>(fn: () => T): { ok: true; value: T } | { ok: false; error: unknown } {
  try { return { ok: true, value: fn() } } catch (error) { return { ok: false, error } }
}

async function compute(deps: HandlerDeps, req: HostRequest): Promise<HostResponse> {
  const { db } = deps
  try {
    switch (req.method) {
      case 'selfCheck':
        return ok(req.requestId, await deps.selfCheckFn())

      case 'profile.get':
        return ok(req.requestId, getProfile(db))

      case 'profile.set': {
        const bad = Object.keys(req.params.values).filter((k) => !isProfileKey(k))
        if (bad.length > 0) return fail(req.requestId, 'bad_request', `unknown profile keys: ${bad.join(', ')}`)
        const shaped = shapeFactValues(req.params.values)
        if (typeof shaped === 'string') return fail(req.requestId, 'bad_request', shaped)
        setProfile(db, shaped)
        return ok(req.requestId, getProfile(db))
      }

      case 'answerBank.get':
        return ok(req.requestId, getAnswerBank(db))

      case 'answerBank.set': {
        const bad = Object.keys(req.params.values).filter((k) => !isFieldKey(k) || isProfileKey(k))
        if (bad.length > 0) return fail(req.requestId, 'bad_request', `unknown answer-bank keys: ${bad.join(', ')}`)
        const shaped = shapeFactValues(req.params.values)
        if (typeof shaped === 'string') return fail(req.requestId, 'bad_request', shaped)
        setAnswerBank(db, shaped)
        return ok(req.requestId, getAnswerBank(db))
      }

      // About me (spec #98): no Known key, so it is stored apart and never
      // reaches Resolution.
      case 'aboutMe.get':
        return ok(req.requestId, { text: getAboutMe(db) })

      case 'aboutMe.set': {
        const { text } = req.params
        if (text.length > ABOUT_ME_MAX) {
          return fail(req.requestId, 'bad_request',
            `About me holds at most ${ABOUT_ME_MAX.toLocaleString('en-US')} characters; this text has ${text.length.toLocaleString('en-US')}.`)
        }
        setAboutMe(db, text)
        return ok(req.requestId, { text: getAboutMe(db) })
      }

      // No model: the host never hands this step a runner.
      case 'resolve.first':
        logResolution(req.method, req.params)
        return ok(req.requestId, resolveFirst(db, req.params))

      case 'resolve.mapping':
        logResolution(req.method, req.params)
        return ok(req.requestId, await resolveMapping(waterfallDeps(deps), req.params))

      case 'generate': {
        const lang = detectLanguage(req.params.questionRaw)
        const references = listReferenceAnswers(db, normalizeQuestion(req.params.questionRaw), lang).map((r) => r.answer)
        const input: FormAnswerInput = {
          question: req.params.questionRaw,
          description: req.params.description ?? null,
          jobText: req.params.jobText,
          company: req.params.company,
          profileSummary: buildProfileSummary(getProfile(db), getAnswerBank(db)),
          cvText: req.params.cvText ?? null,
          projectNotes: readProjectNotes(deps.config.projectsPaths),
          // About me, as a trusted block for the writer and the Draft check (spec #98).
          aboutMe: getAboutMe(db),
          references,
          // Every Reusable Saved answer, as facts; generate.ts leaves out an
          // accommodation question and holds the block to its cap (spec #98).
          savedAnswers: listReusableAnswersNewestFirst(db).map((r) => ({ question: r.questionRaw, answer: r.answer })),
          fieldClass: req.params.fieldClass ?? 'personal_fact',
        }
        // The reply names the model that wrote the Draft, so the Side panel
        // can keep it beside the text (spec #66).
        const { draft, missing, model } = await runGeneration(deps.ai, input)
        // The gap the writer named rides beside the Draft, whatever the Draft
        // check makes of it: the two are independent (spec #98).
        const gap = missing === null ? {} : { missing }
        // B2d: claude draft → Draft check (codex) → final. ANY Draft check
        // failure degrades to the unchecked draft — codex never blocks
        // generation. A flagged sentence reaches the reply only when the final
        // Draft contains it (ADR 0004: the Draft is still shown, with the warning).
        let reply: GenerateResult = { draft, model, ...gap }
        try {
          const checked = await reviewDraft(deps.ai, 'reviewDraft', input, draft)
          const final = sanitizeDraft(checked.draft)
          const unsupportedClaims = claimsInDraft(final, checked.unsupported)
          // The check flagged something the user sees (ticket #133).
          if (unsupportedClaims.length > 0) checked.markFlagged()
          reply = unsupportedClaims.length === 0 ? { draft: final, model, ...gap } : { draft: final, model, unsupportedClaims, ...gap }
        } catch (e) {
          // The reply says why the check did not run, and on which Provider
          // (ticket #129). The Draft still ships unchecked.
          const checkFailure = describeFailure(e, 'reviewDraft')
          log('warn', 'Draft check failed; returning unreviewed draft', { kind: checkFailure.kind, message: checkFailure.message })
          reply = { ...reply, checkFailure }
        }
        return ok(req.requestId, reply)
      }

      case 'save': {
        let filled = 0
        const tx = db.transaction(() => {
          for (const item of req.params.items) {
            if (item.answer.trim() === '') continue
            // Every item here is keyless: SaveItemSchema pins fieldKey to null,
            // so a save can only ever reach qa_memory. Facts go through
            // profile.set / answerBank.set instead.
            upsertAnswer(db, {
              questionNormalized: normalizeQuestion(item.questionRaw),
              questionRaw: item.questionRaw,
              answer: item.answer,
              language: detectLanguage(item.questionRaw),
              reusability: item.reusability,
              sourceUrl: req.params.url,
            })
            filled++
          }
          insertApplication(db, {
            url: req.params.url, company: req.params.company,
            filledCount: filled, generatedCount: req.params.generatedCount,
          })
        })
        tx()
        return ok(req.requestId, { saved: filled })
      }

      // The model pick (ADR 0008). Only what the request carries reaches the
      // prompt: the host reads nothing from the Profile for it.
      case 'option.pick': {
        const { label, value, options } = req.params
        const position = await runOptionPick(deps.ai, { label, value, options }, { timeoutMs: 120_000 })
        return ok(req.requestId, { position })
      }

      // The Apply address pick (spec #66, ADR 0008). Only what the request
      // carries reaches the prompt, all of it page content. The reply is a
      // position inside the list or none: never an address.
      case 'applyAddress.pick': {
        const position = await runApplyAddressPick(deps.ai, req.params, { timeoutMs: 120_000 })
        return ok(req.requestId, { position })
      }

      // The Application email (spec #66). The writer drafts the prose; the
      // links and the signature come from the Profile (ADR 0006), and a
      // failed Draft check still answers the Draft, marked unchecked (ADR 0004).
      case 'email.draft': {
        const profile = getProfile(db)
        const out = await draftApplicationEmail(
          deps.ai,
          {
            jobText: req.params.jobText,
            company: req.params.company,
            title: req.params.title,
            profileSummary: buildProfileSummary(profile, getAnswerBank(db)),
            cvText: req.params.cvText ?? null,
            projectNotes: readProjectNotes(deps.config.projectsPaths),
            // The Application email and its check read About me (spec #98).
            aboutMe: getAboutMe(db),
            pageSubject: req.params.pageSubject,
            // The language the user switched to, or the Job posting's own.
            language: req.params.language ?? postingLanguage(req.params.jobText),
            instruction: req.params.instruction?.trim() || null,
          },
          profile,
        )
        return ok(req.requestId, out)
      }

      // A Learned wording (ticket #35): the Option the user accepted for a
      // keyed Field, stored with the key and the Value it stood for.
      case 'wording.learn': {
        if (!isFieldKey(req.params.key)) return fail(req.requestId, 'bad_request', `unknown key: ${String(req.params.key)}`)
        return ok(req.requestId, { learned: learnWording(db, req.params) })
      }

      case 'selector.get':
        return ok(req.requestId, { selector: getSelector(db, req.params.hostname, req.params.purpose) })

      case 'selector.save':
        saveSelector(db, req.params.hostname, req.params.purpose, req.params.selector)
        return ok(req.requestId, { selector: req.params.selector })

      // "Not the job description" (spec #41). A site with no saved spot
      // answers cleared: false and nothing changes.
      case 'selector.clear':
        return ok(req.requestId, { cleared: clearSelector(db, req.params.hostname, req.params.purpose) })

      case 'mapping.confirm':
        saveLearnedMapping(db, normalizeQuestion(req.params.label), req.params.fieldKey)
        return ok(req.requestId, { label: normalizeQuestion(req.params.label), fieldKey: req.params.fieldKey })

      case 'qa.list':
        // No panel consumer in v1 (deliberate): this method is the executable
        // proof of the {page, done} chunking protocol. See Task 11 preamble.
        return ok(req.requestId, paginate(listAllAnswers(db), req.params.page))

      case 'applied.mark': {
        // A mark after "Open in my mail app" keeps the email as it was handed
        // over: it left through the mail app, with no Sender address, no
        // attachments and no Gmail ids (spec #66).
        const handed = req.params.email
        return ok(req.requestId, markApplied(db, {
          url: req.params.url, company: req.params.company, jobTitle: req.params.jobTitle,
          channel: req.params.channel ?? (handed === undefined ? 'form' : 'email'),
          proseAnswers: req.params.proseAnswers ?? [],
          ...(req.params.sessionId === undefined ? {} : { sessionId: req.params.sessionId }),
          ...(handed === undefined ? {} : {
            email: {
              ...handed, senderAddress: null, attachmentNames: [], gmailMessageId: null, gmailThreadId: null, route: 'mail_app' as const,
            },
          }),
        }))
      }

      case 'applied.check':
        return ok(req.requestId, {
          applied: checkApplied(db, req.params.url),
          appliedByAddress: checkAppliedByAddress(db, req.params.applyAddresses ?? []),
        })

      case 'applied.list':
        return ok(req.requestId, { jobs: listApplied(db) })

      // A Session's record (spec #120): an upsert by id. The answer is the
      // record as it now stands.
      case 'session.record':
        return ok(req.requestId, recordSession(db, req.params))

      // Discard ends the Session as discarded. An end already recorded stays.
      case 'session.discard':
        return ok(req.requestId, endSession(db, req.params.id, 'discarded'))

      // A Session's Usage (ticket #133): its tokens per model and its AI calls.
      case 'usage.session':
        return ok(req.requestId, readSessionUsage(db, req.params.id))

      // Every Provider's Limit windows (ticket #134). A Provider whose
      // reading fails or times out is reported unavailable; the rest answer.
      case 'limits.list':
        if (deps.pool === undefined) return fail(req.requestId, 'process', 'this Native host has no Provider drivers')
        return ok(req.requestId, await readAllLimits(db, deps.pool, deps.limitsTimeoutMs))

      // Providers (ticket #127). A change reaches every Native host process
      // at its next AI call: each compares its drivers with the rows then.
      case 'providers.list':
        return ok(req.requestId, {
          providers: listProviders(db),
          bootstrapPaths: { claude: deps.config.claudePath, codex: deps.config.codexPath },
        })

      case 'providers.add': {
        if (req.params.auth === 'apiKey') return fail(req.requestId, 'bad_request', API_KEY_NOT_YET)
        const { kind, name, binaryPath } = req.params
        return ok(req.requestId, addProvider(db, { kind, name, binaryPath, configHome: req.params.configHome ?? '', auth: 'signIn' }))
      }

      case 'providers.edit': {
        const { id, ...patch } = req.params
        if (patch.auth === 'apiKey') return fail(req.requestId, 'bad_request', API_KEY_NOT_YET)
        const edited = editProvider(db, id, patch)
        return edited === null ? fail(req.requestId, 'bad_request', `no Provider has the id ${id}`) : ok(req.requestId, edited)
      }

      // A Provider a Task is assigned to is refused, and the refusal names
      // the Tasks (ticket #129).
      case 'providers.remove': {
        const { id } = req.params
        const provider = getProvider(db, id)
        const out = removeProvider(db, id)
        if (out.removed) return ok(req.requestId, { removed: id })
        return out.missing ? noProviderWithId(req.requestId, id) : fail(req.requestId, 'bad_request', assignedRefusal(provider, out.assignedTo))
      }

      // A Provider's models, live from its driver (ticket #129).
      case 'providers.models': {
        if (deps.pool === undefined) return fail(req.requestId, 'process', 'this Native host has no Provider drivers')
        const provider = getProvider(db, req.params.id)
        if (provider === null) return noProviderWithId(req.requestId, req.params.id)
        await deps.pool.sync(listProviders(db))
        const driver = await deps.pool.driverFor(provider)
        return ok(req.requestId, { models: await driver.listModels() })
      }

      // Model assignments (ticket #129): only what the user chose is stored;
      // the rest is worked out from the Providers that exist now.
      case 'assignments.list':
        return ok(req.requestId, { assignments: TASKS.map((task) => assignmentRow(db, task)) })

      case 'assignments.set': {
        const { task, providerId, model, effort } = req.params
        if (getProvider(db, providerId) === null) return noProviderWithId(req.requestId, providerId)
        setAssignment(db, { task, providerId, model, effort })
        return ok(req.requestId, assignmentRow(db, task))
      }

      case 'assignments.reset':
        resetAssignment(db, req.params.task)
        return ok(req.requestId, assignmentRow(db, req.params.task))

      // One Applied job's stored texts, read when the user opens it, so the
      // list stays small.
      case 'applied.get': {
        const texts = getAppliedTexts(db, req.params.id)
        return texts === null
          ? fail(req.requestId, 'bad_request', `no Applied job has the id ${req.params.id}`)
          : ok(req.requestId, texts)
      }

      // A Capture is written here and goes nowhere else. The log names its ATS
      // and size, never its content.
      case 'capture.save': {
        const { capturesDir, privateStringsPath } = deps.config
        const out = saveCapture(req.params, { capturesDir, privateStringsPath })
        log('info', 'capture.save', { ats: req.params.ats, chars: req.params.page.html.length, saved: out.ok })
        return out.ok ? ok(req.requestId, { path: out.path }) : fail(req.requestId, 'bad_request', out.reason)
      }

      case 'facts.extract':
        return ok(req.requestId, await runFactsExtract(deps.ai, req.params.cvText, { timeoutMs: 240_000 }))

      // The Mail account (spec #66). Its secrets never reach a response.
      case 'mail.status':
        if (deps.mail === undefined) return noMail(req.requestId)
        return ok(req.requestId, deps.mail.status(db))

      case 'mail.connect.start':
        if (deps.mail === undefined) return noMail(req.requestId)
        return ok(req.requestId, await deps.mail.connectStart(db, req.params.clientFile))

      case 'mail.connect.finish':
        if (deps.mail === undefined) return noMail(req.requestId)
        return ok(req.requestId, await deps.mail.connectFinish(db))

      case 'mail.disconnect':
        if (deps.mail === undefined) return noMail(req.requestId)
        return ok(req.requestId, await deps.mail.disconnect(db))

      case 'mail.senders':
        if (deps.mail === undefined) return noMail(req.requestId)
        return ok(req.requestId, await deps.mail.senders(db))

      // The only path to the driver's send (spec #66, ADR 0012): this
      // request, which only the user's click on Send makes.
      case 'mail.send':
        if (deps.mail === undefined) return noMail(req.requestId)
        return ok(req.requestId, await deps.mail.send(db, req.requestId, req.params))

      // "It arrived" (ticket #83): the user's answer to an outcome the tool
      // could not know. It calls nothing.
      case 'mail.send.arrived':
        if (deps.mail === undefined) return noMail(req.requestId)
        return ok(req.requestId, deps.mail.arrived(db, req.params))
    }
    // Exhaustiveness proof: HostRequestSchema already rejected anything else.
    const never: never = req
    return fail((never as HostRequest).requestId, 'bad_request', 'unknown method')
  } catch (e) {
    // An AI call's failure names its Task and its Provider (ticket #129).
    if (e instanceof AiCallError) {
      return e.task === null ? fail(req.requestId, e.kind, e.message) : fail(req.requestId, e.kind, e.message, { task: e.task, provider: e.provider })
    }
    const mail = asMailError(e)
    if (mail !== null) {
      log('warn', 'mail request failed', { method: req.method, kind: mail.kind, message: mail.message })
      return fail(req.requestId, mail.kind, mail.message)
    }
    const message = e instanceof Error ? e.message : String(e)
    log('error', 'handler failed', { method: req.method, message })
    return fail(req.requestId, 'db', message)
  }
}
