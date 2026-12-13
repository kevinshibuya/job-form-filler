import { z } from 'zod/v3'
import { FIELD_KEYS, FieldClassSchema, type Task } from '@jff/shared'

/**
 * Each Task's reply schema (spec #120, decision 25), declared once in a form
 * that yields both the JSON Schema a driver hands its runtime and the check
 * the Native host runs on the reply when it comes back.
 *
 * Both runtimes take a JSON Schema, and the stricter one (Codex, in strict
 * mode) sets the rule: the reply is an object, every property is required and
 * no extra property is allowed, at every level. A field that may be absent is
 * nullable instead. The builders below can only produce that shape: an
 * object marks each of its properties required and closes itself, and there
 * is no optional property to ask for. The JSON Schema is written out here,
 * so producing it adds no dependency to the Native host.
 */

/** A JSON Schema, as plain data. */
export type JsonSchema = { readonly [keyword: string]: unknown }

/** One node of a reply: its JSON Schema and the Native host's check. */
export interface ReplyNode<T> {
  readonly json: JsonSchema
  readonly validator: z.ZodType<T>
}

/** A whole reply: always an object at the top. */
export type ReplySchema<T> = ReplyNode<T>

type Out<N> = N extends ReplyNode<infer T> ? T : never

const string = (): ReplyNode<string> => ({ json: { type: 'string' }, validator: z.string() })

/** A string the Native host also refuses when empty. JSON Schema's
 *  `minLength` is left out: strict mode does not promise to accept it. */
const nonEmptyString = (): ReplyNode<string> => ({ json: { type: 'string' }, validator: z.string().min(1) })

const integer = (): ReplyNode<number> => ({ json: { type: 'integer' }, validator: z.number().int() })

function oneOf<const V extends readonly [string, ...string[]]>(values: V): ReplyNode<V[number]> {
  return { json: { type: 'string', enum: [...values] }, validator: z.enum(values) as unknown as z.ZodType<V[number]> }
}

function array<T>(item: ReplyNode<T>): ReplyNode<T[]> {
  return { json: { type: 'array', items: item.json }, validator: z.array(item.validator) }
}

/** The node, or null: null joins its type, and its enum when it has one. */
function nullable<T>(node: ReplyNode<T>): ReplyNode<T | null> {
  const { type, enum: values, ...rest } = node.json
  return {
    json: { type: [type, 'null'], ...(Array.isArray(values) ? { enum: [...values, null] } : {}), ...rest },
    validator: node.validator.nullable(),
  }
}

/** An object: every property required, nothing else allowed. */
function object<S extends Record<string, ReplyNode<unknown>>>(shape: S): ReplyNode<{ [K in keyof S]: Out<S[K]> }> {
  const keys = Object.keys(shape)
  return {
    json: {
      type: 'object',
      properties: Object.fromEntries(keys.map((k) => [k, shape[k]!.json])),
      required: keys,
      additionalProperties: false,
    },
    validator: z.object(Object.fromEntries(keys.map((k) => [k, shape[k]!.validator]))).strict() as unknown as z.ZodType<{ [K in keyof S]: Out<S[K]> }>,
  }
}

/* ------------------------------------------------------------- the Tasks */

/** Fact extraction: every Known key, null where the Resume does not state it.
 *  The closed key set is the anti-fabrication invariant (B6). */
const factsExtract = object(Object.fromEntries(FIELD_KEYS.map((k) => [k, nullable(string())])) as
  Record<(typeof FIELD_KEYS)[number], ReplyNode<string | null>>)

/**
 * Mapping. ANTI-FABRICATION INVARIANT, structural form (ADR 0006): no
 * property could hold a Value. The model may only choose a key from the
 * closed set, an id from the candidates it was sent, or "custom", and label a
 * custom Field. Every Value that reaches the page is substituted from SQLite
 * by the waterfall.
 */
const mapping = object({
  entries: array(object({
    ref: string(),
    decision: oneOf(['known_key', 'reuse_answer', 'custom']),
    knownKey: nullable(string()),
    answerId: nullable(integer()),
    fieldClass: nullable(oneOf(FieldClassSchema.options)),
  })),
})

/** A pick answers a position and nothing else (ADR 0008): no text property. */
const pick = object({ position: nullable(integer()) })

/** A Field's Draft, and the stored fact that would let the writer answer,
 *  null when the Draft is fully supported (spec #98). */
const generate = object({ draft: string(), missing: nullable(string()) })

/** A Draft check: the checked Draft and the sentences it flagged. */
const check = object({ draft: string(), unsupported: nullable(array(string())) })

/** The Application email: the subject, null when the page gave one, the
 *  body's prose, and the link Known keys the posting asks for, as strings
 *  so one stray key does not cost the Draft. */
const applicationEmail = object({
  subject: nullable(string()),
  body: nonEmptyString(),
  links: nullable(array(string())),
})

export const REPLY_SCHEMAS = {
  factsExtract,
  mapping,
  optionPick: pick,
  generate,
  reviewDraft: check,
  applyAddressPick: pick,
  applicationEmail,
  applicationEmailCheck: check,
} as const satisfies Record<Task, ReplySchema<unknown>>

/** The reply a Task's schema admits. */
export type TaskReply<K extends Task> = Out<(typeof REPLY_SCHEMAS)[K]>
