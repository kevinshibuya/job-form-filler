/**
 * Chrome native-messaging stdio framing: 4-byte little-endian byte length,
 * then that many bytes of UTF-8 JSON. This module owns the ONLY bytes ever
 * written to stdout. Nothing else in host/ may touch that stream; index.ts is
 * its only caller (enforced by the Task 11 Step 10 grep gate and ESLint).
 */

export const MAX_HOST_TO_EXT_BYTES = 1_048_576 // Chrome's host->extension hard cap

export class MessageTooLarge extends Error {
  constructor(readonly byteLength: number) {
    super(`host->extension message is ${byteLength} bytes, over the ${MAX_HOST_TO_EXT_BYTES} byte cap`)
    this.name = 'MessageTooLarge'
  }
}

export function encodeMessage(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  if (body.byteLength > MAX_HOST_TO_EXT_BYTES) throw new MessageTooLarge(body.byteLength)
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.byteLength, 0)
  return Buffer.concat([head, body])
}

/**
 * Reads frames off stdin. Chrome hands a large message over in chunks of
 * about 64 KB; they are kept as a list and joined once, when the whole frame
 * is there. Joining on every chunk copied the buffer each time, which for a
 * near-cap Resume of about 14 MB was over a gigabyte of copying (issue #87).
 */
export class FrameReader {
  private chunks: Buffer[] = []
  private size = 0
  /** The length of the frame being read, once its 4-byte header is in. */
  private need: number | null = null

  /** Feed raw stdin bytes; returns every complete message now available. */
  push(chunk: Buffer): unknown[] {
    if (chunk.byteLength > 0) {
      this.chunks.push(chunk)
      this.size += chunk.byteLength
    }
    const out: unknown[] = []
    for (;;) {
      if (this.need === null) {
        if (this.size < 4) break
        this.need = this.take(4).readUInt32LE(0)
      }
      if (this.size < this.need) break
      const body = this.take(this.need).toString('utf8')
      this.need = null
      try {
        out.push(JSON.parse(body))
      } catch (e) {
        out.push({ __parseError: true, message: String(e) })
      }
    }
    return out
  }

  /** The first `n` buffered bytes, removed from the buffer; `n` <= `size`. */
  private take(n: number): Buffer {
    // A zero-length frame can end the buffer: there is no chunk left to read.
    if (n === 0) return Buffer.alloc(0)
    const first = this.chunks[0]!
    if (first.byteLength >= n) {
      // Most often: the bytes sit in one chunk, and a view of it is enough.
      const head = first.subarray(0, n)
      if (first.byteLength === n) this.chunks.shift()
      else this.chunks[0] = first.subarray(n)
      this.size -= n
      return head
    }
    const all = Buffer.concat(this.chunks, this.size)
    const head = all.subarray(0, n)
    this.chunks = all.byteLength === n ? [] : [all.subarray(n)]
    this.size -= n
    return head
  }
}
