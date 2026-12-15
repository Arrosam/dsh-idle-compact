/**
 * Black-box integration/system tests for the Host half of dsh-idle-compact:
 * PREPARE a compaction while idle, APPLY it through the HTTP routes the
 * plugin registers on DSH's `connection` layer.
 *
 * Expected outcomes come from the stated requirements only; the
 * implementation is deliberately not read. Case names carry their design
 * technique: [EP] Equivalence Partitioning, [BVA] Boundary Value Analysis,
 * [DT] Decision Table, [ST] State Transition, [SYS] system-level contract
 * against real DSH services (session store, token meter, compaction engine,
 * commands registry, /compact).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGENTS_SERVICE,
  APPLY_CODES,
  APPLY_EVENT_TYPES,
  BACKGROUND,
  COMPACT_COMMAND,
  ENDPOINT,
  EXPECTED_DEFAULTS,
  Fixture,
  HISTORY,
  HTTP,
  MEDIA,
  MODEL,
  NO_STORE,
  NOT_PREPARED_CODE,
  ONE_MS,
  PURPOSE,
  REQUEST_BODY_MODE,
  REQUIRED_INJECT,
  ROUTE_METHODS,
  STATUS,
  SUBAGENT_ORIGIN,
  TOPOLOGY,
  TURN_END,
  USER_IDLE_SECONDS,
  compactedText,
  createUserMessage,
  pluginModule,
  seconds,
} from './harness.mjs'

const DEFAULT_THRESHOLD = EXPECTED_DEFAULTS.contextThresholdTokens
const REACHED = DEFAULT_THRESHOLD
const BELOW = DEFAULT_THRESHOLD - 1
const ABOVE = DEFAULT_THRESHOLD + 1
const USER_CONFIG = Object.freeze({ idleSeconds: USER_IDLE_SECONDS })
const USER_IDLE_MS = seconds(USER_IDLE_SECONDS)
/** Long enough that any wrongly re-armed or repeating timer would have fired. */
const LONG_AFTER_MS = seconds(3600)
const CUSTOM_THRESHOLD = 100000
const MID_WAIT_MS = seconds(100)
/** Real-clock cases: the minimum idle time, and how early "not yet" is sampled. */
const REAL_IDLE_SECONDS = 1
const REAL_CONFIG = Object.freeze({ idleSeconds: REAL_IDLE_SECONDS })
const REAL_EARLY_MS = 500
const FALSE_FRAME = Object.freeze({ prepared: false })
const PREPARED_KEYS = Object.freeze(['applying', 'items', 'prepared', 'tokens'])
const UNKNOWN_SESSION_ID = 'session-does-not-exist'
const EXTRA_DRAIN_ROUNDS = 40
const SUMMARY_EVENT = 'compaction/summary'
const TURN_END_EVENT = 'turn/end'
/** A tool schema the request header gains while the session is idle. */
const LATE_TOOL = Object.freeze({ name: 'late_tool', description: 'A tool enabled after the compaction was prepared.', parameters: Object.freeze({ type: 'object', properties: Object.freeze({}) }) })
const yn = (value) => (value ? 'Y' : 'N')

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

const snapshot = (agent) => ({ seq: agent.session.seq, nodes: [...agent.session.surface.nodes], messages: agent.session.deriveMessages().length })
const eventsSince = (agent, seq) => agent.session.snapshotEvents(seq)
const eventsOfType = (agent, type) => agent.session.snapshotEvents().filter((event) => event.type === type)

function assertFrameShape(fx, frame, when) {
  const valid =
    (frame?.prepared === false && Object.keys(frame).length === 1) ||
    (frame?.prepared === true &&
      Object.keys(frame).sort().join() === PREPARED_KEYS.join() &&
      Number.isInteger(frame.items) &&
      Number.isInteger(frame.tokens) &&
      typeof frame.applying === 'boolean')
  assert.ok(valid, `${when}: malformed state frame ${JSON.stringify(frame)}\n${fx.diagnostics()}`)
}

function assertPreparedFrame(fx, frame, when) {
  assert.equal(frame?.prepared, true, `${when}: expected a prepared:true frame, got ${JSON.stringify(frame)}\n${fx.diagnostics()}`)
  assert.deepEqual(Object.keys(frame).sort(), [...PREPARED_KEYS], `${when}: prepared frame keys ${JSON.stringify(frame)}`)
  assert.equal(frame.applying, false, `${when}: prepared frame should say applying:false, got ${JSON.stringify(frame)}`)
  assert.ok(Number.isInteger(frame.items) && frame.items > 0, `${when}: items is not a positive integer: ${JSON.stringify(frame)}`)
  assert.ok(Number.isInteger(frame.tokens) && frame.tokens > 0, `${when}: tokens is not a positive integer: ${JSON.stringify(frame)}`)
}

/**
 * Exactly `calls` adapter calls (all compaction-purpose) so far, the state
 * reports prepared, and the live session is untouched since `live`.
 * @returns the prepared frame.
 */
async function expectPrepared(fx, agent, { when, calls = 1, live } = {}) {
  await fx.until(() => fx.llm.started >= calls)
  const frame = await fx.pollState(agent.id, (candidate) => candidate?.prepared === true)
  assertPreparedFrame(fx, frame, when)
  assert.equal(fx.llm.started, calls, `${when}: expected ${calls} adapter call(s), got ${fx.llm.started}\n${fx.diagnostics()}`)
  assert.equal(
    fx.llm.compactionCalls().length,
    calls,
    `${when}: expected ${calls} purpose:'compaction' call(s), got ${fx.llm.compactionCalls().length}\n${fx.diagnostics()}`,
  )
  if (live !== undefined) {
    assert.deepEqual(snapshot(agent), live, `${when}: preparing changed the live session (events/surface)\n${fx.diagnostics()}`)
  }
  return frame
}

/** No (further) adapter call beyond `calls`, and the state reports prepared:false. */
async function expectNotPrepared(fx, agent, { when, calls = 0 } = {}) {
  await fx.settle(EXTRA_DRAIN_ROUNDS)
  assert.equal(fx.llm.started, calls, `${when}: expected ${calls} adapter call(s), got ${fx.llm.started}\n${fx.diagnostics()}`)
  const frame = await fx.state(agent.id)
  assert.deepEqual(frame, FALSE_FRAME, `${when}: expected state ${JSON.stringify(FALSE_FRAME)}, got ${JSON.stringify(frame)}\n${fx.diagnostics()}`)
}

function assertNoCrash(fx) {
  assert.deepEqual(fx.timerErrors, [], `timer callback threw\n${fx.diagnostics()}`)
  assert.deepEqual(fx.newUnhandledRejections(), [], `unhandled rejection\n${fx.diagnostics()}`)
  assert.deepEqual(fx.handlerErrors, [], `route handler rejected\n${fx.diagnostics()}`)
}

/** A 409 not-prepared answer that left the session untouched. */
function assertNotPreparedResponse(fx, agent, response, liveSeq, when) {
  assertCodeResponse(fx, response, HTTP.conflict, NOT_PREPARED_CODE, when)
  assert.deepEqual(
    eventsSince(agent, liveSeq).map((event) => event.type),
    [],
    `${when}: a refused apply appended events\n${fx.diagnostics()}`,
  )
}

/**
 * A JSON answer `{ ok:false, code, ...extra }` with the status and `cache-control: no-store`.
 */
function assertCodeResponse(fx, response, status, code, when, extra = {}) {
  assert.equal(response.ended, true, `${when}: no answer\n${fx.diagnostics()}`)
  assert.equal(response.status, status, `${when}: expected ${status}, got ${response.status} ${response.text}\n${fx.diagnostics()}`)
  assert.deepEqual(response.json, { ok: false, code, ...extra }, `${when}: body ${response.text}`)
  assert.equal(response.headers['cache-control'], NO_STORE, `${when}: cache-control ${response.headers['cache-control']}`)
  assert.match(String(response.headers['content-type']), /^application\/json/, `${when}: content-type ${response.headers['content-type']}`)
}

/**
 * A successful apply: 200 {ok:true, result:{kind:'success', text, sourceEventSeq}}
 * matching `frame`, no adapter call, and the real /compact event sequence.
 * @returns the compaction/summary event.
 */
function assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore, expectedSummaryText, when }) {
  const diag = () => `\n${fx.diagnostics()}`
  assert.equal(response.status, HTTP.ok, `${when}: expected 200, got ${response.status} ${response.text}${diag()}`)
  assert.equal(response.headers['cache-control'], NO_STORE, `${when}: cache-control ${response.headers['cache-control']}`)
  const appended = eventsSince(agent, liveSeq)
  assert.deepEqual(
    appended.map((event) => event.type),
    [...APPLY_EVENT_TYPES],
    `${when}: live session events appended by apply${diag()}`,
  )
  const [run, start, summary, checkpoint, end, done] = appended
  assert.equal(run.data.name, COMPACT_COMMAND.name, `${when}: command/run name`)
  assert.deepEqual(run.data.source, COMPACT_COMMAND.source, `${when}: command/run source`)
  assert.equal(typeof checkpoint.surfaceOp, 'object', `${when}: checkpoint user/message does not replace history`)
  assert.equal(checkpoint.surfaceOp.op, 'replace', `${when}: checkpoint user/message surfaceOp`)
  assert.equal(start.data.compactionId, end.data.compactionId, `${when}: compaction/start and /end ids differ`)
  assert.equal(end.data.error, undefined, `${when}: compaction/end carries an error: ${JSON.stringify(end.data.error)}`)
  const text = compactedText(frame.items, frame.tokens)
  assert.deepEqual(
    response.json,
    { ok: true, result: { kind: 'success', text, sourceEventSeq: summary.seq } },
    `${when}: apply response body (state said items=${frame.items}, tokens=${frame.tokens})${diag()}`,
  )
  assert.equal(done.data.kind, 'success', `${when}: command/done kind`)
  assert.equal(done.data.text, text, `${when}: command/done text`)
  assert.equal(done.data.commandId, run.data.commandId, `${when}: command/run and command/done are not paired`)
  assert.equal(
    fx.llm.invocations,
    invocationsBefore,
    `${when}: apply reached the LLM adapter (${invocationsBefore} → ${fx.llm.invocations}); the summary should come from the stored result${diag()}`,
  )
  if (expectedSummaryText !== undefined) {
    assert.equal(
      summary.data.summary.map((block) => block.text).join(''),
      expectedSummaryText,
      `${when}: the applied summary is not the one produced while preparing${diag()}`,
    )
  }
  return summary
}

/** Finish a turn at `tokens` and run the clock to `idleMs` after the idle edge. @returns t0. */
async function idleAndFire(fx, agent, { tokens = REACHED, reason = TURN_END.completed, idleMs = USER_IDLE_MS } = {}) {
  const t0 = await fx.finishTurn(agent, { tokens, reason })
  await fx.advanceTo(t0, idleMs)
  return t0
}

/** Create an agent, idle it at the threshold, and wait for a preparation. */
async function preparedAgent(fx, { calls = 1 } = {}) {
  const agent = await fx.createAgent()
  const t0 = await fx.finishTurn(agent, { tokens: REACHED })
  const live = snapshot(agent)
  await fx.advanceTo(t0, USER_IDLE_MS)
  const frame = await expectPrepared(fx, agent, { when: 'after the idle time', calls, live })
  return { agent, frame, live, t0 }
}

/** A resolved Config field: a plain value, or a volatile reference (live-updatable setting) read through get(). */
const configValue = (field) => (typeof field?.get === 'function' ? field.get() : field)

// ---------------------------------------------------------------------------
// Module contract and configuration
// ---------------------------------------------------------------------------

describe('Module contract and Config', () => {
  test("[EP] exports name 'idle-compact', apply, Config, frozen DEFAULTS / API_ROUTES / APPLY_CODE", () => {
    assert.equal(pluginModule.name, 'idle-compact', 'name')
    assert.equal(typeof pluginModule.apply, 'function', 'apply')
    assert.ok(pluginModule.Config, 'Config')
    assert.deepEqual({ ...pluginModule.DEFAULTS }, { ...EXPECTED_DEFAULTS }, 'DEFAULTS')
    assert.ok(Object.isFrozen(pluginModule.DEFAULTS), 'DEFAULTS is not frozen')
    assert.deepEqual({ ...pluginModule.API_ROUTES }, { ...ENDPOINT }, 'API_ROUTES')
    assert.ok(Object.isFrozen(pluginModule.API_ROUTES), 'API_ROUTES is not frozen')
    assert.ok(Object.isFrozen(pluginModule.APPLY_CODE), 'APPLY_CODE is not frozen')
    // The contract names the codes, not APPLY_CODE's keys, so only the value set is checked.
    assert.deepEqual(
      Object.values(pluginModule.APPLY_CODE ?? {}).sort(),
      Object.values(APPLY_CODES).sort(),
      `APPLY_CODE values ${JSON.stringify(pluginModule.APPLY_CODE)}`,
    )
  })

  test("[EP] inject is exactly ['timer','commands','llm','sessions','connection'] (no webServer)", () => {
    assert.ok(Array.isArray(pluginModule.inject), `inject is not an array: ${JSON.stringify(pluginModule.inject)}`)
    assert.deepEqual([...pluginModule.inject].sort(), [...REQUIRED_INJECT].sort(), `inject = ${JSON.stringify(pluginModule.inject)}`)
  })

  test('[EP] Config({}) resolves to the defaults (256000 tokens, 300 s)', () => {
    const resolved = pluginModule.Config({})
    assert.equal(configValue(resolved.contextThresholdTokens), EXPECTED_DEFAULTS.contextThresholdTokens)
    assert.equal(configValue(resolved.idleSeconds), EXPECTED_DEFAULTS.idleSeconds)
  })

  const invalid = [
    ['[BVA] idleSeconds 0', { idleSeconds: 0 }],
    ['[EP] idleSeconds negative (-1)', { idleSeconds: -1 }],
    ['[EP] idleSeconds fractional (1.5)', { idleSeconds: 1.5 }],
    ['[EP] idleSeconds non-number ("abc")', { idleSeconds: 'abc' }],
    ['[BVA] contextThresholdTokens 0', { contextThresholdTokens: 0 }],
    ['[EP] contextThresholdTokens fractional (1000.5)', { contextThresholdTokens: 1000.5 }],
    ['[EP] contextThresholdTokens negative (-5)', { contextThresholdTokens: -5 }],
  ]
  for (const [label, config] of invalid) {
    test(`${label} is rejected (Config and plugin load)`, async (t) => {
      assert.throws(() => pluginModule.Config(config), `Config accepted ${JSON.stringify(config)}`)
      const fx = await Fixture.create(t, { loadPlugin: false })
      await assert.rejects(fx.loadPlugin(config), `plugin load accepted ${JSON.stringify(config)}`)
    })
  }

  test('[BVA] minimum values idleSeconds 1 and contextThresholdTokens 1 are accepted', async (t) => {
    const config = { idleSeconds: 1, contextThresholdTokens: 1 }
    const resolved = pluginModule.Config(config)
    assert.equal(configValue(resolved.idleSeconds), 1)
    assert.equal(configValue(resolved.contextThresholdTokens), 1)
    const fx = await Fixture.create(t, { config })
    assert.ok(fx.routesLive(), `plugin did not activate with ${JSON.stringify(config)}\n${fx.diagnostics()}`)
  })
})

// ---------------------------------------------------------------------------
// Activation (inject) and route registration
// ---------------------------------------------------------------------------

describe('Activation: inactive until timer, commands, llm, sessions, connection are all provided', () => {
  for (const missing of REQUIRED_INJECT) {
    test(`[ST][EP] '${missing}' missing → no route, nothing prepared; '${missing}' provided → route registered and preparation works`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG, omit: [missing], topology: TOPOLOGY.after })
      assert.equal(fx.routesLive(), false, `route registered while '${missing}' is missing\n${fx.diagnostics()}`)
      let agent
      if (missing !== 'sessions') {
        agent = await fx.createAgent()
        await idleAndFire(fx, agent)
        await fx.advance(LONG_AFTER_MS)
        await fx.settle(EXTRA_DRAIN_ROUNDS)
        assert.equal(fx.llm.started, 0, `a preparation ran while '${missing}' was missing\n${fx.diagnostics()}`)
      }
      await fx.provide(missing)
      assert.ok(fx.routesLive(), `no route after '${missing}' was provided\n${fx.diagnostics()}`)
      agent ??= await fx.createAgent()
      const t0 = await fx.finishTurn(agent, { tokens: REACHED })
      const live = snapshot(agent)
      await fx.advanceTo(t0, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: `after '${missing}' arrived`, live })
      assertNoCrash(fx)
    })
  }

  test("[EP] registers exactly two connection fetch routes: events ['GET'] and apply ['POST'], requestBody 'buffered'", async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const registrations = [...fx.connection.registrations].sort((a, b) => a.path.localeCompare(b.path))
    assert.deepEqual(
      registrations,
      [
        { path: ENDPOINT.apply, methods: [...ROUTE_METHODS.apply], requestBody: REQUEST_BODY_MODE },
        { path: ENDPOINT.events, methods: [...ROUTE_METHODS.events], requestBody: REQUEST_BODY_MODE },
      ],
      fx.diagnostics(),
    )
    for (const route of fx.connection.routes.values()) assert.equal(typeof route.fetch, 'function', `${route.path}: fetch is not a function`)
  })

  test('[SYS] topology: plugin loaded first, services arrive later as their own fibers → idle prepares and apply works', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG, topology: TOPOLOGY.after })
    const { agent, frame } = await preparedAgent(fx)
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply' })
    assertNoCrash(fx)
  })
})

// ---------------------------------------------------------------------------
// PREPARE timing (mock clock)
// ---------------------------------------------------------------------------

describe('PREPARE timing — idle timer boundaries (mock clock)', () => {
  const boundaries = [
    ['[BVA] user profile idleSeconds 290', USER_CONFIG, USER_IDLE_SECONDS],
    ['[BVA][EP] config {} → default 300', {}, EXPECTED_DEFAULTS.idleSeconds],
    ['[BVA] minimum idleSeconds 1', { idleSeconds: 1 }, 1],
  ]
  for (const [label, config, idleSeconds] of boundaries) {
    test(`${label}: nothing at ${idleSeconds} s − 1 ms; exactly one compaction call at exactly ${idleSeconds} s; still one ${LONG_AFTER_MS / 1000} s later`, async (t) => {
      const fx = await Fixture.create(t, { config })
      const agent = await fx.createAgent()
      const t0 = await fx.finishTurn(agent, { tokens: REACHED })
      const live = snapshot(agent)
      const idleMs = seconds(idleSeconds)
      if (idleMs > seconds(1)) {
        await fx.advanceTo(t0, idleMs - seconds(1))
        await expectNotPrepared(fx, agent, { when: `idle + ${idleMs - seconds(1)} ms` })
      }
      await fx.advanceTo(t0, idleMs - ONE_MS)
      await expectNotPrepared(fx, agent, { when: `idle + ${idleMs - ONE_MS} ms` })
      await fx.advanceTo(t0, idleMs)
      await expectPrepared(fx, agent, { when: `idle + ${idleMs} ms`, live })
      assert.equal(fx.llm.calls[0].startedAt - t0, idleMs, `summarization started at idle + ${fx.llm.calls[0].startedAt - t0} ms`)
      await fx.advance(LONG_AFTER_MS)
      await expectPrepared(fx, agent, { when: `${LONG_AFTER_MS} ms later`, live })
      assertNoCrash(fx)
    })
  }
})

// ---------------------------------------------------------------------------
// PREPARE conditions
// ---------------------------------------------------------------------------

describe('PREPARE condition — context threshold (totalTokens >= contextThresholdTokens)', () => {
  const cases = [
    ['[BVA] default threshold − 1 (255999) → not prepared', {}, BELOW, false],
    ['[BVA] default threshold exactly (256000) → prepared', {}, REACHED, true],
    ['[BVA] default threshold + 1 (256001) → prepared', {}, ABOVE, true],
    ['[BVA] custom threshold 100000, tokens 99999 → not prepared', { contextThresholdTokens: CUSTOM_THRESHOLD }, CUSTOM_THRESHOLD - 1, false],
    ['[BVA] custom threshold 100000, tokens 100000 → prepared', { contextThresholdTokens: CUSTOM_THRESHOLD }, CUSTOM_THRESHOLD, true],
    ['[BVA] custom threshold 100000, tokens 100001 → prepared', { contextThresholdTokens: CUSTOM_THRESHOLD }, CUSTOM_THRESHOLD + 1, true],
    ['[EP] custom threshold honoured: 150000 tokens (below the default) → prepared', { contextThresholdTokens: CUSTOM_THRESHOLD }, 150000, true],
    ['[EP] custom threshold above the default: 300000, tokens 256000 → not prepared', { contextThresholdTokens: 300000 }, REACHED, false],
    ['[EP] far above the default (1,000,000 tokens) → prepared', {}, 1_000_000, true],
  ]
  for (const [label, extra, tokens, expected] of cases) {
    test(label, async (t) => {
      const fx = await Fixture.create(t, { config: { ...USER_CONFIG, ...extra } })
      const agent = await fx.createAgent()
      const t0 = await fx.finishTurn(agent, { tokens })
      const live = snapshot(agent)
      assert.equal(fx.measure(agent).totalTokens, tokens)
      await fx.advanceTo(t0, USER_IDLE_MS)
      const when = `tokens ${tokens}, config ${JSON.stringify(extra)}`
      if (expected) await expectPrepared(fx, agent, { when, live })
      else await expectNotPrepared(fx, agent, { when })
      assertNoCrash(fx)
    })
  }

  test('[EP] far below the default (history only, no provider usage, ~10k tokens) → not prepared', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    assert.ok(fx.measure(agent).totalTokens < DEFAULT_THRESHOLD, `history measures ${fx.measure(agent).totalTokens}`)
    await expectNotPrepared(fx, agent, { when: `tokens ${fx.measure(agent).totalTokens}` })
  })
})

describe('PREPARE condition — latest turn/end reason must be completed', () => {
  const reasons = [
    ['completed', TURN_END.completed, true],
    ['aborted (user stop)', TURN_END.aborted, false],
    ['error', TURN_END.error, false],
    ['max-tokens', TURN_END.maxTokens, false],
    ['blocked', TURN_END.blocked, false],
    ['interrupted', TURN_END.interrupted, false],
  ]
  for (const [label, reason, expected] of reasons) {
    test(`[EP] latest turn/end reason ${label} → ${expected ? 'prepared' : 'not prepared'}`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG })
      const agent = await fx.createAgent()
      const t0 = await fx.finishTurn(agent, { tokens: REACHED, reason })
      const live = snapshot(agent)
      await fx.advanceTo(t0, USER_IDLE_MS)
      if (expected) await expectPrepared(fx, agent, { when: `reason ${label}`, live })
      else await expectNotPrepared(fx, agent, { when: `reason ${label}` })
    })
  }

  test('[EP] earlier turns aborted but the LATEST completed → prepared (only the latest turn/end counts)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent({ historyReasons: { 3: TURN_END.aborted, 4: TURN_END.error } })
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'latest completed', live })
  })
})

describe('PREPARE condition — no background work (workspace/session-activity)', () => {
  const families = [
    ['job with items', BACKGROUND.job, false],
    ['subagent with items', BACKGROUND.subagent, false],
    ['schedule with items (does not count)', BACKGROUND.schedule, true],
    ['job family with an empty items list', BACKGROUND.jobWithoutItems, true],
    ['schedule + job', BACKGROUND.scheduleAndJob, false],
    ['nothing reported', BACKGROUND.none, true],
  ]
  for (const [label, reported, expected] of families) {
    test(`[EP] activity reports ${label} → ${expected ? 'prepared' : 'not prepared'}`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG })
      const agent = await fx.createAgent()
      fx.setBackground(agent, reported)
      const t0 = await fx.finishTurn(agent, { tokens: REACHED })
      const live = snapshot(agent)
      await fx.advanceTo(t0, USER_IDLE_MS)
      if (expected) await expectPrepared(fx, agent, { when: label, live })
      else await expectNotPrepared(fx, agent, { when: label })
    })
  }

  test('[ST] background job running at idle but finished before the timer fires → prepared (checked at fire time)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    fx.setBackground(agent, BACKGROUND.job)
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, MID_WAIT_MS)
    fx.setBackground(agent, BACKGROUND.none)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'job finished before fire', live })
  })

  test('[ST] background subagent started after idle, still running at fire → not prepared', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    await fx.advanceTo(t0, MID_WAIT_MS)
    fx.setBackground(agent, BACKGROUND.subagent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectNotPrepared(fx, agent, { when: 'subagent running at fire' })
  })

  test('[EP] another session’s background job does not block this session', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const other = await fx.createAgent()
    const agent = await fx.createAgent()
    fx.setBackground(other, BACKGROUND.job)
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'job belongs to another session', live })
  })
})

describe('[DT] decision table: idle at fire × latest turn completed × background work × threshold reached × subagent', () => {
  for (const idle of [true, false]) {
    for (const completed of [true, false]) {
      for (const background of [false, true]) {
        for (const reached of [true, false]) {
          for (const subagent of [false, true]) {
            const expected = idle && completed && !background && reached && !subagent
            const label = `idle=${yn(idle)} completed=${yn(completed)} background=${yn(background)} reached=${yn(reached)} subagent=${yn(subagent)} → ${expected ? 'prepared' : 'not prepared'}`
            test(`[DT] ${label}`, async (t) => {
              const fx = await Fixture.create(t, { config: USER_CONFIG })
              const agent = await fx.createAgent({ origin: subagent ? SUBAGENT_ORIGIN : undefined })
              if (background) fx.setBackground(agent, BACKGROUND.job)
              const t0 = await fx.finishTurn(agent, {
                tokens: reached ? REACHED : BELOW,
                reason: completed ? TURN_END.completed : TURN_END.aborted,
              })
              const live = snapshot(agent)
              if (!idle) agent.setStatusSilently(STATUS.running)
              await fx.advanceTo(t0, USER_IDLE_MS)
              if (expected) await expectPrepared(fx, agent, { when: label, live })
              else await expectNotPrepared(fx, agent, { when: label })
              assertNoCrash(fx)
            })
          }
        }
      }
    }
  }
})

describe('PREPARE semantics — real engine summarization, live session untouched', () => {
  test('[SYS] preparation makes ONE compaction-purpose llm.stream call; no events appended; surface unchanged', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const [call] = fx.llm.calls
    assert.equal(call.purpose, PURPOSE.compaction)
    assert.equal(call.finished, true, 'the summarization stream was not consumed to completion')
    assert.equal(eventsOfType(agent, SUMMARY_EVENT).length, 0, 'compaction/summary appended to the live session while preparing')
    assert.equal(eventsOfType(agent, 'compaction/start').length, 0, 'compaction/start appended to the live session while preparing')
  })

  test('[SYS] differential: prepared items/tokens and the summarization request equal a user-typed /compact on an identical session (real clock)', async (t) => {
    const fx = await Fixture.create(t, { config: REAL_CONFIG, mockTimers: false })
    const agent = await fx.createAgent()
    const t0 = performance.now()
    await fx.finishTurn(agent, { tokens: REACHED })
    const frame = await fx.pollState(agent.id, (candidate) => candidate?.prepared === true)
    assertPreparedFrame(fx, frame, `real clock, ${performance.now() - t0} ms after idle`)
    const twin = await Fixture.create(t, { mockTimers: false, loadPlugin: false })
    const twinAgent = await twin.createAgent()
    await twin.finishTurn(twinAgent, { tokens: REACHED })
    const execution = await twin.typeCommand(twinAgent, COMPACT_COMMAND.line)
    assert.equal(execution?.result?.text, compactedText(frame.items, frame.tokens), `state ${JSON.stringify(frame)} vs real /compact\n${fx.diagnostics()}`)
    const [prepared] = fx.llm.calls
    const [reference] = twin.llm.calls
    assert.equal(prepared.purpose, reference.purpose, 'purpose differs from a real /compact summarization')
    assert.equal(prepared.messageCount, reference.messageCount, 'message count differs from a real /compact summarization')
    assert.equal(prepared.model, reference.model, 'model differs from a real /compact summarization')
    assert.deepEqual(prepared.options.messages.at(-1).content, reference.options.messages.at(-1).content, 'final instruction differs')
  })
})

// ---------------------------------------------------------------------------
// Event stream
// ---------------------------------------------------------------------------

describe('BUTTON/STATE — GET /api/idle-compact/events (text/event-stream)', () => {
  test('[EP] nothing prepared: 200 text/event-stream; first frame is exactly {"prepared":false}', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    assert.equal(client.status, HTTP.ok)
    assert.match(String(client.header('content-type')), /^text\/event-stream/, `content-type ${client.header('content-type')}`)
    assert.equal(client.header('cache-control'), NO_STORE, `cache-control ${client.header('cache-control')}`)
    assert.deepEqual(client.frames[0], FALSE_FRAME, client.text)
    assert.ok(/^data: .*\n\n/.test(client.text), `first frame is not 'data: <json>\\n\\n': ${JSON.stringify(client.text)}`)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.equal(client.ended, false, 'the event stream was ended instead of held open')
  })

  test('[ST] subscriber opened before idle: {"prepared":false} then a pushed prepared frame at fire time (no reconnect)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const client = await fx.openEvents(agent.id)
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.ok(client.frames.every((frame) => frame.prepared === false), `prepared before fire: ${client.text}`)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.until(() => client.last?.prepared === true)
    assert.deepEqual(client.frames[0], FALSE_FRAME, client.text)
    assertPreparedFrame(fx, client.last, 'pushed frame')
    for (const frame of client.frames) assertFrameShape(fx, frame, 'stream frame')
  })

  test('[EP] subscriber opened after preparation: first frame {"prepared":true,"items":N,"tokens":T,"applying":false}', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    assertPreparedFrame(fx, client.frames[0], 'first frame')
  })

  test('[EP] two subscribers of one session both receive the pushed change', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const first = await fx.openEvents(agent.id)
    const second = await fx.openEvents(agent.id)
    await idleAndFire(fx, agent)
    await fx.until(() => first.last?.prepared === true && second.last?.prepared === true)
    assertPreparedFrame(fx, first.last, 'first subscriber')
    assertPreparedFrame(fx, second.last, 'second subscriber')
  })

  test('[EP] a closed subscriber does not break later pushes to other subscribers', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const gone = await fx.openEvents(agent.id)
    const kept = await fx.openEvents(agent.id)
    gone.close()
    await fx.settle()
    await idleAndFire(fx, agent)
    await fx.until(() => kept.last?.prepared === true)
    assertPreparedFrame(fx, kept.last, 'remaining subscriber')
    assertNoCrash(fx)
  })

  test("[EP] session isolation: another session's stream stays {\"prepared\":false} while this one is prepared", async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const other = await fx.createAgent()
    const otherClient = await fx.openEvents(other.id)
    await idleAndFire(fx, agent)
    await expectPrepared(fx, agent, { when: 'session A' })
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.ok(otherClient.frames.length > 0, 'no frame for session B')
    assert.ok(otherClient.frames.every((frame) => frame.prepared === false), `session B frames: ${otherClient.text}`)
  })
})

describe('BUTTON/STATE — events stream: query partitions, staleness on subscribe, stream end', () => {
  const queries = [
    ['[EP] unknown sessionId', `?sessionId=${UNKNOWN_SESSION_ID}`],
    ['[BVA] empty sessionId', '?sessionId='],
    ['[BVA] no sessionId parameter', ''],
  ]
  for (const [label, rawQuery] of queries) {
    test(`${label} → 200 text/event-stream, first frame exactly {"prepared":false}`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG })
      await preparedAgent(fx) // something IS prepared elsewhere; it must not leak into this stream
      const client = await fx.openEvents(UNKNOWN_SESSION_ID, { rawQuery })
      await fx.until(() => client.frames.length > 0)
      assert.equal(client.status, HTTP.ok, `${client.status}\n${fx.diagnostics()}`)
      assert.match(String(client.header('content-type')), /^text\/event-stream/)
      assert.equal(client.header('cache-control'), NO_STORE)
      assert.deepEqual(client.frames[0], FALSE_FRAME, client.text)
    })
  }

  test('[EP] prepared session: frame is data: <json>\\n\\n with items = history items compacted and tokens = tokens compacted', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    // The real /compact on the same history reports "Compacted {items} history items (~{tokens} tokens)."
    const response = await fx.apply(agent.id)
    assert.equal(response.json?.result?.text, compactedText(frame.items, frame.tokens), `frame ${JSON.stringify(frame)} vs ${response.text}`)
  })

  test('[ST] prepared → history changed while nobody watches → a new subscriber\'s FIRST frame is {"prepared":false}', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    fx.appendSurfaceMessage(agent)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    assert.deepEqual(client.frames[0], FALSE_FRAME, `first frame after a stale preparation: ${client.text}`)
  })

  test('[ST] subscriber disconnects (request signal aborts) → the stream ends; later changes do not crash', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    client.close()
    const ended = await fx.until(() => client.ended)
    assert.ok(ended, `the event stream body was not closed after the client disconnected\n${fx.diagnostics()}`)
    await idleAndFire(fx, agent)
    await expectPrepared(fx, agent, { when: 'after a subscriber left' })
    assertNoCrash(fx)
  })

  test('[ST] plugin unload → open event streams end and both routes are removed', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    await fx.unloadPlugin()
    const ended = await fx.until(() => client.ended)
    assert.ok(ended, `an event stream stayed open after unload\n${fx.diagnostics()}`)
    assert.equal(fx.connection.routes.size, 0, `routes left after unload\n${fx.diagnostics()}`)
    assertNoCrash(fx)
  })
})

describe('PREPARE trigger — agent created already idle (agent/created, no status event)', () => {
  test('[ST][BVA] created idle at the threshold: nothing at idle − 1 ms, prepared at exactly idleSeconds after creation', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const t0 = fx.now()
    const agent = await fx.createAgent({ lastTurnTokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'created idle + 289.999 s' })
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'created idle + 290 s', live })
  })

  test('[ST] created idle → goes running before the idle time → nothing prepared', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const t0 = fx.now()
    const agent = await fx.createAgent({ lastTurnTokens: REACHED })
    await fx.advanceTo(t0, MID_WAIT_MS)
    agent.setStatus(STATUS.running)
    await fx.advance(LONG_AFTER_MS)
    await expectNotPrepared(fx, agent, { when: 'created idle, then running' })
  })

  test('[EP] created idle but below the threshold → not prepared', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const t0 = fx.now()
    const agent = await fx.createAgent({ lastTurnTokens: BELOW })
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectNotPrepared(fx, agent, { when: 'created idle below threshold' })
  })

  test('[EP] subagent session created idle → not prepared', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const t0 = fx.now()
    const agent = await fx.createAgent({ lastTurnTokens: REACHED, origin: SUBAGENT_ORIGIN })
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectNotPrepared(fx, agent, { when: 'subagent created idle' })
  })
})

// ---------------------------------------------------------------------------
// Start-up arming: agents that already exist when the plugin starts
// ---------------------------------------------------------------------------

/** Index of the last history turn createAgent writes (it writes HISTORY.turns − 1 turns). */
const HISTORY_LAST_INDEX = HISTORY.turns - 2

/**
 * Boot an app WITHOUT the plugin, create agents (idle unless `running`),
 * then start the plugin. Agents are published before the plugin exists, so
 * only the start-up read of the `agents` service can arm them.
 * Each agent's last `turn/end` is `idleForMs` old when the plugin starts
 * (agents are written oldest first and the clock runs between them).
 * @param specs - per agent: { tokens, origin, running, reason, background, idleForMs = 0, noTurnEnd, historyTurns }.
 * @returns { fx, agents, t0 } with t0 the plugin start instant; agents in `specs` order.
 */
async function startWithExisting(t, specs, { agentsService = AGENTS_SERVICE.fake, config = USER_CONFIG, mockTimers = true } = {}) {
  const fx = await Fixture.create(t, { config, mockTimers, loadPlugin: false, agentsService })
  const agents = new Array(specs.length)
  const age = (index) => specs[index].idleForMs ?? 0
  const oldestFirst = specs.map((_, index) => index).sort((a, b) => age(b) - age(a))
  let previousAge = oldestFirst.length ? age(oldestFirst[0]) : 0
  for (const index of oldestFirst) {
    await fx.advance(previousAge - age(index))
    previousAge = age(index)
    const spec = specs[index]
    const agent = await fx.createAgent({
      origin: spec.origin,
      lastTurnTokens: spec.tokens ?? REACHED,
      historyReasons: spec.reason === undefined ? {} : { [HISTORY_LAST_INDEX]: spec.reason },
      lastTurnEnd: !spec.noTurnEnd,
      ...(spec.historyTurns === undefined ? {} : { historyTurns: spec.historyTurns }),
    })
    if (spec.running) agent.setStatus(STATUS.running)
    if (spec.background !== undefined) fx.setBackground(agent, spec.background)
    agents[index] = agent
  }
  if (previousAge > 0) await fx.advance(previousAge)
  await fx.settle()
  const t0 = fx.now()
  await fx.loadPlugin(config)
  return { fx, agents, t0 }
}

/** `time` of the session's last `turn/end` (the "idle since" instant). */
const lastTurnEndTime = (agent) => eventsOfType(agent, TURN_END_EVENT).at(-1)?.time

/** An expired/skipped start-up session: nothing, ever, and the stream says not prepared. */
async function expectNeverPrepared(fx, agent, when) {
  await fx.advance(LONG_AFTER_MS)
  await expectNotPrepared(fx, agent, { when })
  assert.equal(fx.llm.invocations, 0, `${when}: the LLM adapter was invoked\n${fx.diagnostics()}`)
}

describe('START-UP ARMING — agents already live when the plugin starts', () => {
  test('[ST][BVA][SYS] eligible agent idle before load: nothing at load + 289.999 s; prepared at exactly load + 290 s; stream pushes prepared; apply without a new LLM call', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    assert.ok(fx.routesLive(), `routes not served after start-up\n${fx.diagnostics()}`)
    assert.ok(fx.fakeRegistry.listCalls >= 1, `the plugin never read agents.list() at start-up\n${fx.diagnostics()}`)
    const live = snapshot(agent)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    assert.deepEqual(client.frames[0], FALSE_FRAME, `first frame at load: ${client.text}`)
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'load + 289.999 s' })
    await fx.advanceTo(t0, USER_IDLE_MS)
    const frame = await expectPrepared(fx, agent, { when: 'load + 290 s', live })
    assert.equal(fx.llm.calls[0].startedAt - t0, USER_IDLE_MS, `summarization started at load + ${fx.llm.calls[0].startedAt - t0} ms`)
    assert.equal(fx.llm.calls[0].sessionId, agent.id, `summarization for the wrong session\n${fx.diagnostics()}`)
    await fx.until(() => client.last?.prepared === true)
    assertPreparedFrame(fx, client.last, 'frame pushed to the subscriber opened at load')
    assert.deepEqual(client.last, frame, `pushed frame differs from the state\n${fx.diagnostics()}`)
    await fx.advance(LONG_AFTER_MS)
    assert.equal(fx.llm.started, 1, `more than one preparation for one start-up arming\n${fx.diagnostics()}`)
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply' })
    assertNoCrash(fx)
  })

  test('[ST] agent running at load → nothing prepared from start-up; agent/status idle later → prepared at exactly that idle + 290 s', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ running: true }])
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.advance(LONG_AFTER_MS)
    await expectNotPrepared(fx, agent, { when: 'running since load, long after' })
    const idleAt = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(idleAt, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'idle edge + 289.999 s' })
    await fx.advanceTo(idleAt, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'idle edge + 290 s', live })
    assert.equal(fx.llm.calls[0].startedAt - idleAt, USER_IDLE_MS, `summarization started at idle + ${fx.llm.calls[0].startedAt - idleAt} ms`)
    assertNoCrash(fx)
  })

  test('[EP] subagent idle at load (origin subagent, threshold reached) → never prepared', async (t) => {
    const { fx, agents: [child] } = await startWithExisting(t, [{ origin: SUBAGENT_ORIGIN }])
    await fx.advance(USER_IDLE_MS + LONG_AFTER_MS)
    await expectNotPrepared(fx, child, { when: 'subagent idle at load, long after' })
    assertNoCrash(fx)
  })

  test('[ST] idle at load → agent/status running before 290 s → nothing prepared, ever', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    await fx.advanceTo(t0, MID_WAIT_MS)
    agent.setStatus(STATUS.running)
    await fx.advance(LONG_AFTER_MS)
    await expectNotPrepared(fx, agent, { when: 'woken at load + 100 s' })
    assertNoCrash(fx)
  })

  test('[ST][BVA] idle at load → running at load + 289.999 s → nothing at 290 s or later', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    agent.setStatus(STATUS.running)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.advance(LONG_AFTER_MS)
    await expectNotPrepared(fx, agent, { when: 'woken 1 ms before the start-up timer' })
    assertNoCrash(fx)
  })

  test('[ST] idle at load → running → idle again: no preparation at load + 290 s; a fresh full 290 s from the second idle edge', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    await fx.advanceTo(t0, MID_WAIT_MS)
    const idleAt = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectNotPrepared(fx, agent, { when: 'load + 290 s (start-up timer must be gone)' })
    await fx.advanceTo(idleAt, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'second idle + 289.999 s' })
    await fx.advanceTo(idleAt, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'second idle + 290 s', live })
    assertNoCrash(fx)
  })

  test('[ST] idle at load but busy at fire time (status running without an event) → not prepared', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    await fx.advanceTo(t0, MID_WAIT_MS)
    agent.setStatusSilently(STATUS.running)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.advance(LONG_AFTER_MS)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.equal(fx.llm.started, 0, `prepared for an agent that was running at fire time\n${fx.diagnostics()}`)
    assertNoCrash(fx)
  })

  describe('[DT] start-up decision table: status at load × subagent × latest turn completed × background work × threshold reached', () => {
    // Only the all-eligible rule prepares; every other rule flips exactly one condition.
    const rules = [
      ['R1 idle, user, completed, no background, reached → prepared', {}, true],
      ['R2 running at load → not prepared (from start-up)', { running: true }, false],
      ['R3 subagent → not prepared', { origin: SUBAGENT_ORIGIN }, false],
      ['R4 latest turn aborted → not prepared', { reason: TURN_END.aborted }, false],
      ['R5 latest turn error → not prepared', { reason: TURN_END.error }, false],
      ['R6 background job at fire → not prepared', { background: BACKGROUND.job }, false],
      ['R7 background subagent at fire → not prepared', { background: BACKGROUND.subagent }, false],
      ['R8 [BVA] threshold − 1 → not prepared', { tokens: BELOW }, false],
      ['R9 [BVA] threshold + 1 → prepared', { tokens: ABOVE }, true],
    ]
    for (const [label, spec, prepared] of rules) {
      test(label, async (t) => {
        const { fx, agents: [agent], t0 } = await startWithExisting(t, [spec])
        const live = snapshot(agent)
        await fx.advanceTo(t0, USER_IDLE_MS)
        if (prepared) await expectPrepared(fx, agent, { when: label, live })
        else {
          await fx.advance(LONG_AFTER_MS)
          await expectNotPrepared(fx, agent, { when: label })
        }
        assertNoCrash(fx)
      })
    }
  })

  test('[EP] several agents live at load: only the eligible idle user agents are prepared (one call each)', async (t) => {
    const specs = [{}, { running: true }, { origin: SUBAGENT_ORIGIN }, { tokens: BELOW }, {}]
    const { fx, agents, t0 } = await startWithExisting(t, specs)
    const [first, running, child, below, second] = agents
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.until(() => fx.llm.started >= 2)
    await fx.advance(LONG_AFTER_MS)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.deepEqual(
      fx.llm.calls.map((call) => call.sessionId).sort(),
      [first.id, second.id].sort(),
      `summarized sessions\n${fx.diagnostics()}`,
    )
    for (const agent of [first, second]) assertPreparedFrame(fx, await fx.state(agent.id), `${agent.id} (eligible)`)
    for (const agent of [running, child, below]) assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, `${agent.id} (ineligible)`)
    assertNoCrash(fx)
  })

  test('[BVA][EP] empty agents registry at load → starts, serves routes, nothing prepared', async (t) => {
    const { fx } = await startWithExisting(t, [])
    assert.ok(fx.routesLive(), `routes not served\n${fx.diagnostics()}`)
    await fx.advance(USER_IDLE_MS + LONG_AFTER_MS)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.equal(fx.llm.started, 0, fx.diagnostics())
    const agent = await fx.createAgent()
    await idleAndFire(fx, agent)
    await expectPrepared(fx, agent, { when: 'agent created after an empty start-up' })
    assertNoCrash(fx)
  })

  test('[EP] no agents service at all → loads without error and serves both routes; idle-before-load agent never armed; normal idle path still prepares', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}], { agentsService: AGENTS_SERVICE.none })
    assert.equal(fx.root.get('agents'), undefined, 'harness: an agents service exists')
    assert.ok(fx.routesLive(), `routes not served without an agents service\n${fx.diagnostics()}`)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    assert.equal(client.status, HTTP.ok, `events status ${client.status}`)
    assert.deepEqual(client.frames[0], FALSE_FRAME, `first frame: ${client.text}`)
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply with nothing prepared')
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.advance(LONG_AFTER_MS)
    await expectNotPrepared(fx, agent, { when: 'no agents service, long after load' })
    const idleAt = await fx.finishTurn(agent, { tokens: REACHED })
    await fx.advanceTo(idleAt, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'agent/status idle after a load without agents service' })
    assertNoCrash(fx)
  })

  // Changed by the "expired KV cache" requirement: a reload arms only the time
  // remaining since the last turn/end, so the agent (idle since t0) is due at
  // t0 + 290 s, i.e. reload + 190 s, not reload + 290 s.
  test('[ST][BVA] reload 100 s into the idle time: the new instance prepares at exactly last turn/end + 290 s (reload + 190 s remaining), once', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    assert.equal(lastTurnEndTime(agent), t0, 'harness: last turn/end is not at load time')
    await fx.advanceTo(t0, MID_WAIT_MS)
    await fx.unloadPlugin()
    const reloadAt = fx.now()
    await fx.loadPlugin(USER_CONFIG)
    assert.ok(fx.routesLive(), `routes after reload\n${fx.diagnostics()}`)
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'idle since + 289.999 s (reload + 189.999 s)' })
    await fx.advanceTo(t0, USER_IDLE_MS)
    const frame = await expectPrepared(fx, agent, { when: 'idle since + 290 s (reload + 190 s)', live })
    assert.equal(fx.llm.calls[0].startedAt - reloadAt, USER_IDLE_MS - MID_WAIT_MS, `summarization started at reload + ${fx.llm.calls[0].startedAt - reloadAt} ms`)
    await fx.advanceTo(reloadAt, USER_IDLE_MS)
    await fx.advance(LONG_AFTER_MS)
    assert.equal(fx.llm.started, 1, `old and new instances both prepared (or a full timer also fired)\n${fx.diagnostics()}`)
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply after reload' })
    assertNoCrash(fx)
  })

  // Changed: an hour of idle time means the provider KV cache has expired.
  test('[ST][EP] unloaded, agent idle for an hour, then reloaded → expired: never prepared, no LLM call', async (t) => {
    const { fx, agents: [agent] } = await startWithExisting(t, [{}])
    await fx.unloadPlugin()
    await fx.advance(LONG_AFTER_MS)
    await fx.loadPlugin(USER_CONFIG)
    assert.ok(fx.routesLive(), `routes after reload\n${fx.diagnostics()}`)
    await expectNeverPrepared(fx, agent, 'reloaded after an hour idle, an hour later')
    assertNoCrash(fx)
  })

  test('[ST][BVA] reload exactly idleSeconds after the last turn/end (the first instance never fired) → skipped by the new instance', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    await fx.unloadPlugin()
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.loadPlugin(USER_CONFIG)
    await expectNeverPrepared(fx, agent, 'reloaded at idle since + 290 s')
    assertNoCrash(fx)
  })

  test('[SYS] real DSH AgentRegistry: agent registered idle before load → prepared at load + 290 s', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}], { agentsService: AGENTS_SERVICE.real })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'load + 289.999 s' })
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'load + 290 s', live })
    assertNoCrash(fx)
  })

  test('[ST][SYS] real clock, idleSeconds 1, real registry: idle before load → not prepared at 0.5 s; prepared after 1 s; apply compacts from the stored result', async (t) => {
    const { fx, agents: [agent] } = await startWithExisting(t, [{}], { agentsService: AGENTS_SERVICE.real, config: REAL_CONFIG, mockTimers: false })
    await fx.advance(REAL_EARLY_MS)
    assert.equal(fx.llm.started, 0, `prepared before idleSeconds\n${fx.diagnostics()}`)
    const frame = await expectPrepared(fx, agent, { when: 'real clock after load' })
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply' })
    assertNoCrash(fx)
  })
})

// ---------------------------------------------------------------------------
// Start-up KV-cache expiry: idle since = time of the LAST turn/end. At start-up
// (or reload) an idle agent idle for >= idleSeconds is never processed; one
// idle for less is armed for only the remaining time.
// ---------------------------------------------------------------------------

/**
 * Start with one eligible idle agent idle for `idleForMs`, expect nothing
 * before `remainingMs` after load and exactly one preparation at it; then
 * apply reuses the stored summary (no second call).
 */
async function expectRemainingTimer(t, { idleForMs, remainingMs, config = USER_CONFIG, agentsService }) {
  const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs }], { config, ...(agentsService ? { agentsService } : {}) })
  assert.equal(t0 - lastTurnEndTime(agent), idleForMs, 'harness: wrong idle age at load')
  const live = snapshot(agent)
  if (remainingMs > ONE_MS) {
    await fx.advanceTo(t0, remainingMs - ONE_MS)
    await expectNotPrepared(fx, agent, { when: `load + ${remainingMs - ONE_MS} ms (remaining ${remainingMs} ms)` })
  } else {
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.equal(fx.llm.started, 0, `prepared at load with ${remainingMs} ms remaining\n${fx.diagnostics()}`)
  }
  await fx.advanceTo(t0, remainingMs)
  const frame = await expectPrepared(fx, agent, { when: `load + ${remainingMs} ms (remaining time)`, live })
  assert.equal(fx.llm.calls[0].startedAt - t0, remainingMs, `summarization started at load + ${fx.llm.calls[0].startedAt - t0} ms`)
  await fx.advance(LONG_AFTER_MS)
  assert.equal(fx.llm.started, 1, `a second (full-delay) timer also fired\n${fx.diagnostics()}`)
  const liveSeq = agent.session.seq
  const response = await fx.apply(agent.id)
  assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply after remaining-time preparation' })
  assertNoCrash(fx)
  return { fx, agent, t0 }
}

describe('START-UP KV-CACHE EXPIRY — already-idle agents are judged by the time of their last turn/end', () => {
  describe('[BVA] elapsed idle time at load (idleSeconds 290): < 290 s → remaining-time timer; >= 290 s → skipped', () => {
    const fresh = [
      ['[BVA] elapsed 0 → full 290 s delay', 0],
      ['[BVA] elapsed 1 ms → 289.999 s remaining', ONE_MS],
      ['[EP] elapsed 100 s (mid partition) → 190 s remaining', MID_WAIT_MS],
      ['[BVA] elapsed idleSeconds − 1 s (289 s) → 1 s remaining', USER_IDLE_MS - seconds(1)],
      ['[BVA] elapsed idleSeconds − 1 ms → 1 ms remaining', USER_IDLE_MS - ONE_MS],
    ]
    for (const [label, idleForMs] of fresh) {
      test(`${label}: nothing before, one preparation exactly then; apply reuses it`, async (t) => {
        await expectRemainingTimer(t, { idleForMs, remainingMs: USER_IDLE_MS - idleForMs })
      })
    }
    const expired = [
      ['[BVA] elapsed exactly idleSeconds (290 s)', USER_IDLE_MS],
      ['[BVA] elapsed idleSeconds + 1 ms', USER_IDLE_MS + ONE_MS],
      ['[BVA] elapsed idleSeconds + 1 s', USER_IDLE_MS + seconds(1)],
      ['[EP] elapsed hours (3 h)', seconds(3 * 3600)],
    ]
    for (const [label, idleForMs] of expired) {
      test(`${label} → expired: no timer, no preparation, no LLM call, even an hour later`, async (t) => {
        const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs }])
        assert.equal(t0 - lastTurnEndTime(agent), idleForMs, 'harness: wrong idle age at load')
        assert.ok(fx.routesLive(), `routes not served\n${fx.diagnostics()}`)
        await fx.advanceTo(t0, USER_IDLE_MS)
        await expectNotPrepared(fx, agent, { when: 'load + 290 s (no full timer either)' })
        await expectNeverPrepared(fx, agent, `${label}, long after load`)
        assertNoCrash(fx)
      })
    }
  })

  describe('[BVA] other idleSeconds values', () => {
    test('[BVA] idleSeconds 1 (minimum): elapsed 999 ms → prepared at load + 1 ms', async (t) => {
      await expectRemainingTimer(t, { idleForMs: seconds(1) - ONE_MS, remainingMs: ONE_MS, config: { idleSeconds: 1 } })
    })

    test('[BVA] idleSeconds 1 (minimum): elapsed exactly 1000 ms → skipped', async (t) => {
      const { fx, agents: [agent] } = await startWithExisting(t, [{ idleForMs: seconds(1) }], { config: { idleSeconds: 1 } })
      await expectNeverPrepared(fx, agent, 'idleSeconds 1, elapsed 1 s')
      assertNoCrash(fx)
    })

    test('[BVA] default idleSeconds (300, empty config): elapsed 299 s → prepared at load + 1 s', async (t) => {
      const idleMs = seconds(EXPECTED_DEFAULTS.idleSeconds)
      await expectRemainingTimer(t, { idleForMs: idleMs - seconds(1), remainingMs: seconds(1), config: {} })
    })

    test('[BVA] default idleSeconds (300, empty config): elapsed exactly 300 s → skipped; elapsed 290 s is NOT expired under 300', async (t) => {
      const idleMs = seconds(EXPECTED_DEFAULTS.idleSeconds)
      const { fx, agents: [expired, fresh], t0 } = await startWithExisting(t, [{ idleForMs: idleMs }, { idleForMs: USER_IDLE_MS }], { config: {} })
      await fx.advanceTo(t0, idleMs - USER_IDLE_MS)
      await expectPrepared(fx, fresh, { when: 'elapsed 290 s under idleSeconds 300 → 10 s remaining' })
      assert.equal(fx.llm.calls[0].sessionId, fresh.id, `wrong session summarized\n${fx.diagnostics()}`)
      await fx.advance(LONG_AFTER_MS)
      await expectNotPrepared(fx, expired, { when: 'elapsed exactly 300 s', calls: 1 })
      assertNoCrash(fx)
    })
  })

  describe('[EP] which turn/end counts', () => {
    test('[EP] no turn/end event at all (a turn was started but never ended) → skipped at start-up, no LLM call', async (t) => {
      const { fx, agents: [agent] } = await startWithExisting(t, [{ historyTurns: 1, noTurnEnd: true }])
      assert.equal(eventsOfType(agent, TURN_END_EVENT).length, 0, 'harness: the session has a turn/end')
      await expectNeverPrepared(fx, agent, 'no turn/end at start-up')
      assertNoCrash(fx)
    })

    test('[EP] empty session (no events at all) → skipped at start-up, no LLM call', async (t) => {
      const { fx, agents: [agent] } = await startWithExisting(t, [{ historyTurns: 0, tokens: undefined }])
      await expectNeverPrepared(fx, agent, 'empty session at start-up')
      assertNoCrash(fx)
    })

    test('[EP] the LAST turn/end counts: an hours-old earlier turn/end, last one 100 s old → prepared at load + 190 s', async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG, loadPlugin: false, agentsService: AGENTS_SERVICE.fake })
      const agent = await fx.createAgent()
      await fx.advance(seconds(3 * 3600))
      fx.appendTurn(agent, { tokens: REACHED })
      const lastEnd = lastTurnEndTime(agent)
      await fx.advance(MID_WAIT_MS)
      const t0 = fx.now()
      await fx.loadPlugin(USER_CONFIG)
      const live = snapshot(agent)
      await fx.advanceTo(lastEnd, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'last turn/end + 289.999 s' })
      await fx.advanceTo(lastEnd, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: 'last turn/end + 290 s', live })
      assert.equal(fx.llm.calls[0].startedAt - t0, USER_IDLE_MS - MID_WAIT_MS, 'remaining time not measured from the last turn/end')
      assertNoCrash(fx)
    })

    test('[EP] a later non-turn/end event (turn/start) does not move "idle since": last turn/end 300 s old → skipped', async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG, loadPlugin: false, agentsService: AGENTS_SERVICE.fake })
      const agent = await fx.createAgent({ lastTurnTokens: REACHED })
      await fx.advance(USER_IDLE_MS + seconds(10))
      agent.session.append('turn/start', { turn: agent.turn })
      await fx.settle()
      await fx.loadPlugin(USER_CONFIG)
      await expectNeverPrepared(fx, agent, 'last turn/end 300 s old, a later turn/start only')
      assertNoCrash(fx)
    })
  })

  describe('[DT] start-up decision table: idle age × eligibility (idle, user, completed, no background, reached)', () => {
    // Expired / no-turn-end rows never reach the eligibility check; fresh rows
    // apply the usual rules when the remaining-time timer fires (at load + 190 s).
    const FRESH = MID_WAIT_MS
    const EXPIRED = USER_IDLE_MS
    const rules = [
      ['D1 fresh + all eligible → prepared at the remaining time', { idleForMs: FRESH }, true],
      ['D2 fresh + subagent → not prepared', { idleForMs: FRESH, origin: SUBAGENT_ORIGIN }, false],
      ['D3 fresh + latest turn aborted → not prepared', { idleForMs: FRESH, reason: TURN_END.aborted }, false],
      ['D4 fresh + background job at fire → not prepared', { idleForMs: FRESH, background: BACKGROUND.job }, false],
      ['D5 fresh + background subagent at fire → not prepared', { idleForMs: FRESH, background: BACKGROUND.subagent }, false],
      ['D6 fresh + threshold − 1 → not prepared', { idleForMs: FRESH, tokens: BELOW }, false],
      ['D7 fresh + running at load → not armed', { idleForMs: FRESH, running: true }, false],
      ['D8 expired + all eligible → skipped', { idleForMs: EXPIRED }, false],
      ['D9 expired + subagent → skipped', { idleForMs: EXPIRED, origin: SUBAGENT_ORIGIN }, false],
      ['D10 expired + running at load → not armed', { idleForMs: EXPIRED, running: true }, false],
      ['D11 no turn/end + otherwise eligible → skipped', { noTurnEnd: true, historyTurns: 1 }, false],
    ]
    for (const [label, spec, prepared] of rules) {
      test(`[DT] ${label}`, async (t) => {
        const { fx, agents: [agent], t0 } = await startWithExisting(t, [spec])
        const live = snapshot(agent)
        await fx.advanceTo(t0, USER_IDLE_MS - FRESH)
        if (prepared) await expectPrepared(fx, agent, { when: label, live })
        else await expectNeverPrepared(fx, agent, label)
        assertNoCrash(fx)
      })
    }
  })

  describe('[ST] transitions after a start-up decision', () => {
    test('[ST] expired-skipped → running → new turn → idle (agent/status) → full 290 s from the idle edge → prepared; apply reuses it', async (t) => {
      const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs: seconds(3600) }])
      await fx.advanceTo(t0, MID_WAIT_MS)
      await expectNotPrepared(fx, agent, { when: 'skipped at load' })
      const idleAt = await fx.finishTurn(agent, { tokens: REACHED })
      const live = snapshot(agent)
      await fx.advanceTo(idleAt, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'new idle edge + 289.999 s' })
      await fx.advanceTo(idleAt, USER_IDLE_MS)
      const frame = await expectPrepared(fx, agent, { when: 'new idle edge + 290 s', live })
      assert.equal(fx.llm.calls[0].startedAt - idleAt, USER_IDLE_MS, 'not a full delay from the idle edge')
      const liveSeq = agent.session.seq
      const response = await fx.apply(agent.id)
      assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply' })
      assertNoCrash(fx)
    })

    test('[ST] expired-skipped → running → idle WITHOUT a new turn/end (agent/status unchanged) → armed with the full delay → prepared', async (t) => {
      const { fx, agents: [agent] } = await startWithExisting(t, [{ idleForMs: seconds(3600) }])
      agent.setStatus(STATUS.running)
      await fx.settle()
      agent.setStatus(STATUS.idle)
      await fx.settle()
      const idleAt = fx.now()
      await fx.advanceTo(idleAt, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'agent/status idle + 289.999 s' })
      await fx.advanceTo(idleAt, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: 'agent/status idle + 290 s' })
      assertNoCrash(fx)
    })

    test('[ST] no-turn/end-skipped → turn ends → idle → prepared at idle edge + 290 s', async (t) => {
      const { fx, agents: [agent] } = await startWithExisting(t, [{ historyTurns: 1, noTurnEnd: true }])
      await fx.advance(LONG_AFTER_MS)
      const idleAt = await fx.finishTurn(agent, { tokens: REACHED })
      await fx.advanceTo(idleAt, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'idle edge + 289.999 s' })
      await fx.advanceTo(idleAt, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: 'idle edge + 290 s' })
      assertNoCrash(fx)
    })

    test('[ST] remaining-time armed → running before it fires → nothing, ever', async (t) => {
      const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs: MID_WAIT_MS }])
      await fx.advanceTo(t0, seconds(100))
      agent.setStatus(STATUS.running)
      await fx.advance(LONG_AFTER_MS)
      await expectNotPrepared(fx, agent, { when: 'woken before the remaining time' })
      assertNoCrash(fx)
    })

    test('[ST] remaining-time armed → running → idle again: no preparation at the remaining time; full 290 s from the new idle edge', async (t) => {
      const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs: MID_WAIT_MS }])
      await fx.advanceTo(t0, seconds(10))
      const idleAt = await fx.finishTurn(agent, { tokens: REACHED })
      await fx.advanceTo(t0, USER_IDLE_MS - MID_WAIT_MS)
      await expectNotPrepared(fx, agent, { when: 'original remaining time (timer must be gone)' })
      await fx.advanceTo(idleAt, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'new idle edge + 289.999 s' })
      await fx.advanceTo(idleAt, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: 'new idle edge + 290 s' })
      assertNoCrash(fx)
    })

    test('[ST] remaining-time armed but busy at fire (status running, no event) → not prepared', async (t) => {
      const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs: MID_WAIT_MS }])
      agent.setStatusSilently(STATUS.running)
      await fx.advanceTo(t0, USER_IDLE_MS - MID_WAIT_MS)
      await fx.advance(LONG_AFTER_MS)
      await fx.settle(EXTRA_DRAIN_ROUNDS)
      assert.equal(fx.llm.started, 0, `prepared for an agent running at fire time\n${fx.diagnostics()}`)
      assertNoCrash(fx)
    })

    test('[ST] busy at load with an old turn/end → not armed; later idle via agent/status → full delay → prepared', async (t) => {
      const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs: seconds(3600), running: true }])
      await fx.advanceTo(t0, USER_IDLE_MS)
      await expectNotPrepared(fx, agent, { when: 'running since load' })
      const idleAt = await fx.finishTurn(agent, { tokens: REACHED })
      await fx.advanceTo(idleAt, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'idle edge + 289.999 s' })
      await fx.advanceTo(idleAt, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: 'idle edge + 290 s' })
      assertNoCrash(fx)
    })

    test('[ST] agent/created after load with an hours-old turn/end still arms the FULL delay (unchanged) → prepared at creation + 290 s', async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG, agentsService: AGENTS_SERVICE.fake })
      const agent = await fx.createAgent({ lastTurnTokens: REACHED, ageMs: seconds(3 * 3600) })
      const createdAt = fx.now()
      assert.ok(createdAt - lastTurnEndTime(agent) >= seconds(3 * 3600), 'harness: turn/end not aged')
      await fx.advanceTo(createdAt, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'created + 289.999 s' })
      await fx.advanceTo(createdAt, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: 'created + 290 s' })
      assertNoCrash(fx)
    })

    test('[ST] agent/created after load with a 100 s-old turn/end still arms the FULL delay (not the remaining 190 s)', async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG, agentsService: AGENTS_SERVICE.fake })
      const agent = await fx.createAgent({ lastTurnTokens: REACHED, ageMs: MID_WAIT_MS })
      const createdAt = fx.now()
      await fx.advanceTo(createdAt, USER_IDLE_MS - ONE_MS)
      await expectNotPrepared(fx, agent, { when: 'created + 289.999 s (past the would-be remaining time)' })
      await fx.advanceTo(createdAt, USER_IDLE_MS)
      await expectPrepared(fx, agent, { when: 'created + 290 s' })
      assertNoCrash(fx)
    })
  })

  test('[EP] several agents at load: fresh ones prepared at their own remaining time, expired / no-turn/end / subagent / busy never', async (t) => {
    const specs = [
      { idleForMs: 0 },
      { idleForMs: MID_WAIT_MS },
      { idleForMs: USER_IDLE_MS },
      { idleForMs: seconds(3600) },
      { historyTurns: 1, noTurnEnd: true },
      { idleForMs: MID_WAIT_MS, origin: SUBAGENT_ORIGIN },
      { idleForMs: MID_WAIT_MS, running: true },
    ]
    const { fx, agents, t0 } = await startWithExisting(t, specs)
    const [full, mid, ...never] = agents
    await fx.advanceTo(t0, USER_IDLE_MS - MID_WAIT_MS)
    await expectPrepared(fx, mid, { when: 'mid agent at load + 190 s' })
    assert.equal(fx.llm.calls[0].sessionId, mid.id, `first summarized session\n${fx.diagnostics()}`)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectPrepared(fx, full, { when: 'fresh agent at load + 290 s', calls: 2 })
    await fx.advance(LONG_AFTER_MS)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.deepEqual(fx.llm.calls.map((call) => call.sessionId), [mid.id, full.id], `summarized sessions\n${fx.diagnostics()}`)
    assert.deepEqual(
      fx.llm.calls.map((call) => call.startedAt - t0),
      [USER_IDLE_MS - MID_WAIT_MS, USER_IDLE_MS],
      'preparation instants relative to load',
    )
    for (const agent of never) assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, `${agent.id} (never)`)
    assertNoCrash(fx)
  })

  test('[EP] no agents service at all + an expired idle session → loads, serves routes, nothing prepared', async (t) => {
    const { fx, agents: [agent] } = await startWithExisting(t, [{ idleForMs: seconds(3600) }], { agentsService: AGENTS_SERVICE.none })
    assert.ok(fx.routesLive(), `routes not served\n${fx.diagnostics()}`)
    await expectNeverPrepared(fx, agent, 'no agents service')
    assertNoCrash(fx)
  })

  test('[SYS] real DSH AgentRegistry: elapsed 289 s → prepared at load + 1 s; apply reuses it', async (t) => {
    await expectRemainingTimer(t, { idleForMs: USER_IDLE_MS - seconds(1), remainingMs: seconds(1), agentsService: AGENTS_SERVICE.real })
  })

  test('[SYS] real DSH AgentRegistry: elapsed exactly 290 s → skipped', async (t) => {
    const { fx, agents: [agent] } = await startWithExisting(t, [{ idleForMs: USER_IDLE_MS }], { agentsService: AGENTS_SERVICE.real })
    await expectNeverPrepared(fx, agent, 'real registry, expired')
    assertNoCrash(fx)
  })

  test('[ST][SYS] reload: first instance armed at load, unloaded at 100 s, idle continues past 290 s, reload → skipped', async (t) => {
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{}])
    await fx.advanceTo(t0, MID_WAIT_MS)
    await fx.unloadPlugin()
    await fx.advanceTo(t0, USER_IDLE_MS + seconds(1))
    await fx.loadPlugin(USER_CONFIG)
    await expectNeverPrepared(fx, agent, 'reloaded after the idle time passed')
    assertNoCrash(fx)
  })

  test('[ST][SYS] real clock, idleSeconds 2, real registry: idle 1 s before load → prepared ~1 s after load (well before a full 2 s); apply reuses it', async (t) => {
    const idleSeconds = 2
    const { fx, agents: [agent], t0 } = await startWithExisting(t, [{ idleForMs: seconds(1) }], {
      agentsService: AGENTS_SERVICE.real,
      config: { idleSeconds },
      mockTimers: false,
    })
    const idleSince = lastTurnEndTime(agent)
    const frame = await expectPrepared(fx, agent, { when: 'real clock, remaining time' })
    const startedAt = fx.llm.calls[0].startedAt
    assert.ok(startedAt - idleSince >= seconds(idleSeconds), `prepared ${startedAt - idleSince} ms after the last turn/end (< idleSeconds)`)
    assert.ok(startedAt - t0 < seconds(idleSeconds) - REAL_EARLY_MS / 2, `prepared ${startedAt - t0} ms after load: a full delay, not the remaining time`)
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply' })
    assertNoCrash(fx)
  })

  test('[ST][SYS] real clock, idleSeconds 1, real registry: idle 1.2 s before load → expired: no call after 2 s', async (t) => {
    const { fx, agents: [agent] } = await startWithExisting(t, [{ idleForMs: seconds(1.2) }], {
      agentsService: AGENTS_SERVICE.real,
      config: REAL_CONFIG,
      mockTimers: false,
    })
    await fx.advance(seconds(2))
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.equal(fx.llm.invocations, 0, `expired session reached the LLM\n${fx.diagnostics()}`)
    assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, 'state after 2 s')
    assertNoCrash(fx)
  })
})

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

describe('BUTTON/STATE — POST /api/idle-compact/apply request validation', () => {
  // [EP]/[BVA] over the body: every invalid class answers 400 bad-body and
  // leaves the session and the prepared result untouched.
  const badBodies = [
    ['[EP] malformed JSON', '{"sessionId":'],
    ['[BVA] empty body', ''],
    ['[EP] JSON null', 'null'],
    ['[EP] JSON array', '[]'],
    ['[EP] JSON array holding a valid object', '[{"sessionId":"session-1"}]'],
    ['[EP] JSON number', '42'],
    ['[EP] JSON string', '"session-1"'],
    ['[EP] JSON boolean', 'true'],
    ['[EP] object without sessionId', '{}'],
    ['[EP] sessionId is a number', '{"sessionId":42}'],
    ['[EP] sessionId is null', '{"sessionId":null}'],
    ['[EP] sessionId is an array', '{"sessionId":["session-1"]}'],
    ['[EP] sessionId is an object', '{"sessionId":{"id":"session-1"}}'],
    ['[BVA] sessionId is the empty string', '{"sessionId":""}'],
  ]
  for (const [label, body] of badBodies) {
    test(`${label} → 400 {ok:false, code:'bad-body'}; prepared result kept`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG })
      const { agent } = await preparedAgent(fx)
      const liveSeq = agent.session.seq
      const response = await fx.post(body)
      assertCodeResponse(fx, response, HTTP.badRequest, APPLY_CODES.badBody, `body ${JSON.stringify(body)}`)
      assert.equal(agent.session.seq, liveSeq, 'a refused apply changed the session')
      assertPreparedFrame(fx, await fx.state(agent.id), 'state after a bad body')
    })
  }

  test('[BVA] sessionId of a single character that names no session → 404 (non-empty is not bad-body)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    await preparedAgent(fx)
    assertCodeResponse(fx, await fx.post('{"sessionId":"x"}'), HTTP.notFound, APPLY_CODES.noSession, 'sessionId "x"')
  })

  test('[EP] unknown sessionId → 404 {ok:false, code:\'no-session\'}', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    assertCodeResponse(fx, await fx.apply(UNKNOWN_SESSION_ID), HTTP.notFound, APPLY_CODES.noSession, 'unknown session')
    assertPreparedFrame(fx, await fx.state(agent.id), 'the prepared session after an apply for another id')
  })

  test("[EP] known session, nothing prepared → 409 {ok:false, code:'not-prepared'}", async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    await fx.finishTurn(agent, { tokens: REACHED })
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertNotPreparedResponse(fx, agent, response, liveSeq, 'before the idle time')
    assert.equal(fx.llm.invocations, 0)
  })

  // The content-type header is no longer checked: any (or none) is accepted with a valid JSON body.
  const contentTypes = [
    ['[EP] application/json; charset=utf-8', MEDIA.jsonWithCharset],
    ['[EP] text/plain', MEDIA.text],
    ['[EP] no content-type header', null],
  ]
  for (const [label, contentType] of contentTypes) {
    test(`${label} with a valid body → applied (content-type is not checked)`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG })
      const { agent, frame } = await preparedAgent(fx)
      const liveSeq = agent.session.seq
      const response = await fx.post(JSON.stringify({ sessionId: agent.id }), contentType)
      assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: label })
    })
  }

  test('[EP] extra body fields are ignored → applied', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    const liveSeq = agent.session.seq
    const response = await fx.post(JSON.stringify({ sessionId: agent.id, extra: true }))
    assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, when: 'extra fields' })
  })

  // DSH, not the plugin, answers an undeclared method; the plugin must not be reached.
  const undeclared = [
    ['GET on apply', ENDPOINT.apply, 'GET'],
    ['PUT on apply', ENDPOINT.apply, 'PUT'],
    ['POST on events', ENDPOINT.events, 'POST'],
    ['DELETE on events', ENDPOINT.events, 'DELETE'],
  ]
  for (const [label, path, method] of undeclared) {
    test(`[DT] ${label}: method not declared by the route → DSH answers 404; the plugin is not called`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG })
      const { agent } = await preparedAgent(fx)
      const invocations = fx.connection.invocations
      const liveSeq = agent.session.seq
      const body = method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify({ sessionId: agent.id })
      const response = await fx.request(`${path}?sessionId=${agent.id}`, { method, body })
      assert.equal(response.status, HTTP.notFound)
      assert.equal(fx.connection.invocations, invocations, 'the plugin route was invoked for an undeclared method')
      assert.equal(agent.session.seq, liveSeq)
    })
  }
})

describe('BUTTON/STATE — apply outcomes: decision table over the apply attempt', () => {
  test("[DT] apply already in progress for the session → second request 409 {ok:false, code:'applying'}; first completes", async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    const liveSeq = agent.session.seq
    agent.holdMaintenance()
    const firstPromise = fx.apply(agent.id)
    await fx.until(() => agent.maintenanceRuns === 1)
    const second = await fx.apply(agent.id)
    assertCodeResponse(fx, second, HTTP.conflict, APPLY_CODES.applying, 'second apply while the first runs')
    agent.releaseMaintenance()
    const first = await firstPromise
    assertApplied(fx, agent, { response: first, frame, liveSeq, invocationsBefore: 1, when: 'first apply' })
  })

  test('[ST] watchers see applying:true during an apply, then {"prepared":false} after it', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    agent.holdMaintenance()
    const pending = fx.apply(agent.id)
    const sawApplying = await fx.until(() => client.last?.applying === true)
    assert.ok(sawApplying, `no applying:true frame while the apply ran: ${client.text}\n${fx.diagnostics()}`)
    assert.deepEqual(client.last, { ...frame, applying: true }, 'the applying frame should keep items/tokens')
    const midState = await fx.state(agent.id)
    assert.deepEqual(midState, { ...frame, applying: true }, 'a new subscriber during the apply should see applying:true')
    agent.releaseMaintenance()
    assert.equal((await pending).status, HTTP.ok)
    await fx.until(() => client.last?.prepared === false)
    assert.deepEqual(client.last, FALSE_FRAME, `stream after the apply: ${client.text}`)
  })

  test("[DT] /compact command not available (commands.execute → undefined) → 200 {ok:false, code:'command-unavailable'}", async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    await fx.removeCompactCommand()
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertCodeResponse(fx, response, HTTP.ok, APPLY_CODES.commandUnavailable, 'no /compact command')
    assert.equal(agent.session.seq, liveSeq, 'events were appended although no command ran')
    assert.equal(fx.llm.invocations, 1, 'an LLM call was made without a command')
  })

  test('[DT] command ran but reported an error → 200 {ok:false, result:{kind:"error",…}}; prepared result gone; watchers get not-prepared', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    agent.refuseMaintenance = true
    const response = await fx.apply(agent.id)
    assert.equal(response.status, HTTP.ok, `${response.status} ${response.text}\n${fx.diagnostics()}`)
    assert.equal(response.json?.ok, false, response.text)
    assert.equal(response.json?.result?.kind, 'error', response.text)
    assert.equal(typeof response.json?.result?.text, 'string', response.text)
    assert.equal(response.headers['cache-control'], NO_STORE, 'cache-control')
    await fx.until(() => client.last?.prepared === false)
    assert.deepEqual(client.last, FALSE_FRAME, `stream after a failed command: ${client.text}`)
    agent.refuseMaintenance = false
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply after a failed command')
  })

  test("[DT] unexpected error while applying → 500 {ok:false, code:'failed', message:<error text>}", async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const message = 'commands exploded for the test'
    fx.breakCommands(message)
    const response = await fx.apply(agent.id)
    assertCodeResponse(fx, response, HTTP.serverError, APPLY_CODES.failed, 'commands.execute threw', { message })
    assert.deepEqual(fx.handlerErrors, [], 'the route rejected instead of answering 500')
  })
})

describe('BUTTON/STATE — apply runs the real /compact from the stored result', () => {
  test('[ST][SYS] idle → prepared → apply: 200 result matches the state, /compact events in the live session, no adapter call, state → prepared:false', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    const liveSeq = agent.session.seq
    const nodesBefore = agent.session.surface.nodes.length
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, { response, frame, liveSeq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply' })
    assert.ok(agent.session.surface.nodes.length < nodesBefore, 'the surface did not shrink')
    await fx.until(() => client.last?.prepared === false)
    assert.deepEqual(client.last, FALSE_FRAME, `stream after apply: ${client.text}`)
    for (const pushed of client.frames) assertFrameShape(fx, pushed, 'stream frame during apply')
    assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, 'state after apply')
    assertNoCrash(fx)
  })

  test('[ST] two applies sent together → exactly one compaction in the session, no adapter call (derived from one-shot apply)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const liveSeq = agent.session.seq
    const responses = await Promise.all([fx.apply(agent.id), fx.apply(agent.id)])
    const statuses = responses.map((response) => response.status)
    const summaries = eventsSince(agent, liveSeq).filter((event) => event.type === SUMMARY_EVENT)
    assert.equal(summaries.length, 1, `concurrent applies produced ${summaries.length} compactions (statuses ${statuses})\n${fx.diagnostics()}`)
    assert.equal(statuses.filter((status) => status === HTTP.ok).length, 1, `statuses ${statuses}: ${responses.map((r) => r.text).join(' | ')}`)
    assert.equal(fx.llm.invocations, 1, `concurrent applies reached the adapter\n${fx.diagnostics()}`)
  })

  test('[ST] applied → apply again → 409 not-prepared (one-shot)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    const liveSeq = agent.session.seq
    assertApplied(fx, agent, { response: await fx.apply(agent.id), frame, liveSeq, invocationsBefore: 1, when: 'first apply' })
    const afterFirst = agent.session.seq
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), afterFirst, 'second apply')
    assert.equal(fx.llm.invocations, 1)
  })

  test('[ST] applied → running → idle at the threshold again → prepared again (2nd call) → apply uses the 2nd stored summary', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    const firstSeq = agent.session.seq
    assertApplied(fx, agent, { response: await fx.apply(agent.id), frame, liveSeq: firstSeq, invocationsBefore: 1, when: 'first apply' })
    const t1 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t1, USER_IDLE_MS)
    const second = await expectPrepared(fx, agent, { when: 'second idle cycle', calls: 2, live })
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, {
      response,
      frame: second,
      liveSeq: live.seq,
      invocationsBefore: 2,
      expectedSummaryText: fx.llm.calls[1].text,
      when: 'second apply',
    })
  })

  test('[ST][SYS] real clock, idleSeconds 1: not prepared at 0.5 s; prepared after 1 s; apply → compacted from the stored result', async (t) => {
    const fx = await Fixture.create(t, { config: REAL_CONFIG, mockTimers: false })
    const agent = await fx.createAgent()
    const t0 = performance.now()
    await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advance(Math.max(0, REAL_EARLY_MS - (performance.now() - t0)))
    assert.equal(fx.llm.started, 0, `summarization started before the idle time\n${fx.diagnostics()}`)
    assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, 'prepared before the idle time')
    const frame = await expectPrepared(fx, agent, { when: 'real clock after 1 s', live })
    assert.ok(fx.llm.calls[0].startedAt - t0 >= seconds(REAL_IDLE_SECONDS) - ONE_MS * 5, `summarization started ${fx.llm.calls[0].startedAt - t0} ms after idle`)
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, { response, frame, liveSeq: live.seq, invocationsBefore: 1, expectedSummaryText: fx.llm.calls[0].text, when: 'apply' })
    assertNoCrash(fx)
  })
})

// ---------------------------------------------------------------------------
// Staleness and lifecycle (state transitions)
// ---------------------------------------------------------------------------

describe('STALENESS — prepared state is dropped', () => {
  test('[ST] prepared → running (user continued): stream pushes {"prepared":false}; apply → 409; no events, no extra call', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    agent.setStatus(STATUS.running)
    await fx.until(() => client.last?.prepared === false)
    assert.deepEqual(client.last, FALSE_FRAME, `stream after running: ${client.text}\n${fx.diagnostics()}`)
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply while running')
    assert.equal(fx.llm.invocations, 1)
  })

  test('[ST] prepared → running → idle (turn ended without new history): not prepared until a fresh idle time elapses', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    agent.setStatus(STATUS.running)
    await fx.settle()
    agent.setStatus(STATUS.idle)
    await fx.settle()
    const t1 = fx.now()
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply right after returning to idle')
    await fx.advanceTo(t1, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'second idle + 289.999 s', calls: 1 })
  })

  test('[ST] prepared → model-visible surface event appended while idle (no status change): stream pushes {"prepared":false}; apply → 409', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    fx.appendSurfaceMessage(agent)
    await fx.until(() => client.last?.prepared === false)
    assert.deepEqual(client.last, FALSE_FRAME, `stream after a surface change: ${client.text}\n${fx.diagnostics()}`)
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply after a surface change')
    assert.equal(fx.llm.invocations, 1)
  })

  test('[ST] prepared → user types /compact (history replaced outside the plugin) → state dropped; apply → 409', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const execution = await fx.typeCommand(agent, COMPACT_COMMAND.line)
    assert.equal(execution?.result?.kind, 'success', JSON.stringify(execution))
    const frame = await fx.pollState(agent.id, (candidate) => candidate?.prepared === false)
    assert.deepEqual(frame, FALSE_FRAME, `state after a user /compact\n${fx.diagnostics()}`)
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply after a user /compact')
  })

  // DSH 0.3.0 summarizes on the route that last answered, so a header naming another model
  // no longer changes the request; the header's tool schemas still do, without touching the
  // model-visible history.
  test('[EP][optional] request differs at apply time (tools changed while idle): a real call is made, or not-prepared — the stale summary is never applied', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    agent.session.append('request/header', { header: { config: { ...MODEL }, tools: [LATE_TOOL] }, reason: 'change' })
    await fx.settle()
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    t.diagnostic(`apply after a tools change answered ${response.status} ${response.text}`)
    if (response.status === HTTP.conflict) {
      assertNotPreparedResponse(fx, agent, response, liveSeq, 'apply after a tools change')
      return
    }
    assert.equal(response.status, HTTP.ok, `unexpected ${response.status} ${response.text}\n${fx.diagnostics()}`)
    assert.equal(response.json?.result?.kind, 'success', response.text)
    const fallback = fx.llm.calls.slice(1)
    assert.equal(fallback.length, 1, `expected exactly one fallback adapter call, got ${fallback.length}\n${fx.diagnostics()}`)
    assert.deepEqual(fallback[0].options.tools, [LATE_TOOL], 'fallback call did not use the changed tools')
    const [summary] = eventsSince(agent, liveSeq).filter((event) => event.type === SUMMARY_EVENT)
    assert.equal(summary.data.summary.map((block) => block.text).join(''), fallback[0].text, 'the stale prepared summary was applied')
  })
})

describe('STATE TRANSITIONS — while the preparation request is in flight', () => {
  /** Idle at the threshold, fire, and hold the summarization stream open. */
  async function preparing(fx) {
    const agent = await fx.createAgent()
    fx.llm.hold()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    assert.ok(await fx.until(() => fx.llm.started === 1), `preparation did not start\n${fx.diagnostics()}`)
    return { agent, live }
  }

  test('[ST] preparing (request in flight) → state still {"prepared":false}; apply → 409; live session untouched', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, live } = await preparing(fx)
    assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, 'prepared before the summarization finished')
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), live.seq, 'apply while preparing')
    fx.llm.release()
    await expectPrepared(fx, agent, { when: 'after the summarization finished', live })
  })

  test('[ST] preparing → running (user continued) → result discarded: stays {"prepared":false}; apply → 409', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparing(fx)
    agent.setStatus(STATUS.running)
    await fx.settle()
    fx.llm.release()
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, `a preparation started before the user continued became prepared\n${fx.diagnostics()}`)
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply after running')
  })

  test('[ST] preparing → model-visible surface event appended → result discarded: stays {"prepared":false}; apply → 409', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparing(fx)
    fx.appendSurfaceMessage(agent)
    fx.llm.release()
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.deepEqual(await fx.state(agent.id), FALSE_FRAME, `a preparation of outdated history became prepared\n${fx.diagnostics()}`)
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply after a surface change')
  })
})

describe('STATE TRANSITIONS — idle timer and lifecycle', () => {
  test('[ST] idle → running before fire → nothing prepared, ever', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    await fx.advanceTo(t0, MID_WAIT_MS)
    agent.setStatus(STATUS.running)
    await fx.advance(LONG_AFTER_MS)
    await expectNotPrepared(fx, agent, { when: 'running since idle + 100 s' })
  })

  test('[ST][BVA] idle → running at 289.999 s → nothing at 290 s or later', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    agent.setStatus(STATUS.running)
    await fx.advance(LONG_AFTER_MS)
    await expectNotPrepared(fx, agent, { when: 'running from 289.999 s' })
  })

  test('[ST][BVA] idle → running → idle again: a fresh full 290 s timer from the second idle edge', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    await fx.advanceTo(t0, MID_WAIT_MS)
    const t1 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await expectNotPrepared(fx, agent, { when: 'first idle + 290 s (re-armed at the second idle)' })
    await fx.advanceTo(t1, USER_IDLE_MS - ONE_MS)
    await expectNotPrepared(fx, agent, { when: 'second idle + 289.999 s' })
    await fx.advanceTo(t1, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'second idle + 290 s', live })
  })

  test('[ST] busy at fire time → logs and skips; the next idle edge re-arms and prepares', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    agent.setStatusSilently(STATUS.running)
    await fx.advanceTo(t0, USER_IDLE_MS - ONE_MS)
    const logsBeforeFire = fx.logs.length
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.ok(fx.logs.length > logsBeforeFire, `no log line when the timer fired on a busy agent\n${fx.diagnostics()}`)
    assert.equal(fx.llm.started, 0, `prepared on a busy agent\n${fx.diagnostics()}`)
    agent.setStatus(STATUS.idle)
    await fx.settle()
    const t1 = fx.now()
    const live = snapshot(agent)
    await fx.advanceTo(t1, USER_IDLE_MS)
    await expectPrepared(fx, agent, { when: 'after the next idle edge', live })
  })

  test('[ST] duplicate idle notifications while waiting → still exactly one preparation', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, MID_WAIT_MS)
    agent.dispatch.emit('agent/status', { status: STATUS.idle })
    await fx.advance(LONG_AFTER_MS)
    await expectPrepared(fx, agent, { when: 'long after duplicate idle notifications', live })
  })

  test('[ST] idle → plugin unload before fire → nothing prepared; route removed', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    await fx.advanceTo(t0, MID_WAIT_MS)
    await fx.unloadPlugin()
    assert.equal(fx.routesLive(), false, `route still registered after unload\n${fx.diagnostics()}`)
    await fx.advance(LONG_AFTER_MS)
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.equal(fx.llm.started, 0, `a timer survived unload\n${fx.diagnostics()}`)
    assertNoCrash(fx)
  })

  test('[ST] unload while the preparation request is in flight → the request is cancelled; nothing survives a reload', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    fx.llm.hold()
    await idleAndFire(fx, agent)
    assert.ok(await fx.until(() => fx.llm.started === 1), `preparation did not start\n${fx.diagnostics()}`)
    const [call] = fx.llm.calls
    let disposed = false
    const disposal = fx.plugin.dispose().then(() => void (disposed = true))
    await fx.until(() => disposed && call.signal?.aborted === true)
    const abortedOnUnload = call.signal?.aborted === true
    fx.llm.release()
    await disposal
    await fx.settle(EXTRA_DRAIN_ROUNDS)
    assert.ok(abortedOnUnload, `the in-flight summarization request was not cancelled by unload (signal ${call.signal ? 'not aborted' : 'absent'})\n${fx.diagnostics()}`)
    await fx.loadPlugin(USER_CONFIG)
    await expectNotPrepared(fx, agent, { when: 'after unload + reload', calls: 1 })
    assertNoCrash(fx)
  })

  test('[ST] unload → reload → next idle prepares exactly once (no leftover listeners or timers)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const agent = await fx.createAgent()
    await fx.unloadPlugin()
    await fx.loadPlugin(USER_CONFIG)
    assert.deepEqual([...fx.connection.routes.keys()].sort(), [ENDPOINT.apply, ENDPOINT.events].sort(), `routes after reload\n${fx.diagnostics()}`)
    const t0 = await fx.finishTurn(agent, { tokens: REACHED })
    const live = snapshot(agent)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.advance(LONG_AFTER_MS)
    await expectPrepared(fx, agent, { when: 'after reload', live })
  })

  test('[ST][SYS] real clock, idleSeconds 1: prepared → running → stream pushes {"prepared":false}; apply → 409', async (t) => {
    const fx = await Fixture.create(t, { config: REAL_CONFIG, mockTimers: false })
    const agent = await fx.createAgent()
    await fx.finishTurn(agent, { tokens: REACHED })
    await expectPrepared(fx, agent, { when: 'real clock' })
    const client = await fx.openEvents(agent.id)
    await fx.until(() => client.frames.length > 0)
    agent.setStatus(STATUS.running)
    await fx.until(() => client.last?.prepared === false)
    assert.deepEqual(client.last, FALSE_FRAME, `stream after running: ${client.text}`)
    assertNotPreparedResponse(fx, agent, await fx.apply(agent.id), agent.session.seq, 'apply while running')
  })
})

// ---------------------------------------------------------------------------
// Isolation of the llm/stream interception
// ---------------------------------------------------------------------------

describe('ISOLATION — only the plugin’s own apply is answered from the stored result', () => {
  test('[EP] user types /compact while prepared → reaches the real adapter (new summary, call count +1)', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent } = await preparedAgent(fx)
    const liveSeq = agent.session.seq
    const execution = await fx.typeCommand(agent, COMPACT_COMMAND.line)
    assert.equal(execution?.result?.kind, 'success', JSON.stringify(execution))
    assert.equal(fx.llm.invocations, 2, `the user's /compact did not reach the adapter\n${fx.diagnostics()}`)
    const [summary] = eventsSince(agent, liveSeq).filter((event) => event.type === SUMMARY_EVENT)
    assert.equal(summary.data.summary.map((block) => block.text).join(''), fx.llm.calls[1].text, 'the user /compact got the cached summary')
  })

  test('[EP] an identical compaction request for the same session from outside the plugin → reaches the adapter, adapter output returned', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    await preparedAgent(fx)
    const { signal: _signal, ...options } = fx.llm.calls[0].options
    const chunks = await fx.streamFromOutside(options)
    assert.equal(fx.llm.invocations, 2, `the outside compaction request did not reach the adapter\n${fx.diagnostics()}`)
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, fx.llm.calls[1].text, 'the outside request was answered from the stored result')
  })

  test('[ST] prepared → outside compaction request → still prepared; apply is still served from the stored result', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const { agent, frame } = await preparedAgent(fx)
    const { signal: _signal, ...options } = fx.llm.calls[0].options
    await fx.streamFromOutside(options)
    const afterOutside = await fx.state(agent.id)
    assertPreparedFrame(fx, afterOutside, 'after an outside compaction request')
    const liveSeq = agent.session.seq
    const response = await fx.apply(agent.id)
    assertApplied(fx, agent, {
      response,
      frame,
      liveSeq,
      invocationsBefore: 2,
      expectedSummaryText: fx.llm.calls[0].text,
      when: 'apply after an outside request',
    })
  })

  const ordinary = [
    ['no purpose (conversation turn)', undefined],
    ["purpose 'session-title'", PURPOSE.title],
  ]
  for (const [label, purpose] of ordinary) {
    test(`[EP] ordinary request (${label}) for a prepared session → untouched: reaches the adapter, output unchanged`, async (t) => {
      const fx = await Fixture.create(t, { config: USER_CONFIG })
      const { agent } = await preparedAgent(fx)
      const options = {
        ...MODEL,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Next question' }], source: { kind: 'user' } })],
        sessionId: agent.id,
        ...(purpose === undefined ? {} : { purpose }),
      }
      const chunks = await fx.streamFromOutside(options)
      assert.equal(fx.llm.invocations, 2, `the ordinary request did not reach the adapter\n${fx.diagnostics()}`)
      assert.equal(fx.llm.calls[1].options.purpose, purpose, 'purpose was changed')
      assert.equal(fx.llm.calls[1].options.messages, options.messages, 'messages were replaced')
      const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
      assert.equal(text, fx.llm.calls[1].text, 'ordinary output altered')
      assert.equal(chunks.at(-1)?.type, 'finish')
    })
  }

  test('[EP] compaction request for ANOTHER session while one is prepared → reaches the adapter', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    await preparedAgent(fx)
    const other = await fx.createAgent()
    await fx.finishTurn(other, { tokens: REACHED })
    const liveSeq = other.session.seq
    const execution = await fx.typeCommand(other, COMPACT_COMMAND.line)
    assert.equal(execution?.result?.kind, 'success', JSON.stringify(execution))
    assert.equal(fx.llm.invocations, 2, `the other session's /compact did not reach the adapter\n${fx.diagnostics()}`)
    const [summary] = eventsSince(other, liveSeq).filter((event) => event.type === SUMMARY_EVENT)
    assert.equal(summary.data.summary.map((block) => block.text).join(''), fx.llm.calls[1].text)
  })
})

// ---------------------------------------------------------------------------
// Session independence
// ---------------------------------------------------------------------------

describe('[EP] session independence', () => {
  test('[EP] two sessions due together → each prepared; one goes running → only it is dropped; the other applies', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const first = await fx.createAgent()
    const second = await fx.createAgent()
    const t0 = await fx.finishTurn(first, { tokens: REACHED })
    await fx.finishTurn(second, { tokens: REACHED })
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.until(() => fx.llm.started >= 2)
    const secondFrame = await fx.pollState(second.id, (frame) => frame?.prepared === true)
    assertPreparedFrame(fx, await fx.pollState(first.id, (frame) => frame?.prepared === true), 'first session')
    assertPreparedFrame(fx, secondFrame, 'second session')
    assert.equal(fx.llm.compactionCalls().length, 2, fx.diagnostics())
    first.setStatus(STATUS.running)
    await fx.settle()
    assert.deepEqual(await fx.state(first.id), FALSE_FRAME, 'first session not dropped')
    assertPreparedFrame(fx, await fx.state(second.id), 'second session after the first went running')
    const secondSeq = second.session.seq
    const response = await fx.apply(second.id)
    assertApplied(fx, second, { response, frame: secondFrame, liveSeq: secondSeq, invocationsBefore: 2, when: 'apply second' })
  })

  test('[EP] a subagent idling alongside a user session: only the user session is prepared', async (t) => {
    const fx = await Fixture.create(t, { config: USER_CONFIG })
    const user = await fx.createAgent()
    const child = await fx.createAgent({ origin: SUBAGENT_ORIGIN })
    const t0 = await fx.finishTurn(user, { tokens: REACHED })
    await fx.finishTurn(child, { tokens: REACHED })
    const live = snapshot(user)
    await fx.advanceTo(t0, USER_IDLE_MS)
    await fx.advance(LONG_AFTER_MS)
    await expectPrepared(fx, user, { when: 'user session', live })
    assert.deepEqual(await fx.state(child.id), FALSE_FRAME, 'subagent session prepared')
  })
})
