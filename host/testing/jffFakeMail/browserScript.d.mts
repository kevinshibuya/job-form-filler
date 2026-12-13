import type { FakeScript } from './provider.mjs'

export declare const BROWSER_DRAFT: string
export declare const BROWSER_EMAIL_BODY: string

/**
 * How a browser test's fake Provider answers.
 * - `ok`: every Task answers (one Mapping entry per Field, a Draft, a Draft check that passes).
 * - `salary`: as `ok`, and Mapping maps a salary-like Field to the salary Known key.
 * - `signedOut`: the account reads signed out and every AI call fails as not signed in.
 * - `atLimit`: every AI call fails as at its limit.
 * - `unusable`: every AI call fails with unusable output.
 */
export type BrowserRun = 'ok' | 'salary' | 'signedOut' | 'atLimit' | 'unusable'

export interface BrowserScriptOptions {
  /** Absent: `ok`. */
  run?: BrowserRun
  /** Mapping waits until a file exists at this path. */
  holdMappingUntil?: string
  /** The Option pick answers the first Option containing this, case ignored. Absent: none. */
  pick?: string
  /** One JSON line per Option pick is appended here, with the Options it was shown. */
  pickLog?: string
  /** The Apply address pick answers the first address containing this, case ignored. Absent: none. */
  address?: string
}

export declare function browserTestScript(opts?: BrowserScriptOptions): FakeScript
