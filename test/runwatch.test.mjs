// A run's log is the authority, not the registry record written by a previous
// host: a finished multi-region run ends with `End` then `Finalising parallel
// run`, a named log lives beside <id>.log, and a parallel log indents `Time =`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { countTimeSteps, logFinished, logState, resetRunDirCache, runSnapshot, setSessionCwd} from '../lib/runtime.js'
import { steadyFrom } from '../lib/of-case.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function mount(cfg = {}) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: () => undefined,
  }, { ...cfg })
  return tools
}

let seq = 0

/** A case with a run registry entry; `pid` 0 is dead on every platform. */
function makeRun({ tail, logName = null, status = 'running' }) {
  resetRunDirCache()
  const root = mkdtempSync(join(tmpdir(), 'ofwb-watch-'))
  const dir = join(root, 'caseA')
  const runs = join(dir, '.openfoam-runs')
  mkdirSync(join(dir, 'system'), { recursive: true })
  mkdirSync(runs, { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), 'application foamRun;\nendTime 0.1;\n')
  const id = 'runabc' + (seq += 1).toString(36) + Date.now().toString(36).slice(-4)
  const log = join(runs, (logName || id) + '.log')
  writeFileSync(log, tail)
  writeFileSync(join(runs, id + '.json'), JSON.stringify({
    id, casePath: dir, runsDir: runs, command: 'mpirun -np 4 foamMultiRun -parallel',
    argv: ['mpirun', '-np', '4', 'foamMultiRun', '-parallel'], pid: 0, startedAt: Date.now() - 60000,
    status, log,
  }))
  return { root, dir, id, log }
}

const MULTI_REGION_END = [
  '      Time = 0.09999s',
  '      ExecutionTime = 1977.9 s  ClockTime = 1978 s',
  '      Time = 0.1s',
  '      ExecutionTime = 1808.3503 s  ClockTime = 1978 s',
  '',
  '      End',
  '      ',
  '      Finalising parallel run',
  '',
].join('\n')

test('a multi-region log that ends with End then "Finalising parallel run" counts as finished', () => {
  const { root, id } = makeRun({ tail: MULTI_REGION_END })
  try {
    const cfg = { ...cwdOf(root) }
    assert.equal(logFinished(cfg, id), true)
    assert.equal(logState(cfg, id), 'finished')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a run started with logName is read from its own log, not from <id>.log', () => {
  const { root, id } = makeRun({ tail: MULTI_REGION_END, logName: 'stage1-coupled' })
  try {
    const s = runSnapshot({ ...cwdOf(root) }, id)
    assert.equal(s.status, 'success')
    assert.equal(s.lastTime, 0.1)
    assert.equal(s.lastTimeFromLog, 0.1)
    assert.match(s.logTail, /End/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a stale "interrupted" record is corrected by a log that reached End', () => {
  const { root, id } = makeRun({ tail: MULTI_REGION_END, logName: 'stage1c', status: 'interrupted' })
  try {
    const s = runSnapshot({ ...cwdOf(root) }, id)
    assert.equal(s.status, 'success')
    assert.equal(s.logState, 'finished')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('countTimeSteps counts indented parallel Time lines', () => {
  const { root, log, id } = makeRun({ tail: MULTI_REGION_END })
  try {
    assert.equal(countTimeSteps(log).count, 2)
    const cfg = { ...cwdOf(root) }
    assert.equal(runSnapshot(cfg, id).lastTime, 0.1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('an mpirun signal crash is a failed log, not a running one', () => {
  const tail = [
    '      Time = 0.2s',
    '--------------------------------------------------------------------------',
    'mpirun noticed that process rank 2 with PID 416390 on node host exited on signal 8',
    '[host:416390] Signal: Floating point exception (8)',
  ].join('\n')
  const { root, id } = makeRun({ tail })
  try {
    const cfg = { ...cwdOf(root) }
    assert.equal(logState(cfg, id), 'failed')
    assert.equal(logFinished(cfg, id), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('run_watch returns the verdict of a finished run without waiting', async () => {
  const { root, id } = makeRun({ tail: MULTI_REGION_END })
  try {
    const tools = mount({ ...cwdOf(root) })
    const v = await tools.openfoam_run_watch.execute({ run_id: id, timeout_s: 30 })
    assert.equal(v.ok, true)
    assert.equal(v.state, 'finished')
    assert.equal(Number(v.time), 0.1)
    assert.equal(v.waitedSeconds, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('solver_status reports endTimeReached and the log verdict', async () => {
  const { root, id } = makeRun({ tail: MULTI_REGION_END, logName: 'stage1b' })
  try {
    const tools = mount({ ...cwdOf(root) })
    const s = await tools.openfoam_solver_status.execute({ run_id: id })
    assert.equal(s.ok, true)
    assert.equal(s.status, 'success')
    assert.equal(s.logState, 'finished')
    assert.equal(s.lastTime, 0.1)
    assert.equal(s.endTimeReached, true)
    assert.match(s.logVerdict, /End/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('steady detection reads system/<region>/fvSchemes and system/fvSchemes', () => {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-steady-'))
  try {
    const single = join(root, 'single')
    mkdirSync(join(single, 'system'), { recursive: true })
    writeFileSync(join(single, 'system', 'fvSchemes'), 'ddtSchemes\n{\n    default steadyState;\n}\n')
    assert.equal(steadyFrom(single, ['']), true)
    writeFileSync(join(single, 'system', 'fvSchemes'), 'ddtSchemes\n{\n    default Euler;\n}\n')
    assert.equal(steadyFrom(single, ['']), false)

    // Multi-region: the first region that has a ddtSchemes default answers.
    const multi = join(root, 'multi')
    mkdirSync(join(multi, 'system', 'fluid'), { recursive: true })
    writeFileSync(join(multi, 'system', 'fluid', 'fvSchemes'), 'ddtSchemes\n{\n    default localEuler;\n}\n')
    assert.equal(steadyFrom(multi, ['fluid', 'solid']), false)
    // A case without any fvSchemes stays undecided instead of guessing.
    assert.equal(steadyFrom(join(root, 'empty'), ['fluid']), null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('run_watch reports the whole log step count, and solver_status honours lines', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-runs-steps-'))
  const caseDir = join(root, 'case')
  const runs = join(caseDir, '.openfoam-runs')
  mkdirSync(runs, { recursive: true })
  const log = join(runs, 'long.log')
  // 2000 steps, but only the tail fits in the 200 KB window the poller reads.
  const step = (i) => `Time = ${(i * 1e-4).toFixed(6)}s\nCourant Number mean: 0.01 max: 0.02\nsolving for p, Initial residual = 1e-05, Final residual = 1e-08, No Iterations 2\n`
  const filler = 'x'.repeat(200)
  let text = ''
  for (let i = 1; i <= 2000; i++) text += step(i) + (i % 50 === 0 ? filler + '\n' : '')
  text += 'End\n'
  writeFileSync(log, text)
  writeFileSync(join(runs, 'runSTEPS.json'), JSON.stringify({ id: 'runSTEPS', casePath: caseDir, runsDir: runs, log, argv: ['foamRun'], command: 'foamRun', pid: 0, startedAt: Date.now() - 5000, status: 'running' }))
  try {
    resetRunDirCache()
    const tools = mount({ ...cwdOf(root) })
    const w = await tools.openfoam_run_watch.execute({ run_id: 'runSTEPS', casePath: caseDir })
    assert.equal(w.ok, true, w.error)
    assert.equal(w.state, 'finished')
    assert.equal(w.steps, 2000, 'the absolute step count, not the count inside the tail window')
    assert.ok(w.stepsInWindow <= w.steps)

    const s3 = await tools.openfoam_solver_status.execute({ run_id: 'runSTEPS', casePath: caseDir, lines: 3 })
    assert.equal(s3.ok, true, s3.error)
    assert.equal(s3.logTailLines, 3)
    const kept = s3.logTail.split('\n')
    assert.equal(kept.length, 3)
    assert.ok(s3.logTail.length < String(text).length / 10, 'three lines, not three kilobytes')
    const sDefault = await tools.openfoam_solver_status.execute({ run_id: 'runSTEPS', casePath: caseDir })
    assert.equal(sDefault.logTailLines, 40)
    assert.ok(sDefault.logTail.split('\n').length <= 40)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a run in a case outside the session workspace is reachable when casePath is given', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-runs-out-'))
  const caseDir = join(root, 'deep', 'case')
  const runs = join(caseDir, '.openfoam-runs')
  mkdirSync(runs, { recursive: true })
  const log = join(runs, 'stage.log')
  writeFileSync(log, 'Time = 0.1\nsolving for p, Initial residual = 1e-05, Final residual = 1e-08, No Iterations 2\nEnd\n\nFinalising parallel run\n')
  writeFileSync(join(runs, 'runOUTSIDE.json'), JSON.stringify({ id: 'runOUTSIDE', casePath: caseDir, runsDir: runs, log, argv: ['mpirun', '-np', '2', 'foamRun', '-parallel'], command: 'mpirun -np 2 foamRun -parallel', pid: 0, startedAt: Date.now() - 1000, status: 'running' }))
  try {
    resetRunDirCache()
    // the session workspace does not contain this case: the scan cannot find it
    const tools = mount({ ...cwdOf(join(root, 'elsewhere')), runsDir: null })
    const blind = await tools.openfoam_solver_status.execute({ run_id: 'runOUTSIDE' })
    assert.equal(blind.ok, false)
    assert.match(blind.error, /no such run/)
    resetRunDirCache()
    const seen = await tools.openfoam_solver_status.execute({ run_id: 'runOUTSIDE', casePath: caseDir })
    assert.equal(seen.ok, true)
    assert.equal(seen.logState, 'finished')
    assert.equal(seen.status, 'success')
    assert.equal(seen.lastTime, 0.1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('dict_set warns that a live run will re-read the dictionary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-live-'))
  const caseDir = join(root, 'case')
  mkdirSync(join(caseDir, 'system'), { recursive: true })
  writeFileSync(join(caseDir, 'system', 'controlDict'), 'FoamFile { version 2.0; format ascii; }\napplication icoFoam;\nendTime 1;\ndeltaT 0.001;\n')
  const runs = join(caseDir, '.openfoam-runs')
  mkdirSync(runs, { recursive: true })
  writeFileSync(join(runs, 'runLIVE.log'), 'Time = 0.002s\nCourant Number max: 0.1\n')
  writeFileSync(join(runs, 'runLIVE.json'), JSON.stringify({ id: 'runLIVE', casePath: caseDir, runsDir: runs, log: join(runs, 'runLIVE.log'), command: 'icoFoam', argv: ['icoFoam'], pid: process.pid, pgid: process.pid, startedAt: Date.now(), status: 'running' }))
  try {
    resetRunDirCache()
    const tools = mount({ ...cwdOf(root) })
    const preview = await tools.openfoam_dict_set.execute({ casePath: caseDir, file: 'controlDict', entry: 'endTime', value: '2' })
    assert.equal(preview.preview, true)
    assert.match(preview.runNote, /runLIVE/)
    assert.match(preview.runNote, /re-opened when its timestamp changes/)
    assert.deepEqual(preview.liveRuns.map((r) => r.runId), ['runLIVE'])
    // A dictionary outside system/ is not re-read, so the note stays away.
    mkdirSync(join(caseDir, 'constant'), { recursive: true })
    writeFileSync(join(caseDir, 'constant', 'transportProperties'), 'FoamFile { version 2.0; format ascii; }\nnu 1e-05;\n')
    const other = await tools.openfoam_dict_set.execute({ casePath: caseDir, file: 'transportProperties', entry: 'nu', value: '2e-05' })
    assert.equal(other.runNote, undefined)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
