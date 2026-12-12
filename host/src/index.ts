/* eslint-disable no-restricted-properties -- this is the ONE file allowed to touch stdout: it hands it to startHost */
// The shipped entry: builds the real dependencies and starts the Native host.
// Everything else lives in startHost.ts, which tests drive with their own.
import { realTempAccountIo, tempRegistry } from './ai/tempDrivers.js'
import { loadConfig } from './config.js'
import { openDb } from './db/repos.js'
import { resolveModels } from './llm/models.js'
import { log } from './log.js'
import { createGmailDriver } from './mail/gmail.js'
import { realHttp } from './mail/net.js'
import { createKeychainStore } from './mail/secretStore.js'
import { startHost } from './startHost.js'

process.on('uncaughtException', (e) => { log('error', 'uncaught', { message: String(e) }) })

const config = loadConfig()

startHost({
  config,
  models: resolveModels(config.models),
  openDb: (path) => openDb(path),
  // The temporary drivers, around the one-shot CLI runners, until the real
  // drivers land (spec #120).
  drivers: tempRegistry(realTempAccountIo(config.authCachePath)),
  mail: { driver: createGmailDriver({ http: realHttp }), secrets: createKeychainStore() },
  input: process.stdin,
  output: process.stdout,
  exit: (code) => process.exit(code),
})
