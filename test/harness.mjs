/**
 * Black-box harness for the dsh-idle-compact Cordis plugin (Host half):
 * PREPARE a compaction while the user is idle, APPLY it on request.
 *
 * REAL, loaded from the runtime under test (DSH_RUNTIME_DIR): Cordis
 * `Context`, `cordis-plugin-timer`, dsh-session-store `SessionStore` (`sessions`),
 * dsh-session-data-persisted `PersistedSessionDataService` (`sessionData`, no persistence backend),
 * dsh-session-projection (`sessionProjections`), dsh-token-meter
 * (`tokenMeter`), dsh-compaction-basic `BasicCompactionEngine`
 * (`compaction`, config `{ auto: false }`), dsh-commands (`commands`),
 * dsh-command-compact (`/compact`), dsh-agent `AgentRegistry` + `agentEvents`,
 * dsh-scope `createScope`, dsh-llm message constructors.
 *
 * FAKE: the `llm` service (dispatches through the real `llm/stream` waterfall
 * exactly like dsh-llm, then into a counting adapter), the `connection`
 * service (route table of `connection.fetch.register`; the harness plays
 * DSH's dispatch with WHATWG Request/Response), optionally the `agents`
 * registry (FakeAgentRegistry, or no `agents` service at all — see
 * AGENTS_SERVICE), the agent object (status
 * getter, `agent/status` emission, `runMaintenance`), and
 * `workspace/session-activity` listeners that simulate background
 * jobs/subagents.
 *
 * The plugin is imported straight from the repo (index.js); its bare
 * `@deepseek-ai/*` imports are resolved against the runtime by the loader
 * hook in support/runtime-resolve.mjs (registered by run.mjs).
 *
 * @module harness
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Environment contract set by run.mjs. */
export const ENV_KEYS = Object.freeze({ runtimeDir: 'DSH_RUNTIME_DIR' })
/** The plugin entry, relative to this file (test/ sits in the repo root). */
const PLUGIN_FILE = fileURLToPath(new URL('../index.js', import.meta.url))

/** Contract values stated by the requirements. */
export const ENDPOINT = Object.freeze({ events: '/api/idle-compact/events', apply: '/api/idle-compact/apply' })
export const ROUTE_METHODS = Object.freeze({ events: Object.freeze(['GET']), apply: Object.freeze(['POST']) })
export const REQUEST_BODY_MODE = 'buffered'
export const EXPECTED_DEFAULTS = Object.freeze({ contextThresholdTokens: 256000, idleSeconds: 300 })
export const REQUIRED_INJECT = Object.freeze(['timer', 'commands', 'llm', 'sessions', 'connection'])
export const APPLY_CODES = Object.freeze({
  badBody: 'bad-body',
  noSession: 'no-session',
  notPrepared: 'not-prepared',
  applying: 'applying',
  commandUnavailable: 'command-unavailable',
  failed: 'failed',
})
/** Origin of the fake requests; DSH has already checked host/origin before the plugin sees one. */
const ORIGIN = 'http://127.0.0.1:54937'
/** DSH's own answer for an unknown path or an undeclared method. */
const NOT_FOUND_TEXT = 'not found'
export const NO_STORE = 'no-store'
/** The user's real profile value. */
export const USER_IDLE_SECONDS = 290
export const HTTP = Object.freeze({ ok: 200, badRequest: 400, notFound: 404, conflict: 409, serverError: 500 })
export const MEDIA = Object.freeze({
  json: 'application/json',
  jsonWithCharset: 'application/json; charset=utf-8',
  eventStream: 'text/event-stream',
  text: 'text/plain',
  form: 'application/x-www-form-urlencoded',
})
export const NOT_PREPARED_CODE = APPLY_CODES.notPrepared
export const PURPOSE = Object.freeze({ compaction: 'compaction', title: 'session-title' })
export const STATUS = Object.freeze({ idle: 'idle', running: 'running' })
export const SUBAGENT_ORIGIN = 'subagent'
export const COMPACT_COMMAND = Object.freeze({ name: 'compact', line: '/compact', source: Object.freeze({ kind: 'user' }) })
/** Event types a successful apply appends to the live session, in order. */
export const APPLY_EVENT_TYPES = Object.freeze([
  'command/run',
  'compaction/start',
  'compaction/summary',
  'user/message',
  'compaction/end',
  'command/done',
])
export const compactedText = (items, tokens) => `Compacted ${items} history items (~${tokens} tokens).`

export const TURN_END = Object.freeze({
  completed: Object.freeze({ kind: 'completed' }),
  aborted: Object.freeze({ kind: 'aborted', reason: Object.freeze({ kind: 'user' }) }),
  error: Object.freeze({ kind: 'error', error: Object.freeze({ message: 'provider failed', code: 'UNKNOWN' }) }),
  maxTokens: Object.freeze({ kind: 'max-tokens' }),
  blocked: Object.freeze({ kind: 'blocked' }),
  interrupted: Object.freeze({ kind: 'interrupted' }),
})

/** `workspace/session-activity` families used to simulate background work. */
export const BACKGROUND = Object.freeze({
  job: Object.freeze([{ kind: 'job', items: [{ id: 'job-1', label: 'npm test' }] }]),
  subagent: Object.freeze([{ kind: 'subagent', items: [{ id: 'session-child-1', label: 'explorer' }] }]),
  schedule: Object.freeze([{ kind: 'schedule', items: [{ id: 'schedule-1' }] }]),
  jobWithoutItems: Object.freeze([{ kind: 'job', items: [] }]),
  scheduleAndJob: Object.freeze([
    { kind: 'schedule', items: [{ id: 'schedule-1' }] },
    { kind: 'job', items: [{ id: 'job-2', label: 'tsc --watch' }] },
  ]),
  none: Object.freeze([]),
})

export const MODEL = Object.freeze({ provider: 'fake-provider', model: 'fake-model' })
/** ~6 turns of a few thousand characters each (the 6th is written by finishTurn). */
export const HISTORY = Object.freeze({ turns: 6, userChars: 2400, assistantChars: 3600 })
const SYSTEM_PROMPT = 'You are a careful coding assistant working in a TypeScript repository.'
const FILLER =
  'The build pipeline compiles packages in dependency order, runs the unit suites, and records coverage for each module. '

export const MS_PER_SECOND = 1000
export const ONE_MS = 1
export const seconds = (value) => value * MS_PER_SECOND

/** Fixed mocked wall clock. */
export const MOCK_EPOCH_MS = 1_700_000_000_000
const MOCKED_TIMER_APIS = Object.freeze(['setTimeout', 'setInterval', 'Date'])
/** setImmediate turns per settle; setImmediate is never mocked. */
const FLUSH_ROUNDS = 8
/** `mode` of `sessions.prepare` for a new session. */
const SESSION_MODE = Object.freeze({ create: 'create' })
/** Largest mocked-clock step; smaller than any idle time under test. */
const ADVANCE_CHUNK_MS = seconds(30)
/** Bound on settle rounds while waiting for an expected condition (mock clock). */
const UNTIL_MAX_ROUNDS = 300
/** Bound on state polls while waiting for an expected frame (mock clock). */
const STATE_POLL_ATTEMPTS = 40
/** Bound on real waiting (real clock). */
const UNTIL_REAL_TIMEOUT_MS = 8000
const REAL_POLL_MS = 10
const CONSOLE_METHODS = Object.freeze(['log', 'info', 'warn', 'error', 'debug'])
const CAPTURE_ALL_LOG_LEVELS = 3
/** Events listed in diagnostics per session. */
const DIAGNOSTIC_TAIL_EVENTS = 12

/**
 * Which `agents` service (the live-agent registry the plugin reads at
 * start-up) the app provides. The real registry is the default so existing
 * cases keep full fidelity; the fake one exposes `list()` over the fixture's
 * agents and counts reads; `none` provides no `agents` service at all.
 */
export const AGENTS_SERVICE = Object.freeze({
  real: 'real DSH AgentRegistry',
  fake: 'fake agents registry',
  none: 'no agents service',
})
/** `agent/created` source used when the fixture publishes an agent. */
const CREATED_SOURCE = 'startup'

export const TOPOLOGY = Object.freeze({
  before: 'services loaded before idle-compact',
  after: 'idle-compact loaded first; services arrive as their own fibers',
})

function requireEnv(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set; run the suite through run.mjs`)
  return value
}

export const RUNTIME_DIR = requireEnv(ENV_KEYS.runtimeDir)

const importRuntime = (relative) => import(pathToFileURL(path.join(RUNTIME_DIR, relative)).href)
const [cordis, timer, dshAgent, dshScope, dshSessionStore, dshSessionData, dshProjection, dshTokenMeter, dshCompactionBasic, dshCommands, dshCommandCompact, dshLlm] =
  await Promise.all([
    importRuntime('cordis/lib/index.js'),
    importRuntime('cordis-plugin-timer/lib/index.js'),
    importRuntime('dsh-agent/lib/index.js'),
    importRuntime('dsh-scope/lib/index.js'),
    importRuntime('dsh-session-store/lib/index.js'),
    importRuntime('dsh-session-data-persisted/lib/index.js'),
    importRuntime('dsh-session-projection/lib/index.js'),
    importRuntime('dsh-token-meter/lib/index.js'),
    importRuntime('dsh-compaction-basic/lib/index.js'),
    importRuntime('dsh-commands/lib/index.js'),
    importRuntime('dsh-command-compact/lib/index.js'),
    importRuntime('dsh-llm/lib/index.js'),
  ])
const { Context } = cordis
const TimerService = timer.default
const { AgentRegistry, agentEvents, agentCarrier } = dshAgent
const { createScope } = dshScope
const SessionStore = dshSessionStore.default
const SessionDataService = dshSessionData.default
const SessionProjectionRegistry = dshProjection.default
const TokenMeter = dshTokenMeter.default
const BasicCompactionEngine = dshCompactionBasic.default
const CommandRuntime = dshCommands.default
const { createUserMessage, createAssistantMessage, createSystemMessage } = dshLlm
export { createUserMessage }

/** The plugin module namespace, passed to ctx.plugin() exactly as DSH does. */
export const pluginModule = await import(pathToFileURL(PLUGIN_FILE).href)

/** Unhandled rejections are a crash in DSH's host process; collected per test. */
const unhandledRejections = []
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason)
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const immediate = () => new Promise((resolve) => setImmediate(resolve))

function fillText(prefix, length) {
  let text = prefix
  while (text.length < length) text += FILLER
  return text.slice(0, length)
}

// ---------------------------------------------------------------------------
// Fake `llm` service: real `llm/stream` waterfall, counting adapter behind it.
// ---------------------------------------------------------------------------

/**
 * Counting adapter. `invocations` counts adapter calls (the waterfall's inner
 * `next` reached the adapter); `calls` records each stream that started
 * (provider I/O would begin). Each call answers a distinct summary text.
 */
export class FakeAdapter {
  calls = []
  invocations = 0
  gate = undefined

  /** Hold every stream started from now on until release() (or its signal aborts). */
  hold() {
    this.gate = Promise.withResolvers()
  }

  release() {
    this.gate?.resolve()
    this.gate = undefined
  }

  get started() {
    return this.calls.length
  }

  compactionCalls() {
    return this.calls.filter((call) => call.purpose === PURPOSE.compaction)
  }

  stream(options) {
    this.invocations += 1
    return this.run(options)
  }

  async *run(options) {
    const n = this.calls.length + 1
    const text = `Checkpoint summary #${n}: the user is refactoring the build pipeline.`
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const call = {
      n,
      options,
      purpose: options.purpose,
      sessionId: options.sessionId,
      model: options.model,
      messageCount: options.messages?.length,
      signal: options.signal,
      text,
      startedAt: Date.now(),
      finished: false,
      aborted: false,
    }
    this.calls.push(call)
    const gate = this.gate
    if (gate !== undefined) {
      const aborted = new Promise((resolve) => {
        if (options.signal?.aborted) resolve()
        options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      await Promise.race([gate.promise, aborted])
      if (options.signal?.aborted) {
        call.aborted = true
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
        return
      }
    }
    for (const chunk of chunks) yield chunk
    call.finished = true
  }
}

/** Plugin providing the fake `llm` service; `stream` dispatches exactly like dsh-llm. */
function fakeLlmPlugin(adapter) {
  return {
    name: 'fake-llm',
    apply(ctx) {
      const llm = {
        ctx,
        stream(options) {
          return this.ctx.waterfall(this, 'llm/stream', options, () => adapter.stream(options))
        },
        async resolveModelInfo() {
          return { context: { contextWindow: 100000 }, defaultMaxTokens: 1000 }
        },
        estimateMessage() {
          return 1
        },
        imageRequestPricing() {
          return undefined
        },
        fileRequestText() {
          return ''
        },
      }
      ctx.provide('llm', llm)
    },
  }
}

// ---------------------------------------------------------------------------
// Fake `connection` service (DSH's authenticated fetch layer).
// ---------------------------------------------------------------------------

/**
 * Route table with the `connection.fetch.register` contract: routes are keyed
 * by exact path, a duplicate path throws, and the returned disposer removes
 * the route. `dispatch` plays DSH's part of a request: authentication and the
 * host/origin check have already passed, an unknown path or an undeclared
 * method answers 404 'not found' without reaching the plugin.
 */
export class FakeConnection {
  routes = new Map()
  registrations = []
  disposals = 0
  invocations = 0

  fetch = {
    register: (route) => {
      if (this.routes.has(route.path)) throw new Error(`connection: duplicate fetch route "${route.path}"`)
      this.routes.set(route.path, route)
      this.registrations.push({ path: route.path, methods: [...(route.methods ?? [])], requestBody: route.requestBody })
      return () => {
        if (this.routes.get(route.path) === route) this.routes.delete(route.path)
        this.disposals += 1
      }
    },
  }

  /** Invoke a route the way DSH would. @returns the plugin's Response, or DSH's own 404. */
  async dispatch(pathAndQuery, { method, headers = {}, body, signal } = {}) {
    const url = new URL(pathAndQuery, ORIGIN)
    const route = this.routes.get(url.pathname)
    if (route === undefined || !route.methods.includes(method)) return new Response(NOT_FOUND_TEXT, { status: HTTP.notFound })
    this.invocations += 1
    return route.fetch(new Request(url, { method, headers, body, signal }))
  }
}

function fakeConnectionPlugin(connection) {
  return { name: 'fake-connection', apply: (ctx) => void ctx.provide('connection', connection) }
}

/** Lower-cased header map of a Response, for assertions and diagnostics. */
const headerObject = (response) => Object.fromEntries([...response.headers].map(([name, value]) => [name.toLowerCase(), value]))

/** Split an SSE text into its events' parsed `data:` payloads. Unparseable data is kept as { unparsed }. */
export function parseFrames(text) {
  const events = text.split(/\r?\n\r?\n/)
  events.pop()
  const frames = []
  for (const event of events) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).replace(/^ /, ''))
    if (data.length === 0) continue
    const raw = data.join('\n')
    try {
      frames.push(JSON.parse(raw))
    } catch {
      frames.push({ unparsed: raw })
    }
  }
  return frames
}

/**
 * One open `GET events` subscription. The body is drained continuously in the
 * background so pushed frames are visible without the test pulling them; the
 * browser disconnecting is modelled by aborting the request's signal.
 */
export class EventStreamClient {
  text = ''
  response = undefined
  ended = false
  closed = false
  error = undefined
  abort = new AbortController()

  constructor(sessionId) {
    this.sessionId = sessionId
  }

  /** Attach the plugin's Response and start draining its body. */
  attach(response) {
    this.response = response
    if (response.body === null) {
      this.ended = true
      return
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const pump = async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          this.text += typeof value === 'string' ? value : decoder.decode(value, { stream: true })
        }
      } catch (error) {
        // Reading an aborted stream may reject; that is an end, not a failure.
        this.error = error
      } finally {
        this.ended = true
      }
    }
    void pump()
  }

  get status() {
    return this.response?.status
  }

  header(name) {
    return this.response?.headers.get(name) ?? undefined
  }

  get frames() {
    return parseFrames(this.text)
  }

  get last() {
    return this.frames.at(-1)
  }

  /** Simulate the browser closing the EventSource. */
  close() {
    if (this.closed) return
    this.closed = true
    this.abort.abort()
  }
}

// ---------------------------------------------------------------------------
// Fake `agents` service (the live-agent registry).
// ---------------------------------------------------------------------------

/**
 * Registry with the read contract the plugin uses: `list()` returns a fresh
 * array of all live agents (registration order), `get(id)` one of them.
 * `listCalls` counts reads so a test can see the plugin consulted it.
 */
export class FakeAgentRegistry {
  agents = []
  listCalls = 0

  add(agent) {
    this.agents.push(agent)
  }

  list() {
    this.listCalls += 1
    return [...this.agents]
  }

  get(id) {
    return this.agents.find((agent) => agent.id === id)
  }
}

function fakeAgentsPlugin(registry) {
  return { name: 'fake-agents', apply: (ctx) => void ctx.provide('agents', registry) }
}

// ---------------------------------------------------------------------------
// Agent stand-in.
// ---------------------------------------------------------------------------

/** Agent shaped after dsh-agent-loop: status reads 'idle' while idle or in maintenance. */
export class TestAgent {
  phase = 'idle'
  turn = 0
  started = false
  maintenanceRuns = 0
  /** When set, runMaintenance waits for it before running the job (holds an apply in progress). */
  maintenanceGate = undefined
  /** When true, runMaintenance refuses like a busy agent (the /compact command then reports an error). */
  refuseMaintenance = false

  constructor(root, session) {
    this.id = session.id
    this.session = session
    this.options = { ...MODEL }
    this.dispatch = agentEvents(root, this)
    this.scope = createScope(root, this)
    this.ctx = this.scope.ctx
  }

  get status() {
    return this.phase === STATUS.running ? STATUS.running : STATUS.idle
  }

  /** Mirrors ReactLoopAgent.setPhase: emit agent/status only on a visible change. */
  setStatus(next) {
    const previous = this.status
    this.phase = next
    if (this.status !== previous) this.dispatch.emit('agent/status', { status: this.status })
  }

  /** Change the status getter without an event (models "busy at fire time"). */
  setStatusSilently(next) {
    this.phase = next
  }

  /** Hold every maintenance job (e.g. the /compact an apply runs) until releaseMaintenance(). */
  holdMaintenance() {
    this.maintenanceGate = Promise.withResolvers()
  }

  releaseMaintenance() {
    this.maintenanceGate?.resolve()
    this.maintenanceGate = undefined
  }

  /** Mirrors ReactLoopAgent.runMaintenance: refuses active work; status stays 'idle'. */
  runMaintenance(job) {
    if (this.phase !== STATUS.idle || this.refuseMaintenance) throw new Error(`agent "${this.id}" already has active work`)
    this.phase = 'maintenance'
    this.maintenanceRuns += 1
    const abort = new AbortController()
    const gate = this.maintenanceGate?.promise
    return (async () => {
      try {
        if (gate !== undefined) await gate
        return await job(abort.signal)
      } finally {
        this.phase = STATUS.idle
      }
    })()
  }
}

function formatLog(message) {
  if (message.type?.startsWith?.('console.')) return `[${message.type}] ${message.args.map(String).join(' ')}`
  return `[${message.type}] ${message.name}: ${(message.args ?? []).map((arg) => (arg instanceof Error ? arg.stack : String(arg))).join(' ')}`
}

// ---------------------------------------------------------------------------
// Fixture: one isolated DSH app.
// ---------------------------------------------------------------------------

export class Fixture {
  logs = []
  timerErrors = []
  handlerErrors = []
  clients = []
  agents = []
  serviceFibers = {}
  background = new Map()
  activityQueries = []
  llm = new FakeAdapter()
  connection = new FakeConnection()
  plugin = undefined
  agentCounter = 0

  constructor(t, { mockTimers, config, topology, agentsService }) {
    this.t = t
    this.mockTimers = mockTimers
    this.config = config
    this.topology = topology
    this.agentsService = agentsService
    this.unhandledAtStart = unhandledRejections.length
  }

  /**
   * @param options.config - raw plugin config.
   * @param options.mockTimers - node:test mock clock (true) or the real clock.
   * @param options.omit - required services NOT provided at boot (provide() them later).
   * @param options.topology - TOPOLOGY.before or TOPOLOGY.after.
   * @param options.loadPlugin - load the plugin at boot.
   * @param options.agentsService - AGENTS_SERVICE.real (default), .fake or .none.
   */
  static async create(
    t,
    { config = {}, mockTimers = true, omit = [], topology = TOPOLOGY.before, loadPlugin = true, agentsService = AGENTS_SERVICE.real } = {},
  ) {
    const fixture = new Fixture(t, { mockTimers, config, topology, agentsService })
    t.after(() => fixture.close())
    await fixture.boot({ omit, loadPlugin })
    return fixture
  }

  /** Record console output too: the requirement only says "logs", not through which sink. */
  captureConsole() {
    for (const method of CONSOLE_METHODS) {
      this.t.mock.method(console, method, (...args) => {
        this.logs.push({ type: `console.${method}`, name: 'console', args })
      })
    }
  }

  async boot({ omit, loadPlugin }) {
    this.captureConsole()
    const root = (this.root = new Context())
    root.logger.exporter({ colors: 0, levels: { default: CAPTURE_ALL_LOG_LEVELS }, export: (message) => this.logs.push(message) })
    if (this.mockTimers) this.t.mock.timers.enable({ apis: [...MOCKED_TIMER_APIS], now: MOCK_EPOCH_MS })
    // Background-work simulation, shaped like dsh-jobs / dsh-subagent providers.
    root.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      this.activityQueries.push({ sessionId, at: Date.now() })
      return [...(this.background.get(sessionId) ?? []), ...(rest ?? [])]
    })
    if (this.topology === TOPOLOGY.after && loadPlugin) await this.loadPlugin(this.config)
    for (const name of REQUIRED_INJECT) if (!omit.includes(name)) await this.provide(name)
    await this.loadSupport()
    if (this.topology === TOPOLOGY.before && loadPlugin) await this.loadPlugin(this.config)
    await this.settle()
  }

  /** DSH services the plugin does not inject but the real /compact path needs. */
  async loadSupport() {
    const root = this.root
    await root.plugin(SessionDataService)
    await root.plugin(SessionProjectionRegistry)
    await root.plugin(TokenMeter)
    await this.loadAgentsService()
    this.engineFiber = root.plugin(BasicCompactionEngine, { auto: false })
    this.compactCommandFiber = root.plugin(dshCommandCompact)
    await this.settle()
  }

  /** The `agents` service chosen by `agentsService` (none: nothing is provided). */
  async loadAgentsService() {
    if (this.agentsService === AGENTS_SERVICE.real) {
      await this.root.plugin(AgentRegistry)
      this.registry = this.root.get('agents')
    } else if (this.agentsService === AGENTS_SERVICE.fake) {
      this.fakeRegistry = new FakeAgentRegistry()
      await this.root.plugin(fakeAgentsPlugin(this.fakeRegistry))
    }
  }

  /**
   * Make a constructed agent live and emit `agent/created` on its scope
   * carrier, the way the real registry announces it. With the real registry
   * that is enter + announce; otherwise the fixture plays the announcement
   * (and, for the fake registry, adds the agent to its list first).
   */
  async publishAgent(agent) {
    if (this.registry !== undefined) {
      agent.detach = this.registry.enter(agent, undefined)
      await this.registry.announce(agent, CREATED_SOURCE)
      return
    }
    this.fakeRegistry?.add(agent)
    await this.root.serial(agentCarrier(agent), 'agent/created', { agent, source: CREATED_SOURCE })
  }

  /** Provide one of the plugin's required services as its own plugin fiber. */
  async provide(name) {
    const loaders = {
      timer: () => this.root.plugin(TimerService),
      sessions: () => this.root.plugin(SessionStore),
      commands: () => this.root.plugin(CommandRuntime),
      llm: () => this.root.plugin(fakeLlmPlugin(this.llm)),
      connection: () => this.root.plugin(fakeConnectionPlugin(this.connection)),
    }
    const fiber = loaders[name]()
    this.serviceFibers[name] = fiber
    await fiber
    await this.settle()
    return fiber
  }

  /**
   * Load the plugin exactly as DSH does: the module namespace plus a raw config.
   * A plugin pending an injection does not settle activation, so the wait is
   * bounded by a settle; rejections still propagate.
   */
  async loadPlugin(config = this.config) {
    this.plugin = this.root.plugin(pluginModule, config)
    let settled = false
    const activation = Promise.resolve(this.plugin).then(
      () => void (settled = true),
      (error) => {
        settled = true
        throw error
      },
    )
    await Promise.race([activation, this.settle()])
    if (settled) await activation
    else activation.catch(() => {})
    await this.settle()
    return this.plugin
  }

  async unloadPlugin() {
    await this.plugin.dispose()
    await this.settle()
  }

  // ----- clock -------------------------------------------------------------

  tick(ms) {
    try {
      this.t.mock.timers.tick(ms)
    } catch (error) {
      // An exception escaping a real timer callback is an uncaughtException in DSH.
      this.timerErrors.push(error)
    }
  }

  /** Drain promise chains (and zero-delay mocked timers). */
  async settle(rounds = FLUSH_ROUNDS) {
    for (let round = 0; round < rounds; round++) {
      if (this.mockTimers) this.tick(0)
      await immediate()
    }
  }

  /** Advance the clock by `ms` (mock: chunked with draining; real: sleep). */
  async advance(ms) {
    if (!this.mockTimers) {
      await sleep(ms)
      await this.settle()
      return
    }
    let remaining = ms
    do {
      const step = Math.min(remaining, ADVANCE_CHUNK_MS)
      this.tick(step)
      await this.settle()
      remaining -= step
    } while (remaining > 0)
    await this.settle()
  }

  async advanceTo(t0, atMs) {
    const delta = t0 + atMs - Date.now()
    if (delta < 0) throw new Error(`harness: cannot move the clock backwards (${delta}ms)`)
    await this.advance(delta)
  }

  now() {
    return Date.now()
  }

  /** Wait (bounded) until `predicate()` holds without advancing the mocked clock; returns whether it did. */
  async until(predicate) {
    if (this.mockTimers) {
      for (let round = 0; round < UNTIL_MAX_ROUNDS; round++) {
        if (predicate()) return true
        await this.settle(1)
      }
      return predicate()
    }
    const deadline = performance.now() + UNTIL_REAL_TIMEOUT_MS
    while (performance.now() < deadline) {
      if (predicate()) return true
      await sleep(REAL_POLL_MS)
    }
    return predicate()
  }

  // ----- sessions and agents ------------------------------------------------

  /**
   * Create a live session + agent, write `historyTurns` turns while idle (no
   * status events), then publish the agent (see publishAgent).
   * @param options.lastTurnEnd - false: the last history turn has no `turn/end` event.
   * @param options.ageMs - advance the clock this long after the history is written
   *   and before the agent is published (the session has been idle that long).
   */
  async createAgent({ origin, historyTurns = HISTORY.turns - 1, historyReasons = {}, lastTurnTokens, lastTurnEnd = true, ageMs = 0 } = {}) {
    const id = `session-${++this.agentCounter}`
    const session = await this.createSession(id, origin)
    const agent = new TestAgent(this.root, session)
    for (let index = 0; index < historyTurns; index++) {
      const last = index === historyTurns - 1
      this.appendTurn(agent, { reason: historyReasons[index] ?? TURN_END.completed, tokens: last ? lastTurnTokens : undefined, end: !last || lastTurnEnd })
    }
    // Ageing before publication makes the last turn/end `ageMs` old when the agent goes live.
    if (ageMs > 0) await this.advance(ageMs)
    await this.publishAgent(agent)
    this.agents.push(agent)
    await this.settle()
    return agent
  }

  /** A live session as DSH's agent loop makes one: data, prepare, enter, announce. */
  async createSession(id, origin) {
    const data = await this.root.sessionData.create(id, origin === undefined ? undefined : { origin })
    const session = this.root.sessions.prepare(data, { mode: SESSION_MODE.create })
    this.root.sessions.enter(session)
    this.root.sessions.announce(session)
    return session
  }

  /**
   * Append one real turn. With `tokens`, the assistant message carries
   * provider usage chosen so tokenMeter.measure(session).totalTokens === tokens
   * (verified; throws when the history is too large for that value).
   */
  appendTurn(agent, { reason = TURN_END.completed, tokens, end = true } = {}) {
    const session = agent.session
    const turn = agent.turn++
    const step = 0
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step })
    if (!agent.started) {
      session.append('system/message', { turn, step, message: createSystemMessage(SYSTEM_PROMPT) }, { surfaceOp: 'append' })
    }
    const user = createUserMessage({
      content: [{ type: 'text', text: fillText(`Turn ${turn} request from the user. `, HISTORY.userChars) }],
      source: { kind: 'user' },
    })
    session.append('user/message', user, { surfaceOp: 'append' })
    // The loop logs a header only for the first request or when it changes.
    if (!agent.started) session.append('request/header', { header: { config: { ...MODEL } }, reason: 'initial' })
    agent.started = true
    const message = createAssistantMessage({
      content: [{ type: 'text', text: fillText(`Turn ${turn} answer from the assistant. `, HISTORY.assistantChars) }],
      source: { ...MODEL },
    })
    const usage =
      tokens === undefined ? undefined : { inputTokens: tokens - this.root.tokenMeter.estimateMessage(message), outputTokens: 0 }
    session.append('assistant/message', { turn, step, message, stream: [], ...(usage === undefined ? {} : { usage }) }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
    if (end) session.append('turn/end', { turn, reason })
    if (tokens !== undefined) {
      const total = this.measure(agent).totalTokens
      if (total !== tokens) throw new Error(`harness calibration failed: measured ${total} tokens, wanted ${tokens}`)
    }
  }

  /** running → final turn written → idle (the plugin's trigger). @returns the idle instant. */
  async finishTurn(agent, { tokens, reason = TURN_END.completed } = {}) {
    agent.setStatus(STATUS.running)
    await this.settle()
    this.appendTurn(agent, { tokens, reason })
    agent.setStatus(STATUS.idle)
    await this.settle()
    return this.now()
  }

  measure(agent) {
    return this.root.tokenMeter.measure(agent.session)
  }

  setBackground(agent, families) {
    this.background.set(agent.id, families)
  }

  /** A surface (model-visible) event appended while idle, without any status change. */
  appendSurfaceMessage(agent, text = 'A late note the user attached while idle.') {
    return agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    })
  }

  /** Execute a slash command exactly as the UI does when a user types it. */
  async typeCommand(agent, line) {
    return this.root.commands.execute(agent, line, [], new AbortController().signal)
  }

  /** Drive `ctx.llm.stream()` from outside the plugin and collect every chunk. */
  async streamFromOutside(options) {
    const chunks = []
    for await (const chunk of this.root.get('llm').stream(options)) chunks.push(chunk)
    return chunks
  }

  // ----- HTTP ----------------------------------------------------------------

  /** The registered route for `ENDPOINT.events` / `ENDPOINT.apply`, if any. */
  route(path = ENDPOINT.events) {
    return this.connection.routes.get(path)
  }

  /** Both routes registered (the plugin is serving HTTP). */
  routesLive() {
    return this.route(ENDPOINT.events) !== undefined && this.route(ENDPOINT.apply) !== undefined
  }

  requireRoute(path) {
    const route = this.route(path)
    if (route === undefined) throw new Error(`no connection route registered at ${path}\n${this.diagnostics()}`)
    return route
  }

  /**
   * Run one route invocation in the background; errors thrown or rejected by
   * the plugin's fetch are recorded as handler errors (DSH would answer 500
   * and log them, which is never a requirement of this plugin).
   */
  invoke(pathAndQuery, init) {
    return Promise.resolve()
      .then(() => this.connection.dispatch(pathAndQuery, init))
      .catch((error) => {
        this.handlerErrors.push(error)
        return undefined
      })
  }

  /** Open `GET events?sessionId=…` (held open until close()). `rawQuery` overrides the query string. */
  async openEvents(sessionId, { rawQuery } = {}) {
    this.requireRoute(ENDPOINT.events)
    const client = new EventStreamClient(sessionId)
    this.clients.push(client)
    const query = rawQuery ?? `?sessionId=${encodeURIComponent(sessionId)}`
    let settled = false
    void this.invoke(`${ENDPOINT.events}${query}`, {
      method: 'GET',
      headers: { accept: MEDIA.eventStream },
      signal: client.abort.signal,
    }).then((response) => {
      settled = true
      if (response !== undefined) client.attach(response)
    })
    await this.until(() => settled)
    await this.settle()
    return client
  }

  /** Current state via a short-lived subscription (its first frame). */
  async state(sessionId) {
    const client = await this.openEvents(sessionId)
    await this.until(() => client.frames.length > 0)
    const frame = client.frames[0]
    client.close()
    await this.settle()
    return frame
  }

  /** Poll the state until `predicate(frame)` holds (bounded); returns the last frame seen. */
  async pollState(sessionId, predicate) {
    const deadline = performance.now() + UNTIL_REAL_TIMEOUT_MS
    for (let attempt = 0; ; attempt++) {
      const frame = await this.state(sessionId)
      if (predicate(frame)) return frame
      if (this.mockTimers ? attempt >= STATE_POLL_ATTEMPTS : performance.now() > deadline) return frame
      if (!this.mockTimers) await sleep(REAL_POLL_MS)
    }
  }

  /**
   * Send any request to `path` and wait (bounded) for its full answer.
   * @returns { status, ended, text, json, headers }; `ended` is false when no answer arrived.
   */
  async request(path, { method, body, headers = {} } = {}) {
    let answer
    void this.invoke(path, { method, headers, body }).then(async (response) => {
      if (response === undefined) {
        answer = { status: undefined, text: '', headers: {} }
        return
      }
      const text = await response.text()
      answer = { status: response.status, text, headers: headerObject(response) }
    })
    const ended = await this.until(() => answer !== undefined)
    const result = answer ?? { status: undefined, text: '', headers: {} }
    let json
    try {
      json = JSON.parse(result.text)
    } catch {
      json = undefined
    }
    return { ...result, ended, json }
  }

  /** `POST apply` with a raw body; `contentType` null omits the header. */
  async post(body, contentType = MEDIA.json) {
    this.requireRoute(ENDPOINT.apply)
    const headers = contentType === null ? {} : { 'content-type': contentType }
    return this.request(ENDPOINT.apply, { method: 'POST', body, headers })
  }

  async apply(sessionId) {
    return this.post(JSON.stringify({ sessionId }))
  }

  // ----- diagnostics -----------------------------------------------------------

  newUnhandledRejections() {
    return unhandledRejections.slice(this.unhandledAtStart)
  }

  diagnostics() {
    const base = this.mockTimers ? MOCK_EPOCH_MS : 0
    const calls = this.llm.calls.map(
      (call) =>
        `#${call.n} purpose=${String(call.purpose)} session=${String(call.sessionId)} model=${String(call.model)} messages=${call.messageCount} signal=${call.signal ? (call.signal.aborted ? 'aborted' : 'live') : 'none'} finished=${call.finished} at=${call.startedAt - base}`,
    )
    const sessions = this.agents.map(
      (agent) =>
        `${agent.id} (status=${agent.status}, seq=${agent.session.seq}, origin=${String(agent.session.header.origin)}): …${agent.session
          .snapshotEvents()
          .slice(-DIAGNOSTIC_TAIL_EVENTS)
          .map((event) => event.type)
          .join(', ')}`,
    )
    const clients = this.clients.map((client) => `${client.sessionId}${client.closed ? ' (closed)' : ''}${client.ended ? ' (ended)' : ''}: ${JSON.stringify(client.frames)}`)
    return [
      `clock: ${this.mockTimers ? `mock +${Date.now() - MOCK_EPOCH_MS}ms` : 'real'}`,
      `agents service: ${this.agentsService}${this.fakeRegistry ? ` (list() calls=${this.fakeRegistry.listCalls})` : ''}`,
      `adapter: invocations=${this.llm.invocations} started=${this.llm.started}\n  ${calls.join('\n  ') || '(none)'}`,
      `routes: registered=${JSON.stringify(this.connection.registrations)} live=${JSON.stringify([...this.connection.routes.keys()])} disposals=${this.connection.disposals}`,
      `sessions (tail):\n  ${sessions.join('\n  ') || '(none)'}`,
      `event-stream frames:\n  ${clients.join('\n  ') || '(none)'}`,
      `session-activity queries: ${JSON.stringify(this.activityQueries.map((query) => ({ ...query, at: query.at - base })))}`,
      `handler errors: ${this.handlerErrors.map((error) => error?.stack ?? String(error)).join(' | ') || 'none'}`,
      `timer callback exceptions: ${this.timerErrors.map((error) => error?.stack ?? String(error)).join(' | ') || 'none'}`,
      `unhandled rejections: ${this.newUnhandledRejections().map((reason) => reason?.stack ?? String(reason)).join(' | ') || 'none'}`,
      `captured logs:\n  ${this.logs.map(formatLog).join('\n  ') || '(none)'}`,
    ].join('\n')
  }

  /** Unload DSH's `/compact` command, so commands.execute('/compact') answers undefined. */
  async removeCompactCommand() {
    await this.compactCommandFiber.dispose()
    await this.settle()
  }

  /**
   * Make commands.execute throw from now on (an unexpected failure while
   * applying). The real service object is patched in place because the
   * plugin reaches it through its own context.
   */
  breakCommands(message) {
    const commands = this.root.commands
    const original = commands.execute
    commands.execute = async () => {
      throw new Error(message)
    }
    this.t.after(() => {
      commands.execute = original
    })
  }

  async close() {
    for (const client of this.clients) client.close()
    for (const agent of this.agents) agent.releaseMaintenance()
    this.llm.release()
    try {
      if (this.plugin?.uid !== null && this.plugin?.uid !== undefined) await this.plugin.dispose()
    } catch {
      // Teardown failures must not mask the test's own assertion.
    }
  }
}
