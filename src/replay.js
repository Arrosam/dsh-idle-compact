/**
 * Record DSH's summarization request while a compaction is prepared, and answer the
 * identical request from that recording when the user applies it.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { COMPACTION } from './constants.js'

/**
 * Identity of one summarization request: everything the engine sends to the provider.
 * The recorded result is replayed only for a request with this exact identity, which
 * proves `/compact` selected the same history and would have sent the same prompt.
 */
export function requestKey(options) {
  return JSON.stringify([options.provider, options.model, options.maxTokens ?? null, options.tools ?? null, options.toolHistory ?? null, options.messages])
}

/** Pass a stream through while keeping every chunk for later replay. */
async function* recordStream(stream, chunks) {
  for await (const chunk of stream) {
    chunks.push(chunk)
    yield chunk
  }
}

/** Replay recorded chunks as a stream; consumers only iterate it. */
async function* replayStream(chunks) {
  yield* chunks
}

/**
 * Which `llm/stream` calls belong to this plugin. The store follows the async call chain
 * from `compactNow` into the request, so a concurrent request for the same session id
 * (the agent's own turn, a typed `/compact`) is never recorded or answered from cache.
 */
export class RequestReplay {
  #scope = new AsyncLocalStorage()
  #logger

  constructor(logger) {
    this.#logger = logger
  }

  /**
   * Run `operation` while recording its summarization request.
   * @returns the operation's result and the recording (`key` undefined when no request was made).
   */
  async record(operation) {
    const recording = { key: undefined, chunks: [] }
    const result = await this.#scope.run({ recording }, operation)
    return { result, recording }
  }

  /** Run `operation` so its first identical summarization request is answered from `recording`. */
  replay(recording, operation) {
    return this.#scope.run({ replayFrom: recording, replayed: false }, operation)
  }

  /**
   * `llm/stream` waterfall listener. Every request outside this plugin's scope, or not
   * a summarization, passes through untouched; a waterfall listener must always delegate.
   */
  intercept(options, next) {
    const marker = this.#scope.getStore()
    if (marker === undefined || options.purpose !== COMPACTION.requestPurpose) return next()
    const key = requestKey(options)
    if (marker.recording !== undefined) {
      // Keep the LAST request: if the engine's summary-error recovery retries, the retry's
      // response is the one that produced the committed summary.
      marker.recording.key = key
      marker.recording.chunks = []
      return recordStream(next(), marker.recording.chunks)
    }
    // Replay at most once, and only for the identical request. Work the apply schedules
    // (a turn woken when maintenance ends) inherits this async context; its own pressure
    // compaction asks something different, or comes after the replay, and goes to the model.
    if (marker.replayed || marker.replayFrom.key !== key) {
      if (!marker.replayed) this.#logger.info('session %s: compaction request differs from the prepared one; making a fresh call', options.sessionId)
      return next()
    }
    marker.replayed = true
    this.#logger.info('session %s: applying prepared compaction without a new LLM call', options.sessionId)
    return replayStream(marker.replayFrom.chunks)
  }
}
