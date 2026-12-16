// A job object dies with the host process, the record on disk does not. Adoption
// re-registers the runs that outlived a restart, so their `End` still wakes the
// agent — and a run that finished while the host was down settles at once.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { adoptLiveRuns } from '../lib/jobs-bridge.js'
import { resetRunDirCache, resetSessionCwd, setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const END = ['      Time = 0.1s', '      End', ''].join('\n')
let seq = 0

/** A case with `n` run records; `pid` 0 is dead on every platform. */
function makeCase({ n = 1, pid = process.pid, owner = 'agent-a', status = 'running', tail = END } = {}) {
  resetRunDirCache()
  const root = mkdtempSync(join(tmpdir(), 'ofwb-adopt-'))
  const dir = join(root, 'caseA')
  const runs = join(dir, '.openfoam-runs')
  mkdirSync(runs, { recursive: true })
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), 'application foamRun;\nendTime 0.1;\n')
  const ids = []
  for (let i = 0; i < n; i += 1) {
    const id = 'runad' + (seq += 1).toString(36) + Date.now().toString(36).slice(-4)
    const log = join(runs, id + '.log')
    writeFileSync(log, tail)
    writeFileSync(join(runs, id + '.json'), JSON.stringify({
      id, casePath: dir, runsDir: runs, command: 'mpirun -np 4 foamMultiRun -parallel',
      argv: ['mpirun', '-np', '4', 'foamMultiRun', '-parallel'], pid, startedAt: Date.now() - 60000,
      status, log, ...(owner ? { owner } : {}),
    }))
    ids.push(id)
  }
  return { root, dir, runs, ids }
}

/** A job registry that records the specs and settles every job it is given. */
function fakeJobs() {
  const specs = []
  const outcomes = []
  return {
    specs,
    outcomes,
    start(spec) {
      const id = 'openfoam-test' + (specs.length + 1)
      specs.push({ spec, id })
      const hooks = spec.run({ id, append() {}, updateProgress() {} })
      hooks.done.then((o) => outcomes.push(o))
      return id
    },
  }
}

const tick = () => new Promise((r) => setTimeout(r, 60))

function clean(env) {
  try { rmSync(env.root, { recursive: true, force: true }) } catch {}
}

test('a run started by a previous host is adopted and settles as completed', async () => {
  const env = makeCase({ tail: END })
  const jobs = fakeJobs()
  const res = adoptLiveRuns({ ...cwdOf(env.root) }, jobs)
  assert.equal(res.adopted.length, 1)
  assert.equal(res.adopted[0].id, env.ids[0])
  assert.equal(res.adopted[0].owner, 'agent-a')
  assert.equal(jobs.specs.length, 1)
  assert.equal(jobs.specs[0].spec.kind, 'openfoam')
  assert.equal(jobs.specs[0].spec.owner, 'agent-a')
  await tick()
  assert.equal(jobs.outcomes.length, 1)
  assert.equal(jobs.outcomes[0].status, 'completed')
  const rec = JSON.parse(readFileSync(join(env.runs, env.ids[0] + '.json'), 'utf8'))
  assert.equal(rec.jobId, res.adopted[0].jobId)
  assert.equal(rec.status, 'success')
  clean(env)
})

test('a record without an owner is skipped: there is nobody to notify', () => {
  const env = makeCase({ owner: null })
  const jobs = fakeJobs()
  const res = adoptLiveRuns({ ...cwdOf(env.root) }, jobs)
  assert.equal(res.adopted.length, 0)
  assert.equal(jobs.specs.length, 0)
  assert.match(res.skipped[0].reason, /no owner/)
  clean(env)
})

test('a run that ended while the host was down is adopted and reports it', async () => {
  // The process is gone but the record still says running: that is exactly the
  // case where nobody was listening. Adoption produces the missing notice.
  const env = makeCase({ pid: 0 })
  const jobs = fakeJobs()
  const res = adoptLiveRuns({ ...cwdOf(env.root) }, jobs)
  assert.equal(res.adopted.length, 1)
  await tick()
  assert.equal(jobs.outcomes.length, 1)
  assert.equal(jobs.outcomes[0].status, 'completed')
  clean(env)
})

test('a run whose process died without End is adopted and reports a failure', async () => {
  const env = makeCase({ pid: 0, tail: 'Time = 0.02s\nSegmentation fault\n' })
  const jobs = fakeJobs()
  assert.equal(adoptLiveRuns({ ...cwdOf(env.root) }, jobs).adopted.length, 1)
  await tick()
  assert.equal(jobs.outcomes[0].status, 'failed')
  clean(env)
})

test('a finished record is left alone', () => {
  const env = makeCase({ status: 'success' })
  const jobs = fakeJobs()
  assert.equal(adoptLiveRuns({ ...cwdOf(env.root) }, jobs).adopted.length, 0)
  clean(env)
})

test('adoption is capped, so a busy registry cannot flood the job list', () => {
  const env = makeCase({ n: 4 })
  const jobs = fakeJobs()
  const res = adoptLiveRuns({ ...cwdOf(env.root) }, jobs, { limit: 2 })
  assert.equal(res.adopted.length, 2)
  assert.equal(jobs.specs.length, 2)
  clean(env)
})

test('mounting the plugin adopts a run left running by the previous host', async () => {
  const env = makeCase({})
  const jobs = fakeJobs()
  // The restricted context resolves optional services through ctx.get, and the
  // mount path is what has to call adoption — the unit above only proves the loop.
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register() {} },
    on: () => {},
    get: (name) => (name === 'jobs' ? jobs : undefined),
  }, { ...cwdOf(env.root) })
  await tick()
  assert.equal(jobs.specs.length, 1)
  assert.equal(jobs.specs[0].spec.owner, 'agent-a')
  const rec = JSON.parse(readFileSync(join(env.runs, env.ids[0] + '.json'), 'utf8'))
  assert.ok(rec.jobId)
  clean(env)
})

test('without a jobs service adoption is a no-op', () => {
  const env = makeCase({})
  assert.deepEqual(adoptLiveRuns({ ...cwdOf(env.root) }, undefined), { adopted: [], skipped: [] })
  clean(env)
})

test('runs in the session workspace are adopted once the first tool call reports it', async () => {
  const env = makeCase({ tail: END })
  resetSessionCwd()
  const tools = {}
  const jobs = fakeJobs()
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: (name) => (name === 'jobs' ? jobs
      : name === 'workingDirectory' ? { ensure: async () => env.root } : undefined),
  }, { enforceWorkspaceLayout: 'off', enforceToolRouting: 'off', storageDir: join(env.root, 'storage') })
  // The mount knew no session directory, so the record in env.root was not seen.
  const before = JSON.parse(readFileSync(join(env.runs, env.ids[0] + '.json'), 'utf8'))
  assert.equal(before.jobId, undefined)
  assert.equal(jobs.specs.length, 0)
  // The first tool call reports the session directory; adoption happens there.
  await tools.openfoam_usage_report.execute({}, { agent: { id: 'a' } })
  await tick()
  assert.equal(jobs.specs.length, 1)
  const after = JSON.parse(readFileSync(join(env.runs, env.ids[0] + '.json'), 'utf8'))
  assert.ok(after.jobId)
  assert.equal(after.status, 'success')
  clean(env)
})
