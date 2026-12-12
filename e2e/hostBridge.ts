import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { BrowserScriptOptions } from '../host/testing/jffFakeMail/browserScript.mjs'

const here = dirname(fileURLToPath(import.meta.url))
/** The test-only entry: the built host with the scripted fake Provider, the
 *  fake Mail account driver and the fake secret store. It sits outside
 *  host/dist, and every browser test starts the Native host through it. */
const TEST_ENTRY = resolve(here, '../host/testing/jffFakeMail/host.mjs')
/** What the fake Provider answers, as a function of a test's options. */
const BROWSER_SCRIPT = resolve(here, '../host/testing/jffFakeMail/browserScript.mjs')
/** Written by the test-only entry into the host's home; the names match it. */
const FAKE_MAIL_SENT = 'jff-fake-mail-sent.jsonl'
const FAKE_MAIL_NET = 'jff-fake-mail-net.log'

/** One email the fake Mail account driver sent, as the test-only entry wrote it down. */
export interface FakeSentEmail {
  account: string
  from: { address: string; displayName: string }
  to: string
  subject: string
  body: string
  attachment: { name: string; mimeType: string; dataBase64: string }
}

export interface HostChild {
  request(req: { requestId: string; method: string; params: unknown }): Promise<unknown>
  dbPath: string
  home: string
  stderr: string[]
  /** Lets a Mapping reply held by `holdMapping` go. A no-op otherwise. */
  releaseMapping(): void
  /** How many Option picks the fake Provider was asked. */
  picks(): number
  /** Every email the fake Mail account driver sent. */
  sentMail(): FakeSentEmail[]
  /** Every network call the host process tried, all refused. */
  networkCalls(): string[]
  stop(): Promise<void>
}

/** A file's non-empty lines, none when it does not exist. */
function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((l) => l !== '') : []
}

/** Same 4-byte little-endian framing Chrome uses. */
function encode(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.byteLength, 0)
  return Buffer.concat([head, body])
}

export async function startHost(
  opts: {
    /** How the fake Provider answers every AI call. Absent: `ok`. */
    run?: BrowserScriptOptions['run']
    /** The fake Provider holds its Mapping reply until `releaseMapping()`. */
    holdMapping?: boolean
    /** The Option pick answers the first Option containing this. */
    pick?: string
    /** The Apply address pick answers the first address containing this. */
    address?: string
  } = {},
): Promise<HostChild> {
  const home = await mkdtemp(join(tmpdir(), 'jff-home-'))
  // The fake Provider appends a line here for every Option pick it is asked.
  const pickLog = join(home, 'picks.log')
  // The fake Provider holds its Mapping reply until this file exists.
  const releaseFile = join(home, 'release-mapping')
  // The host reads config.json out of JFF_HOME. It names no CLI: every AI
  // call goes to the fake Provider, and no CLI need be installed.
  writeFileSync(join(home, 'config.json'), JSON.stringify({ dbPath: join(home, 'db.sqlite') }))

  // The fake Provider's script: a module the test-only entry imports.
  const script: BrowserScriptOptions = {
    run: opts.run ?? 'ok',
    pickLog,
    ...(opts.holdMapping === true ? { holdMappingUntil: releaseFile } : {}),
    ...(opts.pick === undefined ? {} : { pick: opts.pick }),
    ...(opts.address === undefined ? {} : { address: opts.address }),
  }
  const scriptModule = join(home, 'fake-provider-script.mjs')
  writeFileSync(scriptModule, [
    `import { browserTestScript } from ${JSON.stringify(pathToFileURL(BROWSER_SCRIPT).href)}`,
    `export default browserTestScript(${JSON.stringify(script)})`,
    '',
  ].join('\n'))

  // An empty PATH directory: no `claude` or `codex` on this machine can be
  // reached, so the suite passes as it would where neither is installed.
  const noCli = join(home, 'no-cli')
  mkdirSync(noCli)

  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [TEST_ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: noCli, JFF_HOME: home, JFF_FAKE_PROVIDER_SCRIPT: scriptModule },
  })

  const stderr: string[] = []
  child.stderr.on('data', (d: Buffer) => stderr.push(d.toString('utf8')))

  const pending = new Map<string, (v: unknown) => void>()
  let buf = Buffer.alloc(0)
  child.stdout.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      if (buf.byteLength < 4) break
      const len = buf.readUInt32LE(0)
      if (buf.byteLength < 4 + len) break
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8')) as { requestId: string }
      buf = buf.subarray(4 + len)
      pending.get(msg.requestId)?.(msg)
      pending.delete(msg.requestId)
    }
  })

  // A dead host must fail its in-flight requests LOUDLY. Left pending they would
  // hang the panel's await forever and surface as an opaque Playwright timeout
  // with no clue that the host process was the thing that died. `closed` also
  // keeps stop() from awaiting an event that has already fired.
  let closed = false
  child.on('close', (code) => {
    closed = true
    for (const [requestId, settle] of pending) {
      settle({ requestId, ok: false, error: { kind: 'unreachable', message: `host exited with code ${String(code)}` } })
    }
    pending.clear()
  })

  return {
    home,
    dbPath: join(home, 'db.sqlite'),
    stderr,
    releaseMapping() { writeFileSync(releaseFile, '') },
    picks() { return existsSync(pickLog) ? readFileSync(pickLog, 'utf8').split('\n').filter((l) => l !== '').length : 0 },
    sentMail() { return lines(join(home, FAKE_MAIL_SENT)).map((l) => JSON.parse(l) as FakeSentEmail) },
    networkCalls() { return lines(join(home, FAKE_MAIL_NET)) },
    request(req) {
      return new Promise((resolveReq) => {
        pending.set(req.requestId, resolveReq)
        child.stdin.write(encode(req))
      })
    },
    stop() {
      if (closed) return Promise.resolve()
      child.stdin.end()
      return new Promise<void>((r) => child.on('close', () => r()))
    },
  }
}
