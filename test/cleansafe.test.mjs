// A registry entry and a live run are not the same thing: `clean` must not delete
// the log a running solver still writes (its harness job streams it), and `dict_set`
// must ask before it changes a dictionary a live solver re-reads.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import caseTools from '../lib/tools/case.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function caseWithRuns({ live = true, done = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ofw-runsafe-'))
  const dir = join(root, 'case')
  mkdirSync(join(dir, 'system'), { recursive: true })
  mkdirSync(join(dir, 'constant'), { recursive: true })
  writeFileSync(join(dir, 'system', 'controlDict'), 'FoamFile { class dictionary; object controlDict; }\napplication icoFoam;\nendTime 1;\n')
  const runsDir = join(dir, '.openfoam-runs')
  mkdirSync(runsDir, { recursive: true })
  const now = Date.now()
  const record = (id, status, pid) => {
    writeFileSync(join(runsDir, `${id}.json`), JSON.stringify({ id, casePath: dir, runsDir, command: 'icoFoam', argv: ['icoFoam'], pid, startedAt: now - 60000, status, log: join(runsDir, `${id}.log`) }))
    writeFileSync(join(runsDir, `${id}.log`), 'Time = 0\n')
  }
  // Our own pid is alive for the duration of the test.
  if (live) record('runLive', 'running', process.pid)
  if (done) record('runDone', 'success', 999999)
  return { root, dir, runsDir }
}

const toolsFor = (root, approval) => caseTools({ cfg: { ...cwdOf(root), defaultDistribution: 'org', language: 'ru' }, getApproval: () => approval })

test('clean "runs" keeps the log of a live run and drops a finished one', async () => {
  const { root, dir, runsDir } = caseWithRuns()
  const clean = toolsFor(root, undefined).find((t) => t.name === 'openfoam_clean')
  const dry = await clean.execute({ casePath: dir, what: ['runs'], dryRun: true }, {})
  assert.deepEqual(dry.candidates.map((c) => c.rel), ['.openfoam-runs/runDone.log'])
  assert.equal(dry.skipped.length, 1)
  assert.equal(dry.skipped[0].id, 'runLive')
  assert.match(dry.skipped[0].reason, /still running/)
  const applied = await clean.execute({ casePath: dir, what: ['runs'], dryRun: false }, {})
  assert.deepEqual(applied.removed, ['.openfoam-runs/runDone.log'])
  assert.deepEqual(readdirSync(runsDir).sort(), ['runDone.json', 'runLive.json', 'runLive.log'])
})

test('clean "runRecords" removes record and log of a finished run only', async () => {
  const { root, dir, runsDir } = caseWithRuns()
  const clean = toolsFor(root, undefined).find((t) => t.name === 'openfoam_clean')
  const applied = await clean.execute({ casePath: dir, what: ['runRecords'], dryRun: false }, {})
  assert.deepEqual(applied.removed.sort(), ['.openfoam-runs/runDone.json', '.openfoam-runs/runDone.log'])
  assert.deepEqual(readdirSync(runsDir).sort(), ['runLive.json', 'runLive.log'])
  assert.ok(existsSync(join(runsDir, 'runLive.log')))
})

test('dict_set refuses a system edit while a run is alive when the approval is rejected', async () => {
  const { root, dir } = caseWithRuns({ done: false })
  let asked = 0
  const approval = { request: async () => { asked += 1; return 'rejected' } }
  const set = toolsFor(root, approval).find((t) => t.name === 'openfoam_dict_set')
  const r = await set.execute({ casePath: dir, file: 'controlDict', entry: 'endTime', value: '2', apply: true }, { agent: { id: 's1' }, callId: 'c1' })
  assert.equal(r.ok, false)
  assert.equal(r.applied, false)
  assert.equal(asked, 1)
  assert.equal(r.approval.outcome, 'rejected')
  assert.match(r.error, /approval rejected/i)
  assert.equal(r.liveRuns.length, 1)
  // nothing was written
  const text = await import('node:fs').then((m) => m.readFileSync(join(dir, 'system', 'controlDict'), 'utf8'))
  assert.match(text, /endTime 1;/)
})

test('dict_set writes a system edit with a live run when the approval allows it once', async () => {
  const { root, dir } = caseWithRuns({ done: false })
  const approval = { request: async () => 'allowed-once' }
  const set = toolsFor(root, approval).find((t) => t.name === 'openfoam_dict_set')
  const r = await set.execute({ casePath: dir, file: 'controlDict', entry: 'endTime', value: '2', apply: true }, { agent: { id: 's1' }, callId: 'c2' })
  assert.equal(r.ok, true)
  assert.equal(r.applied, true)
  assert.equal(r.approval.outcome, 'allowed-once')
  assert.equal(r.liveRuns.length, 1)
  const text = await import('node:fs').then((m) => m.readFileSync(join(dir, 'system', 'controlDict'), 'utf8'))
  assert.match(text, /endTime 2;/)
})

test('dict_set does not ask when the run is finished', async () => {
  const { root, dir } = caseWithRuns({ live: false })
  let asked = 0
  const approval = { request: async () => { asked += 1; return 'allowed-once' } }
  const set = toolsFor(root, approval).find((t) => t.name === 'openfoam_dict_set')
  const r = await set.execute({ casePath: dir, file: 'controlDict', entry: 'endTime', value: '3', apply: true }, { agent: { id: 's1' }, callId: 'c3' })
  assert.equal(r.ok, true)
  assert.equal(asked, 0)
  assert.equal(r.liveRuns, undefined)
})

test('a preview never asks even with a live run', async () => {
  const { root, dir } = caseWithRuns({ done: false })
  let asked = 0
  const approval = { request: async () => { asked += 1; return 'allowed-once' } }
  const set = toolsFor(root, approval).find((t) => t.name === 'openfoam_dict_set')
  const r = await set.execute({ casePath: dir, file: 'controlDict', entry: 'endTime', value: '4' }, { agent: { id: 's1' }, callId: 'c4' })
  assert.equal(r.ok, true)
  assert.equal(r.applied, false)
  assert.equal(asked, 0)
  assert.equal(r.liveRuns.length, 1)
})
