/**
 * `node --import` entry: registers loader-hooks.mjs. DSH_RUNTIME_DIR (a
 * `.../versions/<v>/node_modules/@deepseek-ai` directory) selects where the
 * plugin's bare imports resolve; without it only the CSS stub applies.
 */
import { register } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const testRoot = path.resolve(import.meta.dirname, '..')
const pluginRoot = path.resolve(testRoot, '..')
const runtimeDir = process.env.DSH_RUNTIME_DIR
/** Resolution as if from a file at the runtime version root (`<root>/node_modules/...`). */
const runtimeParentURL = runtimeDir ? pathToFileURL(path.join(path.resolve(runtimeDir, '..', '..'), 'package.json')).href : undefined

register(new URL('./loader-hooks.mjs', import.meta.url), {
  data: {
    runtimeParentURL,
    pluginRootURL: pathToFileURL(pluginRoot + path.sep).href,
    testRootURL: pathToFileURL(testRoot + path.sep).href,
  },
})
