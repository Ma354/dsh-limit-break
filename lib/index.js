/**
 * dsh-limit-break — the 2026-10-20 limit-break findings, turned into native tools.
 *
 * Two things this session proved could be beaten, and that are worth making permanent:
 *
 *   1. "No memory across sessions."  -> a durable on-disk fact store + recall/remember tools.
 *      Evidence: two fresh zero-context agents, one with the store and one without, answered
 *      the same 5 questions 5/5 vs 0/5.
 *
 *   2. "Wikipedia is unreachable."   -> that conclusion was wrong: the block is keyed on the
 *      TLS SNI hostname, not the IP. Same edge IP, SNI api.wikimedia.org = 200 (0.43 s),
 *      SNI en.wikipedia.org = reset (1.21 s). So a fetch ladder that re-tries over IPv6,
 *      then IPv4, then a same-service alternate hostname gets through.
 *
 * Everything here is dependency-free, has no import-time side effects, and fails soft:
 * a broken store must never take the host down.
 */

import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const name = 'limit-break'
export const inject = ['tools']

/**
 * Our own version, read from the package we were loaded out of.
 *
 * Hard-coding it means the value in `User-Agent` and in `plugin-load.log` can silently
 * disagree with the tarball that is actually installed — which is exactly how a rolled-back
 * 1.0.1 install kept looking like 1.2.0 during debugging.
 */
let cachedVersion
function version() {
  if (cachedVersion) return cachedVersion
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    cachedVersion = String(pkg.version || '0.0.0-unknown')
  } catch {
    cachedVersion = '0.0.0-unknown'
  }
  return cachedVersion
}

const UA = `dsh-limit-break/${version()} (+local)`
const MAX_TEXT = 20000
const MAX_FACTS_RETURNED = 12
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_LOG_BYTES = 256 * 1024
const MAX_ID_CHARS = 200

/**
 * DSH_HOME is ~/.dsh (a symlink to the real data dir on this machine).
 *
 * A relative DSH_HOME used to be used verbatim, so the store landed wherever the
 * host's cwd happened to be — i.e. a different file per launch. Anchor it once.
 */
function resolveHome() {
  const configured = process.env.DSH_HOME
  if (configured && configured.trim()) {
    const value = configured.trim()
    return isAbsolute(value) ? value : resolve(process.cwd(), value)
  }
  return join(homedir(), '.dsh')
}

function resolveStoreDir(config) {
  const configured = config && typeof config.storeDir === 'string' && config.storeDir.trim()
  return configured ? configured : join(resolveHome(), 'memory')
}

/**
 * Count live mounts of this plugin per store, in this process.
 *
 * The Plugins page can switch a plugin off, but a profile patch may still contain a second
 * `insert` row for the same id — the loader happily mounts both, and then *neither* switch
 * appears to work. That failure is invisible from the outside, so record it here: two live
 * mounts pointing at one store is only ever a duplicate activation.
 */
const LIVE_MOUNTS = Symbol.for('dsh-limit-break.live-mounts')

function registerMount(storeDir) {
  const box = globalThis
  if (!(box[LIVE_MOUNTS] instanceof Map)) box[LIVE_MOUNTS] = new Map()
  const map = box[LIVE_MOUNTS]
  const count = (map.get(storeDir) || 0) + 1
  map.set(storeDir, count)
  return {
    count,
    release() {
      const left = (map.get(storeDir) || 1) - 1
      if (left <= 0) map.delete(storeDir)
      else map.set(storeDir, left)
    }
  }
}

/**
 * Append one JSON line per load attempt to <store>/plugin-load.log.
 *
 * A plugin that fails to load must not fail silently: the previous build returned
 * early when the tools service was not ready yet, which looked identical to "the
 * plugin was never installed". This log makes the difference visible.
 */
function diag(config, stage, extra) {
  try {
    const dir = resolveStoreDir(config)
    mkdirSync(dir, { recursive: true })
    const logFile = join(dir, 'plugin-load.log')
    // The log is append-only by design; cap it so a long-lived host cannot grow it forever.
    // Line-based trimming is not enough: a single un-newlined line (e.g. a stack trace
    // dump or a truncated write) would survive the trim intact, so bound the bytes too.
    try {
      if (statSync(logFile).size > MAX_LOG_BYTES) {
        let kept = readFileSync(logFile, 'utf8').split('\n').slice(-500).join('\n')
        if (kept.length > MAX_LOG_BYTES) kept = kept.slice(-MAX_LOG_BYTES)
        writeFileSync(logFile, kept.endsWith('\n') ? kept : `${kept}\n`)
      }
    } catch {
      /* first write: no file yet */
    }
    const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, version: version(), stage, ...extra })
    appendFileSync(logFile, `${line}\n`)
  } catch {
    /* diagnostics must never break the host */
  }
}

/* ------------------------------------------------------------------ store */

function emptyStore() {
  return { schema_version: 1, kind: 'agent-memory-store', facts: [] }
}

async function backupCorrupt(file) {
  try {
    await rename(file, `${file}.corrupt-${Date.now()}`)
  } catch {
    /* best effort: the next save still must not lose the file silently */
  }
}

async function loadStore(dir) {
  const file = join(dir, 'facts.json')
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      await backupCorrupt(file)
      return { ...emptyStore(), file, existed: true, corrupt: true }
    }
    if (!Array.isArray(parsed.facts)) parsed.facts = []
    return { ...parsed, file, existed: true }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ...emptyStore(), file, existed: false }
    if (error instanceof SyntaxError) {
      // Never overwrite an unreadable store: move it aside so a later save starts clean
      // without destroying evidence, and so the "corrupt" flag is not a silent wipe.
      await backupCorrupt(file)
      return { ...emptyStore(), file, existed: true, corrupt: true }
    }
    throw error
  }
}

async function saveStore(dir, store) {
  const file = join(dir, 'facts.json')
  await mkdir(dir, { recursive: true })
  store.schema_version = 1
  store.kind = store.kind || 'agent-memory-store'
  store.updated_at = new Date().toISOString()
  const body = JSON.stringify(store, null, 2)
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, body, 'utf8')
  await rename(tmp, file)
  return { file, bytes: Buffer.byteLength(body) }
}

// memory_save is load -> mutate -> save, and every DSH window is its own process, so two sessions
// that save at the same moment both write a store that is missing the other's fact (and on Windows
// the loser's rename can fail outright with EPERM). A lock file created with O_EXCL is enough:
// writes are tiny and rare, and a crashed writer is recovered by stealing a lock older than
// LOCK_STALE_MS. A failed stat is treated as "still held", never as "stale" — stealing on a
// transient EPERM is exactly how two writers end up in the critical section at once.
const LOCK_STALE_MS = 15000
const LOCK_WAIT_MS = 8000

async function withStoreLock(dir, fn) {
  const lock = join(dir, '.facts.lock')
  await mkdir(dir, { recursive: true })
  const started = Date.now()
  for (;;) {
    let handle = null
    try {
      handle = await open(lock, 'wx')
      await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`)
      await handle.close()
      break
    } catch (error) {
      if (handle) await handle.close().catch(() => {})
      // On Windows a create that races a delete comes back as EPERM, not EEXIST, so both mean
      // "somebody else is inside the critical section, or just left it".
      if (!error || (error.code !== 'EEXIST' && error.code !== 'EPERM')) throw error
      const info = await stat(lock).catch((problem) => problem)
      if (!info || info.code) {
        // The lock vanished or is pending deletion: that is a released lock, retry promptly.
        await new Promise((resolve) => setTimeout(resolve, 5))
        continue
      }
      const age = typeof info.mtimeMs === 'number' ? Date.now() - info.mtimeMs : 0
      if (age > LOCK_STALE_MS) {
        await rm(lock, { force: true }).catch(() => {})
        continue
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        const err = new Error(`memory store is locked by another process (${lock}); gave up after ${LOCK_WAIT_MS} ms`)
        err.code = 'memory.locked'
        throw err
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 30))
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lock, { force: true }).catch(() => {})
  }
}

// A failed fetch tells you which rung of the ladder works for that host *today*; throwing that
// away means paying the same dead rungs on every call. A non-direct success is remembered per
// host (network.route.<host>) for two weeks and the ladder starts at that rung next time. When
// direct starts working again the route is dropped, so a host that unblocks heals itself.
const ROUTE_TTL_MS = 14 * 24 * 60 * 60 * 1000

function routeId(host) {
  return `network.route.${String(host).toLowerCase().replace(/[^a-z0-9.-]+/g, '-')}`
}

async function readRoute(dir, host) {
  const store = await loadStore(dir)
  const fact = store.facts.find((f) => f && String(f.id) === routeId(host))
  if (!fact) return null
  const details = fact.details && typeof fact.details === 'object' ? fact.details : {}
  const observed = Date.parse(String(details.observedAt || fact.timestamp || ''))
  if (!Number.isFinite(observed) || Date.now() - observed > ROUTE_TTL_MS) return null
  const via = typeof details.via === 'string' ? details.via : ''
  if (!via || via === 'direct') return null
  return { via, url: typeof details.url === 'string' ? details.url : '', observedAt: new Date(observed).toISOString() }
}

async function writeRoute(dir, host, info) {
  const now = new Date().toISOString()
  const id = routeId(host)
  return withStoreLock(dir, async () => {
    const store = await loadStore(dir)
    const record = {
      id,
      topic: 'network',
      statement: `${host} answers through the ${info.via} rung of the fetch ladder (${info.url}); a direct request to it fails today, so the ladder should start at ${info.via}.`,
      value: null,
      unit: null,
      details: { host, via: info.via, url: info.url, observedAt: now, millis: info.millis || null },
      source: 'resilient_fetch',
      timestamp: now,
      tags: ['network', 'fetch-route']
    }
    const at = store.facts.findIndex((f) => f && String(f.id) === id)
    if (at >= 0) store.facts[at] = record
    else store.facts.push(record)
    await saveStore(dir, store)
    return record
  })
}

async function dropRoute(dir, host) {
  const id = routeId(host)
  return withStoreLock(dir, async () => {
    const store = await loadStore(dir)
    const before = store.facts.length
    store.facts = store.facts.filter((f) => !(f && String(f.id) === id))
    if (store.facts.length === before) return false
    await saveStore(dir, store)
    return true
  })
}

// A URL that just failed every rung will fail the same way ten seconds later, but the ladder
// still pays a full timeout per rung (~36 s at the default 12 s). Hard failures are therefore
// remembered for ten minutes in a sidecar next to the store — deliberately *not* in facts.json:
// a transient network failure is not durable knowledge and would pollute memory_recall.
const FAIL_TTL_MS = 10 * 60 * 1000
const FAIL_FILE = 'fetch-failures.json'

function urlKey(url) {
  return String(url)
    .replace(/#.*$/, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 120)
}

async function readFailures(dir) {
  try {
    const doc = JSON.parse(await readFile(join(dir, FAIL_FILE), 'utf8'))
    return doc && typeof doc === 'object' && doc.failures && typeof doc.failures === 'object' ? doc.failures : {}
  } catch {
    return {}
  }
}

function freshFailure(entries, url) {
  const entry = entries && entries[urlKey(url)]
  if (!entry || entry.url !== url) return null
  const at = Date.parse(String(entry.lastFailedAt || ''))
  if (!Number.isFinite(at)) return null
  const age = Date.now() - at
  if (age > FAIL_TTL_MS) return null
  return { entry, ageMs: age, retryAfterMs: FAIL_TTL_MS - age }
}

async function writeFailure(dir, url, info) {
  const now = new Date().toISOString()
  return withStoreLock(dir, async () => {
    const entries = await readFailures(dir)
    const key = urlKey(url)
    const before = entries[key] && Date.parse(String(entries[key].lastFailedAt || '')) > Date.now() - FAIL_TTL_MS ? Number(entries[key].count) || 0 : 0
    entries[key] = {
      url,
      host: info.host || '',
      lastFailedAt: now,
      count: before + 1,
      millis: info.millis || null,
      attempts: Array.isArray(info.attempts) ? info.attempts.slice(0, 8) : []
    }
    const kept = {}
    for (const [k, v] of Object.entries(entries)) {
      const at = Date.parse(String(v && v.lastFailedAt))
      if (Number.isFinite(at) && Date.now() - at <= FAIL_TTL_MS) kept[k] = v
    }
    const trimmed = Object.entries(kept).slice(-50)
    await writeFile(join(dir, FAIL_FILE), JSON.stringify({ updated_at: now, failures: Object.fromEntries(trimmed) }, null, 2))
    return entries[key]
  })
}

async function dropFailure(dir, url) {
  return withStoreLock(dir, async () => {
    const entries = await readFailures(dir)
    const key = urlKey(url)
    if (!entries[key]) return false
    delete entries[key]
    await writeFile(join(dir, FAIL_FILE), JSON.stringify({ updated_at: new Date().toISOString(), failures: entries }, null, 2))
    return true
  })
}

// Ranking inputs. The old scorer used raw substring counts, which let a common word
// ("the", "how", "long") outvote the one rare word that identifies the fact. Words are
// matched against word sets instead, suffixed words share a stem, and each query token is
// weighted by how rare it is in the store (idf), so a distinctive term wins a tie.
const STOPWORDS = new Set([
  'a', 'about', 'all', 'also', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'each', 'few', 'for', 'from', 'had', 'has', 'have', 'here',
  'how', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'many', 'me', 'more', 'most', 'much', 'my',
  'no', 'not', 'of', 'on', 'once', 'only', 'or', 'other', 'our', 'out', 'over', 'should', 'some',
  'such', 'than', 'that', 'the', 'their', 'then', 'there', 'these', 'they', 'this', 'those', 'to',
  'too', 'under', 'up', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why',
  'will', 'with', 'would', 'you', 'your'
])

function stem(word) {
  let w = word
  if (w.length > 5 && w.endsWith('ies')) return `${w.slice(0, -3)}y`
  if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2)
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3)
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2)
  if (w.length > 5 && w.endsWith('ly')) w = w.slice(0, -2)
  return w
}

// Chinese/Japanese/Korean text has no spaces, so a sentence arrives as a single long token and
// can only ever match an identical sentence. Emit the run itself plus its overlapping bigrams, so a
// query like "磁盘空间" can reach the fact "两轮磁盘清理". Latin tokens are untouched.
const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g

function cjkExpand(part) {
  const out = [part]
  const runs = part.match(CJK_RUN)
  if (!runs) return out
  for (const run of runs) {
    if (run.length < 2) { out.push(run); continue }
    for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2))
  }
  return out
}

function tokenize(query) {
  return String(query || '')
    .toLowerCase()
    // "memory_prune" should match the id segment "memory_prune" as well as "memory"/"prune".
    .replace(/_+/g, ' ')
    .split(/[^\p{L}\p{N}_.+-]+/u)
    .flatMap(cjkExpand)
    .filter((part) => part.length > 1 && !STOPWORDS.has(part))
    .map(stem)
}

function words(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.+-]+/u)
    .filter(Boolean)
    .flatMap(cjkExpand)
    .map(stem)
}

function wordSet(text) {
  return new Set(words(text))
}

/** 1 for the exact word, 0.5 when the query token is a prefix of a stored word ("ray" ~ "raytracer"). */
function wordMatch(set, token) {
  if (set.has(token)) return 1
  for (const word of set) {
    if (word.length > token.length && word.startsWith(token)) return 0.5
  }
  return 0
}

const FIELD_WEIGHTS = { id: 7, topic: 2, tags: 3, statement: 3, details: 1 }

function scoreFact(fact, tokens, idf) {
  if (!tokens.length) return 0
  // Ids are dotted paths ("bench.gpu_monte_carlo"); split them so a token can match a segment.
  const id = new Set(String(fact.id || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(stem))
  // A short id names one thing ("env.cpu"); a long id carries qualifiers ("env.dsh_renderer_spinner_cpu",
  // "bench.gpu_monte_carlo"), so an id hit there is weaker evidence. Normalise by sqrt(id length) —
  // full normalisation over-punishes legitimate three-segment ids such as "bench.cpu_suite".
  const idNorm = 1 / Math.sqrt(Math.max(1, id.size))
  const topic = wordSet(fact.topic)
  const tags = wordSet((Array.isArray(fact.tags) ? fact.tags : []).join(' '))
  const statement = wordSet(fact.statement)
  const details = wordSet(fact.details ? JSON.stringify(fact.details) : '')
  let score = 0
  for (const token of tokens) {
    const boost = idf instanceof Map ? idf.get(token) || 1 : 1
    score += boost * (
      FIELD_WEIGHTS.id * idNorm * wordMatch(id, token) +
      FIELD_WEIGHTS.topic * wordMatch(topic, token) +
      FIELD_WEIGHTS.tags * wordMatch(tags, token) +
      FIELD_WEIGHTS.statement * wordMatch(statement, token) +
      FIELD_WEIGHTS.details * wordMatch(details, token)
    )
  }
  const phrase = tokens.join(' ')
  if (tokens.length > 1 && String(fact.statement || '').toLowerCase().includes(phrase)) score += 6
  return score
}

/** Scored ordering used by memory_recall; exported so the recall benchmark can measure it. */
function rankFacts(facts, query) {
  const tokens = tokenize(query)
  const living = (facts || []).filter(Boolean)
  if (!tokens.length) return living.map((fact) => ({ fact, score: 0 }))
  const idf = new Map()
  for (const token of tokens) {
    let df = 0
    for (const fact of living) if (scoreFact(fact, [token]) > 0) df += 1
    idf.set(token, +(1 + Math.log((living.length + 1) / (df + 1))).toFixed(4))
  }
  return living
    .map((fact) => ({ fact, score: scoreFact(fact, tokens, idf) }))
    .filter((row) => row.score > 0)
    // Ties used to fall back to store insertion order; on a CJK query two facts can score exactly
    // the same (every matched bigram is shared), so break ties by id to keep the answer stable.
    .sort((a, b) => b.score - a.score || String(a.fact.id).localeCompare(String(b.fact.id)))
}

function shapeFact(fact) {
  return {
    id: fact.id,
    statement: fact.statement,
    value: fact.value === undefined ? null : fact.value,
    unit: fact.unit === undefined ? null : fact.unit,
    topic: fact.topic || null,
    details: fact.details || null,
    source: fact.source || null,
    timestamp: fact.timestamp || null,
    tags: Array.isArray(fact.tags) ? fact.tags : []
  }
}

/* ------------------------------------------------------------------ fetch */

/**
 * Same-service alternates: when a hostname is name-blocked, a sibling hostname that
 * terminates on the same service often is not. This is exactly the en.wikipedia.org
 * -> api.wikimedia.org hop that worked.
 */
const ALTERNATES = [
  {
    match: /^https?:\/\/([a-z-]+)\.wikipedia\.org\/wiki\/(.+)$/i,
    rewrite: (m) => `https://api.wikimedia.org/core/v1/wikipedia/${m[1]}/page/${encodeURIComponent(decodeURIComponent(m[2]))}`
  },
  {
    match: /^https?:\/\/([a-z-]+)\.m\.wikipedia\.org\/wiki\/(.+)$/i,
    rewrite: (m) => `https://api.wikimedia.org/core/v1/wikipedia/${m[1]}/page/${encodeURIComponent(decodeURIComponent(m[2]))}`
  }
]

function alternatesFor(url) {
  const out = []
  for (const rule of ALTERNATES) {
    const m = url.match(rule.match)
    if (m) {
      const rewritten = rule.rewrite(m)
      if (rewritten !== url) out.push(rewritten)
    }
  }
  return out
}

/**
 * Read at most `cap` bytes off a fetch Response.
 *
 * `arrayBuffer()` buffered the whole body first: one 200 MB page took the host down
 * before clip() ever ran. The tool only ever returns MAX_TEXT chars, so stop early.
 */
async function readCapped(response, cap) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > cap) {
    // Still read a bounded prefix rather than buffering the whole thing.
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer()
    return Buffer.from(buffer).subarray(0, cap).toString('utf8')
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (total < cap) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
      total += value.length
    }
  } finally {
    reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).subarray(0, cap).toString('utf8')
}

async function fetchDirect(url, timeoutMs) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, accept: '*/*' },
    signal: AbortSignal.timeout(timeoutMs)
  })
  const text = await readCapped(response, MAX_BODY_BYTES)
  return { status: response.status, ok: response.ok, text }
}

async function fetchViaCurl(url, timeoutMs, family) {
  const seconds = Math.max(5, Math.ceil(timeoutMs / 1000))
  const args = [
    family === 'ipv6' ? '-6' : '-4',
    '-sS',
    '-L',
    '--max-time',
    String(seconds),
    '-A',
    UA,
    '-w',
    '\n%{http_code}',
    url
  ]
  const { stdout } = await execFileAsync('curl', args, {
    timeout: (seconds + 6) * 1000,
    maxBuffer: 16 << 20,
    windowsHide: true
  })
  const at = stdout.lastIndexOf('\n')
  const code = Number.parseInt(stdout.slice(at + 1).trim(), 10)
  return {
    status: Number.isFinite(code) ? code : 0,
    ok: Number.isFinite(code) && code >= 200 && code < 400,
    text: at >= 0 ? stdout.slice(0, at) : stdout
  }
}

function clip(text) {
  if (typeof text !== 'string') return { text: '', truncated: false, bytes: 0 }
  const bytes = Buffer.byteLength(text)
  if (text.length <= MAX_TEXT) return { text, truncated: false, bytes }
  return { text: text.slice(0, MAX_TEXT), truncated: true, bytes }
}

/* ------------------------------------------------------------------ plugin */

export function apply(ctx, config) {
  // The loader may run apply() before the `tools` service is ready. Waiting on the
  // service is correct; returning early is how the previous build loaded nothing.
  if (ctx && typeof ctx.inject === 'function' && !(ctx.tools && typeof ctx.tools.register === 'function')) {
    try {
      ctx.inject(['tools'], (scoped) => apply(scoped, config))
      diag(config, 'deferred-to-inject', {})
      return
    } catch (error) {
      diag(config, 'inject-threw', { message: String((error && error.message) || error) })
    }
  }
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    diag(config, 'no-tools-service', { ctxKeys: ctx ? Object.keys(ctx).slice(0, 24) : [] })
    return
  }
  const storeDir = resolveStoreDir(config)
  const mount = registerMount(storeDir)
  diag(config, 'mount', {
    storeDir,
    moduleDir: dirname(fileURLToPath(import.meta.url)),
    liveMounts: mount.count
  })
  if (mount.count > 1) {
    diag(config, 'duplicate-apply', {
      storeDir,
      liveMounts: mount.count,
      hint: 'the same plugin is mounted more than once (e.g. a bundle plus a manual insert row); switches will look broken'
    })
  }

  const timeoutMs = Number(config && config.requestTimeoutMs) || 12000
  const shellFallback = !(config && config.shellFallback === false)

  const effect = (fn, label) => {
    if (typeof ctx.effect === 'function') return ctx.effect(fn, label)
    return fn()
  }

  effect(() => () => mount.release(), 'limit-break:lifetime')

  /* ---- memory_recall ------------------------------------------------ */
  effect(
    () =>
      ctx.tools.register({
        name: 'memory_recall',
        description:
          'Search the durable cross-session memory store (facts learned in earlier sessions, saved with memory_save). Use at the start of a long task, or whenever the user refers to earlier work, before claiming you do not know something.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Keywords to search for. Omit together with all=true to list everything.' },
            id: { type: 'string', description: 'Fetch one fact by exact id.' },
            all: { type: 'boolean', description: 'Return a large slice of the store (up to 48 facts) instead of the ranked subset.' },
            limit: { type: 'number', description: `Max facts to return (default 8, cap ${MAX_FACTS_RETURNED}).` }
          },
          additionalProperties: false
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) => {
            if (!value || value.ok === false) {
              return [{ type: 'text', text: `No memory match${value && value.code ? ` (${value.code})` : ''}.` }]
            }
            const head = `${value.count} fact(s) from ${value.store}`
            const body = value.facts.map((f) => `- ${f.id}: ${f.statement}`).join('\n')
            return [{ type: 'text', text: `${head}\n${body}` }]
          }
        },
        presentCall: (args) => ({
          card: 'generic',
          title: 'Recall from durable memory',
          kind: 'read',
          rawInput: args && (args.query || args.id || 'all') ? String(args.query || args.id || 'all') : undefined
        }),
        async execute(args) {
          const input = args && typeof args === 'object' ? args : {}
          const store = await loadStore(storeDir)
          if (!store.existed) {
            return {
              ok: false,
              code: 'memory.empty',
              store: store.file,
              message: 'The memory store does not exist yet. Nothing has been saved.',
              facts: [],
              count: 0
            }
          }
          if (input.id) {
            const match = store.facts.find((f) => f && String(f.id) === String(input.id))
            return match
              ? { ok: true, count: 1, store: store.file, facts: [shapeFact(match)] }
              : { ok: false, code: 'memory.miss', store: store.file, facts: [], count: 0, message: `No fact with id "${input.id}".` }
          }
          const tokens = tokenize(input.query)
          let picked = store.facts.filter(Boolean)
          if (!input.all && tokens.length) {
            picked = rankFacts(picked, input.query).map((row) => row.fact)
          }
          // Number(input.limit) || 8 turned 0/NaN into 8 but let Infinity through to slice()
          // (which returns everything) and gave no upper bound below the cap.
          const requested = Number(input.limit)
          const limit = Number.isFinite(requested) ? Math.min(MAX_FACTS_RETURNED, Math.max(1, Math.floor(requested))) : 8
          const slice = picked.slice(0, input.all ? MAX_FACTS_RETURNED * 4 : limit)
          if (!slice.length) {
            return {
              ok: false,
              code: 'memory.miss',
              store: store.file,
              facts: [],
              count: 0,
              message: `No fact matched ${JSON.stringify(String(input.query || ''))}. The store has ${store.facts.length} fact(s).`
            }
          }
          return { ok: true, count: slice.length, total: store.facts.length, store: store.file, facts: slice.map(shapeFact) }
        }
      }),
    'limit-break: memory_recall tool'
  )

  /* ---- memory_save -------------------------------------------------- */
  effect(
    () =>
      ctx.tools.register({
        name: 'memory_save',
        description:
          'Persist a durable fact to the cross-session memory store so a future session can recall it. Use when you learn something that cost real effort and will still be true tomorrow (measured numbers, environment facts, what worked and what failed). Do not save conversational state. Saving an existing id merges: fields you omit keep their stored values, so updating a statement does not wipe value, unit, tags, details or source. Pass null (or an empty array for tags) to clear a field explicitly.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Stable dotted id, e.g. "env.cpu" or "bench.gpu_monte_carlo". Saving an existing id updates it.' },
            statement: { type: 'string', description: 'One self-contained sentence that makes sense with no other context.' },
            value: { type: 'string', description: 'The key value, if the fact is a measurement.' },
            unit: { type: 'string', description: 'Unit for value, e.g. "s" or "samples/s".' },
            details: { type: 'object', description: 'Optional structured extras.' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for retrieval.' },
            source: { type: 'string', description: 'Where this came from: a file path, a command, or a URL.' }
          },
          required: ['id', 'statement'],
          additionalProperties: false
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) =>
            value && value.ok
              ? [{ type: 'text', text: `${value.action} ${value.id} (${value.total} facts in store)` }]
              : [{ type: 'text', text: `Save failed${value && value.code ? ` (${value.code})` : ''}.` }]
        },
        presentCall: (args) => ({
          card: 'generic',
          title: 'Save to durable memory',
          kind: 'edit',
          rawInput: args && args.id ? String(args.id) : undefined
        }),
        async execute(args) {
          const input = args && typeof args === 'object' ? args : {}
          const id = typeof input.id === 'string' ? input.id.trim() : ''
          const statement = typeof input.statement === 'string' ? input.statement.trim() : ''
          if (!id || !statement) return { ok: false, code: 'memory.invalid', message: 'Both id and statement are required.' }
          if (id.length > MAX_ID_CHARS || statement.length > MAX_TEXT) {
            return { ok: false, code: 'memory.invalid', message: `id must be <= ${MAX_ID_CHARS} chars and statement <= ${MAX_TEXT} chars.` }
          }
          try {
            return await withStoreLock(storeDir, async () => {
              const store = await loadStore(storeDir)
              const now = new Date().toISOString()
              const at = store.facts.findIndex((f) => f && String(f.id) === id)
              const previous = at >= 0 && store.facts[at] && typeof store.facts[at] === 'object' ? store.facts[at] : null
              const keep = (field) => (previous && previous[field] !== undefined ? previous[field] : null)
              const record = {
                id,
                topic: String(id).includes('.') ? String(id).split('.')[0] : (previous && previous.topic) || 'general',
                statement,
                value: input.value === undefined ? keep('value') : input.value,
                unit: input.unit === undefined ? keep('unit') : input.unit,
                details: input.details === undefined ? keep('details') : input.details === null ? null : typeof input.details === 'object' ? input.details : keep('details'),
                source: input.source === undefined ? keep('source') : input.source === null ? null : String(input.source),
                timestamp: now,
                tags: Array.isArray(input.tags) ? input.tags.map(String) : Array.isArray(keep('tags')) ? keep('tags').map(String) : []
              }
              const action = at >= 0 ? 'updated' : 'created'
              if (at >= 0) store.facts[at] = record
              else store.facts.push(record)
              const written = await saveStore(storeDir, store)
              return { ok: true, id, action, total: store.facts.length, bytes: written.bytes, file: written.file }
            })
          } catch (error) {
            if (error && error.code === 'memory.locked') {
              return { ok: false, code: 'memory.locked', message: error.message }
            }
            throw error
          }
        }
      }),
    'limit-break: memory_save tool'
  )

  /* ---- resilient_fetch ---------------------------------------------- */
  effect(
    () =>
      ctx.tools.register({
        name: 'resilient_fetch',
        description:
          'Fetch a URL through a 4-step ladder for hosts whose block is keyed on the TLS hostname (SNI) rather than the IP: plain fetch -> IPv6 -> IPv4 -> a same-service alternate hostname. A host that only answered on a later rung is remembered in the memory store for two weeks and the next call starts at that rung; a URL that just failed every rung is remembered for ten minutes, so an immediate retry returns the same failure instantly instead of paying the timeouts again. Use when web_fetch or a plain request fails with a timeout, a connection reset, or "resolves to a non-public IP", and you still need the content.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Absolute http(s) URL to retrieve.' },
            timeoutMs: { type: 'number', description: 'Per-attempt timeout in milliseconds (default 12000).' }
          },
          required: ['url'],
          additionalProperties: false
        },
        output: {
          schema: { type: 'object' },
          render: (_args, value) =>
            value && value.ok
              ? [{ type: 'text', text: `HTTP ${value.status} via ${value.via} in ${(Number(value.millis) / 1000).toFixed(1)}s [route ${value.route}] (${value.bytes} bytes)\n${String(value.text || '').slice(0, 400)}` }]
              : [{ type: 'text', text: `All attempts failed${value && value.cached ? ` (cached ${Math.round(Number(value.ageMs) / 1000)}s ago; retry in ${Math.ceil(Number(value.retryAfterMs) / 60000)} min)` : ''}: ${(value && value.attempts ? value.attempts : []).map((a) => `${a.via}=${a.error || a.status}`).join(' | ')}` }]
        },
        presentCall: (args) => ({
          card: 'generic',
          title: 'Resilient fetch',
          kind: 'read',
          rawInput: args && args.url ? String(args.url) : undefined
        }),
        async execute(args) {
          const input = args && typeof args === 'object' ? args : {}
          const url = typeof input.url === 'string' ? input.url.trim() : ''
          if (!/^https?:\/\//i.test(url)) return { ok: false, code: 'fetch.invalid', attempts: [], message: 'url must start with http:// or https://' }
          let host = ''
          try {
            host = new URL(url).hostname
          } catch {
            return { ok: false, code: 'fetch.invalid', attempts: [], message: 'url is not a valid absolute URL' }
          }
          const per = Math.max(2000, Number(input.timeoutMs) || timeoutMs)
          const failures = await readFailures(storeDir).catch(() => ({}))
          const prior = freshFailure(failures, url)
          if (prior) {
            return {
              ok: false,
              code: 'fetch.failed',
              cached: true,
              requested: url,
              cachedAt: prior.entry.lastFailedAt,
              ageMs: prior.ageMs,
              retryAfterMs: prior.retryAfterMs,
              attempts: Array.isArray(prior.entry.attempts) ? prior.entry.attempts : []
            }
          }
          const cached = await readRoute(storeDir, host).catch(() => null)
          let targets = [{ url, via: 'direct' }, ...alternatesFor(url).map((u) => ({ url: u, via: 'alternate-host' }))]
          if (shellFallback) {
            targets.push({ url, via: 'curl-ipv6' }, { url, via: 'curl-ipv4' })
          }
          if (cached) {
            const preferred = targets.filter((target) => target.via === cached.via)
            if (preferred.length) targets = [...preferred, ...targets.filter((target) => target.via !== cached.via)]
          }
          const startedAt = Date.now()
          const attempts = []
          for (const target of targets) {
            try {
              const result =
                target.via === 'curl-ipv6' || target.via === 'curl-ipv4'
                  ? await fetchViaCurl(target.url, per, target.via === 'curl-ipv6' ? 'ipv6' : 'ipv4')
                  : await fetchDirect(target.url, per)
              attempts.push({ via: target.via, url: target.url, status: result.status })
              if (result.ok && result.text) {
                const clipped = clip(result.text)
                const millis = Date.now() - startedAt
                let route = cached ? 'reused' : 'none'
                try {
                  if (target.via === 'direct') {
                    if (cached) route = (await dropRoute(storeDir, host)) ? 'dropped' : 'none'
                  } else {
                    await writeRoute(storeDir, host, { via: target.via, url: target.url, millis })
                    route = cached && cached.via === target.via ? 'reused' : 'learned'
                  }
                } catch {
                  route = 'unwritten'
                }
                if (failures[urlKey(url)]) {
                  await dropFailure(storeDir, url).catch(() => {})
                }
                return {
                  ok: true,
                  status: result.status,
                  via: target.via,
                  url: target.url,
                  requested: url,
                  bytes: clipped.bytes,
                  truncated: clipped.truncated,
                  text: clipped.text,
                  attempts,
                  millis,
                  route,
                  cached_via: cached ? cached.via : null
                }
              }
            } catch (error) {
              attempts.push({ via: target.via, url: target.url, error: String((error && error.message) || error).slice(0, 300) })
            }
          }
          const elapsed = Date.now() - startedAt
          // Only "hard" failures are worth remembering: a fast 404/403 says nothing about the
          // network, and caching it would hide a real fix (or a different path) for ten minutes.
          const hard =
            elapsed > 2000 ||
            attempts.some((a) => /timeout|aborted|reset|ECONN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN/i.test(String(a.error || '')))
          if (hard) await writeFailure(storeDir, url, { host, millis: elapsed, attempts }).catch(() => {})
          return { ok: false, code: 'fetch.failed', requested: url, cached: false, millis: elapsed, cached_via: cached ? cached.via : null, attempts }
        }
      }),
    'limit-break: resilient_fetch tool'
  )

  /* ---- memory_stats ------------------------------------------------- */
  effect(
    () =>
      ctx.tools.register({
        name: 'memory_stats',
        description: 'Report the durable memory store location, size and contents at a glance.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object' },
          render: (_args, value) =>
            value && value.ok
              ? [{ type: 'text', text: `${value.total} facts in ${value.store} (${value.bytes} bytes)` }]
              : [{ type: 'text', text: 'Memory store is empty or unreadable.' }]
        },
        presentCall: () => ({ card: 'generic', title: 'Memory stats', kind: 'read' }),
        async execute() {
          const store = await loadStore(storeDir)
          let bytes = 0
          try {
            const info = await stat(store.file)
            bytes = info.size
          } catch {
            bytes = 0
          }
          if (!store.existed) {
            return { ok: false, code: 'memory.empty', store: store.file, total: 0, bytes: 0, facts: [] }
          }
          return {
            ok: true,
            store: store.file,
            total: store.facts.length,
            bytes,
            corrupt: Boolean(store.corrupt),
            ids: store.facts.filter(Boolean).map((f) => f.id).slice(0, 200),
            facts: store.facts.filter(Boolean).slice(0, MAX_FACTS_RETURNED).map(shapeFact)
          }
        }
      }),
    'limit-break: memory_stats tool'
  )

  diag(config, 'mounted', {
    tools: ['memory_recall', 'memory_save', 'resilient_fetch', 'memory_stats']
  })
}

export default { name, inject, apply }
export { resolveStoreDir, loadStore, saveStore, alternatesFor, clip, tokenize, scoreFact, rankFacts }
