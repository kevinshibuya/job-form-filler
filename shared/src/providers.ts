import { z } from 'zod/v3'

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
