/**
 * Idle Compact — Host half.
 *
 * When a user-facing agent goes idle, arm a timer. If the user has not woken the agent
 * before it fires, its last turn finished normally, no background job or subagent is
 * running, and the measured context has reached the threshold, the plugin PREPARES a
 * compaction: it runs DSH's own `/compact` summarization once, while the provider's KV
 * cache is still warm, and keeps the result without changing the session. The page then
 * shows an "Apply compaction" bar. Clicking it runs the real `/compact` command; while
 * that runs, the plugin answers its one summarization request with the prepared result,
 * so applying makes no new LLM call and the chat shows the ordinary `/compact` card and
 * "Compacted N history items" reply.
 *
 * A prepared result is valid only for the exact conversation it summarized: any change to
 * the model-visible history discards it, and the replay is used only for a request that is
 * byte-for-byte the one recorded. Otherwise `/compact` simply makes its own fresh call.
 *
 * This file wires the parts together and owns the public exports:
 * - src/idle-scheduler.js — idle timers;
 * - src/prepare.js — eligibility checks and producing the summary on a detached copy;
 * - src/replay.js — recording the summarization request and replaying it on apply;
 * - src/prepared-store.js — what is prepared per session, and its change notifications;
 * - src/http.js — the page's endpoints on DSH's authenticated `/api` channel.
 */
import z from '@deepseek-ai/schemastery'
import { AGENT, APPLY_CODE, API_ROUTES, COMPACTION, DEFAULTS, PLUGIN_NAME, SERVICE } from './src/constants.js'
import { registerRoutes } from './src/http.js'
import { IdleScheduler } from './src/idle-scheduler.js'
import { PreparedStore, surfaceSignature } from './src/prepared-store.js'
import { checkEligible, lastTurnEnd, prepareCompaction, START_SKIP } from './src/prepare.js'
import { RequestReplay } from './src/replay.js'
import { errorText, live } from './src/util.js'

export { APPLY_CODE, API_ROUTES, DEFAULTS }

export const name = PLUGIN_NAME

/**
 * `ctx.timeout()` is a mixin of the `timer` service, and Cordis exposes service mixins
 * only to plugins that declare the service. Undeclared, the idle timer threw
 * "cannot get property "timer" without inject" inside the `agent/status` listener; the
 * agent event dispatcher logs and swallows listener errors, so nothing ever ran.
 * `commands` executes `/compact`, `llm` carries the summarization request and its
 * `llm/stream` interception hook, `sessions` resolves sessions by id and supplies message
 * projections for the detached copy, and `connection` serves the page's endpoints behind
 * DSH's browser login. Without any of them this plugin has no work, so all are required.
 */
export const inject = ['timer', 'commands', 'llm', 'sessions', 'connection']

/**
 * `.volatile()` fields are what the Settings service exposes as an editable form;
 * the client page edits them through `configForms` and the Host reads them live.
 */
export const Config = z.object({
  contextThresholdTokens: z.number().step(1).min(1).default(DEFAULTS.contextThresholdTokens)
    .description('Prepare a compaction only when the session context has reached this many tokens.').volatile(),
  idleSeconds: z.number().step(1).min(1).default(DEFAULTS.idleSeconds)
    .description('Seconds without a user reply before a compaction is prepared.').volatile(),
})

export function apply(ctx, config) {
  const logger = ctx.logger(name)
  const lookup = (sessionId) => ctx.sessions.get(sessionId)
  const store = new PreparedStore(lookup)
  const replay = new RequestReplay(logger)
  /** Cleanups run when the plugin unloads, in registration order. */
  const cleanups = []
  /** Applies in flight, aborted when the plugin unloads. */
  const applying = new Set()

  /** Prepare a compaction for an agent whose idle delay elapsed, if it qualifies. */
  const onIdle = async (agent, signal) => {
    const session = agent.session
    try {
      const threshold = live(config.contextThresholdTokens, DEFAULTS.contextThresholdTokens)
      const check = await checkEligible(ctx, agent, threshold, () => store.current(session) !== undefined)
      if (check.skip !== undefined) {
        logger.info('session %s: idle compaction skipped (%s)', agent.id, check.skip)
        return
      }
      logger.info('session %s idle with ~%d tokens (>= %d); preparing compaction', agent.id, check.tokens, threshold)
      const entry = await prepareCompaction(ctx, replay, agent, check.compaction, signal)
      if (entry === undefined) logger.info('session %s: nothing compactable', agent.id)
      // The user may have resumed while the summary was produced; keep only a still-current result.
      else if (signal.aborted || agent.status !== AGENT.statusIdle || entry.signature !== surfaceSignature(session)) logger.info('session %s changed while preparing; discarded', agent.id)
      else {
        store.set(session, entry)
        logger.info('session %s: compaction prepared (%d items, ~%d tokens)', agent.id, entry.items, entry.tokens)
      }
    } catch (error) {
      if (!signal.aborted) logger.warn('session %s: idle compaction was not prepared: %s', agent.id, errorText(error))
    }
  }

  const scheduler = new IdleScheduler(ctx, () => live(config.idleSeconds, DEFAULTS.idleSeconds), onIdle)

  /** Apply the prepared compaction through the real `/compact` command. */
  const applyPrepared = async (session) => {
    const entry = store.current(session)
    if (entry === undefined) return { ok: false, code: APPLY_CODE.notPrepared }
    if (store.isApplying(session)) return { ok: false, code: APPLY_CODE.applying }
    const controller = new AbortController()
    applying.add(controller)
    store.beginApply(session)
    try {
      const execution = await replay.replay(entry, () => ctx.commands.execute(entry.agent, COMPACTION.commandLine, COMPACTION.noAttachments, controller.signal))
      if (execution === undefined) return { ok: false, code: APPLY_CODE.commandUnavailable }
      return { ok: execution.result.kind === COMPACTION.resultSuccess, result: execution.result }
    } finally {
      applying.delete(controller)
      store.endApply(session)
    }
  }

  ctx.on('llm/stream', (options, next) => replay.intercept(options, next))

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === AGENT.statusIdle) { scheduler.arm(agent); return }
    scheduler.disarm(agent)
    // The conversation is moving on; a prepared summary would be stale.
    store.drop(agent.session)
  })

  // An agent starts life idle and DSH reports no status change for it: a session resumed
  // after a restart, or reopened later, would otherwise never arm a timer until its next
  // turn. Arm it here too; if it is woken right away, `agent/status` disarms it again.
  // Serial listener: return immediately so agent creation is not delayed.
  ctx.on('agent/created', ({ agent }) => {
    if (agent.status === AGENT.statusIdle) scheduler.arm(agent)
  })

  // The same gap after a reload: a plugin update or profile recomposition restarts this
  // plugin while sessions already wait idle, and neither event above fires for them.
  // Only sessions idle for less than the idle delay are armed, for the rest of it: the
  // delay is the plugin's stand-in for the provider's KV-cache lifetime (the user's rule),
  // so a session idle longer has a cold cache and preparing it would pay full input price.
  // A session with no finished turn has no idle start to measure, so it is skipped too.
  for (const agent of ctx.get(SERVICE.agents)?.list() ?? []) {
    if (agent.status !== AGENT.statusIdle) continue
    const idleSinceMs = lastTurnEnd(agent.session)?.time
    if (idleSinceMs === undefined) continue
    const elapsedMs = Math.max(0, Date.now() - idleSinceMs)
    if (elapsedMs < scheduler.delayMs()) scheduler.arm(agent, elapsedMs)
    else logger.info('session %s: idle compaction skipped (%s)', agent.id, START_SKIP.cacheExpired)
  }

  // History changed without a turn (another plugin's message, a rewind): drop the summary.
  ctx.on('session/event', (session) => store.revalidate(session))

  ctx.on('agent/disposed', ({ agent }) => {
    scheduler.disarm(agent)
    store.drop(agent.session)
  })

  registerRoutes(ctx, { store, lookup, applyPrepared, onDispose: (cleanup) => cleanups.push(cleanup) })

  ctx.effect(() => () => {
    scheduler.disarmAll()
    for (const controller of applying) controller.abort()
    applying.clear()
    for (const cleanup of cleanups) cleanup()
  }, 'idle-compact: lifecycle')
}
