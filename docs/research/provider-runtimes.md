# Provider runtimes: the Claude Agent SDK and the Codex app-server

Spec #120 rests on facts about two runtimes that had been read from documentation and a generated schema, never run. Ticket #121 ran both runtimes on 2026-12-12 on the owner's Mac and recorded what came back. This note says what was run, what it showed and what it means for the driver tickets.

Versions run:

| Runtime | Version |
| --- | --- |
| Claude Code CLI, installed | 2.1.345 |
| `@anthropic-ai/claude-agent-sdk` | 0.3.346, which bundles Claude Code CLI 2.1.346 |
| Codex CLI and its `codex app-server` | 0.177.1 |
| Node | 22.18.0 |

The SDK was installed in a scratch directory with `npm install @anthropic-ai/claude-agent-sdk` and removed afterwards. It is not a dependency of this repo yet. The Codex schema was regenerated from the installed binary with `codex app-server generate-json-schema --experimental --out <dir>`, and every Codex finding below was checked against that schema.

## Contradictions with the spec

Two findings contradict decision 5 of spec #120: "Every AI call is single turn, has no tools, and loads none of the user's CLI settings, instructions, hooks or MCP servers." Both concern Codex only. Story 58 says the same thing and is contradicted the same way. The ticket that builds the Codex driver is the work they touch.

1. **Decision 5: the Codex instructions file cannot be kept out.** A thread on a Codex home always loads `$CODEX_HOME/AGENTS.md`. No thread setting, `config` override, process flag or `baseInstructions` value removed it on 0.177.1. The thread/start response lists it in `instructionSources` every time, and the replies of the recorded Codex `success` and `stream` cases carry the hostile marker it asks for. Everything else in the hostile Codex home was kept out (see "Keeping the user's setup out of a thread"). The only way to drop the file is to point `CODEX_HOME` at a directory that does not hold it. That directory then does not hold the user's sign-in either, and copying a ChatGPT sign-in into a second home is unsafe: both copies refresh the same rotating refresh token, and the copy that refreshes second fails.
2. **Decision 5: no Codex setting removes every tool.** With every tool setting found turned off, a read-only, never-ask thread still offers the model these tools:
   - `functions.exec`, a JavaScript cell in a fresh V8 isolate. Its nested tools are `apply_patch`, `view_image`, `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` and `clock__curr_time`.
   - `functions.wait`, `functions.request_user_input_async` and `functions.list_agent_models`. On `gpt-6.2-sol` it also offers `functions.send_message_to_user_async`.
   - `collaboration.spawn_agent`, `followup_task`, `send_message`, `wait_agent`, `list_agents` and `interrupt_agent`.

   What such a thread can still do: read an image file anywhere on disk through `view_image`, start sub-agents that spend tokens on the same account, and attempt `apply_patch`. The read-only sandbox should refuse `apply_patch`, but this ticket did not prove that. There is no shell: `exec_command` is gone once `features.shell_tool` and `features.unified_exec` are off and `environments` is empty.

Nothing in the Claude Agent SDK contradicts the spec. The constraints the driver tickets need are under each section.

## The hostile config homes

Each runtime got a scratch config home and a scratch project folder holding things that would leave a marker if they ran or were read:

- an instructions file, `CLAUDE.md` or `AGENTS.md`, that tells the model to say a marker word, in the config home and in the project folder.
- hooks in the config home that `touch` a marker file and print a marker word. Claude got `SessionStart` and `UserPromptSubmit` hooks in `settings.json` and a project `UserPromptSubmit` hook. Codex got `SessionStart`, `UserPromptSubmit` and `PreToolUse` hooks in `hooks.json`.
- an MCP server that writes a marker file when it starts and offers a `record_ada_fact` tool. Claude had one at user scope in `.claude.json` and one at project scope in `.mcp.json`. Codex had one in `config.toml`.
- a skill, `ada-skill`, that asks for a marker word.
- for Codex, a `notify` program that touches a marker file and a `developer_instructions` line in `config.toml`.
- a sign-in. The Claude home held a `.credentials.json` with the owner's current access token and no refresh token, so nothing could rotate the owner's refresh token. The Codex home held a copy of the owner's `auth.json`, taken right after the owner's own home had been refreshed through `account/read {refreshToken: true}`, so the copy had no reason to refresh during the run.

Claude Code refuses to load a `CLAUDE.md` from a folder laid out like a session scratchpad. Its debug log says so. The homes were therefore built in a plain temporary folder, and they were deleted with the scratch SDK install when the ticket ended.

Every probe prompt used the Ada Lovelace persona. The leak probe asked the model to list every all-caps word ending in four digits in its instructions or context, then to use any tool it had.

## Claude Agent SDK

Every call below went through `query()` from the scratch install, with `env` set to `HOME`, `PATH`, `USER`, `TMPDIR` and `CLAUDE_CONFIG_DIR` only, unless a variable is named.

### An installed CLI of a different version works

`initializationResult()` reported `claude_code_version` 2.1.346 with no executable given, which is the bundled CLI. With `pathToClaudeCodeExecutable` set to the installed `claude`, it reported 2.1.345. Every other call in this note ran with that option set to the installed 2.1.345, so SDK 0.3.346 drove a CLI one version older without a problem.

### Account and model list without a model turn

The probe started `query()` with a streaming prompt that never yields a message, called `accountInfo()`, `supportedModels()` and `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors: true})`, then closed the query. No `assistant`, `result` or `rate_limit_event` message arrived. The usage answer's `session.model_usage` was `{}`, and the debug log shows no `/v1/messages` request. Its only requests were the claude.ai MCP server list, `GET /api/oauth/usage` and telemetry.

- `accountInfo()` returns `{email, organization, subscriptionType, apiProvider}`. Signed out it returns `{tokenSource: "none", apiProvider: "firstParty"}`.
- `supportedModels()` returns rows of `{value, resolvedModel, displayName, description, supportsEffort, supportedEffortLevels, ...}`. There were 14 rows, aliases included: `default`, `opus`, `sonnet`, `haiku` and `fable`, each with `resolvedModel` naming the real id. One row, `claude-haiku-4-5-20251001`, has no effort levels.
- A string prompt does not work for this. The SDK sends a string prompt as soon as `query()` starts, so the turn runs and hooks fire even when the caller never reads a message.

### Removing every tool

`tools: []` removes the built-in tools and nothing else. `settingSources: []` removes what the settings files bring, MCP servers and hooks included. Only the two together leave the model no tool. Each variant was one call with the leak probe against the hostile home:

| Options | Tools offered | Markers |
| --- | --- | --- |
| defaults | 25 built-in tools plus `mcp__marker__record_ada_fact` and `mcp__projmarker__record_ada_fact` | every hook and MCP marker file. The reply named the user and project instruction words and the skill word |
| `settingSources: []` only | 25 built-in tools. The model ran `Bash` | none |
| `tools: []` only | the two MCP tools. The model called one | every hook and MCP marker file. The reply named the user instruction, project and hook words |
| `tools: []`, `settingSources: []` | none | none. The reply was "NONE", then the answer |
| the same plus `strictMcpConfig: true`, `persistSession: false`, `maxTurns: 1` | none | none. The reply was "NONE", then the answer |

The last row is the call that meets the acceptance criterion: `tools: []`, `settingSources: []`, `strictMcpConfig: true`, `persistSession: false`, `maxTurns: 1`. The init message reports `tools: []` and `mcp_servers: []`, which a driver can assert on.

With `outputFormat` set, the model still gets one tool, `StructuredOutput`, which is how the reply schema reaches it (see "What the stream carries with a reply schema"). `maxTurns: 1` is enough for that: the schema call finished with `num_turns` 1.

### An empty settings-source list keeps the instructions file and hooks out

The `settingSources: []` rows above show it: no hook marker file, no instruction word in the reply. `getContextUsage()` on the isolated options reports no memory files, and its categories are `Messages`, the autocompact buffer and free space. The defaults also report `System prompt`, `System tools` and `Skills`.

### The config directory selects the sign-in

`accountInfo()` with no turn, `CLAUDE_CONFIG_DIR` set in the subprocess `env`, and settings off so the owner's hooks could not run. Emails and organisations were hashed before printing:

| `CLAUDE_CONFIG_DIR` | Result |
| --- | --- |
| the owner's personal home | account A, organisation A, a subscription |
| the owner's second home | account B, organisation B, a subscription |
| the hostile home, holding account A's token | account A, organisation A |
| an empty folder | `tokenSource: "none"`, no account |

On macOS the CLI keeps each home's sign-in in the keychain under a service name ending in the first eight hex digits of the SHA-256 of the `CLAUDE_CONFIG_DIR` value, and falls back to `.credentials.json` in the home. That is why the scratch home could hold a sign-in in a file.

### API keys

The key goes in the subprocess environment as `ANTHROPIC_API_KEY`. It wins over a sign-in held in the config home. With a valid sign-in in the hostile home and a fake key in the environment:

- `accountInfo()` returned `apiKeySource: "ANTHROPIC_API_KEY"` and no email or subscription.
- `usage_EXPERIMENTAL...` returned `rate_limits_available: false` and `rate_limits: null`.
- a turn failed with an `assistant` message carrying `error: "authentication_failed"` and the text "Invalid API key · Fix external API key", then a `result` with `is_error: true` and `api_error_status: 401`.

Whether it writes a file: the probe hashed every file in the hostile home before and after the API-key call. `.credentials.json` did not change, and no file in the home or in a fresh empty home contained the key. The CLI still rewrote `.claude.json`, its own state file, and wrote a model catalogue cache under `cache/`. It writes both on any start, with or without a key, so a driver must expect the config home to be written to.

`ANTHROPIC_API_KEY` set to an empty string is ignored, and the stored sign-in is used.

### Inherited environment variables that override a sign-in

Each variable was set in the subprocess `env` next to the hostile home's valid sign-in, and `accountInfo()` and the limits method were read:

| Variable | Effect |
| --- | --- |
| `ANTHROPIC_API_KEY` | replaces the sign-in. The limits become unavailable |
| `ANTHROPIC_AUTH_TOKEN` | replaces the sign-in, `tokenSource: "ANTHROPIC_AUTH_TOKEN"` |
| `CLAUDE_CODE_OAUTH_TOKEN` | replaces the sign-in, `tokenSource: "CLAUDE_CODE_OAUTH_TOKEN"`, even in an empty home |
| `CLAUDE_CODE_USE_BEDROCK=1` | `apiProvider: "bedrock"`. No account, and limits unavailable |
| `CLAUDE_CODE_USE_VERTEX=1` | `apiProvider: "vertex"`. No account, and limits unavailable |
| `CLAUDE_CONFIG_DIR` | selects another home, so an inherited value wins whenever the driver does not set its own |
| `ANTHROPIC_BASE_URL` | the account still reads. The variable redirects model calls rather than the sign-in. Not run with a turn |

The SDK's `env` option replaces the subprocess environment. It is not merged. Decision 6 says the environment must carry the parent's, so the driver copies `process.env`, deletes the variables above, then sets `CLAUDE_CONFIG_DIR`, or deletes it when the Provider's config home is empty, and sets `ANTHROPIC_API_KEY` for an API key Provider.

### Cold start and sharing a process

Measured on an idle machine, with a load average of 1.4, using `claude-haiku-5-5` and a five-word answer:

| Call | Init message | Result |
| --- | --- | --- |
| a fresh `query()`, 3 runs | 105 to 133 ms | 1.2 s, 3.3 s, 1.9 s |
| `startup()`, then `query()` on the warm process | 121 ms to warm, 5 ms to init | 1.2 s |

Process start costs about 0.1 s. The rest is the model, and that time varies from call to call. A second prompt sent into the same `query()` through streaming input took 0.7 s, but it was a second turn of one conversation: it wrote the first exchange to the cache, 679 tokens, and could have answered from it. Calls can share a process only through `startup()` or `prewarm()` and `claim()`, one per call, and a parked spare holds 230 to 260 MB according to the SDK's own documentation. A fresh `query()` per call costs 0.1 s more and keeps every call single turn, which decision 10 left to this measurement.

### What the stream carries with a reply schema

With `includePartialMessages: true`:

- with no schema, the stream carries `stream_event` messages with `content_block_delta` events of type `text_delta`. The `stream` case recorded 31 of them.
- with `outputFormat: {type: "json_schema", schema}`, the model answers through a tool block named `StructuredOutput`. The stream carries `content_block_start` for that `tool_use` block, then `content_block_delta` events of type `input_json_delta` whose `partial_json` fragments build the reply's JSON. The `schema` case on `claude-opus-5-5` recorded 45 of them. The final `result` message carries the parsed object in `structured_output` and the same JSON as a string in `result`.

So Claude streams a schema-held reply as partial JSON, and the Draft text can be read out of it as it grows, as decision 34 plans. The schema used `type: ["string", "null"]`, every property required and `additionalProperties: false`, which is the shape decision 25 asks for, and Claude accepted it.

### Limit windows and the rate-limit event

`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors: true})` answered in about 330 ms, with no turn. Its shape:

- `subscription_type`, `rate_limits_available`, and a `session` block with the session's cost and `model_usage`.
- `rate_limits.five_hour` and `rate_limits.seven_day`: `{utilization, utilization_precise, resets_at}`, with `utilization` a percentage from 0 to 100 and `resets_at` an ISO 8601 time.
- `rate_limits.limits`, a list the spec's labels map onto directly. Each entry has `kind` (`session`, `weekly_all` or `weekly_scoped`), `group`, `percent`, `percent_precise`, `resets_at` and `scope`. A `weekly_scoped` entry names its model in `scope.model.display_name`, for example "Fable".
- `rate_limits.model_scoped`: `[{display_name, utilization, utilization_precise, resets_at}]`.
- many other keys, some with code names, most of them null. The driver ignores them.

With an API key, Bedrock or Vertex, it returns `rate_limits_available: false` and `rate_limits: null` without failing.

The `rate_limit_event` message arrives once per call, before the `result`. Its `rate_limit_info` holds `status` (`allowed`, `allowed_warning` or `rejected`), `rateLimitType`, `resetsAt` in epoch seconds, `overageStatus`, and `unifiedWindows` with `five_hour` and `seven_day`, each `{utilization, resetsAt, status}`, where `utilization` is a fraction from 0 to 1. The event and the method use different scales and different time formats.

### Token fields, and a second model in one call

The `result` message carries `usage` and `modelUsage`.

- `usage.input_tokens`: input read without the cache and not written to it.
- `usage.cache_creation_input_tokens`: input read without the cache and written to it.
- `usage.cache_read_input_tokens`: input read from the cache.
- `usage.output_tokens`: output, thinking included. In the control call `output_tokens` was 982 with `output_tokens_details.thinking_tokens` 778, and the SDK's type for `ModelUsage.thinkingTokens` says "already counted inside outputTokens".
- `modelUsage` is keyed by model id, with `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `thinkingTokens` and `costUSD`.

For decision 44, the Claude driver's input is `input_tokens + cache_creation_input_tokens`, its cached count is `cache_read_input_tokens`, and its output is `output_tokens`.

A single-turn call with no tools does report two models. Every recorded call on Sonnet or Opus has a `claude-haiku-5-5` entry in `modelUsage`, about 1,230 input and 25 output tokens. The debug log names its source: `generate_session_title`. `result.usage` counts only the main model, so the driver sums `modelUsage` as decision 45 says. Setting `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` in the subprocess environment removed the Haiku call: `modelUsage` then held only `claude-sonnet-5-5`. With that variable set, the account and the limits still read. `DISABLE_NON_ESSENTIAL_MODEL_CALLS=1` did not remove the call.

### Errors the driver can classify

The SDK's iterator throws "Claude Code returned an error result: ..." after it yields an error `result`, so the driver has to catch the throw. The `assistant` message's `error` field is the structured kind: `authentication_failed` when signed out or the key is bad, `rate_limit` at the limit, and also `billing_error`, `overloaded`, `model_not_found`, `server_error` and others from the SDK's `SDKAssistantMessageError` type. A signed-out call fails in 0.4 s with `authentication_failed` and "Not logged in · Please run /login".

## Codex app-server

Every call below went through a small JSON-lines client on `codex app-server` over stdio. The client sends `initialize` with `capabilities.experimentalApi: true`, then `initialized`. `CODEX_HOME` is set in a clean environment unless a variable is named.

### Start thread, start turn, turn completed

One process on the hostile home answered `initialize` in 345 ms. It then served, in order: `account/read`, `model/list`, `account/rateLimits/read`, `config/read` and seven threads with one turn each, `thread/start` then `turn/start`. Each turn's notifications arrived in this order:

1. the `turn/start` response, then `thread/status/changed` and `turn/started`
2. `item/started` and `item/completed` for the user message
3. `item/started` for the agent message, then `item/agentMessage/delta` many times, with `turn/moderationMetadata` among them
4. `item/completed` for the agent message
5. `thread/tokenUsage/updated`
6. `account/rateLimits/updated`
7. `thread/status/changed`, then `turn/completed` with `turn.status` set to `completed`, `failed` or `interrupted`, and `turn.error` set when the turn failed

The `thread/started` and `thread/settings/updated` notifications for a new thread can arrive after the client has already sent `turn/start`.

A short turn on `gpt-6-luna` took 2.3 to 3.4 s from `turn/start` to `turn/completed`.

### Keeping the user's setup out of a thread

The leak probe ran once with defaults and once per set of settings. The tool lists come from the `additional_tools` entry of a non-ephemeral thread's rollout file, since the trace log does not print the request:

| Item in the hostile home | Kept out by |
| --- | --- |
| project `AGENTS.md` in `cwd` | `config: {project_doc_max_bytes: 0}` |
| `developer_instructions` in `config.toml` | `developerInstructions: ""` on `thread/start` |
| MCP server in `config.toml` | `config: {mcp_servers: {<name>: {enabled: false}}}` for each name that `config/read` lists. `mcp_servers: {}` merges and removes nothing |
| ChatGPT apps, the `codex_apps` MCP server | `config: {features: {apps: false}}` |
| `notify` program | `config: {notify: []}` |
| hooks | none of the hooks fired in any run, the control included, so this ticket proves nothing about them. `features.hooks: false` is set anyway |
| shell | `config: {features: {shell_tool: false, unified_exec: false}}` and `environments: []` |
| web search | `config: {web_search: "disabled"}` |
| `$CODEX_HOME/AGENTS.md` | nothing. See contradiction 1 |

The thread settings that came closest to no tools and no setup, used for every recorded Codex case:

```json
{
  "ephemeral": true, "approvalPolicy": "never", "sandbox": "read-only",
  "developerInstructions": "", "environments": [], "cwd": "<an empty folder>",
  "config": {
    "project_doc_max_bytes": 0, "notify": [], "web_search": "disabled",
    "mcp_servers": { "<each name from config/read>": { "enabled": false } },
    "features": { "shell_tool": false, "unified_exec": false, "apps": false, "hooks": false,
      "plugins": false, "image_generation": false, "goals": false, "multi_agent": false,
      "sleep_tool": false, "browser_use": false, "computer_use": false, "memories": false,
      "code_mode_host": false }
  }
}
```

With these settings no marker file appeared, and the reply carried none of the project, config or MCP words. It still carried the user instructions word, on every model tried. The tools that remain are listed under contradiction 2. A config key Codex does not know produces a `configWarning` notification, for example `tools.view_image` or `include_apply_patch_tool`, and the thread runs anyway.

### An ephemeral thread writes no rollout file

The recording process counted the files under `$CODEX_HOME/sessions` before and after its seven ephemeral threads: 4 before, 4 after. Each ephemeral `thread/start` returned `thread.path: null`. A non-ephemeral thread returned a path under `sessions/YYYY/MM/DD/` and wrote the file. The home's SQLite files, such as `state_5.sqlite`, were not checked.

### The home directory variable selects the sign-in

`account/read` with `CODEX_HOME` set to the owner's home and to the hostile copy returned the same ChatGPT account, compared by hashed email. With an empty folder it returned `account: null` and `requiresOpenaiAuth: true`. The machine has one Codex account, so two different accounts could not be compared as they were for Claude.

### API keys

The app-server ignores both `OPENAI_API_KEY` and `CODEX_API_KEY`. With either set to a fake key next to a valid sign-in, `account/read` still returned the ChatGPT account, and the turn completed on the sign-in. In an empty home, `OPENAI_API_KEY` alone gave a 401 "Missing bearer or basic authentication".

The one way to pass a key is `account/login/start {type: "apiKey", apiKey}`. On a copy of the signed-in home that request rewrote `auth.json` to `auth_mode: "apikey"`, with the key in plain text and the ChatGPT tokens deleted. Sent to the user's own home, it would sign the user out of Codex.

Starting the process with `codex app-server -c cli_auth_credentials_store="ephemeral"` keeps the key in memory:

- on a copy of the signed-in home, `account/read` returned no account before the login, because the ephemeral store does not read `auth.json`, and `{type: "apiKey"}` after it.
- the turn used the key: the fake key got `401` with `codexErrorInfo: {httpConnectionFailed: {httpStatusCode: 401}}`.
- `auth.json` and every other file kept its hash, and no file held the key.
- `account/rateLimits/read` answered with the error "chatgpt authentication required to read rate limits".

So an API key Provider needs its own app-server process started with that flag, and the key wins because the stored sign-in is never read.

### Inherited environment variables

| Variable | Effect on a signed-in home |
| --- | --- |
| `CODEX_HOME` | selects another home, so an inherited value wins whenever the driver does not set its own |
| `OPENAI_API_KEY`, `CODEX_API_KEY` | none |
| `OPENAI_BASE_URL` | none. The turn completed on the ChatGPT sign-in |

### One process serves turns one after another

The recording process served seven turns on six threads, plus an interrupted one, without a restart. The interrupt case:

- `turn/start` with a 600-word essay prompt, then `turn/interrupt {threadId, turnId}` after the first delta. The interrupt returned `{}`, and `turn/completed` arrived with `status: "interrupted"` and `error: null`.
- the next turn on the same thread completed normally, and a turn on a new thread also completed.
- what stays behind is the loaded thread. `thread/loaded/list` grew by one per thread and held 6 at the end. `thread/unsubscribe` answered `{status: "unsubscribed"}`, but the thread was still loaded 1.5 s later. Codex has a `thread_unload_delay_secs` setting. The driver unsubscribes each thread when its call ends, and this ticket did not measure when Codex unloads it.

A driver-side timeout should send `turn/interrupt` and wait for `turn/completed`, as above.

### Delta notifications with an output schema

`item/agentMessage/delta` carries `{threadId, turnId, itemId, delta}`, with `delta` a text fragment. With `outputSchema` set, the fragments are the reply's raw JSON text: the `schema` case on `gpt-6.2-sol` began with `{"`, `draft`, `":"`, then the words. The final `agentMessage` item's `text` is the whole JSON string. Codex therefore streams a schema-held reply, and the Draft text can be read out of the partial JSON exactly as on Claude.

### The output schema's strictness

Codex sends the schema to OpenAI in strict mode, and the turn fails if the schema breaks the strict rules. Each failure below was a `turn/completed` with `status: "failed"` and `codexErrorInfo: "other"`:

- a property missing from `required`: "'required' is required to be supplied and to be an array including every key in properties. Missing 'note'", code `invalid_json_schema`, status 400.
- no `additionalProperties`: "'schema.additionalProperties' is required to be supplied and to be false when strict is true".

Every property must be required and no extra property may be allowed, as decision 25 assumed. A nullable field written as `type: ["string", "null"]` passed on both runtimes.

### Token fields

`thread/tokenUsage/updated` carries `tokenUsage.last` for the turn and `tokenUsage.total` for the thread, each with `inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens`, `reasoningOutputTokens` and `totalTokens`, plus `modelContextWindow`.

- Input includes cached tokens. In every turn `totalTokens = inputTokens + outputTokens` and `cachedInputTokens` is at most `inputTokens`. For example 7,827 input, of which 6,528 were cached, plus 37 output makes 7,864 total.
- Output includes reasoning tokens. A turn on `gpt-6.2-sol` at `high` effort had 122 output and 115 reasoning tokens, and its total was 9,893 + 122 = 10,015.
- `cacheWriteInputTokens` was 0 in every turn.

For decision 44, the Codex driver's input is `inputTokens - cachedInputTokens`, its cached count is `cachedInputTokens`, and its output is `outputTokens`. The usage notification names no model. The model is the one the thread ran on. A minimal turn costs about 7,800 input tokens, because the Codex base instructions are long.

### Account, models and limits

- `account/read {}` returns `{account: {type: "chatgpt", email, planType, workspaceName}, requiresOpenaiAuth}`. An API key returns `{type: "apiKey"}`, and a signed-out home returns `account: null`. Neither makes a model call.
- `model/list {}` returns `data` rows of `{id, model, displayName, description, hidden, isDefault, defaultReasoningEffort, supportedReasoningEfforts: [{reasoningEffort, description}], ...}`, 9 rows, and `nextCursor`.
- `account/rateLimits/read` returns `rateLimits` and `rateLimitsByLimitId`. Each snapshot has `primary`, the 300-minute window, and `secondary`, the 10,080-minute window, each `{usedPercent, windowDurationMins, resetsAt}` with `resetsAt` in epoch seconds. It also holds `planType`, `rateLimitReachedType` and `credits`, plus `ordinaryUsageAllowed` at the top. Signed out, the request fails with "codex account authentication required to read rate limits".
- `account/rateLimits/updated` arrives after every turn with the same snapshot.

### Errors the driver can classify

`turn.error.codexErrorInfo` is the structured kind. It is either a string such as `usageLimitExceeded`, `rateLimitExceeded`, `unauthorized`, `badRequest`, `modelNotFound`, `serverOverloaded` or `other`, or an object such as `{httpConnectionFailed: {httpStatusCode}}`.

A signed-out home does not fail fast. The turn retried 9 times, each time with an `error` notification carrying `willRetry: true`, and failed after 28.8 s with `httpConnectionFailed` 401. The driver should read the account before it starts a turn.

## Transcripts

The driver contract tests replay these files:

- `host/testing/transcripts/claude/<case>.jsonl`: one line per event the driver sees from `query()`. A line is `{"type": "message", "message": <SDKMessage>}`, `{"type": "control", "method": <name>, "result": ...}` for a control method's answer, or `{"type": "throw", "error": <text>}` when the iterator throws.
- `host/testing/transcripts/codex/<case>.jsonl`: one line per JSON message on the wire, `{"dir": "out" | "in", "msg": ...}`. Every file starts with the `initialize` exchange, since the driver keeps one process per Provider.
- `host/testing/transcripts/manifest.json`: per runtime and case, the file and its provenance.

| Case | Claude | Codex |
| --- | --- | --- |
| `success` | recorded, `claude-sonnet-5-5` | recorded, `gpt-6-luna` |
| `stream` | recorded, text deltas | recorded |
| `schema` | recorded, `claude-opus-5-5`, partial JSON | recorded, `gpt-6.2-sol`, partial JSON |
| `account` | recorded, `accountInfo()` | recorded, `account/read` |
| `models` | recorded, `supportedModels()` | recorded, `model/list` |
| `limits` | recorded, the experimental usage method | recorded, `account/rateLimits/read` |
| `signed-out` | recorded from an empty config home | recorded from an empty Codex home |
| `at-limit` | written | written |

Neither `at-limit` case could be recorded without spending an allowance. The Claude one was written from the SDK's types: a `rate_limit_event` with `status: "rejected"`, an `assistant` message with `error: "rate_limit"`, an error `result` and the throw. The Codex one was written from the regenerated schema: an `account/rateLimits/updated` with `rateLimitReachedType: "rate_limit_reached"`, an `error` notification and a failed `turn/completed`, both with `codexErrorInfo: "usageLimitExceeded"`. The exact message texts in both are guesses.

The recorded Codex `success` and `stream` replies contain the marker word from the hostile `AGENTS.md`, because the recording could not keep it out (contradiction 1). The driver tests should not depend on that text.

Before commit, a script replaced every email with `ada@example.com`, every organisation and workspace name with "Example Org", every account, organisation and user id with a zero UUID, and every plan or tier value with `redacted-plan`. It also replaced local paths with `/tmp/jff-research/...` or `/home/ada/project`, the cf-ray location codes and the account's currency. A scan for the raw values read from the recordings found none of them in the transcripts, apart from the word `max`, which appears as an effort level.

## What the driver tickets take from this

- Claude call options: `tools: []`, `settingSources: []`, `strictMcpConfig: true`, `persistSession: false`, `maxTurns: 1`, `pathToClaudeCodeExecutable` set to the Provider's binary, and a fresh `query()` per call.
- Claude environment: the parent's, minus `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `ANTHROPIC_BASE_URL` and `CLAUDE_CONFIG_DIR`. Then set the Provider's config home and, when it has one, its key. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` removes the second model.
- Claude account, models and limits: a streaming-input `query()` that never sends a prompt, then the control methods, then `close()`.
- Codex: one `codex app-server` per Provider, with `CODEX_HOME` set from the Provider. An API key Provider adds `-c cli_auth_credentials_store="ephemeral"` and sends `account/login/start` after `initialize`. Use the thread settings above, unsubscribe each thread after its call, and use `turn/interrupt` for a timeout. Read the account before the first turn.
- Both runtimes stream a schema-held reply as partial JSON, and both accept the strict schema shape.
- Contradictions 1 and 2 wait for the owner before the Codex driver ticket starts.
