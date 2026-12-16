// A run does not own the machine.
//
// `mpirun -np 8 foamRun` on a six-core box with three other runs already plugged in
// starts happily, and the only symptom is that everything gets slower — no error, no
// warning, and the step time quietly doubles. These tests pin the gate that turns
// "more ranks than free cores" into a question for the user, and the note that says
// the numbers when the run goes ahead anyway.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { busyRanks, capacityNote, capacityVerdict, hostCapacity, ranksRequested } from '../lib/capacity.js'
import { parallelCapacityPrompt } from '../lib/needs-input.js'
import { resetRunDirs, runningRanks, setSessionCwd} from '../lib/runtime.js'
import runTools from '../lib/tools/run.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

test('the ranks a command asks for: only a real launcher counts', () => {
  assert.equal(ranksRequested('mpirun -np 8 foamRun -parallel'), 8)
  assert.equal(ranksRequested('mpirun -np=4 foamRun -parallel'), 4)
  assert.equal(ranksRequested('mpirun -n 2 foamRun -parallel'), 2)
  assert.equal(ranksRequested('mpiexec -np 3 foamMultiRun -parallel'), 3)
  assert.equal(ranksRequested('foamRun'), 1, 'a serial run asks for one rank')
  assert.equal(ranksRequested('foamRun -np 8'), 1, 'no launcher, so the -np is not a rank count')
  assert.equal(ranksRequested('mpirun foamRun -parallel'), 1, 'a launcher without -np runs one rank')
  assert.equal(ranksRequested('mpirun -np 0 foamRun'), 1, 'a nonsense count never becomes zero ranks')
  assert.equal(ranksRequested(''), 1)
})

test('host capacity honours an override and stays sane without one', () => {
  assert.deepEqual(hostCapacity({ cpus: 4, load1: 1.5 }), { cpus: 4, load1: 1.5 })
  const real = hostCapacity()
  assert.ok(real.cpus >= 1, 'a host always has at least one usable CPU')
  assert.ok(real.load1 >= 0)
})

test('the verdict separates "more ranks than free" from "a busy machine"', () => {
  const conflict = capacityVerdict({ requested: 8, cpus: 6, load1: 1, busy: 0 })
  assert.equal(conflict.free, 6)
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.pressured, false)

  const fits = capacityVerdict({ requested: 4, cpus: 6, load1: 1, busy: 2 })
  assert.equal(fits.free, 4)
  assert.equal(fits.conflict, false)

  const busyButFits = capacityVerdict({ requested: 1, cpus: 6, load1: 30, busy: 0 })
  assert.equal(busyButFits.conflict, false, 'one rank always fits on an idle-capacity host')
  assert.equal(busyButFits.pressured, true, 'load 30 on six cores is worth a note')

  const allHeld = capacityVerdict({ requested: 1, cpus: 6, load1: 0, busy: 6 })
  assert.equal(allHeld.free, 0)
  assert.equal(allHeld.conflict, true, 'our own runs can book every core')
})

test('busy ranks count only runs that are still alive', () => {
  const runs = [
    { status: 'running', command: 'mpirun -np 4 foamRun -parallel' },
    { status: 'stalled', command: 'mpirun -np 2 foamMultiRun -parallel' },
    { status: 'stopping', command: 'foamRun' },
    { status: 'success', command: 'mpirun -np 8 foamRun -parallel' },
    { status: 'failed', command: 'mpirun -np 16 foamRun -parallel' },
    { status: 'interrupted', command: 'mpirun -np 32 foamRun -parallel' },
  ]
  assert.equal(busyRanks(runs), 7, 'a finished run frees its ranks; a stalled one does not')
  assert.equal(busyRanks([]), 0)
})

test('the note names the numbers and does not pretend to know a cluster', () => {
  const note = capacityNote(capacityVerdict({ requested: 8, cpus: 6, load1: 2, busy: 4 }))
  assert.match(note, /8 ranks requested/)
  assert.match(note, /only 2 of 6 CPU/)
  assert.match(note, /4 already held/)
  assert.match(note, /cluster/, 'a local number must not be sold as a cluster verdict')
})

test('the question offers three answers and carries the numbers', () => {
  const v = capacityVerdict({ requested: 8, cpus: 6, load1: 0.4, busy: 4 })
  const q = parallelCapacityPrompt({ verdict: v, app: 'foamRun', command: 'mpirun -np 8 foamRun -parallel' })
  assert.equal(q.kind, 'parallel-capacity')
  assert.deepEqual(q.data.requested_ranks, 8)
  assert.deepEqual(q.data.free_ranks, 2)
  assert.deepEqual(q.options.map((o) => o.id), ['run-anyway', 'reduce', 'wait'])
  assert.match(q.options[1].label, /2 rank/)
  assert.match(q.ask, /8 MPI rank/)
})

test('runningRanks sums the registry, not the process table', () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-cap-'))
  const runsDir = join(root, '.openfoam-runs')
  mkdirSync(runsDir, { recursive: true })
  writeFileSync(join(runsDir, 'a.json'), JSON.stringify({ id: 'a', status: 'running', command: 'mpirun -np 3 foamRun -parallel' }))
  writeFileSync(join(runsDir, 'b.json'), JSON.stringify({ id: 'b', status: 'success', command: 'mpirun -np 5 foamRun -parallel' }))
  // An explicit runsDir keeps the test hermetic: without it the scan also visits
  // process.cwd() and every registry directory this session wrote.
  assert.equal(runningRanks({ ...cwdOf(root), runsDir }), 3)
})

function gatedCase() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-gate-'))
  const caseDir = join(root, 'cases', 'run1')
  mkdirSync(join(caseDir, 'system'), { recursive: true })
  mkdirSync(join(caseDir, 'constant'), { recursive: true })
  mkdirSync(join(caseDir, '0'), { recursive: true })
  writeFileSync(join(caseDir, 'system', 'controlDict'), 'FoamFile { class dictionary; object controlDict; }\napplication foamRun;\n')
  writeFileSync(join(caseDir, 'system', 'foamRun.foam'), '')
  return { root, caseDir }
}

const runTool = (cfg, name) => runTools({ cfg }).find((t) => t.name === name)

test('a solver launch with no free core asks instead of starting', async () => {
  resetRunDirs() // a registry found by an earlier test must not count as a busy core
  const { root, caseDir } = gatedCase()
  // One plugin run already holds the only core the fake host has.
  const runsDir = join(caseDir, '.openfoam-runs')
  mkdirSync(runsDir, { recursive: true })
  writeFileSync(join(runsDir, 'h1.json'), JSON.stringify({ id: 'h1', status: 'running', command: 'mpirun -np 1 foamRun -parallel' }))
  const cfg = { ...cwdOf(root), runsDir, capacity: { cpus: 1, load1: 0.1 }, capacityGate: 'ask' }
  const res = await runTool(cfg, 'openfoam_run').execute({ casePath: caseDir, command: 'foamRun' }, {})
  assert.equal(res.ok, false)
  assert.equal(res.needs_input.kind, 'parallel-capacity')
  assert.equal(res.capacity.free, 0)
  assert.equal(res.capacity.busy, 1)
  assert.match(res.hint, /capacityGate/)
})

test('a cheap mesh utility is never gated, and off disables the gate', async () => {
  resetRunDirs()
  const { root, caseDir } = gatedCase()
  const runsDir = join(caseDir, '.openfoam-runs')
  mkdirSync(runsDir, { recursive: true })
  writeFileSync(join(runsDir, 'h1.json'), JSON.stringify({ id: 'h1', status: 'running', command: 'mpirun -np 1 foamRun -parallel' }))
  const base = { ...cwdOf(root), runsDir, capacity: { cpus: 1, load1: 0.1 } }
  // blockMesh finishes in seconds: no question, whatever the load.
  const mesh = await runTool({ ...base, capacityGate: 'ask' }, 'openfoam_run').execute({ casePath: caseDir, command: 'blockMesh' }, {})
  assert.equal(mesh.needs_input, undefined)
  // off: a solver launch is not gated either.
  const off = await runTool({ ...base, capacityGate: 'off' }, 'openfoam_run').execute({ casePath: caseDir, command: 'foamRun' }, {})
  assert.equal(off.needs_input, undefined)
})
