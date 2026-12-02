// The run <-> harness-job bridge: a stream over a growing log, the outcome
// wording that reaches the completion notice, and the cancellation contract
// (a closed session must not kill a production run).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { endTimeOf, logTailSource, progressLine, runOutcome, startRunJob } from '../lib/jobs-bridge.js'
import runTools from '../lib/tools/run.js'

const scratch = () => mkdtempSync(join(tmpdir(), 'ofw-jobs-'))

test('logTailSource reads incrementally and never repeats a byte', () => {
  const dir = scratch()
  try {
    const log = join(dir, 'run.log')
    writeFileSync(log, 'Time = 0.1\nEnd\n')
    const src = logTailSource(log)
    const first = src.read(0)
    assert.equal(first.text, 'Time = 0.1\nEnd\n')
    assert.equal(first.nextOffset, Buffer.byteLength(first.text))
    assert.equal(first.lossy, false)
    // nothing new
    assert.deepEqual(src.read(first.nextOffset), { text: '', nextOffset: first.nextOffset, lossy: false })
    // a tail appended after the first read is exactly what the next read returns
    appendFileSync(log, 'Time = 0.2\n')
    const second = src.read(first.nextOffset)
    assert.equal(second.text, 'Time = 0.2\n')
    assert.equal(second.nextOffset, first.nextOffset + Buffer.byteLength(second.text))
    assert.equal(src.read(0).text.endsWith('Time = 0.2\n'), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('logTailSource cuts on a line boundary and stays resumable', () => {
  const dir = scratch()
  try {
    const log = join(dir, 'run.log')
    const body = 'aaaa\nbbbb\ncccc\ndddd\neeee\nffff\n'
    writeFileSync(log, body)
    const src = logTailSource(log, { maxChunk: 12 })
    // 12 bytes lands inside "cccc": the chunk is cut back to the last newline.
    const a = src.read(0)
    assert.equal(a.text, 'aaaa\nbbbb\n')
    assert.equal(a.nextOffset, 10)
    const b = src.read(a.nextOffset)
    assert.equal(b.text, 'cccc\ndddd\n')
    assert.equal(b.nextOffset, 20)
    const c = src.read(b.nextOffset)
    assert.equal(c.text, 'eeee\nffff\n')
    assert.equal(c.nextOffset, Buffer.byteLength(body))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('logTailSource restarts and reports loss when the log was replaced', () => {
  const dir = scratch()
  try {
    const log = join(dir, 'run.log')
    writeFileSync(log, 'a'.repeat(50) + '\n')
    const src = logTailSource(log)
    const big = src.read(0)
    assert.equal(big.nextOffset, 51)
    writeFileSync(log, 'new\n')
    const after = src.read(51)
    assert.equal(after.lossy, true)
    assert.equal(after.text, 'new\n')
    assert.equal(after.nextOffset, 4)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('logTailSource reports an empty read for a missing file and stays at its offset', () => {
  const src = logTailSource('/nonexistent/openfoam/ofw-run.log')
  assert.deepEqual(src.read(7), { text: '', nextOffset: 7, lossy: false })
})

test('runOutcome maps every terminal state to an actionable notice', () => {
  assert.deepEqual(runOutcome({ status: 'success', lastTime: 0.5 }), { status: 'completed', detail: 'the log ends with End at t=0.5' })
  assert.equal(runOutcome({ status: 'stopped' }).status, 'killed')
  const died = runOutcome({ status: 'interrupted', logState: 'failed' })
  assert.equal(died.status, 'failed')
  assert.match(died.detail, /died/)
  const ended = runOutcome({ status: 'interrupted', logState: 'running' })
  assert.equal(ended.status, 'failed')
  assert.match(ended.detail, /without End/)
  assert.equal(runOutcome(null).status, 'failed')
  assert.match(runOutcome({ status: 'weird' }).detail, /weird/)
})

test('progressLine carries the state and the physical time', () => {
  assert.equal(progressLine({ status: 'running', lastTime: 0.25 }), 'running · t=0.25')
  assert.equal(progressLine({ status: 'running', lastTime: null }), 'running · t=?')
  assert.equal(progressLine(null), 'no registry record yet')
})

test('progressLine names the destination when the case has an endTime', () => {
  assert.equal(progressLine({ status: 'running', lastTime: 0.0002 }, '0.02'), 'running · t=0.0002 / 0.02')
  assert.equal(progressLine({ status: 'running', lastTime: null }, '1e-05'), 'running · t=? / 1e-05')
})

test('endTimeOf reads controlDict and refuses a non-numeric expression', () => {
  const dir = scratch()
  try {
    const caseDir = join(dir, 'case')
    mkdirSync(join(caseDir, 'system'), { recursive: true })
    writeFileSync(join(caseDir, 'system', 'controlDict'), [
      'FoamFile { version 2.0; format ascii; class dictionary; object controlDict; }',
      'application foamRun;',
      'endTime 0.02;',
    ].join('\n'))
    assert.equal(endTimeOf(caseDir), '0.02')
    writeFileSync(join(caseDir, 'system', 'controlDict'), 'endTime $stopAt;\n')
    assert.equal(endTimeOf(caseDir), null)
    assert.equal(endTimeOf(join(dir, 'absent')), null)
    assert.equal(endTimeOf(undefined), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('startRunJob degrades gracefully without the service, an owner or a log', () => {
  assert.deepEqual(startRunJob({}), { ok: false, reason: 'the DSH jobs service is not mounted' })
  assert.match(startRunJob({ jobs: {}, owner: 's1' }).reason, /jobs service is not mounted/)
  assert.match(startRunJob({ jobs: { start() {} }, owner: null, logPath: 'x', snapshot: () => null }).reason, /no agent identity/)
  assert.match(startRunJob({ jobs: { start() {} }, owner: 's1' }).reason, /no log to stream/)
})

/** A registry stand-in that keeps the spec so the producer hooks can be exercised. */
function fakeRegistry() {
  const state = { spec: null, progress: [] }
  return {
    state,
    start(spec) { state.spec = spec; return 'openfoam-test1' },
  }
}

test('the registered job streams the log, reports progress and settles completed', async () => {
  const dir = scratch()
  try {
    const log = join(dir, 'run.log')
    writeFileSync(log, 'Time = 0.1\nEnd\n')
    const caseDir = join(dir, 'case')
    mkdirSync(join(caseDir, 'system'), { recursive: true })
    writeFileSync(join(caseDir, 'system', 'controlDict'), 'endTime 0.1;\n')
    const jobs = fakeRegistry()
    let polls = 0
    const res = startRunJob({
      jobs,
      owner: 'session-1',
      toolCall: { callId: 'c1', rootCallId: 'r1' },
      label: 'foamRun in cavity',
      logPath: log,
      runId: 'runabc',
      casePath: caseDir,
      pollMs: 5,
      snapshot: () => { polls += 1; return polls < 2 ? { status: 'running', running: true, lastTime: 0.05 } : { status: 'success', running: false, lastTime: 0.1 } },
    })
    assert.deepEqual(res, { ok: true, jobId: 'openfoam-test1' })
    const spec = jobs.state.spec
    assert.equal(spec.kind, 'openfoam')
    assert.equal(spec.label, 'foamRun in cavity')
    assert.equal(spec.owner, 'session-1')
    assert.deepEqual(spec.toolCall, { callId: 'c1', rootCallId: 'r1' })
    assert.equal(spec.output.length, 1)
    assert.equal(spec.output[0].read(0).text, 'Time = 0.1\nEnd\n')
    const progress = []
    const hooks = spec.run({ id: 'openfoam-test1', append() {}, updateProgress: (l) => progress.push(l) })
    assert.equal(typeof hooks.cancel, 'function')
    const outcome = await hooks.done
    assert.equal(outcome.status, 'completed')
    assert.match(outcome.detail, /End/)
    assert.ok(progress.length >= 1)
    assert.match(progress[0], /^running · t=0.05 \/ 0.1$/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('cancelling detaches by default: the note says the solver keeps running', async () => {
  const dir = scratch()
  try {
    let stopped = false
    const jobs = fakeRegistry()
    const res = startRunJob({
      jobs,
      owner: 'session-1',
      label: 'foamRun in cavity',
      logPath: join(dir, 'run.log'),
      runId: 'runabc',
      pollMs: 1000,
      stop: () => { stopped = true },
      snapshot: () => ({ status: 'running', running: true, lastTime: 0.1 }),
    })
    assert.equal(res.ok, true)
    const hooks = jobs.state.spec.run({ id: 'openfoam-test1', append() {}, updateProgress() {} })
    hooks.cancel('user asked')
    const outcome = await hooks.done
    assert.equal(outcome.status, 'killed')
    assert.match(outcome.detail, /keeps running as runabc/)
    assert.equal(stopped, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('jobStopOnCancel makes a cancel stop the solver', async () => {
  const dir = scratch()
  try {
    let stopped = null
    const jobs = fakeRegistry()
    startRunJob({
      jobs,
      owner: 'session-1',
      label: 'foamRun in cavity',
      logPath: join(dir, 'run.log'),
      runId: 'runabc',
      pollMs: 1000,
      stopOnCancel: true,
      stop: (reason) => { stopped = reason },
      snapshot: () => ({ status: 'running', running: true, lastTime: 0.1 }),
    })
    const hooks = jobs.state.spec.run({ id: 'openfoam-test1', append() {}, updateProgress() {} })
    hooks.cancel('free the cores')
    const outcome = await hooks.done
    assert.equal(outcome.status, 'killed')
    assert.equal(stopped, 'free the cores')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a registry that throws is reported, not propagated', () => {
  const res = startRunJob({
    jobs: { start() { throw new Error('no attached controller') } },
    owner: 'session-1',
    label: 'x',
    logPath: '/tmp/x.log',
    snapshot: () => null,
  })
  assert.equal(res.ok, false)
  assert.match(res.reason, /no attached controller/)
})

test('a registry that returns no id is reported', () => {
  const res = startRunJob({
    jobs: { start() { return undefined } },
    owner: 'session-1',
    label: 'x',
    logPath: '/tmp/x.log',
    snapshot: () => null,
  })
  assert.equal(res.ok, false)
  assert.match(res.reason, /returned no job id/)
})

test('run_watch no longer tells the agent to build its own bash watchdog', () => {
  const tools = runTools({ cfg: {}, getJobs: () => undefined })
  const watch = tools.find((t) => t.name === 'openfoam_run_watch')
  assert.ok(watch)
  const text = String(watch.description || '')
  assert.doesNotMatch(text, /Bash background job/i)
  assert.match(text, /harness job/)
  assert.match(text, /wakes you/)
  // the async tool advertises the same contract
  const async_ = tools.find((t) => t.name === 'openfoam_run_solver_async')
  assert.match(String(async_.description || ''), /harness (background )?job/)
})

test('a run that stops writing closes its job as stalled, with a way out', async () => {
  const dir = scratch()
  try {
    const log = join(dir, 'run.log')
    writeFileSync(log, 'Time = 0.1\n')
    const jobs = fakeRegistry()
    const res = startRunJob({
      jobs,
      owner: 'session-1',
      label: 'foamRun in cavity',
      logPath: log,
      runId: 'runstall',
      pollMs: 5,
      stallCloseMs: 25,
      snapshot: () => ({ status: 'stalled', running: true, lastTime: 0.1, logRate: 0 }),
    })
    assert.equal(res.ok, true)
    const outcome = await jobs.state.spec.run({ updateProgress() {} }).done
    assert.equal(outcome.status, 'failed')
    assert.match(outcome.detail, /no output for \d+ min/)
    assert.match(outcome.detail, /openfoam_solver_status/)
    assert.match(outcome.detail, /openfoam_solver_stop/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a stalled run keeps its job when the grace window is off', async () => {
  const dir = scratch()
  try {
    const log = join(dir, 'run.log')
    writeFileSync(log, 'Time = 0.1\n')
    const jobs = fakeRegistry()
    startRunJob({
      jobs,
      owner: 'session-1',
      label: 'foamRun in cavity',
      logPath: log,
      runId: 'runnostall',
      pollMs: 5,
      stallCloseMs: 0,
      snapshot: () => ({ status: 'stalled', running: true, lastTime: 0.1 }),
    })
    const hooks = jobs.state.spec.run({ updateProgress() {} })
    const raced = await Promise.race([hooks.done, new Promise((r) => setTimeout(() => r('still-open'), 60))])
    assert.equal(raced, 'still-open')
    // The interval is referenced on purpose, so an open job must be closed by the
    // test or node would keep running (that is the feature, not a leak).
    hooks.cancel('test over')
    const outcome = await hooks.done
    assert.equal(outcome.status, 'killed')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
