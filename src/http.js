/**
 * The page's two endpoints, registered as exact routes on DSH's `/api` channel. DSH's
 * connection layer authenticates the browser (login cookie), applies its trusted-host
 * and same-origin fence, caps the JSON body, and only forwards a route's declared
 * methods, so these handlers start from an already-admitted request.
 */
import { APPLY_CODE, API_ROUTES, HTTP_METHOD, HTTP_STATUS, REQUEST_BODY_BUFFERED, RESPONSE_HEADERS, SESSION_ID_PARAM } from './constants.js'
import { errorText } from './util.js'

/** Apply outcomes that mean "not now" rather than a failed attempt. */
const CONFLICT_CODES = new Set([APPLY_CODE.notPrepared, APPLY_CODE.applying])

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: RESPONSE_HEADERS.json })
}

/** One server-sent event frame carrying a JSON payload. */
function sseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

/** The session id an apply body names, or undefined for anything but `{ sessionId: "<non-empty>" }`. */
function sessionIdOf(body) {
  const id = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.sessionId : undefined
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Register both routes.
 * @param ctx - plugin context (needs `connection`).
 * @param deps.store - PreparedStore.
 * @param deps.lookup - session id -> live session.
 * @param deps.applyPrepared - session -> apply outcome.
 * @param deps.onDispose - registers a cleanup for plugin unload.
 */
export function registerRoutes(ctx, { store, lookup, applyPrepared, onDispose }) {
  /** Open event streams, closed when the plugin unloads. */
  const streams = new Set()
  // Each close removes itself from the set.
  onDispose(() => { for (const close of streams) close() })

  const events = (request) => {
    const sessionId = new URL(request.url).searchParams.get(SESSION_ID_PARAM) ?? ''
    const encoder = new TextEncoder()
    let close
    const body = new ReadableStream({
      start(controller) {
        let stopWatching = () => {}
        close = () => {
          if (!streams.delete(close)) return
          stopWatching()
          request.signal.removeEventListener('abort', close)
          try { controller.close() } catch { /* already closed by the reader */ }
        }
        streams.add(close)
        request.signal.addEventListener('abort', close)
        stopWatching = store.watch(sessionId, (state) => controller.enqueue(encoder.encode(sseFrame(state))))
      },
      cancel: () => close(),
    })
    return Promise.resolve(new Response(body, { status: HTTP_STATUS.ok, headers: RESPONSE_HEADERS.eventStream }))
  }

  const apply = async (request) => {
    let body
    try { body = await request.json() } catch { return jsonResponse(HTTP_STATUS.badRequest, { ok: false, code: APPLY_CODE.badBody }) }
    // A well-formed request is an object naming a session; anything else is the caller's
    // mistake (400), distinct from naming a session that does not exist (404).
    const sessionId = sessionIdOf(body)
    if (sessionId === undefined) return jsonResponse(HTTP_STATUS.badRequest, { ok: false, code: APPLY_CODE.badBody })
    const session = lookup(sessionId)
    if (session === undefined) return jsonResponse(HTTP_STATUS.notFound, { ok: false, code: APPLY_CODE.noSession })
    try {
      const outcome = await applyPrepared(session)
      return jsonResponse(CONFLICT_CODES.has(outcome.code) ? HTTP_STATUS.conflict : HTTP_STATUS.ok, outcome)
    } catch (error) {
      return jsonResponse(HTTP_STATUS.internalError, { ok: false, code: APPLY_CODE.failed, message: errorText(error) })
    }
  }

  ctx.effect(() => ctx.connection.fetch.register({ path: API_ROUTES.events, methods: [HTTP_METHOD.get], requestBody: REQUEST_BODY_BUFFERED, fetch: events }), 'idle-compact: events route')
  ctx.effect(() => ctx.connection.fetch.register({ path: API_ROUTES.apply, methods: [HTTP_METHOD.post], requestBody: REQUEST_BODY_BUFFERED, fetch: apply }), 'idle-compact: apply route')
}
