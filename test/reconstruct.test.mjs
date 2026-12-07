// Reconstruct a decomposed run: org-14 reconstructPar rebuilds mesh and fields
// together, so the tool must accept time/latestTime, refuse a case that was never
// decomposed, and refuse an unknown time before launching anything.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../lib/runtime.js'
import { commandAllowed } from '../lib/of-case.js'
import runTools from '../lib/tools/run.js'

function makeCase({ procTimes = ['0.1'], makeProcessor = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-recon-'))
  const caseDir = join(root, 'case')
  mkdirSync(join(caseDir, 'constant'), { recursive: true })
  if (makeProcessor) {
    mkdirSync(join(caseDir, 'processor0'), { recursive: true })
    for (const t of procTimes) mkdirSync(join(caseDir, 'processor0', t))
  }
  return caseDir
}

const cfg = { ...DEFAULTS, caseRoots: [] }
const toolsOf = () => runTools({ cfg, getJobs: () => null })
const reconstruct = () => toolsOf().find((t) => t.name === 'openfoam_reconstruct')
const run = () => toolsOf().find((t) => t.name === 'openfoam_run')

test('reconstruct refuses a case that was never decomposed', async () => {
  const dir = makeCase({ makeProcessor: false })
  const r = await reconstruct().execute({ casePath: dir, time: '0.1' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /not a decomposed case/)
  assert.match(r.hint, /decomposePar/)
})

test('reconstruct validates the time before touching the case', async () => {
  const dir = makeCase()
  let r = await reconstruct().execute({ casePath: dir, time: 'not-a-time' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /latest.*non-negative number/)
  r = await reconstruct().execute({ casePath: dir, time: '9.9' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /not present in processor0/)
  assert.deepEqual(r.available, ['0.1'])
  r = await reconstruct().execute({ casePath: dir, time: 'latest' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /bashrc|foamRoot/) // the failure is the missing OpenFOAM, not the request
})

test('reconstruct needs a written time step for latestTime', async () => {
  const dir = makeCase({ procTimes: [] })
  const r = await reconstruct().execute({ casePath: dir }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /no time directories under processor0/)
})

test('time is accepted for decomposePar and refused elsewhere', async () => {
  const dir = makeCase()
  const r = await run().execute({ casePath: dir, command: 'checkMesh', time: '0.1' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /only applied to decomposePar/)
  assert.match(r.hint, /openfoam_reconstruct/)
  const bad = await run().execute({ casePath: dir, command: 'decomposePar', time: 'abc' }, {})
  assert.equal(bad.ok, false)
  assert.match(bad.error, /latest.*non-negative number/)
})

test('reconstructPar is whitelisted with the flags the tool builds', () => {
  for (const cmd of ['reconstructPar -latestTime', 'reconstructPar -time 0.05', 'reconstructPar -time 0.05 -noFields']) {
    assert.equal(commandAllowed(cmd).ok, true, cmd)
  }
  // The org-14 binary does not exist, but the whitelist is distribution-agnostic:
  // com builds ship reconstructParMesh and the plugin must not reject it.
  assert.equal(commandAllowed('reconstructParMesh -time 0.05').ok, true)
})
