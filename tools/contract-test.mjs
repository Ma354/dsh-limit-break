/**
 * Out-of-process contract test for dsh-limit-break.
 *
 * The running host cannot hot-load a Cordis plugin, so this proves the contract the host
 * will rely on: the module imports cleanly, apply() registers the tools, and every tool
 * executes against a mock ctx with no dependency on the app.
 *
 * Shipped inside the package on purpose: `tools/maintain.py verify` runs this file against
 * the lib/ next to it, so an installed copy is tested as itself. Before 1.11.0 the test
 * lived outside the package and verify fell back to a hardcoded source-tree path, which
 * meant an installed copy reported PASS after testing the developer's checkout instead
 * (the installed 1.10.0 passed while its own lib failed "save merge").
 *
 * Run: node tools/contract-test.mjs                 (tests ../lib/index.js)
 *      PLUGIN_DIR=<path> node tools/contract-test.mjs  (tests another copy)
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN = process.env.PLUGIN_DIR
  ? join(process.env.PLUGIN_DIR, 'lib/index.js')
  : join(HERE, '..', 'lib/index.js')

const mod = await import(`file:///${PLUGIN}`)
assert.equal(typeof mod.apply, 'function', 'apply must be exported')
assert.equal(mod.name, 'limit-break', 'name must be exported')
assert.deepEqual(mod.inject, ['tools'], 'inject must be exported')

function mockCtx(tools, disposers) {
  return {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function' && disposers) disposers.push(dispose)
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      }
    }
  }
}

const tools = new Map()
const dir = await mkdtemp(join(tmpdir(), 'limit-break-'))
mod.apply(mockCtx(tools), { storeDir: join(dir, 'memory') })

const expected = ['memory_recall', 'memory_save', 'resilient_fetch', 'memory_stats']
for (const toolName of expected) {
  assert.ok(tools.has(toolName), `tool ${toolName} must be registered`)
  const tool = tools.get(toolName)
  assert.equal(typeof tool.execute, 'function', `${toolName}.execute`)
  assert.equal(typeof tool.description, 'string', `${toolName}.description`)
  assert.equal(tool.parameters.type, 'object', `${toolName}.parameters.type`)
  assert.ok(tool.output && tool.output.render, `${toolName}.output.render`)
}
console.log('registered:', [...tools.keys()].join(', '))

// memory_stats on a store that does not exist yet
const stats0 = await tools.get('memory_stats').execute({})
assert.equal(stats0.ok, false)
assert.equal(stats0.code, 'memory.empty')

// memory_save -> memory_recall round trip
const saved = await tools.get('memory_save').execute({
  id: 'bench.gpu_monte_carlo',
  statement: 'GPU Monte Carlo pi: 2**30 samples in 0.355 s = 3.024e9 samples/s, 54.3x the CPU rate.',
  value: '3.024e9',
  unit: 'samples/s',
  tags: ['gpu', 'benchmark'],
  source: 'capability-demo/breakthrough/gpu/results.json'
})
assert.equal(saved.ok, true)
assert.equal(saved.action, 'created')

const updated = await tools.get('memory_save').execute({
  id: 'bench.gpu_monte_carlo',
  statement: 'GPU Monte Carlo pi: 2**30 samples in 0.355 s = 3.024e9 samples/s (updated).'
})
assert.equal(updated.action, 'updated')
assert.equal(updated.total, 1)

// --- update must merge, not replace: a statement-only edit may not wipe the rest ---
// Before 1.11.0 every update rebuilt the record from the arguments, so a typo fix dropped
// value, unit, tags, details and source (42 of 42 live facts carried at least one of them).
const mergedRecord = (await tools.get('memory_recall').execute({ id: 'bench.gpu_monte_carlo' })).facts[0]
assert.equal(mergedRecord.value, '3.024e9', 'omitted value must survive an update')
assert.equal(mergedRecord.unit, 'samples/s', 'omitted unit must survive an update')
assert.deepEqual(mergedRecord.tags, ['gpu', 'benchmark'], 'omitted tags must survive an update')
assert.match(String(mergedRecord.source), /gpu\/results\.json$/, 'omitted source must survive an update')

const cleared = await tools.get('memory_save').execute({ id: 'bench.gpu_monte_carlo', statement: mergedRecord.statement, value: null, tags: [] })
assert.equal(cleared.action, 'updated')
const afterClear = (await tools.get('memory_recall').execute({ id: 'bench.gpu_monte_carlo' })).facts[0]
assert.equal(afterClear.value, null, 'explicit null clears a field')
assert.deepEqual(afterClear.tags, [], 'explicit empty array clears tags')
assert.equal(afterClear.unit, 'samples/s', 'clearing one field leaves the others alone')
await tools.get('memory_save').execute({ id: 'bench.gpu_monte_carlo', statement: mergedRecord.statement, value: '3.024e9', tags: ['gpu', 'benchmark'] })

const hit = await tools.get('memory_recall').execute({ query: 'gpu monte carlo samples' })
assert.equal(hit.ok, true)
assert.equal(hit.count, 1)
assert.match(hit.facts[0].statement, /updated/)

const miss = await tools.get('memory_recall').execute({ query: 'quantum chromodynamics lattice' })
assert.equal(miss.ok, false)
assert.equal(miss.code, 'memory.miss')

const byId = await tools.get('memory_recall').execute({ id: 'bench.gpu_monte_carlo' })
assert.equal(byId.count, 1)

const stats1 = await tools.get('memory_stats').execute({})
assert.equal(stats1.total, 1)
assert.ok(stats1.bytes > 100)

// --- CJK queries: Chinese has no word boundaries, so the query and the fact must still meet ---
// Before 1.10.0 a whole Chinese clause was one token, so only a verbatim sentence could match:
// "磁盘空间一共腾出来多少" found nothing against a fact phrased "两轮磁盘清理 … 释放合计约 49GB".
const cjkDir = join(dir, 'cjk')
mod.apply(mockCtx(tools), { storeDir: cjkDir })
await tools.get('memory_save').execute({
  id: 'env.disk_cleanup_test',
  statement: '2026-10-29 两轮磁盘清理：释放合计约 49GB，C 盘可用 37→46.1GB。'
})
const cjkHit = await tools.get('memory_recall').execute({ query: '磁盘空间一共腾出来多少' })
assert.equal(cjkHit.ok, true, 'a Chinese paraphrase must reach the fact it shares characters with')
assert.equal(cjkHit.facts[0].id, 'env.disk_cleanup_test')

// --- limit parsing: Infinity/NaN/0 must not leak past the cap -----------------
const many = join(dir, 'many')
mod.apply(mockCtx(tools), { storeDir: many })
for (let i = 0; i < 20; i += 1) {
  await tools.get('memory_save').execute({ id: `bulk.item_${i}`, statement: `bulk fact number ${i} about the durable memory store` })
}
const huge = await tools.get('memory_recall').execute({ query: 'bulk fact', limit: 1e9 })
assert.ok(huge.count <= 12, `limit Infinity must clamp to 12, got ${huge.count}`)
const negative = await tools.get('memory_recall').execute({ query: 'bulk fact', limit: -5 })
assert.equal(negative.count, 1, 'negative limit clamps to 1')
const garbage = await tools.get('memory_recall').execute({ query: 'bulk fact', limit: 'not-a-number' })
assert.equal(garbage.count, 8, 'non-numeric limit falls back to the default 8')

// long id is rejected instead of written
const tooLong = await tools.get('memory_save').execute({ id: 'x'.repeat(201), statement: 'too long' })
assert.equal(tooLong.ok, false)
assert.equal(tooLong.code, 'memory.invalid')

// --- corrupt store: never silently wipe; back up and keep saving --------------
const corruptDir = join(dir, 'corrupt')
const { mkdir } = await import('node:fs/promises')
await mkdir(corruptDir, { recursive: true })
await writeFile(join(corruptDir, 'facts.json'), '{ this is not json', 'utf8')
mod.apply(mockCtx(tools), { storeDir: corruptDir })
const corrupt = await tools.get('memory_stats').execute({})
assert.equal(corrupt.ok, true)
assert.equal(corrupt.corrupt, true)
assert.equal(corrupt.total, 0)
const recovered = await tools.get('memory_save').execute({ id: 'recovered.after_corruption', statement: 'saved after a corrupt store was moved aside' })
assert.equal(recovered.ok, true)
assert.equal(recovered.action, 'created')
const backups = (await readdir(corruptDir)).filter((name) => name.includes('corrupt-'))
assert.equal(backups.length, 1, 'the unreadable file must be moved aside, not deleted')
assert.match(await readFile(join(corruptDir, backups[0]), 'utf8'), /not json/)

// --- diag log is capped ------------------------------------------------------
const logDir = join(dir, 'logcap')
mod.apply(mockCtx(tools), { storeDir: logDir })
const { mkdir: mkdir2 } = await import('node:fs/promises')
await mkdir2(logDir, { recursive: true })
await writeFile(join(logDir, 'plugin-load.log'), 'x'.repeat(400_000), 'utf8')
mod.apply(mockCtx(tools), { storeDir: logDir })
const logSize = (await stat(join(logDir, 'plugin-load.log'))).size
assert.ok(logSize < 300_000, `log must be trimmed under 256 KiB + one line, got ${logSize}`)

// --- duplicate activation is visible in the log ------------------------------
// A second insert row for the same id makes the Plugins page switches useless; the only
// trace of that is two live mounts pointing at one store, so it must be logged.
const pkgVersion = JSON.parse(await readFile(join(dirname(PLUGIN), '..', 'package.json'), 'utf8')).version
const dupDir = join(dir, 'dupmount')
const dupDisposers = []
mod.apply(mockCtx(new Map(), dupDisposers), { storeDir: dupDir })
mod.apply(mockCtx(new Map(), dupDisposers), { storeDir: dupDir })
const dupLines = (await readFile(join(dupDir, 'plugin-load.log'), 'utf8'))
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
const mounts = dupLines.filter((entry) => entry.stage === 'mount')
assert.equal(mounts.length, 2, 'both mounts must be recorded')
assert.equal(mounts[0].version, pkgVersion, 'the log must name the version that wrote it')
assert.match(mounts[0].moduleDir, /dsh-limit-break[\\/]lib$/, 'the log must name the module directory')
assert.equal(mounts[0].liveMounts, 1)
assert.equal(mounts[1].liveMounts, 2)
assert.ok(dupLines.some((entry) => entry.stage === 'duplicate-apply'), 'a duplicate mount must be flagged')

// disposing both mounts must return the counter to zero (no stale duplicate warning)
for (const dispose of dupDisposers.splice(0)) dispose()
mod.apply(mockCtx(new Map(), dupDisposers), { storeDir: dupDir })
const afterDispose = (await readFile(join(dupDir, 'plugin-load.log'), 'utf8'))
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
  .filter((entry) => entry.stage === 'mount')
assert.equal(afterDispose.at(-1).liveMounts, 1, 'a disposed mount must stop counting as live')

// --- relative DSH_HOME resolves to an absolute store path --------------------
const childDir = await mkdtemp(join(tmpdir(), 'limit-break-home-'))
const probe = `import('file:///${PLUGIN.replaceAll('\\', '/')}').then((m) => process.stdout.write(m.resolveStoreDir({})))`
const resolved = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
  cwd: childDir,
  env: { ...process.env, DSH_HOME: 'relhome' },
  encoding: 'utf8'
})
assert.ok(resolved.startsWith('/') || /^[A-Za-z]:[\\/]/.test(resolved), `relative DSH_HOME must resolve absolute, got ${resolved}`)
assert.ok(!resolved.includes('relhome/../'), 'no unresolved traversal left in the store path')

// cleanup the child-dir probe artifacts before the fetch tests
await rm(childDir, { recursive: true, force: true })

// fetch ladder: a reachable host must succeed on 'direct'; a nonsense host must fail all rungs
const good = await tools.get('resilient_fetch').execute({ url: 'https://example.com/', timeoutMs: 15000 })
assert.equal(good.ok, true, 'example.com should be reachable')
assert.equal(good.via, 'direct')
assert.ok(good.bytes > 500)

const bad = await tools.get('resilient_fetch').execute({ url: 'https://this-host-does-not-exist.invalid/', timeoutMs: 3000 })
assert.equal(bad.ok, false)
assert.ok(bad.attempts.length >= 2, 'ladder must record every attempt')

// alternate-host rewrite is the specific hop that beat the SNI block
const rewritten = mod.alternatesFor('https://en.wikipedia.org/wiki/Artificial_intelligence')
assert.equal(rewritten.length, 1)
assert.equal(rewritten[0], 'https://api.wikimedia.org/core/v1/wikipedia/en/page/Artificial_intelligence')

await rm(dir, { recursive: true, force: true })
console.log('PASS: registration, memory round trip, save merge, limit clamp, CJK bigram recall, corrupt-store recovery, log cap, duplicate-mount detection, relative DSH_HOME, fetch ladder, alternate rewrite')
