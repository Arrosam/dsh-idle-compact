#!/usr/bin/env node
/**
 * Runs the dsh-idle-compact test suite from the repo:  node test/run.mjs
 *
 * - Host suite (idle-compact.test.mjs) once per DSH runtime. The plugin is the
 *   repo's own index.js; its bare imports resolve against the runtime through
 *   support/loader-hooks.mjs.
 * - Client suite (client.test.mjs) once: it does not depend on the Host runtime.
 *
 * Runtimes: arguments, else DSH_RUNTIME_DIRS (path-delimited), else the
 * installed versions below. Each is a `.../node_modules/@deepseek-ai` directory.
 * IDLE_COMPACT_TEST_FILTER="regex" forwards --test-name-pattern.
 * Exit code is non-zero when any suite fails.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const HERE = import.meta.dirname
const REPO = path.resolve(HERE, '..')
const VERSIONS_DIR = '/Users/samuel/Library/Application Support/DSH/data/versions'
const DEFAULT_VERSIONS = ['0.2.1-alpha.3', '0.2.1-rc.2']
const SCOPE_SUFFIX = path.join('node_modules', '@deepseek-ai')
const HOST_TEST = path.join(HERE, 'idle-compact.test.mjs')
const CLIENT_TEST = path.join(HERE, 'client.test.mjs')
const REGISTER = path.join(HERE, 'support', 'register.mjs')
const NAME_FILTER = process.env.IDLE_COMPACT_TEST_FILTER

function runtimeDirs() {
  const fromArgs = process.argv.slice(2)
  if (fromArgs.length) return fromArgs
  const fromEnv = process.env.DSH_RUNTIME_DIRS
  if (fromEnv) return fromEnv.split(path.delimiter).filter(Boolean)
  return DEFAULT_VERSIONS.map((version) => path.join(VERSIONS_DIR, version, SCOPE_SUFFIX))
}

/** Label a runtime by its DSH version directory name. */
const runtimeLabel = (runtimeDir) => path.basename(path.resolve(runtimeDir, '..', '..'))

function runSuite(label, file, env) {
  console.log(`\n===== ${label} =====`)
  const args = ['--disable-warning=ExperimentalWarning', '--import', REGISTER, '--test', '--test-reporter=spec', '--test-concurrency=1']
  if (NAME_FILTER) args.push(`--test-name-pattern=${NAME_FILTER}`)
  args.push(file)
  const result = spawnSync(process.execPath, args, { cwd: REPO, stdio: 'inherit', env: { ...process.env, ...env } })
  console.log(`===== ${label}: exit ${result.status} =====`)
  return result.status === 0
}

let ok = true
for (const runtimeDir of runtimeDirs()) {
  ok = runSuite(`host suite, runtime ${runtimeLabel(runtimeDir)}`, HOST_TEST, { DSH_RUNTIME_DIR: runtimeDir }) && ok
}
ok = runSuite('client suite', CLIENT_TEST, { DSH_RUNTIME_DIR: '' }) && ok
process.exitCode = ok ? 0 : 1
