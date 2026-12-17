# Changelog

All notable changes to `dsh-limit-break`. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow semver.

## 1.9.0 — 2026-11-19

### Fixed
- **A long id no longer outranks a short one for the same word.** Every id segment used to score the
  full id weight, so a qualifier-heavy id beat the fact that names the thing: with the store at 38
  facts, `env.dsh_renderer_spinner_cpu` won "which CPU is in this machine" over `env.cpu`, and
  `bench.gpu_monte_carlo` won "monte carlo pi benchmark on the CPU" over `bench.cpu_suite`. An id hit
  is now scaled by `1/sqrt(id segments)`. Full normalisation (1/length) was tried and rejected: it
  over-punished legitimate three-segment ids and pushed "what is the DSH home directory" down to rank
  5. Measured with `node tools/recall-bench.mjs`: **hit@1 0.85 → 0.95, MRR 0.900 → 0.950** from the
  scoring change alone.
- **`tool.memory_prune` is its own fact again.** The "why was memory_prune withdrawn" history was
  buried inside the long `tool.limit_break_plugin` fact, which no query about the removal could rank
  first; splitting it out (and pointing the tool fact at it) took the benchmark from 0.95 to **hit@1
  1.00 / hit@3 1.00 / MRR 1.000** on the 20 tuned questions.
- **The benchmark now reports a held-out set.** Nine questions written after the change, never used
  to pick it, run alongside the tuned twenty so a regression shows up and blind tuning does not look
  like progress: **9/9 both before and after** this round.

## 1.11.0 — 2026-12-04

### Fixed
- **Updating a fact no longer wipes the fields you did not pass.** `memory_save` rebuilt the whole
  record from its arguments, so a statement-only edit (a typo fix, a number refresh) silently
  replaced `value`, `unit`, `tags`, `details` and `source` with `null`/`[]`. Measured against the
  live store: **42 of 42 facts carried at least one of those fields** (details 29, source 33, tags
  42, value 22, unit 8), so every single update was a potential data loss. An update now merges:
  omitted fields keep their stored value. Pass `null` (or `[]` for tags) to clear one explicitly.
  The contract test gained `save merge`, which fails on 1.10.0 (`omitted value must survive an
  update`) and passes now.

### Changed
- **`verify` now tests the copy it ships in.** `tools/maintain.py verify` looked for the contract
  test next to the *repository* and fell back to a hardcoded absolute path, so running it inside
  `node_modules/dsh-limit-break` tested the developer's checkout instead: the installed 1.10.0
  reported `contract_test: PASS` while `PLUGIN_DIR=<installed>` failed on `omitted value must
  survive an update`. The test now ships as `tools/contract-test.mjs` and resolves `../lib/index.js`,
  so a package verifies itself; node comes from `$NODE`, then `PATH`, then the bundled runtime.
  Measured: installed 1.10.0 with the old `verify` → PASS (wrong); with the new one → FAIL on its
  own lib, PASS once 1.11.0 is installed.

- **`status` no longer cries wolf about the market listing when `raw.githubusercontent.com` flakes.**
  One run on 2026-12-11 reported `market listing not live yet (PR #8296 closed)` although the PR was
  merged, the entry file answered 200 through the contents API and the next run read
  `listed_in_market: true`. The check now reads the file twice: raw first, then the GitHub contents
  API. Only when both fail to confirm it does `status` report anything, and then it says whether the
  PR was merged (merged → "not reachable … do not re-submit", with both HTTP codes) instead of
  "not live yet". Output gains `listing_api_http`. Measured with a simulated raw failure: listed
  true via API and no problem; raw + API both down: the merged-but-unreachable wording.

## 1.10.0 — 2026-11-26

### Fixed
- **A Chinese question can now find the fact it is asking about.** `tokenize()` split on
  non-letter characters, and Chinese has no word breaks, so a whole clause arrived as one token:
  "磁盘空间一共腾出来多少" could only match an identical sentence, and recall against
  "2026-10-29 两轮磁盘清理：释放合计约 49GB" returned **nothing** (`memory.miss`) — the first CJK
  query tried in the paraphrase set came back empty. Tokens that contain CJK now also emit their
  overlapping character bigrams, so query and fact meet on `磁盘`. English ranking is unchanged
  (its tokens contain no CJK); the contract test gained a `CJK bigram recall` case that fails on
  1.9.0 and passes here.

### Added
- **A paraphrase benchmark, and the floor it exposes.** `tools/recall-bench.mjs` now runs a third
  set: 12 questions worded *without* the words the facts use ("which graphics chip is fitted to
  this machine", "磁盘空间一共腾出来多少"). On the 40-fact store it scores **hit@1 0.333,
  hit@3 0.667, MRR 0.486**, against 1.00 on the tuned twenty — the lexical scorer needs the
  question to share a rare word with the fact. The set is frozen and deliberately *not* tuned to:
  the number is a target for a synonym or embedding layer, not a dial.

### Changed
- **Equal scores are ordered by id, not by store order.** Two facts can score exactly the same
  (a CJK question that meets both on the same bigrams does), and the old sort left that to
  insertion order, so the same question could answer differently in two stores. Ties now fall back
  to `id`, which makes a benchmark run reproducible — and cost the paraphrase set one point
  (0.417 → 0.333) that had only been an artefact of insertion order.

## Unreleased

## 1.8.1 — 2026-11-12

### Fixed
- **Republish of the 1.8.0 change set.** `1.8.0` reached the npm registry as metadata only — its
  tarball (`dsh-limit-break-1.8.0.tgz`) returns 404 on every endpoint, so it cannot be installed.
  The code, tests and measurements are identical; `1.8.1` is the first installable build of the
  fetch-failure memory.

## 1.8.0 — 2026-11-12 (not installable from npm; superseded by 1.8.1)

### Changed
- **`resilient_fetch` remembers hard failures instead of re-walking the dead ladder.** A URL whose
  every rung failed is cached for ten minutes: the retry returns the recorded failure immediately
  (`cached: true`, `ageMs`, `retryAfterMs`) instead of paying one timeout per rung again. Measured on
  `en.wikipedia.org/robots.txt` (no alternate hostname applies) with the default 12 s per-rung
  timeout: cold **34.81 s**, 3 attempts → retry **0.01 s** — **3481× faster**; at 3 s per rung,
  13.26 s → 0.02 s.
- Failure entries live in `fetch-failures.json` next to the store, **not** in `facts.json`: a
  transient network blip is not durable knowledge and would pollute `memory_recall`. Reads are
  lock-free, writes take the same lock as `memory_save`, expired entries are pruned on write.
- Only *hard* failures are remembered (elapsed > 2 s, or a timeout/reset/DNS-class error): a fast
  404/403 says nothing about the network, so it is never cached. A different path on the same host
  still gets a real attempt, and a successful call deletes that URL's entry.
- `resilient_fetch` also returns `millis` on failure, and the failed-attempt rendering shows cached
  age and retry window.
- **`tools/fetch-fail-bench.mjs`** (new): cold vs cached retry, over-blocking check (different path),
  TTL-expiry check, and two healing checks (expired entry must not block a live URL; success must
  delete the entry). 10/10 checks PASS.

## 1.7.0 — 2026-11-05

### Changed
- **`resilient_fetch` remembers which rung worked instead of rediscovering it on every call.** A
  non-direct success is written back as `network.route.<host>` (14-day TTL, written under the same
  lock as `memory_save`) and the next call to that host starts at that rung; if a plain fetch starts
  working again the route is deleted, so an unblocked host heals itself. Measured on
  `en.wikipedia.org/wiki/Monte_Carlo_method` with the default 12 s per-rung timeout: cold **12.11 s**
  with attempts `direct>alternate-host`, warm **1.08 s / 1.14 s** with a single `alternate-host`
  attempt — **11.2× faster**; the tool now also reports `millis`, `route`
  (`learned|reused|dropped|none`) and `cached_via`.
- **`tools/fetch-route-bench.mjs`** (new): cold-vs-warm measurement for one blocked host plus a
  self-heal check (a seeded stale route must be dropped once direct works). 6/6 checks PASS.
- Route facts are ordinary facts: visible to `memory_recall`/`memory_stats`, removable with any
  store edit. Only fallback successes and self-heal events write, so a working network writes nothing.

### Notes
- No tool added, removed or renamed; store format unchanged. The tool description text now mentions
  the remembered route, which an already-open session will not see until its tool snapshot refreshes.
- `maintain.py status` still prints `market listing not live yet (PR #8296 closed)` while the same
  call reports `listed_in_market: true`: the check treats a merged-and-closed PR as not live. Left
  as-is, documented in MAINTAIN.md so the next round does not read it as a regression.

## 1.6.0 — 2026-10-29

### Fixed
- **`memory_save` no longer loses writes when two sessions save at the same time.** Saving was
  load → mutate → write-temp → rename with nothing serialising it, so concurrent writers each
  wrote a store missing the other's fact, and on Windows the losing `rename` often failed outright
  with `EPERM`. Saves now take a lock file created with `O_EXCL` around the whole read-modify-write,
  released in a `finally`; a lock left behind by a dead process is stolen after 15 s, and a writer
  that cannot get in within 8 s returns `{ ok: false, code: 'memory.locked' }` instead of throwing.
  A failed `stat` is never read as "stale" — that is exactly how two writers end up inside at once.
- **`tools/concurrency-selftest.mjs`** (new): spawns N worker processes that each save M facts,
  reads the store back, and counts what survived; it also checks stale-lock recovery.
  8 workers × 6 saves × 3 rounds on the same machine: **16–17 of 48 saves lost** and **up to 25 of
  48 saves failed with `EPERM`** before; **0 lost, 0 failed** after (also clean at 12 × 5 × 4 = 240
  saves, and a 60 s-old lock is recovered with 6/6 saves kept).

### Notes
- No tool added, removed or renamed: the four-tool ABI is untouched. Store format unchanged, and
  single-writer behaviour is identical (the lock is uncontended: one `open` + one `rm` per save).
- Read paths (`memory_recall`, `memory_stats`) do not take the lock.

## 1.5.0 — 2026-10-22

### Changed
- **`memory_recall` looks where you point it.** The scorer used raw substring counts over five
  lowercased blobs, which let common words outvote the one term that identifies a fact ("the",
  "how", "long"). It now drops English stopwords, stems (`slides`/`slide`, `rendering`/`render`),
  matches whole words with a prefix fallback (`ray` → `raytracer`), splits dotted ids into segments
  (`bench.gpu_monte_carlo` → `bench`/`gpu`/`monte`/`carlo`), weights each query token by idf
  against the live store, and adds a bonus for a whole-phrase hit in the statement.
- **`tools/recall-bench.mjs`** (new): 20 hand-labelled questions → hit@1, hit@3, MRR, misses
  printed. Same 20-fact store, before and after: **hit@1 0.75 → 0.95**, MRR **0.867 → 0.975**,
  hit@3 1.0 → 1.0. The remaining miss ("monte carlo pi benchmark on the CPU") is ambiguous
  between `bench.cpu_suite` and `bench.gpu_monte_carlo` and ranks second.

### Notes
- No tool added, removed or renamed: the four-tool ABI is untouched (see 1.4.0). `tokenize`,
  `scoreFact` and `rankFacts` are newly exported from `lib/index.js` only so the benchmark measures
  the shipped scorer instead of a copy of it.
- Store format unchanged; 1.2.x–1.4.0 stores load as-is.

## 1.4.0 — 2026-10-22

### Removed
- **`memory_prune` is gone.** Added in 1.3.0 and removed 18 hours later, because adding a tool
  to a running plugin **bricks existing sessions**: DSH projects the new tool as a
  `tool_addition` block when an old session resumes, and the API rejects the whole turn
  (`messages.196: tool_addition blocks can only be in system messages`). Two sessions died
  that way. The pruner logic was sound; the delivery was not. A plugin's tool set is part of
  the session ABI, not an implementation detail.
- `tools/prune-selftest.mjs` removed with the tool; `writeJsonAtomic` was only used by the
  pruner and went with it.

### Rules adopted
- The four tools are **frozen for the 1.x line**. No new tool, no removal: both change the
  tool set that old sessions were created under.
- Nothing is lost by removing the pruner: the store schema is unchanged, `facts.archive.json`
  stays valid, and 1.2.x / 1.3.0 stores load as-is.
## 1.3.0 — 2026-10-22

### Added
- **`memory_prune`: the manual cleanup, made repeatable.** The 2026-10-21 session pruned a
  27-fact store to 17 by hand — merging benchmark facts into a suite, deleting session state,
  dropping derivative copies. That judgment is now a tool with deterministic rules:
  `session-state` (a fact that reads as conversational state) and `exact-duplicate` (same
  statement; the richer fact survives). It reports a plan first, applies only with
  `apply: true`, copies the store to `facts.json.bak-<timestamp>`, and moves removed facts to
  `facts.archive.json`. Nothing is ever deleted. Softer suspicions — two facts citing the same
  measurements, two facts claiming opposite things on one topic — are returned as read-only
  warnings, since they need a human call.
- `tools/prune-selftest.mjs` covers the dry run (must not touch the store), the apply path
  (archive + backup), the richer-duplicate rule, and idempotence (a second run must not grow
  the archive).

## 1.2.1 — 2026-10-21

### Fixed
- **The log could not tell you which copy was live.** `User-Agent` and every
  `plugin-load.log` record now carry the version read from the installed `package.json`
  instead of a hard-coded string, and mount records add `moduleDir`. A rolled-back or
  hand-copied install is now visible in one line instead of a guess.
- **A doubly-activated plugin looked like a broken switch.** When a profile patch keeps a
  second `insert` row for the same id, the loader mounts the plugin twice, the bundle switch
  has nothing left to turn off, and the row switch is locked as *unaddressable*. Mounts are
  now counted per store and a second live mount writes a `duplicate-apply` record with a
  hint, so the misconfiguration is diagnosable from the log instead of from the symptom.

## 1.2.0 — 2026-10-20

### Fixed
- **A corrupt `facts.json` used to be silently replaced.** `loadStore` returned an empty
  store on `SyntaxError`, and the next `memory_save` overwrote the unreadable file. The file
  is now moved aside as `facts.json.corrupt-<epoch-ms>` before any new save, so recovery is
  possible and `memory_stats.corrupt` is not a silent wipe.
- **`memory_recall({ limit })` accepted `Infinity`/negative/NaN.** `Number(input.limit) || 8`
  let `Infinity` through to `slice()` (returns everything) and `-5` meant "all". The limit is
  now clamped to `[1, 12]`, non-numeric falls back to 8.
- **A relative `DSH_HOME` put the store in the host's cwd.** Resolution now anchors a relative
  value against `process.cwd()` and returns an absolute path, so the same store is found on
  every launch.
- **`plugin-load.log` could grow forever.** The log is now trimmed to the last 500 lines and
  capped at 256 KiB (a single un-newlined line cannot bypass the cap).
- **`resilient_fetch` buffered the whole response before clipping it.** One large page could
  exhaust memory; the body is now read with a 2 MiB cap (`readCapped`), then clipped to 20 000
  chars as before.
- `memory_save` rejects ids over 200 chars and statements over 20 000 chars instead of writing
  them.

### Added
- `test_plugin.mjs` grew six contract cases: limit clamping, corrupt-store recovery, log
  trimming, relative `DSH_HOME` resolution, long-id rejection, plus the original round trip,
  fetch ladder and alternate-host rewrite.
- README section "Known limits" — the honest list of what these tools still cannot do.

## 1.1.0 — 2026-10-20

### Added
- `MAINTAIN.md` — the maintenance runbook (probe → break → evolve → publish → record).
- `CHANGELOG.md` — this file.
- `tools/maintain.py` — three verbs: `status` (npm / GitHub / listing / drift),
  `probe` (environment baseline with diff-against-previous), `verify` (contract test).
  Shipped in the tarball so the loop is reproducible on any machine, not just this one.

## 1.0.2 — 2026-10-20

### Fixed
- Package metadata: `author` and `repository` now present in the published tarball.

## 1.0.1 — 2026-10-20

### Added
- Real implementation of the four tools (`memory_recall`, `memory_save`,
  `resilient_fetch`, `memory_stats`) plus `dsh.bundle` so the app can mount it.

## 1.0.0 — 2026-10-20

### Added
- First published tarball. Shipped without metadata (superseded by 1.0.1).

## 0.0.0-stage — 2026-10-20

### Added
- Placeholder version created while npm staged publishing was blocking 1.0.0.
  Not installable in any meaningful sense.
