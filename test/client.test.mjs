/**
 * Black-box integration/system tests for the browser half (client.js).
 *
 * client.js runs as DSH loads it (a classic script calling
 * window.__ModuleLoader__.load) against real React 18, react-dom, jsdom and
 * DSH's real dsh-client-ui-primitives; the plugin context, the Host settings
 * scope, EventSource and fetch are fakes (see support/client-harness.mjs).
 *
 * Expected outcomes come from the stated client requirements only. Case
 * names carry their design technique: [EP] Equivalence Partitioning, [BVA]
 * Boundary Value Analysis, [DT] Decision Table, [ST] State Transition,
 * [SYS] the whole plugin lifecycle through its registered slot entries.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLIENT_INJECT,
  CONFIG_NAMESPACE,
  ClientPage,
  ERROR_VISIBLE_MS,
  FIELDS,
  FakeEventSource,
  FakeScope,
  LOCALE_NS,
  PLUGIN_ID,
  PRIMITIVES_ID,
  SLOT,
  TEXT,
  applyUrl,
  eventsUrl,
  jsonResponse,
} from './support/client-harness.mjs'

const SESSION = 'session-abc'
const OTHER_SESSION = 'session-xyz'
const PREPARED = Object.freeze({ prepared: true, items: 11, tokens: 8188, applying: false })
const NOT_PREPARED = Object.freeze({ prepared: false })
const ONE_MS = 1
/** Host-resolved values deliberately unlike the Host defaults, to prove no client-side copy of defaults. */
const BASE = Object.freeze({ [FIELDS.threshold]: 123456, [FIELDS.idle]: 42 })

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const textOf = (container) => container.textContent.replace(/\s+/g, ' ').trim()
const buttonsOf = (container) => [...container.querySelectorAll('button')]
const alertOf = (container) => container.querySelector('[role="alert"]')
/** EventSources whose URL addresses `sessionId` at the events path (compared decoded). */
const sourcesFor = (sessionId) =>
  FakeEventSource.instances.filter((source) => {
    const url = new URL(source.url)
    return url.origin + url.pathname === new URL(eventsUrl(sessionId)).origin + new URL(eventsUrl(sessionId)).pathname && url.searchParams.get('sessionId') === sessionId
  })
const openSources = () => FakeEventSource.instances.filter((source) => !source.closed)

function applyButton(container) {
  const button = buttonsOf(container).find((candidate) => [TEXT.apply, TEXT.applying].includes(textOf(candidate)))
  assert.ok(button, `no Apply button in ${JSON.stringify(container.innerHTML)}`)
  return button
}

/** Mount the dock bar for `sessionId` and return its single EventSource. */
async function mountBar(page, sessionId = SESSION) {
  const entry = page.ctx.entry(SLOT.dock.name)
  assert.ok(entry, `no '${SLOT.dock.name}' slot entry registered`)
  const bar = await page.mount(entry.component, { sessionId })
  return { bar, source: sourcesFor(sessionId).at(-1) }
}

/** A bar showing a prepared compaction. */
async function preparedBar(page, sessionId = SESSION) {
  const { bar, source } = await mountBar(page, sessionId)
  assert.ok(source, `no EventSource opened for ${sessionId}`)
  await page.frame(source, PREPARED)
  return { bar, source }
}

function assertReady(container, frame = PREPARED) {
  const text = textOf(container)
  assert.ok(text.includes(TEXT.ready(frame.items, frame.tokens)), `ready text missing: ${JSON.stringify(text)}`)
  const button = applyButton(container)
  assert.equal(textOf(button), TEXT.apply)
  assert.equal(button.disabled, false, 'the Apply button is disabled while idle')
  return button
}

function assertBusy(container, when) {
  const button = applyButton(container)
  assert.equal(button.disabled, true, `${when}: button not disabled`)
  assert.equal(textOf(button), TEXT.applying, `${when}: button text`)
}

/** Settings page form rendered through the registered config slot entry. */
async function mountSettings(page, props = { view: 'page' }) {
  page.ctx.setServed([CONFIG_NAMESPACE])
  await page.act()
  const entry = page.ctx.entry(SLOT.config.name)
  assert.ok(entry, `no '${SLOT.config.name}' entry while '${CONFIG_NAMESPACE}' is served`)
  return page.mount(entry.component, props)
}

/** The two fields, told apart by the distinct Host values they start with. */
function fieldInputs(container, values = BASE) {
  const inputs = [...container.querySelectorAll('input')]
  const byValue = (value) => inputs.find((input) => input.value === String(value))
  const threshold = byValue(values[FIELDS.threshold])
  const idle = byValue(values[FIELDS.idle])
  assert.ok(threshold && idle, `fields not showing ${JSON.stringify(values)}: ${JSON.stringify(inputs.map((input) => input.value))}`)
  return { threshold, idle, all: inputs }
}

/**
 * The real SettingsForm renders its save control with the CSS-module class
 * `save` (class names map to themselves under the CSS stub); its label text is
 * the plugin's locale string, which the requirements do not fix.
 */
const saveButton = (container) => container.querySelector('button.save')

const statusTexts = (container) => [...container.querySelectorAll('[role="status"]')].map((node) => textOf(node))

// ---------------------------------------------------------------------------
// Bundle and registrations
// ---------------------------------------------------------------------------

describe('CLIENT — bundle loading and registrations', () => {
  test(`[EP] calls __ModuleLoader__.load once with id '${PLUGIN_ID}'; factory returns inject ['slots','locale','configForms'] and apply`, async (t) => {
    const page = await ClientPage.load(t, { apply: false })
    assert.equal(page.loads.length, 1)
    assert.equal(page.loads[0].id, PLUGIN_ID)
    assert.deepEqual([...page.module.inject].sort(), [...CLIENT_INJECT].sort())
    assert.equal(typeof page.module.apply, 'function')
  })

  test("[EP] requires only host modules 'react' and the primitives", async (t) => {
    const page = await ClientPage.load(t)
    assert.ok(page.requires.length > 0, 'nothing required')
    for (const id of page.requires) assert.ok(['react', PRIMITIVES_ID].includes(id), `unexpected require ${id}`)
  })

  test(`[EP] registers '${LOCALE_NS}' dictionaries for en and zh with the same keys; binds '${LOCALE_NS}'`, async (t) => {
    const page = await ClientPage.load(t)
    const records = page.ctx.localeRegistrations.filter((record) => record.ns === LOCALE_NS)
    const dicts = Object.assign({}, ...records.map((record) => record.dicts))
    assert.ok(dicts.en && dicts.zh, `locales registered: ${JSON.stringify(Object.keys(dicts))}`)
    assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort(), 'zh and en keys differ')
    const english = Object.values(dicts.en)
    for (const sentence of [TEXT.apply, TEXT.applying, TEXT.failed]) assert.ok(english.includes(sentence), `en lacks "${sentence}"`)
    assert.ok(english.includes('A compaction of {items} history items (~{tokens} tokens) is ready.'), 'en lacks the ready template')
    assert.ok(page.ctx.boundNamespaces.includes(LOCALE_NS), `bound namespaces ${JSON.stringify(page.ctx.boundNamespaces)}`)
  })

  test(`[EP] apply bar entry: ${JSON.stringify(SLOT.dock)} via slots.inject('${SLOT.dock.name}') inside ctx.effect`, async (t) => {
    const page = await ClientPage.load(t)
    const entry = page.ctx.entry(SLOT.dock.name)
    assert.ok(entry, 'no dock entry')
    for (const [key, value] of Object.entries(SLOT.dock)) assert.equal(entry.options[key], value, `dock option ${key}`)
    assert.equal(entry.injectedAs, SLOT.dock.name, 'registered outside slots.inject for its slot')
    const injection = page.ctx.injections.find((record) => record.name === SLOT.dock.name)
    assert.equal(injection.insideEffect, true, 'slots.inject was not called inside ctx.effect')
  })

  test('[ST] settings entry exists only while configForms serves idle-compact: unserved → none; served → registered; unserved → removed', async (t) => {
    const page = await ClientPage.load(t)
    assert.ok(page.ctx.whileServedCalls.some((call) => call.namespaces.includes(CONFIG_NAMESPACE)), 'whileServed not used for idle-compact')
    assert.equal(page.ctx.entry(SLOT.config.name), undefined, 'registered before the namespace is served')
    page.ctx.setServed([CONFIG_NAMESPACE])
    await page.act()
    const entry = page.ctx.entry(SLOT.config.name)
    assert.ok(entry, 'not registered once served')
    for (const [key, value] of Object.entries(SLOT.config)) assert.equal(entry.options[key], value, `config option ${key}`)
    assert.equal(entry.injectedAs, SLOT.config.name, 'registered outside slots.inject for its slot')
    page.ctx.setServed([])
    await page.act()
    assert.equal(page.ctx.entry(SLOT.config.name), undefined, 'still registered after the namespace stopped being served')
  })

  test('[ST] plugin context disposal removes both slot entries and the locale dictionaries', async (t) => {
    const page = await ClientPage.load(t)
    page.ctx.setServed([CONFIG_NAMESPACE])
    await page.act()
    assert.equal(page.ctx.entries.length, 2, `entries ${JSON.stringify(page.ctx.entries.map((entry) => entry.options))}`)
    await page.ctx.dispose()
    assert.deepEqual(page.ctx.entries.map((entry) => entry.options), [], 'entries left after dispose')
    assert.ok(page.ctx.localeRegistrations.every((record) => !record.live), 'locale dictionaries left after dispose')
  })

  test('[ST] stylesheet: none before apply; exactly one after apply; still one with three bars mounted; none after dispose', async (t) => {
    const page = await ClientPage.load(t, { apply: false })
    const before = page.styleNodes().length
    await page.applyPlugin()
    assert.equal(page.styleNodes().length, before + 1, 'apply did not add exactly one stylesheet')
    const added = page.styleNodes().at(-1)
    for (const id of [SESSION, OTHER_SESSION, 'session-3']) {
      const { source } = await mountBar(page, id)
      await page.frame(source, PREPARED)
    }
    assert.equal(page.styleNodes().length, before + 1, 'rendering bars added stylesheets')
    await page.ctx.dispose()
    assert.equal(page.styleNodes().length, before, 'the stylesheet stayed after dispose')
    assert.equal(added.isConnected, false, 'the added stylesheet node is still in the page')
  })
})

// ---------------------------------------------------------------------------
// Apply bar: event stream subscription
// ---------------------------------------------------------------------------

describe('CLIENT — apply bar: event stream subscription', () => {
  test('[EP] opens one EventSource at document.baseURI + api/idle-compact/events?sessionId=<encoded id>', async (t) => {
    const page = await ClientPage.load(t)
    const id = 'session/with spaces&more'
    await mountBar(page, id)
    assert.equal(FakeEventSource.instances.length, 1)
    // Compared as the Host parses it: '+' and '%20' are the same space to URLSearchParams,
    // so the exact percent-encoding is not observable behaviour.
    const opened = new URL(FakeEventSource.instances[0].url)
    const expected = new URL(eventsUrl(id))
    assert.equal(opened.origin + opened.pathname, expected.origin + expected.pathname, `opened ${opened.href}`)
    assert.deepEqual([...opened.searchParams], [['sessionId', id]], `opened ${opened.href}`)
  })

  const invalidIds = [
    ['[BVA] empty string', ''],
    ['[EP] undefined', undefined],
    ['[EP] number', 42],
    ['[EP] null', null],
  ]
  for (const [label, sessionId] of invalidIds) {
    test(`${label} sessionId → no EventSource and nothing rendered`, async (t) => {
      const page = await ClientPage.load(t)
      const entry = page.ctx.entry(SLOT.dock.name)
      const bar = await page.mount(entry.component, { sessionId })
      assert.equal(FakeEventSource.instances.length, 0, `opened ${JSON.stringify(FakeEventSource.instances.map((s) => s.url))}`)
      assert.equal(bar.container.innerHTML, '', 'rendered something without a session')
    })
  }

  test('[ST] before any frame and on {"prepared":false} → renders nothing (no busy or error state)', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await mountBar(page)
    assert.equal(bar.container.innerHTML, '', 'rendered before the first frame')
    await page.frame(source, NOT_PREPARED)
    assert.equal(bar.container.innerHTML, '', 'rendered while not prepared')
  })

  test('[ST] not prepared → prepared frame → text and an enabled primary small "Apply compaction" button', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await mountBar(page)
    await page.frame(source, NOT_PREPARED)
    await page.frame(source, PREPARED)
    const button = assertReady(bar.container)
    // Real primitives Button: class names come from its CSS module (stubbed to their own names).
    assert.ok(button.classList.contains('primary'), `Button variant: ${button.className}`)
    assert.ok(button.classList.contains('sm'), `Button size: ${button.className}`)
  })

  const counts = [
    ['[BVA] one item, one token', { items: 1, tokens: 1 }],
    ['[EP] typical', { items: 37, tokens: 52000 }],
  ]
  for (const [label, numbers] of counts) {
    test(`${label}: text shows the frame's items and tokens`, async (t) => {
      const page = await ClientPage.load(t)
      const { bar, source } = await mountBar(page)
      const frame = { prepared: true, applying: false, ...numbers }
      await page.frame(source, frame)
      assertReady(bar.container, frame)
    })
  }

  test('[ST] prepared → {"prepared":false} → renders nothing again', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await preparedBar(page)
    await page.frame(source, NOT_PREPARED)
    assert.equal(bar.container.innerHTML, '')
  })

  test('[ST] stream says applying:true (e.g. another tab applying) → button disabled and reads "Compacting…"; back to applying:false → enabled', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await preparedBar(page)
    await page.frame(source, { ...PREPARED, applying: true })
    assertBusy(bar.container, 'stream applying:true')
    await page.frame(source, PREPARED)
    assertReady(bar.container)
  })

  test('[ST] unmount → its EventSource is closed', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await mountBar(page)
    await bar.unmount()
    assert.equal(source.closed, true)
    assert.deepEqual(openSources(), [])
  })

  test('[ST] sessionId changes → old EventSource closed, a new one opened for the new id; old frames no longer shown', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await preparedBar(page)
    await bar.rerender({ sessionId: OTHER_SESSION })
    assert.equal(source.closed, true, 'old stream not closed')
    const next = sourcesFor(OTHER_SESSION)
    assert.equal(next.length, 1, 'no stream for the new id')
    assert.deepEqual(openSources(), next)
    await page.frame(next[0], NOT_PREPARED)
    assert.equal(bar.container.innerHTML, '', 'the old session’s prepared state leaked into the new session')
  })

  test('[ST] sessionId changes to empty → old EventSource closed, none opened', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await preparedBar(page)
    await bar.rerender({ sessionId: '' })
    assert.equal(source.closed, true)
    assert.deepEqual(openSources(), [])
  })

  test('[EP] zh locale active → the bar uses the zh dictionary (text differs from English)', async (t) => {
    const page = await ClientPage.load(t)
    page.ctx.activeLocale = 'zh'
    const { bar } = await preparedBar(page)
    const text = textOf(bar.container)
    assert.ok(text.length > 0, 'nothing rendered')
    assert.ok(!text.includes(TEXT.apply) && !text.includes('is ready'), `English shown under zh: ${text}`)
    assert.ok(text.includes(String(PREPARED.items)) && text.includes(String(PREPARED.tokens)), `zh text lacks the numbers: ${text}`)
  })
})

// ---------------------------------------------------------------------------
// Apply bar: apply request and outcomes
// ---------------------------------------------------------------------------

describe('CLIENT — apply bar: apply request', () => {
  test('[EP] click → POST document.baseURI + api/idle-compact/apply, content-type application/json, body {"sessionId":…}', async (t) => {
    const page = await ClientPage.load(t)
    const { bar } = await preparedBar(page)
    await page.click(applyButton(bar.container))
    assert.equal(page.net.calls.length, 1)
    const call = page.net.last
    assert.equal(call.url, applyUrl())
    assert.equal(call.method, 'POST')
    assert.match(String(call.headers.get('content-type')), /^application\/json/)
    assert.deepEqual(JSON.parse(call.body), { sessionId: SESSION })
  })

  test('[ST] in flight → disabled "Compacting…"; a second click sends nothing; answered → no longer busy', async (t) => {
    const page = await ClientPage.load(t)
    const { bar } = await preparedBar(page)
    await page.click(applyButton(bar.container))
    assertBusy(bar.container, 'request in flight')
    await page.click(applyButton(bar.container))
    assert.equal(page.net.calls.length, 1, 'a second request was sent while one was in flight')
    await page.act(() => page.net.last.resolve(jsonResponse(200, { ok: true, result: { kind: 'success', text: 'Compacted' } })))
    assert.ok(!textOf(bar.container).includes(TEXT.applying), 'still busy after the answer')
  })

  // [DT] response class → error alert?  Rule: alert iff (not ok) AND (no `result`).
  const outcomes = [
    ['200 ok:true with result', () => jsonResponse(200, { ok: true, result: { kind: 'success', text: 'Compacted 11 history items (~8188 tokens).' } }), false],
    ['200 ok:false with result (command ran and failed)', () => jsonResponse(200, { ok: false, result: { kind: 'error', text: 'Compaction cancelled.' } }), false],
    ["200 ok:false code 'command-unavailable' (no result)", () => jsonResponse(200, { ok: false, code: 'command-unavailable' }), true],
    ["400 code 'bad-body'", () => jsonResponse(400, { ok: false, code: 'bad-body' }), true],
    ["404 code 'no-session'", () => jsonResponse(404, { ok: false, code: 'no-session' }), true],
    ["409 code 'not-prepared'", () => jsonResponse(409, { ok: false, code: 'not-prepared' }), true],
    ["409 code 'applying'", () => jsonResponse(409, { ok: false, code: 'applying' }), true],
    ["500 code 'failed'", () => jsonResponse(500, { ok: false, code: 'failed', message: 'boom' }), true],
    ['502 non-JSON body', () => new Response('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }), true],
    ['network error (fetch rejects)', () => new TypeError('Failed to fetch'), true],
  ]
  for (const [label, answer, alerts] of outcomes) {
    test(`[DT] ${label} → ${alerts ? '"Compaction did not apply." alert' : 'no error shown'}`, async (t) => {
      const page = await ClientPage.load(t)
      const { bar } = await preparedBar(page)
      await page.click(applyButton(bar.container))
      const value = answer()
      await page.act(() => (value instanceof Error ? page.net.last.reject(value) : page.net.last.resolve(value)))
      const alert = alertOf(bar.container)
      if (alerts) {
        assert.ok(alert, `no role="alert" after ${label}: ${bar.container.innerHTML}`)
        assert.equal(textOf(alert), TEXT.failed)
      } else {
        assert.equal(alert, null, `an alert after ${label}: ${bar.container.innerHTML}`)
        assert.ok(!textOf(bar.container).includes(TEXT.failed), 'failure text shown')
      }
      assert.ok(!textOf(bar.container).includes(TEXT.applying), 'still busy after the answer')
    })
  }

  test('[BVA][ST] error alert visible at 6 s − 1 ms, gone at exactly 6 s', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const page = await ClientPage.load(t)
    const { bar } = await preparedBar(page)
    await page.click(applyButton(bar.container))
    await page.act(() => page.net.last.resolve(jsonResponse(409, { ok: false, code: 'not-prepared' })))
    assert.ok(alertOf(bar.container), 'no alert after the failure')
    await page.tick(ERROR_VISIBLE_MS - ONE_MS)
    assert.ok(alertOf(bar.container), 'the alert vanished before 6 s')
    await page.tick(ONE_MS)
    assert.equal(alertOf(bar.container), null, 'the alert is still shown at 6 s')
  })

  test('[ST] failure while the stream already says not prepared → the alert is still shown (error state renders)', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await preparedBar(page)
    await page.click(applyButton(bar.container))
    await page.frame(source, NOT_PREPARED)
    await page.act(() => page.net.last.resolve(jsonResponse(409, { ok: false, code: 'not-prepared' })))
    const alert = alertOf(bar.container)
    assert.ok(alert, `no alert: ${bar.container.innerHTML}`)
    assert.equal(textOf(alert), TEXT.failed)
  })

  test('[SYS] success path: click → busy → stream applying:true → ok response → stream {"prepared":false} → nothing rendered, no alert', async (t) => {
    const page = await ClientPage.load(t)
    const { bar, source } = await preparedBar(page)
    await page.click(applyButton(bar.container))
    await page.frame(source, { ...PREPARED, applying: true })
    assertBusy(bar.container, 'applying')
    await page.act(() => page.net.last.resolve(jsonResponse(200, { ok: true, result: { kind: 'success', text: 'Compacted' } })))
    await page.frame(source, NOT_PREPARED)
    assert.equal(bar.container.innerHTML, '', 'something still rendered after a successful apply')
  })
})

// ---------------------------------------------------------------------------
// Settings page form
// ---------------------------------------------------------------------------

describe('CLIENT — settings form (plugins.bundle.config)', () => {
  test("[EP] view 'summary' renders nothing", async (t) => {
    const page = await ClientPage.load(t, { scope: new FakeScope({ base: BASE }) })
    const form = await mountSettings(page, { view: 'summary' })
    assert.equal(form.container.innerHTML, '')
  })

  test('[EP] fields show the Host-resolved effective values (not client-side defaults); Save disabled while clean', async (t) => {
    const page = await ClientPage.load(t, { scope: new FakeScope({ base: BASE }) })
    const form = await mountSettings(page)
    const { all } = fieldInputs(form.container)
    assert.equal(all.length, 2, `inputs ${all.length}`)
    assert.ok(saveButton(form.container), 'no Save button')
    assert.equal(saveButton(form.container).disabled, true, 'Save enabled with nothing staged')
  })

  test('[EP] user override is the effective value shown', async (t) => {
    const scope = new FakeScope({ base: BASE, user: { [FIELDS.idle]: 290 } })
    const page = await ClientPage.load(t, { scope })
    const form = await mountSettings(page)
    fieldInputs(form.container, { ...BASE, [FIELDS.idle]: 290 })
  })

  test('[ST] Host value changes while the form is open (nothing staged) → the field follows', async (t) => {
    const scope = new FakeScope({ base: BASE })
    const page = await ClientPage.load(t, { scope })
    const form = await mountSettings(page)
    await page.act(() => {
      scope.user[FIELDS.threshold] = 777777
      scope.publish()
    })
    fieldInputs(form.container, { ...BASE, [FIELDS.threshold]: 777777 })
  })

  test('[ST] typing stages only (no write); Save writes both edits in ONE mutate call as set ops', async (t) => {
    const scope = new FakeScope({ base: BASE })
    const page = await ClientPage.load(t, { scope })
    const form = await mountSettings(page)
    const { threshold, idle } = fieldInputs(form.container)
    await page.type(threshold, '200000')
    await page.type(idle, '120')
    assert.equal(scope.mutations.length, 0, 'written before Save')
    assert.equal(saveButton(form.container).disabled, false, 'Save disabled with valid staged edits')
    await page.click(saveButton(form.container))
    assert.equal(scope.mutations.length, 1, `mutate calls ${JSON.stringify(scope.mutations)}`)
    const ops = [...scope.mutations[0].ops].sort((a, b) => a.path[0].localeCompare(b.path[0]))
    assert.deepEqual(ops, [
      { op: 'set', path: [FIELDS.threshold], value: 200000 },
      { op: 'set', path: [FIELDS.idle], value: 120 },
    ].sort((a, b) => a.path[0].localeCompare(b.path[0])))
    fieldInputs(form.container, { [FIELDS.threshold]: 200000, [FIELDS.idle]: 120 })
  })

  test('[EP] emptying an overridden field and saving writes an unset op', async (t) => {
    const scope = new FakeScope({ base: BASE, user: { [FIELDS.idle]: 290 } })
    const page = await ClientPage.load(t, { scope })
    const form = await mountSettings(page)
    const { idle } = fieldInputs(form.container, { ...BASE, [FIELDS.idle]: 290 })
    await page.type(idle, '')
    await page.click(saveButton(form.container))
    assert.deepEqual(scope.mutations.map((mutation) => mutation.ops), [[{ op: 'unset', path: [FIELDS.idle] }]])
  })

  // [EP] client-side validity: only "not a number" is the client's call.
  const nonNumbers = [
    ['letters', 'abc'],
    ['number with a unit', '300s'],
    ['two numbers', '1 2'],
  ]
  for (const [label, text] of nonNumbers) {
    test(`[EP] non-number (${label}: "${text}") → field invalid, Save blocked, nothing written`, async (t) => {
      const scope = new FakeScope({ base: BASE })
      const page = await ClientPage.load(t, { scope })
      const form = await mountSettings(page)
      const { idle } = fieldInputs(form.container)
      await page.type(idle, text)
      assert.equal(idle.getAttribute('aria-invalid'), 'true', 'field not marked invalid')
      assert.equal(saveButton(form.container).disabled, true, 'Save enabled with an invalid field')
      await page.click(saveButton(form.container))
      assert.equal(scope.mutations.length, 0)
    })
  }

  test('[ST] invalid → corrected → Save enabled and writes the corrected value', async (t) => {
    const scope = new FakeScope({ base: BASE })
    const page = await ClientPage.load(t, { scope })
    const form = await mountSettings(page)
    const { idle } = fieldInputs(form.container)
    await page.type(idle, 'abc')
    await page.type(idle, '60')
    assert.notEqual(idle.getAttribute('aria-invalid'), 'true')
    await page.click(saveButton(form.container))
    assert.deepEqual(scope.mutations.map((mutation) => mutation.ops), [[{ op: 'set', path: [FIELDS.idle], value: 60 }]])
  })

  // [BVA] around the Host's rule (≥ 1, whole): the client must NOT decide; it sends and the Host refuses.
  const hostRefused = [
    ['[BVA] 0', '0', 0],
    ['[BVA] fractional 1.5', '1.5', 1.5],
    ['[EP] negative -1', '-1', -1],
  ]
  for (const [label, text, value] of hostRefused) {
    test(`${label}: client sends it; Host refuses → save-failed message shown, draft kept`, async (t) => {
      const scope = new FakeScope({ base: BASE, accept: (ops) => ops.every((op) => op.op !== 'set' || (Number.isInteger(op.value) && op.value >= 1)) })
      const page = await ClientPage.load(t, { scope })
      const form = await mountSettings(page)
      const { idle } = fieldInputs(form.container)
      const statusBefore = statusTexts(form.container)
      await page.type(idle, text)
      assert.notEqual(idle.getAttribute('aria-invalid'), 'true', `client judged "${text}" invalid; the Host decides`)
      assert.equal(saveButton(form.container).disabled, false, 'Save blocked client-side')
      await page.click(saveButton(form.container))
      assert.deepEqual(scope.mutations.map((mutation) => mutation.ops), [[{ op: 'set', path: [FIELDS.idle], value }]])
      const statusAfter = statusTexts(form.container).filter((line) => line.length > 0 && !statusBefore.includes(line))
      assert.equal(statusAfter.length, 1, `no save-failed message: ${form.container.innerHTML}`)
      assert.equal(idle.value, text, 'the refused draft was not kept')
    })
  }

  test('[BVA] 1 (the Host minimum) → written and accepted, no failure message', async (t) => {
    const scope = new FakeScope({ base: BASE })
    const page = await ClientPage.load(t, { scope })
    const form = await mountSettings(page)
    const { idle } = fieldInputs(form.container)
    const statusBefore = statusTexts(form.container)
    await page.type(idle, '1')
    await page.click(saveButton(form.container))
    assert.deepEqual(scope.mutations.map((mutation) => mutation.ops), [[{ op: 'set', path: [FIELDS.idle], value: 1 }]])
    assert.deepEqual(statusTexts(form.container), statusBefore)
  })
})
