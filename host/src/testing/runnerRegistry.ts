// Test-only, outside the host's build. Spec #120's bridge for the request
// tests that still build their runner fakes by hand: two runners become a
// registry of temporary drivers, and that registry an AI caller.
import type { Task } from '@jff/shared'
import { createAiCaller, type AiCaller } from '../ai/aiCaller.js'
import type { DriverRegistry, ProviderDriver } from '../ai/driver.js'
import { createTempClaudeDriver, createTempCodexDriver, type TempAccountIo } from '../ai/tempDrivers.js'
import type { ClaudeRunner } from '../llm/claudeCli.js'
import type { CodexRunner } from '../llm/codexCli.js'
import { resolveModels, type ResolvedModels } from '../llm/models.js'

/** The writers and the Application email's check: the Tasks the `runner`
 *  fake answered before the AI caller. */
const WRITER_RUNNER_TASKS: ReadonlySet<Task> = new Set<Task>(['generate', 'applicationEmail', 'applicationEmailCheck'])

const noAccountIo: TempAccountIo = {
  fileExists: () => false,
  readAuthCache: () => null,
  writeAuthEntry: () => {},
  now: () => new Date(0),
}

const unused = { complete: async () => { throw new Error('this test made no AI call on this runner') } }

/**
 * Before the AI caller, a request test handed the handlers two fakes: `runner`
 * answered the writers' Tasks and `codex` stood for the structured-task
 * runner, whatever its model id. The Claude driver here keeps that split, so a
 * test's assertions on each fake still hold: the writers' Tasks reach `runner`,
 * every other Task reaches `codex` on either kind.
 */
export function registryFromRunners(runner?: ClaudeRunner, codex?: CodexRunner): DriverRegistry {
  const writer = runner ?? unused
  const structured = codex ?? unused
  return {
    claude: (spec) => {
      const writerDriver = createTempClaudeDriver(spec, { io: noAccountIo, runner: writer })
      const structuredDriver = createTempClaudeDriver(spec, { io: noAccountIo, runner: structured })
      const driver: ProviderDriver = {
        ...writerDriver,
        run: (req) => (WRITER_RUNNER_TASKS.has(req.task) ? writerDriver : structuredDriver).run(req),
      }
      return driver
    },
    codex: (spec) => createTempCodexDriver(spec, { io: noAccountIo, runner: structured }),
  }
}

/** The AI caller a request test hands the handlers: its two runner fakes as
 *  temporary drivers, the model table (the defaults unless given), and a retry
 *  wait that does not sleep. */
export function aiFromRunners(opts: { runner?: ClaudeRunner; codex?: CodexRunner; models?: ResolvedModels } = {}): AiCaller {
  const registry = registryFromRunners(opts.runner, opts.codex)
  return createAiCaller({
    drivers: {
      claude: registry.claude({ kind: 'claude', binaryPath: '/nonexistent/claude', configHome: '', auth: 'signIn' }),
      codex: registry.codex({ kind: 'codex', binaryPath: '/nonexistent/codex', configHome: '', auth: 'signIn' }),
    },
    models: opts.models ?? resolveModels({}),
    sleep: async () => {},
  })
}
