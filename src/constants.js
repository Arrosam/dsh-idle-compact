/**
 * Fixed names and values the Host half shares across its modules. Runtime settings live
 * in `Config` (index.js); these are DSH contract names and protocol values that do not
 * vary by deployment.
 */

/** Cordis entry name; also the settings namespace the page edits (cordis.patch.yml row id). */
export const PLUGIN_NAME = 'idle-compact'

/** Plugin-owned defaults (requested by the user: 256K tokens, 5 minutes = 300 seconds). */
export const DEFAULTS = Object.freeze({
  contextThresholdTokens: 256_000,
  idleSeconds: 300,
})

export const MS_PER_SECOND = 1_000

/** DSH agent status and session-header values this plugin reads. */
export const AGENT = Object.freeze({
  statusIdle: 'idle',
  subagentOrigin: 'subagent',
})

/** DSH session-log event types and payload values this plugin reads. */
export const SESSION_EVENT = Object.freeze({
  turnEnd: 'turn/end',
  /** Only a turn that ended this way counts as finished; errors, aborts, and cut-off turns do not. */
  turnCompleted: 'completed',
  compactionSummary: 'compaction/summary',
  compactionEnd: 'compaction/end',
})

/**
 * `mode` of DSH's `Session.fromData`. `create` replays the data as a new session's log: a
 * forked log whose inherited cut is already marked gains no marker, unlike `restore`.
 */
export const SESSION_MODE = Object.freeze({ create: 'create' })

/** Services resolved per agent, because agent presets may mount them in an isolated group. */
export const SERVICE = Object.freeze({
  /** Live agent registry; read once at start-up, so it is not a required inject. */
  agents: 'agents',
  tokenMeter: 'tokenMeter',
  compaction: 'compaction',
  agentPresets: 'agentPresets',
})

export const COMPACTION = Object.freeze({
  /**
   * The exact line a user types. Running it through `ctx.commands.execute` (the same entry
   * the Web composer reaches over RPC) logs `command/run` / `command/done`, so the chat
   * renders the integrated `/compact` card with its "Compacted N history items" reply.
   */
  commandLine: '/compact',
  noAttachments: Object.freeze([]),
  /** `purpose` DSH's compaction engine stamps on its summarization request. */
  requestPurpose: 'compaction',
  /** `ManualCompactionError.code` for the engine's final durability checkpoint. */
  persistenceFailureCode: 'persistence',
  /** `result.kind` of a command that succeeded. */
  resultSuccess: 'success',
})

/** DSH's archive-admission question: what still runs for a session. */
export const SESSION_ACTIVITY_EVENT = 'workspace/session-activity'
/** Activity families that are background work; `schedule` is a future reminder and `turn` is excluded by the idle check. */
export const BACKGROUND_ACTIVITY_KINDS = Object.freeze(['job', 'subagent'])

/**
 * Page endpoints, as exact routes on DSH's authenticated `/api` channel. The page
 * resolves the same paths relative to its base URL (client.js keeps a copy).
 */
export const API_ROUTES = Object.freeze({
  events: '/api/idle-compact/events',
  apply: '/api/idle-compact/apply',
})

/** `code` values of the apply response; part of the page contract (see README). */
export const APPLY_CODE = Object.freeze({
  badBody: 'bad-body',
  noSession: 'no-session',
  notPrepared: 'not-prepared',
  applying: 'applying',
  commandUnavailable: 'command-unavailable',
  failed: 'failed',
})

export const HTTP_STATUS = Object.freeze({
  ok: 200,
  badRequest: 400,
  notFound: 404,
  conflict: 409,
  internalError: 500,
})

export const HTTP_METHOD = Object.freeze({ get: 'GET', post: 'POST' })

/** Request-body mode for DSH Fetch routes: buffered under DSH's own JSON size cap. */
export const REQUEST_BODY_BUFFERED = 'buffered'

export const CONTENT_TYPE = Object.freeze({
  json: 'application/json; charset=utf-8',
  eventStream: 'text/event-stream',
})

/**
 * Headers for each kind of response. Nothing this plugin serves may be cached: every
 * response describes live state.
 */
export const RESPONSE_HEADERS = Object.freeze({
  json: Object.freeze({ 'content-type': CONTENT_TYPE.json, 'cache-control': 'no-store' }),
  eventStream: Object.freeze({ 'content-type': CONTENT_TYPE.eventStream, 'cache-control': 'no-store' }),
})

export const SESSION_ID_PARAM = 'sessionId'
