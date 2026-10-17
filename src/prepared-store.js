/**
 * The one owner of "what is prepared for which session". It holds each session's
 * prepared entry and apply flag, decides when an entry has gone stale, and tells the
 * page's open event streams whenever a session's state changes.
 */

/**
 * Model-visible history identity. Surface nodes change only by append (length) or
 * replacement (content generation), so log-only events — including the `command/run`
 * and `compaction/start` that applying itself writes — leave it unchanged.
 * @param session - live DSH session.
 * @returns opaque signature of what the model would see.
 */
export function surfaceSignature(session) {
  return `${session.surface.contentGeneration}:${session.surface.nodes.length}`
}

/**
 * @typedef {object} PreparedEntry
 * @property {object} agent - agent whose `/compact` will be run on apply.
 * @property {string} key - identity of the recorded summarization request.
 * @property {unknown[]} chunks - recorded response stream chunks.
 * @property {string} signature - `surfaceSignature` when the summary was produced.
 * @property {number} items - history items the summary replaces.
 * @property {number} tokens - approximate tokens the summary replaces.
 */

/**
 * @typedef {{ prepared: false } | { prepared: true, items: number, tokens: number, applying: boolean }} PreparedState
 * The page-facing state of one session (sent on each event-stream frame).
 */

const NOT_PREPARED = Object.freeze({ prepared: false })

export class PreparedStore {
  /** session -> PreparedEntry; weak, so a disposed session's entry goes with it */
  #entries = new WeakMap()
  /** sessions applying their prepared compaction right now */
  #applying = new WeakSet()
  /** sessionId -> listeners of open event streams */
  #watchers = new Map()
  #lookup

  /** @param lookup - resolve a session id to its live session, or undefined. */
  constructor(lookup) {
    this.#lookup = lookup
  }

  /**
   * The page-facing state for a session id; unknown ids are simply not prepared.
   * @param sessionId - session id from the page.
   * @returns {PreparedState}
   */
  stateOf(sessionId) {
    const session = this.#lookup(sessionId)
    const entry = session === undefined ? undefined : this.#entries.get(session)
    return entry === undefined
      ? NOT_PREPARED
      : { prepared: true, items: entry.items, tokens: entry.tokens, applying: this.#applying.has(session) }
  }

  /**
   * The prepared entry for a session, dropped if the visible history changed since.
   * @returns {PreparedEntry | undefined}
   */
  current(session) {
    const entry = this.#entries.get(session)
    if (entry === undefined || entry.signature === surfaceSignature(session)) return entry
    this.drop(session)
    return undefined
  }

  /** Store a freshly prepared entry and notify watchers. */
  set(session, entry) {
    this.#entries.set(session, entry)
    this.#publish(session)
  }

  /** Discard a session's entry, if any, and notify watchers. */
  drop(session) {
    if (this.#entries.delete(session)) this.#publish(session)
  }

  /** Re-check staleness after a log append, except while applying writes its own events. */
  revalidate(session) {
    if (this.#entries.has(session) && !this.#applying.has(session)) this.current(session)
  }

  isApplying(session) {
    return this.#applying.has(session)
  }

  /** Mark the session as applying; watchers see `applying: true`. */
  beginApply(session) {
    this.#applying.add(session)
    this.#publish(session)
  }

  /** An apply attempt consumes the entry whatever its outcome. */
  endApply(session) {
    this.#applying.delete(session)
    this.#entries.delete(session)
    this.#publish(session)
  }

  /**
   * Follow a session's state. The listener receives the current state at once and again
   * after every change, until the returned disposer runs.
   * @param sessionId - session id from the page.
   * @param listener - receives each PreparedState.
   * @returns disposer.
   */
  watch(sessionId, listener) {
    const session = this.#lookup(sessionId)
    if (session !== undefined) this.current(session)
    const listeners = this.#watchers.get(sessionId) ?? new Set()
    listeners.add(listener)
    this.#watchers.set(sessionId, listeners)
    listener(this.stateOf(sessionId))
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && this.#watchers.get(sessionId) === listeners) this.#watchers.delete(sessionId)
    }
  }

  #publish(session) {
    const listeners = this.#watchers.get(session.id)
    if (listeners === undefined) return
    const state = this.stateOf(session.id)
    for (const listener of listeners) listener(state)
  }
}
