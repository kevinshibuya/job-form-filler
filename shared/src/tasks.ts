import { z } from 'zod/v3'

/**
 * The Tasks: every kind of AI call the product makes (spec #120). Named once
 * here, so the Native host and the extension read the same list. The two
 * sign-in probes are not Tasks: they are a driver's own business.
 */
export const TASKS = [
  'factsExtract',
  'mapping',
  'optionPick',
  'generate',
  'reviewDraft',
  'applyAddressPick',
  'applicationEmail',
  'applicationEmailCheck',
] as const

export const TaskSchema = z.enum(TASKS)
export type Task = (typeof TASKS)[number]

export function isTask(s: string): s is Task {
  return (TASKS as readonly string[]).includes(s)
}

/** Each Task by the name the user reads, as the glossary has it. */
export const TASK_NAMES: Readonly<Record<Task, string>> = {
  factsExtract: 'Fact extraction',
  mapping: 'Mapping',
  optionPick: 'Option pick',
  generate: 'Generation',
  reviewDraft: 'Draft check',
  applyAddressPick: 'Apply address pick',
  applicationEmail: 'Application email',
  applicationEmailCheck: 'Application email check',
}
