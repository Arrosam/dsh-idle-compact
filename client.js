/**
 * Idle Compact — browser half.
 *
 * 1. The plugin's settings form on the Plugins page (`plugins.bundle.config`, keyed by
 *    package name), built from DSH's own staged settings form: `SettingsFormModel` holds
 *    the drafts over the host `configForms` entry `idle-compact` and only Save writes.
 *    The Host schema decides what is valid; the form shows the Host-resolved values, so
 *    no default or minimum is copied here.
 * 2. The "Apply compaction" bar just above each session's message input. It follows the
 *    Host's server-sent state stream for that session and appears only while a prepared
 *    compaction exists; clicking it asks the Host to run `/compact` with that result.
 *
 * Controls come from DSH's component library (`@deepseek-ai/dsh-client-ui-primitives`),
 * so they match the host UI. The bar's width also follows the composer's layout
 * variables (`--dsh-composer-*`), with fixed fallbacks if a host stops defining them.
 */
window.__ModuleLoader__.load({
  id: 'dsh-idle-compact',
  factory(require) {
    const React = require('react')
    const { Button, SettingsForm, SettingsFormModel, SettingsValueField, settingsNumberField } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement

    const PACKAGE_NAME = 'dsh-idle-compact'
    /** Host row id in cordis.patch.yml; also the settings namespace `configForms` serves. */
    const ENTRY_ID = 'idle-compact'
    const NS = 'idleCompact'
    const FIELD = Object.freeze({ threshold: 'contextThresholdTokens', idle: 'idleSeconds' })
    /** Each settings field with its label and hint message keys. */
    const SETTINGS_FIELDS = Object.freeze([
      { field: FIELD.threshold, label: 'threshold', hint: 'thresholdHint' },
      { field: FIELD.idle, label: 'idle', hint: 'idleHint' },
    ])
    const SLOT = Object.freeze({ settings: 'plugins.bundle.config', inputDock: 'conversation.input.dock' })
    const APPLY_ENTRY_ID = 'idle-compact-apply'
    /** Dock entries sort ascending; after the built-in goal bar (10). */
    const APPLY_ENTRY_ORDER = 20
    /** Must match the Host's `API_ROUTES` (src/constants.js), relative to the page's base URL. */
    const API = Object.freeze({ events: 'api/idle-compact/events', apply: 'api/idle-compact/apply' })
    const SESSION_ID_PARAM = 'sessionId'
    const JSON_CONTENT_TYPE = 'application/json'
    const POST = 'POST'
    /** Class names in `css`, used by the bar's elements. */
    const CLS = Object.freeze({ bar: 'ic-apply', text: 'ic-apply-text', error: 'ic-apply-error' })
    const APPLY_ERROR_MS = 6000
    const SUMMARY_VIEW = 'summary'
    const BUTTON = Object.freeze({ variant: 'primary', size: 'sm' })
    const STYLE_ID = 'idle-compact-style'

    const en = {
      threshold: 'Context length threshold (tokens)',
      thresholdHint: 'Prepare a compaction only when the session context has reached this length.',
      idle: 'Idle time (seconds)',
      idleHint: 'Prepare a compaction after you have not replied for this long.',
      prepared: 'A compaction of {items} history items (~{tokens} tokens) is ready.',
      apply: 'Apply compaction',
      applying: 'Compacting…',
      applyFailed: 'Compaction did not apply.',
      reset: 'Reset to default',
      overridden: 'Custom',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The values were not accepted. Both must be whole numbers of at least 1.',
      invalid: 'Enter a number.',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      readOnly: 'This deployment stores settings read-only.',
    }
    const zh = {
      threshold: '上下文长度阈值（token）',
      thresholdHint: '仅当会话上下文达到此长度时预先准备压缩。',
      idle: '空闲时间（秒）',
      idleHint: '你在这段时间内未回复时预先准备压缩。',
      prepared: '已准备好压缩：{items} 条历史记录（约 {tokens} tokens）。',
      apply: '应用压缩',
      applying: '压缩中…',
      applyFailed: '压缩未能应用。',
      reset: '恢复默认',
      overridden: '已自定义',
      save: '保存',
      saving: '保存中…',
      saveFailed: '这些值未被接受。两项都必须是不小于 1 的整数。',
      invalid: '请输入数字。',
      unavailable: '该插件当前未加载，暂时无法配置。',
      readOnly: '本部署的设置为只读。',
    }

    // Same width rules as the built-in goal bar in this slot: the composer's layout
    // variables keep the bar aligned with the input card on every layout.
    const css = [
      `.${CLS.bar}{box-sizing:border-box;width:calc(100% - 2 * var(--dsh-composer-side-clearance,16px));max-width:calc(var(--dsh-composer-card-max-width,712px) - 4 * var(--dsh-composer-dock-inset,8px));display:flex;align-items:center;gap:10px;margin:0 auto 8px;padding:4px 4px 4px 12px;border-radius:var(--dsw-radius-md);font:var(--dsw-font-xs-13);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-brand-primary)}`,
      `.${CLS.text}{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
      `.${CLS.error}{color:var(--dsw-alias-state-error-primary)}`,
    ].join('')

    const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''))
    /** Resolve an endpoint against the page, so the app also works when mounted under a sub-path. */
    const apiUrl = (path, params) => {
      const url = new URL(path, document.baseURI)
      for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value)
      return url.toString()
    }

    /** Add the bar's stylesheet once for the whole page; returns its remover. */
    function mountStyles() {
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = css
      document.head.appendChild(style)
      return () => style.remove()
    }

    /** One staged form over the Host entry; its store is the settings component's only state. */
    function settingsSection(scope) {
      const form = new SettingsFormModel(scope, SETTINGS_FIELDS.map(({ field }) => settingsNumberField(field)))
      const store = form.bind(() => ({
        ...form.shell(),
        fields: Object.fromEntries(SETTINGS_FIELDS.map(({ field }) => [field, form.field(field)])),
      }))
      return { store, actions: form.actions(), dispose: () => form.dispose() }
    }

    function makeSettings(section, t) {
      const subscribe = section.store.subscribe.bind(section.store)
      const getSnapshot = () => section.store.getSnapshot()
      return function IdleCompactSettings(props) {
        const state = React.useSyncExternalStore(subscribe, getSnapshot)
        const baseId = React.useId()
        if (props.view === SUMMARY_VIEW) return null
        const disabled = !state.writable || state.saving
        return h(SettingsForm, {
          labels: { unavailable: t('unavailable'), readOnly: t('readOnly'), saveFailed: t('saveFailed'), save: t('save'), saving: t('saving') },
          state,
          onSave: section.actions.save,
          onDiscard: section.actions.discard,
        }, SETTINGS_FIELDS.map(({ field, label, hint }) => {
          const value = state.fields[field]
          return h(SettingsValueField, {
            key: field,
            id: `${baseId}-${field}`,
            label: t(label),
            hint: t(hint),
            text: value.text,
            overridden: value.overridden,
            invalid: value.invalid,
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            invalidLabel: t('invalid'),
            disabled,
            numeric: true,
            onEdit: (text) => section.actions.edit(field, text),
            onReset: () => section.actions.resetField(field),
          })
        }))
      }
    }

    /**
     * Follow one session's prepared state from the Host's event stream. EventSource
     * reconnects by itself, and every (re)connection starts with the current state.
     */
    function usePrepared(sessionId) {
      const [state, setState] = React.useState({ prepared: false })
      React.useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        setState({ prepared: false })
        const source = new EventSource(apiUrl(API.events, { [SESSION_ID_PARAM]: sessionId }))
        source.onmessage = (event) => {
          try { setState(JSON.parse(event.data)) } catch { /* a malformed frame leaves the last good state */ }
        }
        return () => source.close()
      }, [sessionId])
      return state
    }

    /** POST the apply request; resolves to whether the user should see "did not apply". */
    async function requestApply(sessionId) {
      try {
        const response = await fetch(apiUrl(API.apply), {
          method: POST,
          headers: { 'content-type': JSON_CONTENT_TYPE },
          body: JSON.stringify({ [SESSION_ID_PARAM]: sessionId }),
        })
        const outcome = await response.json().catch(() => ({ ok: false }))
        // A failed /compact already shows its own card in the conversation; this only covers
        // failures that never reached the command (stale summary, unloaded plugin).
        return outcome.ok !== true && outcome.result === undefined
      } catch {
        return true
      }
    }

    function makeApplyBar(t) {
      return function IdleCompactApply({ sessionId }) {
        const state = usePrepared(sessionId)
        const [busy, setBusy] = React.useState(false)
        const [failed, setFailed] = React.useState(false)
        React.useEffect(() => {
          if (!failed) return undefined
          const timer = setTimeout(() => setFailed(false), APPLY_ERROR_MS)
          return () => clearTimeout(timer)
        }, [failed])
        if (!state.prepared && !busy && !failed) return null
        const applying = busy || state.applying === true
        const run = async () => {
          setBusy(true)
          setFailed(false)
          const didFail = await requestApply(sessionId)
          setBusy(false)
          setFailed(didFail)
        }
        return h('div', { className: CLS.bar },
          h('span', { className: CLS.text },
            state.prepared ? fill(t('prepared'), { items: state.items, tokens: state.tokens }) : null),
          failed ? h('span', { className: CLS.error, role: 'alert' }, t('applyFailed')) : null,
          state.prepared || applying
            ? h(Button, { type: 'button', variant: BUTTON.variant, size: BUTTON.size, disabled: applying, onClick: run }, applying ? t('applying') : t('apply'))
            : null)
      }
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'idle-compact: dictionaries')
        ctx.effect(mountStyles, 'idle-compact: styles')
        ctx.effect(() => {
          const section = settingsSection(ctx.configForms.get(ENTRY_ID))
          const Settings = makeSettings(section, t)
          const stopServing = ctx.configForms.whileServed([ENTRY_ID], () => ctx.slots.inject(SLOT.settings, () => ctx.slots.register({
            name: SLOT.settings,
            key: PACKAGE_NAME,
            locale: NS,
          }, Settings)))
          return () => {
            stopServing()
            section.dispose()
          }
        }, 'idle-compact: settings page')
        const ApplyBar = makeApplyBar(t)
        ctx.effect(() => ctx.slots.inject(SLOT.inputDock, () => ctx.slots.register({
          name: SLOT.inputDock,
          id: APPLY_ENTRY_ID,
          order: APPLY_ENTRY_ORDER,
          locale: NS,
        }, ApplyBar)), 'idle-compact: apply bar')
      },
    }
  },
})
