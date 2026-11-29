import { describe, it, expect, vi } from 'vitest'
import { encodeMessage, FrameReader, MessageTooLarge, MAX_HOST_TO_EXT_BYTES } from './framing.js'

describe('encodeMessage', () => {
  it('prefixes the UTF-8 byte length as 4-byte little-endian', () => {
    const buf = encodeMessage({ a: 1 })
    const body = Buffer.from(JSON.stringify({ a: 1 }), 'utf8')
    expect(buf.readUInt32LE(0)).toBe(body.byteLength)
    expect(buf.subarray(4).toString('utf8')).toBe(JSON.stringify({ a: 1 }))
  })

  it('counts BYTES not characters for multi-byte payloads', () => {
    const buf = encodeMessage({ s: 'ção' })
    const body = Buffer.from(JSON.stringify({ s: 'ção' }), 'utf8')
    expect(buf.readUInt32LE(0)).toBe(body.byteLength)
    expect(buf.byteLength).toBe(4 + body.byteLength)
  })

  it('throws MessageTooLarge strictly above 1 MB', () => {
    const big = { s: 'x'.repeat(MAX_HOST_TO_EXT_BYTES) }
    expect(() => encodeMessage(big)).toThrow(MessageTooLarge)
  })
})

describe('FrameReader', () => {
  it('parses a whole message from one chunk', () => {
    const r = new FrameReader()
    expect(r.push(encodeMessage({ hi: true }))).toEqual([{ hi: true }])
  })

  it('parses a message split across many chunks', () => {
    const r = new FrameReader()
    const buf = encodeMessage({ n: 42 })
    expect(r.push(buf.subarray(0, 2))).toEqual([])
    expect(r.push(buf.subarray(2, 6))).toEqual([])
    expect(r.push(buf.subarray(6))).toEqual([{ n: 42 }])
  })

  it('parses several messages coalesced into one chunk', () => {
    const r = new FrameReader()
    const buf = Buffer.concat([encodeMessage({ a: 1 }), encodeMessage({ b: 2 })])
    expect(r.push(buf)).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('parses messages fed one byte at a time', () => {
    const r = new FrameReader()
    const buf = Buffer.concat([encodeMessage({ s: 'ção' }), encodeMessage({ b: 2 })])
    const out: unknown[] = []
    for (let i = 0; i < buf.byteLength; i++) out.push(...r.push(buf.subarray(i, i + 1)))
    expect(out).toEqual([{ s: 'ção' }, { b: 2 }])
  })

  it('reads a near-cap Resume in 64 KB chunks without joining the buffer on every chunk (issue #87)', () => {
    const data = 'A'.repeat(14_000_000)
    const body = Buffer.from(JSON.stringify({ dataBase64: data }), 'utf8')
    const head = Buffer.alloc(4)
    head.writeUInt32LE(body.byteLength, 0)
    // The next frame's header is split across the last chunk, as on a real pipe.
    const next = encodeMessage({ after: true })
    const wire = Buffer.concat([head, body, next])
    const r = new FrameReader()
    const concat = vi.spyOn(Buffer, 'concat')
    const out: unknown[] = []
    const CHUNK = 65_536
    let pushes = 0
    try {
      for (let i = 0; i < wire.byteLength; i += CHUNK) { out.push(...r.push(wire.subarray(i, i + CHUNK))); pushes++ }
      expect(pushes).toBeGreaterThan(200)
      expect(concat.mock.calls.length).toBeLessThanOrEqual(2)
    } finally {
      concat.mockRestore()
    }
    expect(out).toHaveLength(2)
    expect((out[0] as { dataBase64: string }).dataBase64.length).toBe(data.length)
    expect(out[1]).toEqual({ after: true })
  })

  it('reads a zero-length frame as an error entry, wherever it falls, and keeps the frames around it', () => {
    const empty = Buffer.alloc(4)
    const parseError = expect.objectContaining({ __parseError: true })
    // At the end of the buffer, after a frame parsed in the same push.
    expect(new FrameReader().push(Buffer.concat([encodeMessage({ a: 1 }), empty]))).toEqual([{ a: 1 }, parseError])
    // Its header split across two pushes.
    const split = new FrameReader()
    expect(split.push(empty.subarray(0, 2))).toEqual([])
    expect(split.push(empty.subarray(2))).toEqual([parseError])
    // Followed by a frame in the same chunk.
    expect(new FrameReader().push(Buffer.concat([empty, encodeMessage({ b: 2 })]))).toEqual([parseError, { b: 2 }])
  })

  it('surfaces malformed JSON as an error entry rather than throwing', () => {
    const r = new FrameReader()
    const body = Buffer.from('{not json', 'utf8')
    const head = Buffer.alloc(4)
    head.writeUInt32LE(body.byteLength, 0)
    const out = r.push(Buffer.concat([head, body]))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ __parseError: true })
  })
})
