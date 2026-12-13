import { z } from 'zod/v3'
import { TaskSchema } from './tasks.js'

/*
 * Providers (spec #120, ticket #127): each signed-in AI account the tool runs
 * AI calls on, kept in the Native host's database. Two accounts of one kind
 * are two Providers.
 */

/** The kinds of Provider: a Claude Code or a Codex account. */
export const PROVIDER_KINDS = ['claude', 'codex'] as const
export const ProviderKindSchema = z.enum(PROVIDER_KINDS)
export type ProviderKind = z.infer<typeof ProviderKindSchema>

/** How a Provider signs in: the sign-in its config home holds, or an API key.
 *  Only the sign-in can be chosen until the API key ticket lands. */
export const PROVIDER_AUTHS = ['signIn', 'apiKey'] as const
export const ProviderAuthSchema = z.enum(PROVIDER_AUTHS)
export type ProviderAuth = z.infer<typeof ProviderAuthSchema>

export const PROVIDER_NAME_MAX = 80
const PATH_MAX = 4096

export const ProviderIdSchema = z.number().int().positive()

/** A Provider as the Native host holds it. An empty config home means the
 *  CLI's own default. `createdAt` is ISO time; the id is the order of
 *  creation, which picks the Provider a default runs on. */
export const ProviderSchema = z.object({
  id: ProviderIdSchema,
  kind: ProviderKindSchema,
  name: z.string(),
  binaryPath: z.string(),
  configHome: z.string(),
  auth: ProviderAuthSchema,
  createdAt: z.string(),
})
export type Provider = z.infer<typeof ProviderSchema>

const NameSchema = z.string().trim().min(1).max(PROVIDER_NAME_MAX)
const BinaryPathSchema = z.string().trim().min(1).max(PATH_MAX)
const ConfigHomeSchema = z.string().trim().max(PATH_MAX)

/** `providers.add`: a new Provider. No config home is the CLI's own default;
 *  no auth is the sign-in. */
export const ProviderAddParamsSchema = z.object({
  kind: ProviderKindSchema,
  name: NameSchema,
  binaryPath: BinaryPathSchema,
  configHome: ConfigHomeSchema.optional(),
  auth: ProviderAuthSchema.optional(),
}).strict()
export type ProviderAddParams = z.infer<typeof ProviderAddParamsSchema>

/** `providers.edit`: what changes, by id. A field it does not carry keeps its
 *  value. The kind never changes. */
export const ProviderEditParamsSchema = z.object({
  id: ProviderIdSchema,
  name: NameSchema.optional(),
  binaryPath: BinaryPathSchema.optional(),
  configHome: ConfigHomeSchema.optional(),
  auth: ProviderAuthSchema.optional(),
}).strict()
export type ProviderEditParams = z.infer<typeof ProviderEditParamsSchema>

/** `providers.list`'s answer: every Provider in the order they were created,
 *  and the bootstrap path of each kind from `config.json`, which the settings
 *  form starts from. */
export const ProvidersListSchema = z.object({
  providers: z.array(ProviderSchema),
  bootstrapPaths: z.object({ claude: z.string(), codex: z.string() }),
})
export type ProvidersList = z.infer<typeof ProvidersListSchema>

/* ------------------------------------------------------ Model assignments */

export const MODEL_ID_MAX = 200
export const EFFORT_MAX = 40

/** One model a Provider lists, live from its driver, with the efforts it
 *  supports. A null default effort: the runtime names none. */
export const ModelInfoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  efforts: z.array(z.string()),
  defaultEffort: z.string().nullable(),
})
export type ModelInfo = z.infer<typeof ModelInfoSchema>

/** `providers.models`'s answer: the Provider's models, as its driver lists them. */
export const ProviderModelsSchema = z.object({ models: z.array(ModelInfoSchema) })
export type ProviderModels = z.infer<typeof ProviderModelsSchema>

/** The Provider a Model assignment names, as settings shows it. */
export const AssignedProviderSchema = z.object({ id: ProviderIdSchema, name: z.string(), kind: ProviderKindSchema })
export type AssignedProvider = z.infer<typeof AssignedProviderSchema>

/** Where a Task's assignment comes from: the default worked out from the
 *  Providers, or the user's choice. */
export const ASSIGNMENT_SOURCES = ['default', 'chosen'] as const
export type AssignmentSource = (typeof ASSIGNMENT_SOURCES)[number]

/**
 * A Task's effective Model assignment, as `assignments.list` answers it (spec
 * #120, ticket #129). A null effort is the model's own default effort. A
 * default with no Provider to run on has a null Provider and a null model.
 */
export const TaskAssignmentSchema = z.object({
  task: TaskSchema,
  source: z.enum(ASSIGNMENT_SOURCES),
  provider: AssignedProviderSchema.nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
})
export type TaskAssignment = z.infer<typeof TaskAssignmentSchema>

/** `assignments.list`'s answer: every Task, in the order of the Task list. */
export const AssignmentsListSchema = z.object({ assignments: z.array(TaskAssignmentSchema) })
export type AssignmentsList = z.infer<typeof AssignmentsListSchema>

/** `assignments.set`: a Task's Provider, model and effort. Any non-empty
 *  model id is taken, so one the list does not show can be typed. A null
 *  effort is the model's own default. */
export const AssignmentSetParamsSchema = z.object({
  task: TaskSchema,
  providerId: ProviderIdSchema,
  model: z.string().trim().min(1).max(MODEL_ID_MAX),
  effort: z.string().trim().min(1).max(EFFORT_MAX).nullable(),
}).strict()
export type AssignmentSetParams = z.infer<typeof AssignmentSetParamsSchema>

/** One Limit window (spec #120): a rolling allowance of a Provider, as the
 *  share of it used and when it resets. A weekly window of one named model
 *  carries the model. */
export const LimitWindowSchema = z.object({
  kind: z.enum(['session', 'weekly', 'weeklyModel']),
  /** Set for a weekly window of one named model. */
  model: z.string().nullable(),
  /** 0 to 1. */
  usedShare: z.number().min(0).max(1),
  resetsAt: z.string(),
})
export type LimitWindow = z.infer<typeof LimitWindowSchema>

/** A Provider's Limit windows, or why they could not be read. */
export const LimitWindowsSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), windows: z.array(LimitWindowSchema) }),
  z.object({ available: z.literal(false), reason: z.string() }),
])
export type LimitWindows = z.infer<typeof LimitWindowsSchema>

/** `limits.list`'s answer (ticket #134): every Provider, in the order they
 *  were created, each with its Limit windows or why they are unavailable. */
export const LimitsListSchema = z.object({
  providers: z.array(z.object({ id: ProviderIdSchema, name: z.string(), kind: ProviderKindSchema, limits: LimitWindowsSchema })),
})
export type LimitsList = z.infer<typeof LimitsListSchema>
export type ProviderLimits = LimitsList['providers'][number]
