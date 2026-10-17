/**
 * Module resolution hooks for the test processes (registered by register.mjs).
 *
 * 1. Bare package imports made by the plugin's own files (repo root, outside
 *    test/) resolve as if imported from the DSH runtime directory under test.
 *    In production DSH installs the plugin next to its runtime packages; the
 *    repo has no node_modules, and copying the plugin out of the repo would
 *    test a copy rather than the working tree.
 * 2. `*.css` imports (CSS modules of the real dsh-client-ui-primitives) become
 *    a proxy whose every class name maps to itself, so rendered markup carries
 *    readable class names such as `primary` and `sm`.
 */
const CSS_MODULE_STUB =
  'data:text/javascript,export default new Proxy({}, { get: (_, key) => (typeof key === "string" ? key : undefined) })'

let runtimeParentURL
let pluginRootURL
let testRootURL

export function initialize(data) {
  runtimeParentURL = data.runtimeParentURL
  pluginRootURL = data.pluginRootURL
  testRootURL = data.testRootURL
}

const isBare = (specifier) => !/^(node:|data:|file:|\.{0,2}\/)/.test(specifier) && !specifier.startsWith('#')

export async function resolve(specifier, context, next) {
  if (specifier.endsWith('.css')) return { url: CSS_MODULE_STUB, shortCircuit: true }
  const parent = context.parentURL ?? ''
  if (runtimeParentURL && isBare(specifier) && parent.startsWith(pluginRootURL) && !parent.startsWith(testRootURL)) {
    return next(specifier, { ...context, parentURL: runtimeParentURL })
  }
  return next(specifier, context)
}
