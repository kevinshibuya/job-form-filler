import { GenerateResultSchema, type GenerateResult } from '@jff/shared'

/** A `generate` reply as the Side panel reads it: the Native host always
 *  names the model, but a reply without one still carries its Draft. */
const ReadSchema = GenerateResultSchema.extend({ model: GenerateResultSchema.shape.model.optional() })
export type GenerateReply = Omit<GenerateResult, 'model'> & { model?: string }

/**
 * The reply to `generate`, parsed so that nothing it carries is dropped: the
 * Draft, its model, the flagged sentences, the gap the writer named, and why
 * the Draft check did not run, with its Provider (ticket #129). Null when it
 * carries no Draft.
 */
export function readGenerateReply(result: unknown): GenerateReply | null {
  const parsed = ReadSchema.safeParse(result)
  if (!parsed.success) return null
  const { model, ...rest } = parsed.data
  return model === undefined ? rest : { ...rest, model }
}
