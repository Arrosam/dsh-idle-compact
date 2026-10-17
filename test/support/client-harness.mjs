/**
 * Black-box harness for the browser half (client.js).
 *
 * REAL: React 18 + react-dom (client root, act), DSH's
 * `@deepseek-ai/dsh-client-ui-primitives` (Button, SettingsForm,
 * SettingsValueField, SettingsFormModel, settingsNumberField), and a jsdom
 * document. The real primitives are used because the settings form's staging
 * and save behaviour lives there; a stand-in would test our own copy.
 *
 * FAKE: the client plugin context (`effect`, `slots`, `locale`,
 * `configForms`), the Host settings scope behind `configForms.get`,
 * `EventSource`, and `fetch`.
 *
 * Machine-specific inputs (absolute paths, overridable):
 * - IDLE_COMPACT_PRIMITIVES: the primitives' lib/index.js. The copy under
 *   the DSH runtime directory cannot load in Node (its dependencies such as
 *   shiki and katex are bundled into the web app, not installed there), so a
 *   pnpm install of the same package with its dependencies is used.
 * - IDLE_COMPACT_JSDOM: a jsdom package directory.
 * React and react-dom are resolved FROM the primitives package so that the
 * plugin and the primitives share one React instance (two copies would break
 * hooks).
 *
 * CSS-module imports of the primitives are stubbed by support/loader-hooks.mjs
 * (registered by run.mjs) so that each class name maps to itself, e.g. the
 * real Button renders class "button primary sm".
 *
 * @module client-harness
 */
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PRIMITIVES_FILE =
  process.env.IDLE_COMPACT_PRIMITIVES ??
  '/Volumes/SSD1/GitHub/dsh-plugin-subscriptions/node_modules/.pnpm/@deepseek-ai+dsh-client-ui-primitives@0.2.1-rc.2_@deepseek-ai+cordis@4.0.5_@types+react@18.3.31/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/index.js'
const JSDOM_DIR = process.env.IDLE_COMPACT_JSDOM ?? '/Volumes/SSD1/GitHub/Hydrogen-LLM-proxy/node_modules/jsdom'
const CLIENT_FILE = fileURLToPath(new URL('../../client.js', import.meta.url))

export const PLUGIN_ID = 'dsh-idle-compact'
export const PRIMITIVES_ID = '@deepseek-ai/dsh-client-ui-primitives'
export const LOCALE_NS = 'idleCompact'
export const CONFIG_NAMESPACE = 'idle-compact'
export const CLIENT_INJECT = Object.freeze(['slots', 'locale', 'configForms'])
export const SLOT = Object.freeze({
  config: Object.freeze({ name: 'plugins.bundle.config', key: 'dsh-idle-compact', locale: LOCALE_NS }),
  dock: Object.freeze({ name: 'conversation.input.dock', id: 'idle-compact-apply', order: 20, locale: LOCALE_NS }),
})
export const FIELDS = Object.freeze({ threshold: 'contextThresholdTokens', idle: 'idleSeconds' })
/** The page the GUI is served from; a non-root path proves URLs are resolved against document.baseURI. */
export const BASE_URL = 'http://127.0.0.1:54937/gui/'
export const EVENTS_PATH = 'api/idle-compact/events'
export const APPLY_PATH = 'api/idle-compact/apply'
export const TEXT = Object.freeze({
  ready: (items, tokens) => `A compaction of ${items} history items (~${tokens} tokens) is ready.`,
  apply: 'Apply compaction',
  applying: 'Compacting\u2026',
  failed: 'Compaction did not apply.',
})
export const ERROR_VISIBLE_MS = 6000
/** setImmediate turns per flush (setImmediate is never mocked; React's scheduler uses it in Node). */
const FLUSH_ROUNDS = 10

const primitivesRequire = createRequire(PRIMITIVES_FILE)
const { JSDOM } = createRequire(import.meta.url)(JSDOM_DIR)

/** One jsdom page; installed as the Node globals that client.js and react-dom read. */
function installDom() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: BASE_URL, pretendToBeVisual: true })
  const { window } = dom
  // jsdom keeps its own timer implementation; route window timers through the
  // Node globals so node:test mock timers control both spellings.
  window.setTimeout = (...args) => globalThis.setTimeout(...args)
  window.clearTimeout = (...args) => globalThis.clearTimeout(...args)
  window.setInterval = (...args) => globalThis.setInterval(...args)
  window.clearInterval = (...args) => globalThis.clearInterval(...args)
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'getComputedStyle', 'CSSStyleSheet']) {
    Object.defineProperty(globalThis, key, { value: key === 'window' ? window : window[key], configurable: true, writable: true })
  }
  return dom
}

// react-dom decides at module load whether a DOM exists, so a page must exist first.
installDom()
globalThis.IS_REACT_ACT_ENVIRONMENT = true
export const React = primitivesRequire('react')
const ReactDOMClient = primitivesRequire('react-dom/client')
export const primitives = await import(pathToFileURL(PRIMITIVES_FILE).href)
const act = React.act ?? React.unstable_act

const immediate = () => new Promise((resolve) => setImmediate(resolve))
export async function flush(rounds = FLUSH_ROUNDS) {
  for (let round = 0; round < rounds; round++) await immediate()
}

// ---------------------------------------------------------------------------
// EventSource / fetch fakes
// ---------------------------------------------------------------------------

export class FakeEventSource {
  static instances = []
  readyState = 0
  closed = false
  listeners = new Map()
  onmessage = null
  onerror = null
  onopen = null

  constructor(url, init) {
    this.url = String(url)
    this.init = init
    FakeEventSource.instances.push(this)
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(listener)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  dispatch(type, event) {
    const handler = this[`on${type}`]
    if (typeof handler === 'function') handler.call(this, event)
    for (const listener of this.listeners.get(type) ?? []) {
      if (typeof listener === 'function') listener.call(this, event)
      else listener.handleEvent(event)
    }
  }

  /** Deliver one SSE `data:` frame as the browser would (a MessageEvent with string data). */
  frame(state) {
    const event = new window.MessageEvent('message', { data: typeof state === 'string' ? state : JSON.stringify(state) })
    this.dispatch('message', event)
  }

  close() {
    this.closed = true
    this.readyState = 2
  }
}

/** fetch stand-in: every call is recorded and stays pending until the test answers it. */
export class FakeFetch {
  calls = []

  fetch = (input, init = {}) => {
    const pending = Promise.withResolvers()
    const call = {
      url: String(input instanceof Request ? input.url : input),
      method: (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase(),
      headers: new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined)),
      body: init.body,
      resolve: pending.resolve,
      reject: pending.reject,
    }
    this.calls.push(call)
    return pending.promise
  }

  get last() {
    return this.calls.at(-1)
  }
}

export const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

// ---------------------------------------------------------------------------
// Fake Host settings scope (the `configForms.get('idle-compact')` form)
// ---------------------------------------------------------------------------

/**
 * Snapshot shape per SettingsFormModel's contract: `value` is the effective
 * section (user over base), `user` the user layer, `base` the composition
 * layer. `accept(ops)` is the Host's validator: true lands the write.
 */
export class FakeScope {
  listeners = new Set()
  mutations = []
  revision = 1

  constructor({ base = {}, user = {}, status = 'ready', writable = true, accept = () => true } = {}) {
    this.base = { ...base }
    this.user = { ...user }
    this.status = status
    this.writable = writable
    this.accept = accept
    this.snapshot = this.build()
  }

  build() {
    return Object.freeze({
      status: this.status,
      writable: this.writable,
      revision: this.revision,
      base: { ...this.base },
      user: { ...this.user },
      value: { ...this.base, ...this.user },
    })
  }

  getSnapshot = () => this.snapshot

  subscribe = (listener) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish() {
    this.revision += 1
    this.snapshot = this.build()
    for (const listener of [...this.listeners]) listener()
  }

  mutate = async (ops, revision) => {
    this.mutations.push({ ops: structuredClone(ops), revision })
    if (!this.accept(ops)) return false
    for (const op of ops) {
      const [field] = op.path
      if (op.op === 'set') this.user[field] = op.value
      else if (op.op === 'unset') delete this.user[field]
    }
    this.publish()
    return true
  }
}

// ---------------------------------------------------------------------------
// Fake client plugin context
// ---------------------------------------------------------------------------

export class FakeClientContext {
  effects = []
  effectDepth = 0
  /** Every slots.inject call: { name, insideEffect, registeredInside }. */
  injections = []
  /** Live slot entries: { options, component, injectedAs }. */
  entries = []
  localeRegistrations = []
  boundNamespaces = []
  activeLocale = 'en'
  served = new Set()
  servedWatchers = new Set()
  whileServedCalls = []
  scopes = new Map()
  disposed = false

  constructor({ scope } = {}) {
    this.defaultScope = scope ?? new FakeScope()
    const self = this
    let currentInjection
    this.slots = {
      inject(name, factory) {
        const record = { name, insideEffect: self.effectDepth > 0, registeredInside: [] }
        self.injections.push(record)
        const previous = currentInjection
        currentInjection = record
        let dispose
        try {
          dispose = factory()
        } finally {
          currentInjection = previous
        }
        return () => {
          if (typeof dispose === 'function') dispose()
        }
      },
      register(options, component) {
        const entry = { options, component, injectedAs: currentInjection?.name }
        currentInjection?.registeredInside.push(options?.name)
        self.entries.push(entry)
        return () => {
          const at = self.entries.indexOf(entry)
          if (at !== -1) self.entries.splice(at, 1)
        }
      },
    }
    this.locale = {
      register(ns, localeOrDicts, dict) {
        const dicts = typeof localeOrDicts === 'string' ? { [localeOrDicts]: dict } : { ...localeOrDicts }
        const record = { ns, dicts, live: true }
        self.localeRegistrations.push(record)
        return () => {
          record.live = false
        }
      },
      bind(ns) {
        self.boundNamespaces.push(ns)
        return (key, params) => self.translate(ns, key, params)
      },
    }
    this.configForms = {
      get(entryId) {
        if (!self.scopes.has(entryId)) self.scopes.set(entryId, entryId === CONFIG_NAMESPACE ? self.defaultScope : new FakeScope())
        return self.scopes.get(entryId)
      },
      whileServed(namespaces, register) {
        const watcher = { namespaces, register, off: undefined, ended: false }
        self.whileServedCalls.push(watcher)
        self.servedWatchers.add(watcher)
        self.syncServed()
        return () => {
          watcher.ended = true
          self.servedWatchers.delete(watcher)
          watcher.off?.()
          watcher.off = undefined
        }
      },
    }
  }

  /** Mirrors DSH's translate: active locale, then 'en'; `{name}` parameters; the key when missing. */
  translate(ns, key, params) {
    const live = this.localeRegistrations.filter((record) => record.live && record.ns === ns)
    let template
    for (const locale of [this.activeLocale, 'en']) {
      for (const record of live) template ??= record.dicts[locale]?.[key]
    }
    template ??= key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  }

  /** Mirrors configForms.whileServed: register runs while a watched namespace is served. */
  setServed(namespaces) {
    this.served = new Set(namespaces)
    this.syncServed()
  }

  syncServed() {
    for (const watcher of this.servedWatchers) {
      const watched = watcher.namespaces.some((namespace) => this.served.has(namespace))
      if (watched && watcher.off === undefined) watcher.off = watcher.register(new Set(this.served))
      else if (!watched && watcher.off !== undefined) {
        watcher.off()
        watcher.off = undefined
      }
    }
  }

  /** Cordis-like effect: the callback returns a disposer (or a generator yielding disposers). */
  effect(callback) {
    this.effectDepth += 1
    let result
    try {
      result = callback()
    } finally {
      this.effectDepth -= 1
    }
    const disposers = []
    if (typeof result === 'function') disposers.push(result)
    else if (result && typeof result.next === 'function') {
      for (const yielded of result) if (typeof yielded === 'function') disposers.push(yielded)
    }
    const record = { disposers }
    this.effects.push(record)
    return () => {
      for (const dispose of disposers.reverse()) dispose()
      disposers.length = 0
    }
  }

  /** Dispose the plugin context: every effect's disposers, newest first. */
  async dispose() {
    this.disposed = true
    for (const record of [...this.effects].reverse()) {
      for (const dispose of record.disposers.reverse()) await dispose()
      record.disposers.length = 0
    }
  }

  entry(slotName) {
    return this.entries.find((entry) => entry.options?.name === slotName)
  }
}

// ---------------------------------------------------------------------------
// Loading client.js and mounting components
// ---------------------------------------------------------------------------

/** client.js source, read once; executed fresh per test as a classic script. */
const CLIENT_SOURCE = fs.readFileSync(CLIENT_FILE, 'utf8')

/**
 * A fresh page with client.js loaded the way DSH's module loader does: the
 * bundle registers `{ id, factory }` on window.__ModuleLoader__, and the
 * factory gets a `require` for host-provided modules.
 */
export class ClientPage {
  events = FakeEventSource
  net = new FakeFetch()
  requires = []
  roots = []

  constructor(t) {
    this.t = t
    this.dom = installDom()
    FakeEventSource.instances = []
    globalThis.EventSource = window.EventSource = FakeEventSource
    globalThis.fetch = window.fetch = this.net.fetch
    t.after(() => this.cleanup())
  }

  static async load(t, options = {}) {
    const page = new ClientPage(t)
    page.loadBundle()
    page.ctx = new FakeClientContext(options)
    if (options.apply !== false) await page.applyPlugin()
    return page
  }

  loadBundle() {
    const loads = []
    window.__ModuleLoader__ = { load: (module) => loads.push(module) }
    vm.runInThisContext(CLIENT_SOURCE, { filename: CLIENT_FILE })
    this.loads = loads
    const [loaded] = loads
    if (loaded === undefined) throw new Error('client.js did not call window.__ModuleLoader__.load')
    this.module = loaded.factory((id) => {
      this.requires.push(id)
      if (id === 'react') return React
      if (id === PRIMITIVES_ID) return primitives
      throw new Error(`client.js required an unexpected host module "${id}"`)
    })
  }

  async applyPlugin() {
    await act(async () => {
      await this.module.apply(this.ctx)
      await flush()
    })
  }

  /** Stylesheet nodes currently in the page head (style or stylesheet link). */
  styleNodes() {
    return [...document.head.querySelectorAll('style, link[rel~="stylesheet"]')]
  }

  /** Mount `Component` with `props` in a fresh container. @returns a handle with rerender/unmount. */
  async mount(Component, props) {
    const container = document.createElement('div')
    document.body.append(container)
    const root = ReactDOMClient.createRoot(container)
    this.roots.push(root)
    await act(async () => {
      root.render(React.createElement(Component, props))
      await flush()
    })
    const handle = {
      container,
      rerender: async (next) => {
        await act(async () => {
          root.render(React.createElement(Component, next))
          await flush()
        })
      },
      unmount: async () => {
        await act(async () => {
          root.unmount()
          await flush()
        })
        const at = this.roots.indexOf(root)
        if (at !== -1) this.roots.splice(at, 1)
      },
    }
    return handle
  }

  /** Run `work` inside act and let effects, promises, and renders settle. */
  async act(work) {
    await act(async () => {
      await work?.()
      await flush()
    })
  }

  async click(element) {
    await this.act(() => {
      element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
    })
  }

  /** Type into a controlled input the way React observes it (native value setter + input event). */
  async type(input, text) {
    await this.act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, text)
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }

  async frame(source, state) {
    await this.act(() => source.frame(state))
  }

  /** Advance the mocked setTimeout clock inside act. */
  async tick(ms) {
    await this.act(() => this.t.mock.timers.tick(ms))
  }

  cleanup() {
    for (const root of this.roots.splice(0)) {
      try {
        act(() => root.unmount())
      } catch {
        // Teardown must not mask the test's own assertion.
      }
    }
    this.dom.window.close()
  }
}

export const eventsUrl = (sessionId) => new URL(`${EVENTS_PATH}?sessionId=${encodeURIComponent(sessionId)}`, BASE_URL).href
export const applyUrl = () => new URL(APPLY_PATH, BASE_URL).href
