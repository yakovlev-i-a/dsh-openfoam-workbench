// A check that cannot read what it needs must not look like a clean case.
// v0.9.50 fixed two checks that silently did nothing on a multi-region case;
// these tests pin the wording that makes such a failure visible instead.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkCase } from '../lib/of-engine.js'
import caseTools from '../lib/tools/case.js'
import { tmpCase } from './helpers/case-fixture.mjs'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const HEADER = 'FoamFile { version 2.0; format ascii; }\n'

const U = `${HEADER}dimensions [0 1 -1 0 0 0 0];\ninternalField uniform (0.5 0 0);\nboundaryField\n{\n    inlet { type fixedValue; value uniform (1 0 0); }\n}\n`

/** A case with a velocity field but no mesh: the checks cannot place a patch. */
function bareCase() {
  return tmpCase({
    'system/controlDict': `${HEADER}application foamRun;\nstartTime 0;\nendTime 1;\ndeltaT 0.001;\nwriteInterval 1;\n`,
    '0/U': U,
  })
}

test('checkCase reports a missing 0/U and a missing mesh boundary instead of passing', () => {
  const dir = bareCase()
  const skipped = []
  const findings = checkCase(dir, { skip: (rule, reason) => skipped.push({ rule, reason }) })
  const rules = skipped.map((s) => s.rule)
  assert.ok(rules.includes('inlet-parallel-to-patch'), `expected the inlet check to report a skip, got ${JSON.stringify(skipped)}`)
  assert.ok(rules.includes('vector-along-empty-axis'), `expected the 2D check to report a skip, got ${JSON.stringify(skipped)}`)
  for (const s of skipped) assert.ok(s.reason.length > 20, `reason too vague: ${s.reason}`)
  assert.deepEqual(findings.filter((f) => f.rule === 'inlet-parallel-to-patch'), [])
})

test('a case without a velocity field is not reported as an unreadable check', () => {
  const dir = tmpCase({
    'system/controlDict': `${HEADER}application foamRun;\nstartTime 0;\nendTime 1;\ndeltaT 0.001;\nwriteInterval 1;\n`,
  })
  const skipped = []
  checkCase(dir, { skip: (rule, reason) => skipped.push({ rule, reason }) })
  assert.deepEqual(skipped.filter((s) => s.rule === 'inlet-parallel-to-patch'), [])
  assert.equal(skipped.filter((s) => s.rule === 'vector-along-empty-axis').length, 1)
})

test('a case with a mesh and an aligned inlet records no skip', () => {
  const dir = tmpCase({
    'system/controlDict': `${HEADER}application foamRun;\nstartTime 0;\nendTime 1;\ndeltaT 0.001;\nwriteInterval 1;\n`,
    'constant/polyMesh/boundary': `${HEADER}2\n(\n    inlet\n    {\n        type patch;\n        nFaces 1;\n        startFace 0;\n    }\n    outlet\n    {\n        type patch;\n        nFaces 1;\n        startFace 1;\n    }\n)\n`,
    'constant/polyMesh/points': `${HEADER}8\n(\n(0 0 0)\n(1 0 0)\n(1 1 0)\n(0 1 0)\n(0 0 0.1)\n(1 0 0.1)\n(1 1 0.1)\n(0 1 0.1)\n)\n`,
    'constant/polyMesh/faces': `${HEADER}2\n(\n4(0 1 2 3)\n4(4 5 6 7)\n)\n`,
    '0/U': `${HEADER}dimensions [0 1 -1 0 0 0 0];\ninternalField uniform (0.5 0 0);\nboundaryField\n{\n    inlet { type fixedValue; value uniform (1 0 0); }\n    outlet { type zeroGradient; }\n}\n`,
  })
  const skipped = []
  checkCase(dir, { skip: (rule, reason) => skipped.push({ rule, reason }) })
  assert.deepEqual(skipped, [])
})

test('openfoam_check carries the skips and a note into its reply', async () => {
  const dir = bareCase()
  const cfg = { ...cwdOf(dir), defaultDistribution: 'org', foamRoots: { org: '/nonexistent/openfoam14' }, language: 'en', writeMode: 'impact' }
  const tool = caseTools({ cfg, getApproval: async () => ({ outcome: 'unavailable' }) }).find((t) => t.name === 'openfoam_check')
  const out = await tool.execute({ casePath: dir }, { agent: { id: 't' }, callId: 'c1' })
  assert.equal(out.ok, true)
  assert.ok(Array.isArray(out.skipped) && out.skipped.length >= 2, `expected skipped entries, got ${JSON.stringify(out.skipped)}`)
  assert.match(out.note, /could not run/)
  assert.match(out.note, /inlet-parallel-to-patch/)
})
