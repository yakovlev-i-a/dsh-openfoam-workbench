// A reused log name must not make a new run look finished.
//
// Reported from a real session: `.openfoam-runs/<logName>.log` is opened for
// writing by the wrapper only when the solver starts, one to two seconds after the
// launch (a bashrc is sourced first). Until then the *previous* run's file is still
// on disk — including its `End` — so the first snapshot read "the log ends with End
// at t = 0.5" and the new run was declared finished at the old time before it had
// written a byte. The cure is to empty the file before the launch, which this test
// pins.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSnapshot, startSolverRun, setSessionCwd} from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const sleep = (ms) => new Promise((res) => setTimeout(res, ms))

test('a reused logName starts empty, so the previous End is gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-log-'))
  mkdirSync(join(dir, '.openfoam-runs'), { recursive: true })
  const log = join(dir, '.openfoam-runs', 'reused.log')
  writeFileSync(log, 'Time = 0.5\nEnd\n\nFinalising parallel run\n')
  const cfg = { ...cwdOf(dir), foamRoots: {}, defaultDistribution: 'org' }

  // `/bin/bash` as the "bashrc" sources to nothing, so this needs no OpenFOAM.
  const run = startSolverRun(cfg, dir, ['sleep', '5'], '/bin/bash', { logName: 'reused.log' })
  try {
    assert.equal(readFileSync(log, 'utf8'), '', 'the log must be empty the moment the run starts')
    const snap = runSnapshot(cfg, run.id)
    assert.notEqual(snap.status, 'success', 'a run that has not written yet is not finished')
    assert.equal(snap.logState, null, 'and the log says nothing')
    assert.equal(snap.lastTime, null, 'in particular not the previous run time')
    await sleep(400)
    assert.notEqual(runSnapshot(cfg, run.id).status, 'success')
  } finally {
    try { process.kill(-run.pid, 'SIGKILL') } catch {}
  }
})
