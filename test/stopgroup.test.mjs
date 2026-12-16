// A run is not its leader.
//
// Reported from a real session: `job_kill` on an `mpirun -np 6 foamRun` job removed
// `mpirun`, the six ranks kept solving, `openfoam_solver_stop` answered
// "already ended" because the leader pid was gone, and twelve leftover processes on
// six cores took the step time from 0.064 s to 2.5–5.8 s. Two facts made that
// possible: the stop signalled one pid, and "the leader is dead" was read as "the run
// is over". These tests pin the replacement: the stop signals the process group and
// every process still holding the log, and the snapshot says when something of the
// run is still alive.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRun, runSnapshot, stopRun, setSessionCwd} from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const sleep = (ms) => new Promise((res) => setTimeout(res, ms))

/** A run whose leader spawns a child that keeps its log redirect open. */
function fakeRun({ status = 'running' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ofw-stop-'))
  const runsDir = join(root, '.openfoam-runs')
  mkdirSync(runsDir, { recursive: true })
  const log = join(runsDir, 'runTEST.log')
  writeFileSync(log, 'starting\n')
  // `sleep` in the background inherits the redirect: it stands in for a rank that
  // outlives its leader, which is exactly the reported situation.
  const child = spawn('bash', ['-c', `sleep 30 > ${JSON.stringify(log)} 2>&1 & sleep 30`], {
    detached: true,
    stdio: 'ignore',
  })
  writeFileSync(
    join(runsDir, 'runTEST.json'),
    JSON.stringify(
      {
        id: 'runTEST',
        casePath: root,
        runsDir,
        command: 'mpirun -np 6 foamRun -parallel',
        argv: ['mpirun', '-np', '6', 'foamRun', '-parallel'],
        pid: child.pid,
        pgid: child.pid,
        startedAt: Date.now(),
        status,
        log,
      },
      null,
      2,
    ),
  )
  const cfg = { ...cwdOf(root), foamRoots: {}, defaultDistribution: 'org' }
  return { cfg, root, log, child }
}

test('a dead leader with living ranks is reported as leftover, not as finished', async () => {
  const { cfg, child } = fakeRun()
  try {
    await sleep(700)
    assert.equal(runSnapshot(cfg, 'runTEST').status, 'running')
    assert.equal(runSnapshot(cfg, 'runTEST').leftoverProcesses, undefined)
    // The job kill that only reaches the leader.
    process.kill(child.pid, 'SIGKILL')
    await sleep(600)
    const snap = runSnapshot(cfg, 'runTEST')
    assert.equal(snap.status, 'interrupted', 'the leader is gone, so the run is not running')
    assert.equal(snap.leftoverProcesses, true, 'but something of it is still alive')
    assert.ok(Array.isArray(snap.leftoverPids) && snap.leftoverPids.length > 0, 'the pids are named')
    assert.match(snap.leftoverNote, /openfoam_solver_stop/)
  } finally {
    try { process.kill(child.pid, 'SIGKILL') } catch {}
  }
})

test('a stop reaches the ranks whose leader is gone, and the run ends stopped', async () => {
  const { cfg, child } = fakeRun()
  try {
    await sleep(700)
    process.kill(child.pid, 'SIGKILL')
    await sleep(600)
    const stopped = stopRun(cfg, 'runTEST')
    assert.equal(stopped.ok, true)
    assert.equal(stopped.alreadyEnded, undefined, 'it must not refuse because the leader pid is dead')
    assert.ok(stopped.signalled.length > 0, 'the signal went to a pid that was still alive')
    await sleep(3800)
    const after = runSnapshot(cfg, 'runTEST')
    assert.equal(after.leftoverProcesses, undefined, 'nothing of the run is left')
    assert.equal(after.status, 'stopped')
    assert.equal(readRun(cfg, 'runTEST').status, 'stopped')
  } finally {
    try { process.kill(child.pid, 'SIGKILL') } catch {}
  }
})

test('a stop on a run that really ended says so and signals nothing', async () => {
  const { cfg } = fakeRun({ status: 'success' })
  const res = stopRun(cfg, 'runTEST')
  assert.equal(res.ok, true)
  assert.equal(res.alreadyEnded, true)
  assert.equal(res.signalled, undefined)
})
