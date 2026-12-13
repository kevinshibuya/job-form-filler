import type Database from 'better-sqlite3'
import { log } from '../log.js'
import { SCHEMA_SQL } from './schema.js'

/**
 * One step in the database's shape. `version` is the schema version the file
 * carries once `up` has run; the list is ordered and numbered 1, 2, 3, … with
 * no gaps. A shipped migration is never edited: a change is the next one.
 */
export interface Migration {
  version: number
  name: string
  up: (db: Database.Database) => void
}

/**
 * The shipped migrations. The first is the schema as it stood before
 * versioning, written with IF NOT EXISTS, so a file from before this list
 * adopts version 1 with its rows untouched and a new file is built by the
 * same path. Later tickets append.
 */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'the schema as it stood before versioning', up: (db) => db.exec(SCHEMA_SQL) },
  {
    version: 2,
    name: 'an Applied job has a channel and keeps its prose answers',
    // A row from before channels existed went by form: the default fills it.
    // A kept prose answer belongs to one Applied job and goes with it.
    up: (db) => db.exec(`
      ALTER TABLE applied_jobs ADD COLUMN channel TEXT NOT NULL DEFAULT 'form' CHECK (channel IN ('form', 'email'));

      CREATE TABLE applied_prose_answers (
        applied_job_id INTEGER NOT NULL REFERENCES applied_jobs(id) ON DELETE CASCADE,
        position       INTEGER NOT NULL,
        question       TEXT NOT NULL,
        text           TEXT NOT NULL,
        ai_drafted     INTEGER NOT NULL CHECK (ai_drafted IN (0, 1)),
        edited         INTEGER NOT NULL CHECK (edited IN (0, 1)),
        model          TEXT,
        PRIMARY KEY (applied_job_id, position)
      );
    `),
  },
  {
    version: 3,
    name: 'an Applied job keeps its Application emails',
    // An Applied job may hold several, and a later mark never deletes one.
    // The mail app's email has no Sender address, no attachments and no
    // Gmail ids; `attachment_names` is a JSON array of file names.
    up: (db) => db.exec(`
      CREATE TABLE application_emails (
        id               INTEGER PRIMARY KEY,
        applied_job_id   INTEGER NOT NULL REFERENCES applied_jobs(id) ON DELETE CASCADE,
        apply_address    TEXT NOT NULL,
        sender_address   TEXT,
        subject          TEXT NOT NULL,
        body             TEXT NOT NULL,
        attachment_names TEXT NOT NULL DEFAULT '[]',
        sent_at          TEXT NOT NULL,
        language         TEXT NOT NULL CHECK (language IN ('en', 'pt')),
        gmail_message_id TEXT,
        gmail_thread_id  TEXT,
        route            TEXT NOT NULL CHECK (route IN ('tool', 'mail_app')),
        ai_drafted       INTEGER NOT NULL CHECK (ai_drafted IN (0, 1)),
        edited           INTEGER NOT NULL CHECK (edited IN (0, 1)),
        model            TEXT
      );
      CREATE INDEX application_emails_by_job ON application_emails (applied_job_id);
    `),
  },
  {
    version: 4,
    name: 'the Mail account',
    // One Mail account: its id is always 1. Its refresh token and client
    // secret are in the Keychain, never here (spec #66).
    up: (db) => db.exec(`
      CREATE TABLE mail_account (
        id                  INTEGER PRIMARY KEY CHECK (id = 1),
        kind                TEXT NOT NULL CHECK (kind IN ('gmail')),
        address             TEXT NOT NULL,
        client_id           TEXT NOT NULL,
        connected_at        TEXT NOT NULL,
        state               TEXT NOT NULL CHECK (state IN ('connected', 'needs_reconnect')),
        last_sender_address TEXT
      );
    `),
  },
  {
    version: 5,
    name: 'send attempts',
    // The Native host records a send attempt before it calls Gmail, and the
    // insert is the lock (spec #66): unique on the request id, and one
    // `started` attempt per Job posting and Apply address. The database
    // enforces both, so they hold across Native host processes. The Apply
    // address is kept trimmed and in lower case, so the index compares it
    // without regard to case.
    up: (db) => db.exec(`
      CREATE TABLE send_attempts (
        request_id    TEXT PRIMARY KEY,
        canonical_url TEXT NOT NULL,
        apply_address TEXT NOT NULL,
        state         TEXT NOT NULL CHECK (state IN ('started', 'sent', 'failed', 'abandoned')),
        started_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE UNIQUE INDEX send_attempts_one_started ON send_attempts (canonical_url, apply_address) WHERE state = 'started';
    `),
  },
  {
    version: 6,
    name: 'the answer a sent attempt gave',
    // A Send whose response was lost is asked again with the same request
    // id, and answers what it answered the first time without calling Gmail
    // (ticket #83). The answer is kept beside its attempt, as JSON.
    up: (db) => db.exec('ALTER TABLE send_attempts ADD COLUMN answer TEXT'),
  },
  {
    version: 7,
    name: 'About me',
    // One text the user writes about themselves (spec #98): its id is always
    // 1, and no row is no About me. It is no Known key, so it is kept apart
    // from the Profile and the Answer bank.
    up: (db) => db.exec(`
      CREATE TABLE about_me (
        id   INTEGER PRIMARY KEY CHECK (id = 1),
        text TEXT NOT NULL
      );
    `),
  },
  {
    version: 8,
    name: 'a kept answer has a kind',
    // A form Applied job keeps the answers to questions about the user beside
    // its prose answers (ticket #107). Every answer kept before this was a
    // prose answer: the default fills it.
    up: (db) => db.exec(`
      ALTER TABLE applied_prose_answers ADD COLUMN kind TEXT NOT NULL DEFAULT 'prose' CHECK (kind IN ('prose', 'personal_fact'));
    `),
  },
  {
    version: 9,
    name: 'Session records',
    // One record per Session the Side panel started (ticket #124), keyed by
    // the durable id it gave it. A record the Native host made from an id it
    // had not seen may lack the address, the ATS and the title. `ended` is
    // null while there is no recorded end: such a Session is abandoned, or
    // still open. The Canonical URL ties a Session to the Applied job on its
    // Job posting, and the start time places it in a date range.
    up: (db) => db.exec(`
      CREATE TABLE sessions (
        id            TEXT PRIMARY KEY,
        started_at    TEXT NOT NULL,
        url           TEXT,
        canonical_url TEXT,
        title         TEXT,
        company       TEXT,
        ats           TEXT,
        channel       TEXT NOT NULL DEFAULT 'form' CHECK (channel IN ('form', 'email')),
        ended         TEXT CHECK (ended IN ('applied', 'discarded')),
        ended_at      TEXT,
        CHECK ((ended IS NULL) = (ended_at IS NULL))
      );
      CREATE INDEX sessions_by_canonical_url ON sessions (canonical_url);
      CREATE INDEX sessions_by_start ON sessions (started_at);
    `),
  },
  {
    version: 10,
    name: 'Providers',
    // Each Provider the tool runs AI calls on (ticket #127, ADR 0002). An
    // empty config home is the CLI's own default. AUTOINCREMENT: a removed
    // Provider's id is never given to another, since a Native host keeps a
    // driver per id and the id is the order of creation that picks a default.
    // The bootstrap marker's one row says the first-start bootstrap ran, so a
    // user who removed every Provider does not get them back.
    up: (db) => db.exec(`
      CREATE TABLE providers (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        kind        TEXT NOT NULL CHECK (kind IN ('claude', 'codex')),
        name        TEXT NOT NULL,
        binary_path TEXT NOT NULL,
        config_home TEXT NOT NULL DEFAULT '',
        auth        TEXT NOT NULL DEFAULT 'signIn' CHECK (auth IN ('signIn', 'apiKey')),
        created_at  TEXT NOT NULL
      );
      CREATE TABLE providers_bootstrap (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        at TEXT NOT NULL
      );
    `),
  },
  {
    version: 11,
    name: 'Model assignments',
    // Only the Model assignments the user chose (ticket #129): a Task with no
    // row runs on its default, worked out at each AI call. The Task is not
    // checked against a list, so a Task a later version adds needs no
    // migration. A null effort is the model's own default. The foreign key
    // keeps an assigned Provider from being deleted; the remove request
    // refuses first and names the Tasks.
    up: (db) => db.exec(`
      CREATE TABLE model_assignments (
        task        TEXT PRIMARY KEY,
        provider_id INTEGER NOT NULL REFERENCES providers(id),
        model       TEXT NOT NULL CHECK (model <> ''),
        effort      TEXT CHECK (effort IS NULL OR effort <> ''),
        assigned_at TEXT NOT NULL
      );
      CREATE INDEX model_assignments_by_provider ON model_assignments (provider_id);
    `),
  },
  {
    version: 12,
    name: 'AI call log',
    // One row per AI call (ticket #133): each attempt that reached a
    // Provider. The Provider's name and kind are copied as they were, so the
    // history survives a rename or a removal; its id has no foreign key for
    // the same reason. A null count is one the runtime did not report. No
    // prompt and no reply text is kept. `regeneration` is set on a writer's
    // call and `flagged` on a check's that succeeded; both are null on every
    // other Task. Indexed by time and by Session.
    up: (db) => db.exec(`
      CREATE TABLE ai_calls (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        at            TEXT NOT NULL,
        session_id    TEXT REFERENCES sessions(id),
        task          TEXT NOT NULL,
        provider_id   INTEGER NOT NULL,
        provider_name TEXT NOT NULL,
        provider_kind TEXT NOT NULL CHECK (provider_kind IN ('claude', 'codex')),
        model         TEXT NOT NULL,
        effort        TEXT,
        input_tokens  INTEGER,
        cached_tokens INTEGER,
        output_tokens INTEGER,
        duration_ms   INTEGER NOT NULL,
        ok            INTEGER NOT NULL CHECK (ok IN (0, 1)),
        error_kind    TEXT,
        regeneration  INTEGER CHECK (regeneration IN (0, 1)),
        flagged       INTEGER CHECK (flagged IN (0, 1)),
        CHECK ((ok = 1) = (error_kind IS NULL))
      );
      CREATE INDEX ai_calls_by_time ON ai_calls (at);
      CREATE INDEX ai_calls_by_session ON ai_calls (session_id, at);
    `),
  },
]

/** The file carries a schema version this Native host does not know: a newer
 *  version of the tool wrote it. Nothing is written to it. */
export class DatabaseTooNew extends Error {
  constructor(readonly found: number, readonly known: number) {
    super(
      `The database comes from a newer version of the tool (schema version ${found}; ` +
      `this Native host knows up to ${known}). Update job-form-filler. Nothing is written to it until then.`,
    )
    this.name = 'DatabaseTooNew'
  }
}

/**
 * Brings the file up to the last migration's version. Each migration runs in
 * its own transaction, which also raises `user_version`, so it is applied once
 * or not at all. The transaction is BEGIN IMMEDIATE and the version is read
 * inside it: the write lock comes first, so a second Native host that opens the
 * file at the same moment waits, then reads the raised version and applies
 * nothing. Throws DatabaseTooNew, with nothing written, when the file's version
 * is past the list.
 */
export function migrate(db: Database.Database, migrations: readonly Migration[] = MIGRATIONS): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migration "${m.name}" is numbered ${m.version}, expected ${i + 1}`)
  })
  const known = migrations.length

  const step = db.transaction((): Migration | null => {
    const current = db.pragma('user_version', { simple: true }) as number
    if (current > known) throw new DatabaseTooNew(current, known)
    const next = migrations[current]
    if (next === undefined) return null
    next.up(db)
    db.pragma(`user_version = ${next.version}`)
    return next
  })

  for (let applied = step.immediate(); applied !== null; applied = step.immediate()) {
    if (!db.memory) log('info', 'database migrated', { version: applied.version, name: applied.name })
  }
}
