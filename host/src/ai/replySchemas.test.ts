import { describe, expect, it } from 'vitest'
import { FIELD_KEYS, TASKS, type Task } from '@jff/shared'
import { REPLY_SCHEMAS, type JsonSchema } from './replySchemas.js'

// Each Task's reply schema (spec #120, decision 25): one declaration that
// yields the JSON Schema a driver hands its runtime and the check the Native
// host runs on the reply. The stricter runtime sets the rule: an object at
// the top, every property required, no extra property, at every level.

/** Every object node of a JSON Schema, the root included, with its path. */
function objectNodes(node: JsonSchema, path = '$'): Array<{ path: string; node: JsonSchema }> {
  const out: Array<{ path: string; node: JsonSchema }> = []
  const types = ([] as unknown[]).concat(node.type)
  if (types.includes('object')) {
    out.push({ path, node })
    const props = (node.properties ?? {}) as Record<string, JsonSchema>
    for (const [k, v] of Object.entries(props)) out.push(...objectNodes(v, `${path}.${k}`))
  }
  if (types.includes('array') && node.items !== undefined) out.push(...objectNodes(node.items as JsonSchema, `${path}[]`))
  return out
}

/** Every property name anywhere in a JSON Schema. */
function propertyNames(node: JsonSchema): string[] {
  return objectNodes(node).flatMap(({ node: n }) => Object.keys((n.properties ?? {}) as object))
}

/** One reply each Task's runtime could return, written out by hand. */
const FITTING: Record<Task, unknown> = {
  factsExtract: Object.fromEntries(FIELD_KEYS.map((k) => [k, k === 'email' ? 'ada@example.com' : null])),
  mapping: { entries: [{ ref: '0:1', decision: 'custom', knownKey: null, answerId: null, fieldClass: 'prose' }] },
  optionPick: { position: 1 },
  generate: { draft: 'I have built payment rails.', missing: null },
  reviewDraft: { draft: 'I have built payment rails.', unsupported: [] },
  applyAddressPick: { position: null },
  applicationEmail: { subject: null, body: 'Hello.', links: ['github'] },
  applicationEmailCheck: { draft: 'Hello.', unsupported: null },
}

describe('each Task\'s reply schema', () => {
  it('every one of the eight Tasks has one', () => {
    expect(Object.keys(REPLY_SCHEMAS).sort()).toEqual([...TASKS].sort())
  })

  it.each(TASKS)('%s: the JSON Schema is an object that requires every property and allows no other, at every level', (task) => {
    const json = REPLY_SCHEMAS[task].json
    expect(json.type).toBe('object')
    const nodes = objectNodes(json)
    expect(nodes.length).toBeGreaterThan(0)
    for (const { path, node } of nodes) {
      const keys = Object.keys((node.properties ?? {}) as object)
      expect(node.required, path).toEqual(keys)
      expect(node.additionalProperties, path).toBe(false)
    }
  })

  it.each(TASKS)('%s: a reply written to its shape passes the Native host\'s check', (task) => {
    expect(REPLY_SCHEMAS[task].validator.safeParse(FITTING[task]).success).toBe(true)
  })

  it('an Option pick\'s JSON Schema is a position or null and nothing else', () => {
    expect(REPLY_SCHEMAS.optionPick.json).toEqual({
      type: 'object',
      properties: { position: { type: ['integer', 'null'] } },
      required: ['position'],
      additionalProperties: false,
    })
  })

  it('an Apply address pick\'s JSON Schema is a position or null and nothing else', () => {
    expect(REPLY_SCHEMAS.applyAddressPick.json).toEqual(REPLY_SCHEMAS.optionPick.json)
    expect(propertyNames(REPLY_SCHEMAS.applyAddressPick.json)).toEqual(['position'])
  })

  it('the Mapping reply is one list of entries whose properties only classify, none able to hold a Value', () => {
    const json = REPLY_SCHEMAS.mapping.json
    expect(propertyNames(json)).toEqual(['entries', 'ref', 'decision', 'knownKey', 'answerId', 'fieldClass'])
    const entry = (json.properties as Record<string, JsonSchema>).entries!.items as JsonSchema
    const props = entry.properties as Record<string, JsonSchema>
    expect(props.decision).toEqual({ type: 'string', enum: ['known_key', 'reuse_answer', 'custom'] })
    expect(props.fieldClass).toEqual({ type: ['string', 'null'], enum: ['prose', 'personal_fact', null] })
    expect(props.answerId).toEqual({ type: ['integer', 'null'] })
  })

  it('fact extraction names every Known key, each a string or null', () => {
    const props = REPLY_SCHEMAS.factsExtract.json.properties as Record<string, JsonSchema>
    expect(Object.keys(props)).toEqual([...FIELD_KEYS])
    for (const k of FIELD_KEYS) expect(props[k], k).toEqual({ type: ['string', 'null'] })
  })

  it('Generation\'s missing-fact line and the Application email\'s subject are present and may be null', () => {
    const gen = REPLY_SCHEMAS.generate.json.properties as Record<string, JsonSchema>
    expect(gen.missing).toEqual({ type: ['string', 'null'] })
    const email = REPLY_SCHEMAS.applicationEmail.json.properties as Record<string, JsonSchema>
    expect(email.subject).toEqual({ type: ['string', 'null'] })
    expect(email.links).toEqual({ type: ['array', 'null'], items: { type: 'string' } })
  })

  it('the Native host\'s check refuses the bare Mapping list and a fact extraction that leaves a key out', () => {
    expect(REPLY_SCHEMAS.mapping.validator.safeParse([{ ref: '0:1', decision: 'custom', knownKey: null, answerId: null, fieldClass: null }]).success).toBe(false)
    const { email: _left, ...short } = FITTING.factsExtract as Record<string, unknown>
    expect(REPLY_SCHEMAS.factsExtract.validator.safeParse(short).success).toBe(false)
  })
})
