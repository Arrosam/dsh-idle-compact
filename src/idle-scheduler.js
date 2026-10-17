/**
 * One idle timer per user-facing agent, and the abortable preparation it may start.
 * The scheduler knows nothing about compaction: when a timer fires it calls `onIdle`
 * with an AbortSignal that aborts as soon as the agent leaves idle or the plugin unloads.
 */
import { AGENT, MS_PER_SECOND } from './constants.js'

export class IdleScheduler {
  /** agent -> disposer of its pending idle timer */
  #timers = new Map()
  /** agent -> controller of the work its timer started */
  #working = new Map()
  #ctx
  #delaySeconds
  #onIdle

  /**
   * @param ctx - plugin context (provides `timeout`).
   * @param delaySeconds - reads the current idle delay in seconds.
   * @param onIdle - `(agent, signal) => Promise<void>` run when the delay elapses.
   */
  constructor(ctx, delaySeconds, onIdle) {
    this.#ctx = ctx
    this.#delaySeconds = delaySeconds
    this.#onIdle = onIdle
  }

  /** The configured idle delay, in milliseconds. */
  delayMs() {
    return this.#delaySeconds() * MS_PER_SECOND
  }

  /**
   * Start (or restart) the idle timer for an agent that is waiting for the user.
   * @param agent - the idle agent.
   * @param elapsedMs - how long it has already been idle; the timer runs only for the rest
   *   of the delay. Callers ensure it is below `delayMs()`.
   */
  arm(agent, elapsedMs = 0) {
    this.disarm(agent)
    // Subagents never receive a user reply; compacting them would only spend tokens.
    if (agent.session?.header?.origin === AGENT.subagentOrigin) return
    this.#timers.set(agent, this.#ctx.timeout(() => { void this.#fire(agent) }, this.delayMs() - elapsedMs))
  }

  /** Cancel the agent's timer and abort any work it started. */
  disarm(agent) {
    const dispose = this.#timers.get(agent)
    if (dispose !== undefined) { this.#timers.delete(agent); dispose() }
    const controller = this.#working.get(agent)
    if (controller !== undefined) { this.#working.delete(agent); controller.abort() }
  }

  /** Cancel everything; used when the plugin unloads. */
  disarmAll() {
    for (const agent of [...this.#timers.keys(), ...this.#working.keys()]) this.disarm(agent)
  }

  async #fire(agent) {
    this.#timers.delete(agent)
    const controller = new AbortController()
    this.#working.set(agent, controller)
    try {
      await this.#onIdle(agent, controller.signal)
    } finally {
      if (this.#working.get(agent) === controller) this.#working.delete(agent)
    }
  }
}
