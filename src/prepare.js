/**
 * Decide whether an idle session qualifies, and produce its compaction summary without
 * touching the live session.
 */
import { AGENT, BACKGROUND_ACTIVITY_KINDS, COMPACTION, SERVICE, SESSION_ACTIVITY_EVENT, SESSION_EVENT, SESSION_MODE } from './constants.js'
import { surfaceSignature } from './prepared-store.js'

/**
 * Resolve a service as the agent sees it. Compaction is mounted inside each agent
 * preset's isolated group, so the root context alone may not carry it.
 */
function serviceFor(ctx, agent, key) {
  return agent.ctx?.get?.(key)
    ?? ctx.get(SERVICE.agentPresets)?.serviceFor?.(agent, key)
    ?? ctx.get(key)
}

/** The session's latest `turn/end` event, or undefined when no turn has ended yet. */
export function lastTurnEnd(session) {
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type === SESSION_EVENT.turnEnd) return event
  }
  return undefined
}

/** Whether the session's latest turn ended normally (the agent finished, not failed or stopped). */
function lastTurnCompleted(session) {
  return lastTurnEnd(session)?.data.reason?.kind === SESSION_EVENT.turnCompleted
}

/** Whether jobs or subagents still run for this session, per DSH's own activity providers. */
async function hasBackgroundWork(ctx, session) {
  const activity = await ctx.waterfall(SESSION_ACTIVITY_EVENT, { sessionId: session.id }, () => Promise.resolve([]))
  return activity.some((family) => BACKGROUND_ACTIVITY_KINDS.includes(family.kind) && family.items.length > 0)
}

/** Why an idle session was not eligible; `eligible` carries what preparing needs. */
export const SKIP = Object.freeze({
  busy: 'busy',
  turnNotCompleted: 'turn-not-completed',
  backgroundWork: 'background-work',
  servicesUnavailable: 'services-unavailable',
  belowThreshold: 'below-threshold',
  alreadyPrepared: 'already-prepared',
})

/** Why an agent already idle when the plugin starts was not armed. */
export const START_SKIP = Object.freeze({
  cacheExpired: 'cache-expired',
})

/**
 * Check every condition for preparing, in order, and say which one failed.
 * @param ctx - plugin context.
 * @param agent - the idle agent.
 * @param thresholdTokens - context size that must be reached.
 * @param isPrepared - whether a current entry already exists; asked last, because asking
 *   drops an entry that went stale.
 * @returns `{ skip }` naming the first failed condition, or `{ compaction, tokens }`.
 */
export async function checkEligible(ctx, agent, thresholdTokens, isPrepared) {
  if (agent.status !== AGENT.statusIdle) return { skip: SKIP.busy }
  if (!lastTurnCompleted(agent.session)) return { skip: SKIP.turnNotCompleted }
  if (await hasBackgroundWork(ctx, agent.session)) return { skip: SKIP.backgroundWork }
  const meter = serviceFor(ctx, agent, SERVICE.tokenMeter)
  const compaction = serviceFor(ctx, agent, SERVICE.compaction)
  if (meter === undefined || compaction === undefined) return { skip: SKIP.servicesUnavailable }
  const tokens = meter.measure(agent.session).totalTokens
  if (tokens < thresholdTokens) return { skip: SKIP.belowThreshold, tokens }
  if (isPrepared()) return { skip: SKIP.alreadyPrepared, tokens }
  return { compaction, tokens }
}

/**
 * A detached replay of the session's log. DSH's `Session` and session-data classes are
 * reached through the live instances rather than imported, so the copy is built by exactly
 * the runtime that built the session (a profile plugin may otherwise resolve a different
 * dsh-session-store). The data is the live data's class over a `checkSessionLog`-shaped
 * log of the live, already validated header, inherited cut, and a fresh events array the
 * data owns; constructed without a write handle it keeps every event in memory, and its
 * state reads go to the live data's `sessionData` service. The copy enters no store, so
 * appends to it notify no observer and reach no persistence.
 */
function detachedCopy(ctx, session) {
  const live = session.data
  const log = { header: session.header, inheritedEventCount: session.inheritedEventCount, events: [...session.snapshotEvents()] }
  const data = new live.constructor(log, live.service)
  return session.constructor.fromData(data, { mode: SESSION_MODE.create, projections: ctx.sessions.messageProjections })
}

/** The successful compaction a run appended to `session` at or after `fromSeq`, if any. */
function committedSummary(session, fromSeq) {
  let summary
  for (let seq = fromSeq; seq < session.seq; seq += 1) {
    const event = session.eventAt(seq)
    if (event.type === SESSION_EVENT.compactionSummary) summary = event.data
    if (event.type === SESSION_EVENT.compactionEnd) return event.data.error === undefined ? summary : undefined
  }
  return undefined
}

/**
 * Record DSH's `/compact` summarization for this session without committing it. The
 * engine's normal `compactNow` runs against a detached copy: it selects the range, sends
 * the request (recorded by `replay`), and commits only to the copy, which is then
 * discarded. The live session is never written and its agent is never blocked.
 * @returns the PreparedEntry, or undefined when there was nothing to compact.
 */
export async function prepareCompaction(ctx, replay, agent, compaction, signal) {
  const session = agent.session
  const signature = surfaceSignature(session)
  const copy = detachedCopy(ctx, session)
  const fromSeq = copy.seq
  const proxy = {
    session: copy,
    options: agent.options,
    // The copy has no driver to serialize against; run the job under this operation's signal.
    runMaintenance: (job) => job(signal),
  }
  const { recording } = await replay.record(async () => {
    try {
      await compaction.compactNow(proxy, signal)
    } catch (error) {
      // The engine ends with a durability checkpoint (`sessions.flush`) that only a live,
      // persisted session can pass. The summary is committed to the copy before it, so
      // this one failure still leaves a complete result to read below.
      if (error?.code !== COMPACTION.persistenceFailureCode) throw error
    }
  })
  const summary = committedSummary(copy, fromSeq)
  if (summary === undefined || recording.key === undefined) return undefined
  return { agent, key: recording.key, chunks: recording.chunks, signature, items: summary.shadowedSeqs.length, tokens: summary.shadowedTokenCount }
}
