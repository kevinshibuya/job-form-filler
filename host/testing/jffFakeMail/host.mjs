// Test-only. The Native host's entry for every browser test: the shipped
// entry's wiring, with the scripted fake Provider in place of both kinds of
// Provider (spec #120), and the fake Mail account driver and the fake secret
// store in place of Gmail and the Keychain (spec #66). It runs the built host
// (host/dist) unchanged and passes the fakes to its start function, so the
// product gains no test-only switch. It lives under host/testing, outside the
// host's build, and its path holds the marker the build proof greps host/dist
// for.
//
// JFF_FAKE_PROVIDER_SCRIPT, set when the process starts, is the path of a
// JavaScript module whose default export is the fake Provider's script
// (provider.d.mts). The test bridge writes it (e2e/hostBridge.ts). Only this
// entry reads the variable.
//
// What the test reads back, written into JFF_HOME:
//   jff-fake-mail-sent.jsonl  one line per email the fake driver sent, its
//                             attachment's bytes in base64
//   jff-fake-mail-net.log     one line per network call the process tried;
//                             every one is refused, so nothing reaches Google
// The test runs this file after `npm run build`; host/dist must exist.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HOME_DIR, loadConfig } from '../../dist/config.js'
import { openDb } from '../../dist/db/repos.js'
import { log } from '../../dist/log.js'
import { startHost } from '../../dist/startHost.js'
import { createFakeMailDriver } from './driver.mjs'
import { createFakeProvider } from './provider.mjs'
import { createFakeSecretStore } from './secretStore.mjs'

export const SENT_FILE = 'jff-fake-mail-sent.jsonl'
export const NET_FILE = 'jff-fake-mail-net.log'

// No call leaves this process: the fake driver makes none, and any other
// that tries is written down and refused.
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  appendFileSync(join(HOME_DIR, NET_FILE), `${url}\n`, 'utf8')
  throw new Error(`the test-only host refused a network call to ${url}`)
}

process.on('uncaughtException', (e) => { log('error', 'uncaught', { message: String(e) }) })

const config = loadConfig()

const scriptPath = process.env.JFF_FAKE_PROVIDER_SCRIPT ?? ''
if (scriptPath === '') throw new Error('the test-only host needs JFF_FAKE_PROVIDER_SCRIPT: the path of the fake Provider\'s script module')
const { default: script } = await import(pathToFileURL(scriptPath).href)

/** Each kind of Provider is the scripted fake: the Native host builds one
 *  for each Provider, and the first start creates one Provider of each kind,
 *  since the fake reads as installed and signed in. A call the script does
 *  not cover is logged, so the test's stderr names its Task. */
const fakeProvider = () => createFakeProvider(script, {
  onUncovered: (message) => log('error', 'the fake Provider was not scripted for a call', { message }),
})

const driver = createFakeMailDriver({
  onSend: (account, email) => {
    const line = {
      account: account.address,
      from: email.from,
      to: email.to,
      subject: email.subject,
      body: email.body,
      attachment: { name: email.attachment.name, mimeType: email.attachment.mimeType, dataBase64: email.attachment.data.toString('base64') },
    }
    appendFileSync(join(HOME_DIR, SENT_FILE), `${JSON.stringify(line)}\n`, 'utf8')
  },
})

log('info', 'test-only entry: fake Provider, fake Mail account driver and secret store', { script: scriptPath })

startHost({
  config,
  openDb: (path) => openDb(path),
  drivers: { claude: fakeProvider, codex: fakeProvider },
  mail: { driver, secrets: createFakeSecretStore() },
  input: process.stdin,
  output: process.stdout,
  exit: (code) => process.exit(code),
})
