import { TASKS, type Task } from '@jff/shared'

/** Every AI call the product makes is one of the Tasks, named so its model is
 *  chosen here and never inherited from whatever the CLI was last set to. See
 *  ADR 0005. The sign-in probes are no Task: each driver keeps its own. */
export type LlmTask = Task

/** Exact ids from the harness model table. Every product task runs on Opus
 *  until spec B (#64) decides providers and models; the AI caller sends a
 *  structured Task with a Claude id to the Claude CLI (ai/aiCaller.ts), so a
 *  config override back to a gpt id puts that task on codex again. */
export const DEFAULT_MODELS: Readonly<Record<LlmTask, string>> = Object.freeze({
  factsExtract: 'claude-opus-5-5',
  mapping: 'claude-opus-5-5',
  optionPick: 'claude-opus-5-5',
  applyAddressPick: 'claude-opus-5-5',
  applicationEmail: 'claude-opus-5-5',
  // The Application email's Draft check runs on the Claude CLI whatever its id
  // (ai/aiCaller.ts): only a Claude model id works here.
  applicationEmailCheck: 'claude-opus-5-5',
  generate: 'claude-opus-5-5',
  reviewDraft: 'claude-opus-5-5',
})

export const LLM_TASKS: readonly LlmTask[] = TASKS

export type ModelOverrides = Partial<Record<LlmTask, string>>
export type ResolvedModels = Readonly<Record<LlmTask, string>>

/** Defaults with every non-empty string override applied. */
export function resolveModels(overrides: ModelOverrides): ResolvedModels {
  const out: Record<LlmTask, string> = { ...DEFAULT_MODELS }
  for (const task of LLM_TASKS) {
    const v = overrides[task]
    if (typeof v === 'string' && v !== '') out[task] = v
  }
  return out
}
