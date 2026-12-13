/* eslint-disable no-restricted-properties -- this is the ONE file allowed to touch stdout: it hands it to startHost */
// The shipped entry: builds the real dependencies and starts the Native host.
// Everything else lives in startHost.ts, which tests drive with their own.
import { query } from '@anthropic-ai/claude-agent-sdk'
import { createClaudeDriver } from './ai/claudeDriver.js'
import { createTempCodexDriver, realTempAccountIo } from './ai/tempDrivers.js'
import { loadConfig } from './config.js'
import { openDb } from './db/repos.js'
import { log } from './log.js'
import { createGmailDriver } from './mail/gmail.js'
import { realHttp } from './mail/net.js'
import { createKeychainStore } from './mail/secretStore.js'
import { startHost } from './startHost.js'

process.on('uncaughtException', (e) => { log('error', 'uncaught', { message: String(e) }) })

const config = loadConfig()
const tempIo = realTempAccountIo(config.authCachePath)

startHost({
  config,
  openDb: (path) => openDb(path),
  // Claude through the Agent SDK; Codex through the temporary driver around
  // its one-shot CLI runner, until the app-server driver lands (spec #120).
  drivers: {
    claude: (spec) => createClaudeDriver(spec, { query }),
    codex: (spec) => createTempCodexDriver(spec, { io: tempIo }),
  },
  mail: { driver: createGmailDriver({ http: realHttp }), secrets: createKeychainStore() },
  input: process.stdin,
  output: process.stdout,
  exit: (code) => process.exit(code),
})
