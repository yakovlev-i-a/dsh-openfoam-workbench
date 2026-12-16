// The fixes a real session asked for: a library named through an environment
// variable, a clone into a second configured root, the geometry-scale gate on a
// stock tutorial, patch retyping, and adaptive refinement.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { patchBlockRanges, setPatchTypes, caseLibNames, checkCaseLibs, checkDynamicMesh } from '../lib/of-engine.js'
import { inTutorialsTree } from '../lib/needs-input.js'
import { tmpCase } from './helpers/case-fixture.mjs'
import envTools from '../lib/tools/env.js'
import caseTools from '../lib/tools/case.js'

const H = 'FoamFile { version 2.0; format ascii; class dictionary; object controlDict; }\n'

const BOUNDARY = `${H}
3
(
    inlet
    {
        type            patch;
        nFaces          100;
        startFace       1000;
        inGroups        1(wall);
    }
    walls
    {
        type            wall;
        nFaces          200;
        startFace       1100;
    }
    frontAndBack
    {
        type            empty;
        nFaces          300;
        startFace       1300;
    }
)
`

test('a patch type is rewritten in place and nothing else moves', () => {
  const { patches } = patchBlockRanges(BOUNDARY)
  assert.deepEqual(patches.map((p) => p.name), ['inlet', 'walls', 'frontAndBack'])
  const r = setPatchTypes(BOUNDARY, ['inlet'], 'wall')
  assert.equal(r.ok, true)
  assert.deepEqual(r.changed, [{ patch: 'inlet', from: 'patch', to: 'wall' }])
  const before = BOUNDARY.split('\n')
  const after = r.text.split('\n')
  const differing = before.map((line, i) => (line === after[i] ? null : i)).filter((i) => i !== null)
  assert.equal(differing.length, 1, 'exactly one line changes')
  assert.match(after[differing[0]], /^\s*type\s+wall;$/)
  // the neighbours keep their indentation, counts and groups
  assert.match(r.text, /inGroups\s+1\(wall\);|inGroups        1\(wall\);/)
  assert.match(r.text, /nFaces\s+100;/)
})

test('an unknown patch name is reported with the names that do exist', () => {
  const r = setPatchTypes(BOUNDARY, ['inlet', 'nozzle'], 'patch')
  assert.equal(r.ok, false)
  assert.deepEqual(r.missing, ['nozzle'])
  assert.deepEqual(r.changed, [])
})

test('a patch already carrying the type is reported as unchanged, not as a change', () => {
  const r = setPatchTypes(BOUNDARY, ['walls'], 'wall')
  assert.deepEqual(r.changed, [])
  assert.deepEqual(r.unchanged, ['walls'])
  assert.equal(r.text, BOUNDARY)
})

test('libs named through an environment variable are not reported missing', () => {
  const dir = tmpCase({
    'system/controlDict': `${H}\nlibs ("libutilityFunctionObjects.so" "$FOAM_USER_LIBBIN/libmine.so");\n`,
  })
  // libDirs is a real directory that holds neither library: the plain name is
  // still reported, the $FOAM_USER_LIBBIN one must not be (we cannot expand it).
  const names = caseLibNames(dir)
  assert.deepEqual(names, ['libutilityFunctionObjects.so', '$FOAM_USER_LIBBIN/libmine.so'])
  const findings = checkCaseLibs(dir, { libDirs: [dir] })
  assert.equal(findings.length, 1)
  assert.match(findings[0].title, /libutilityFunctionObjects\.so/)
})

test('the geometry-scale gate stays quiet inside a tutorials tree', () => {
  assert.equal(inTutorialsTree('/opt/openfoam14/tutorials/incompressibleVoF/damBreak3D'), true)
  assert.equal(inTutorialsTree('/srv/cases/tutorials/x'), true)
  assert.equal(inTutorialsTree('/srv/cases/my-tank'), false)
  assert.equal(inTutorialsTree('/srv/cases/tutorials-old/x'), false)
})

test('a clone may land inside the session workspace, and nowhere else', async () => {
  const a = tmpCase({ 'system/controlDict': H, '0/p': 'x' })
  const ws = tmpCase({ 'keep.txt': 'x' })
  const { setSessionCwd, resetSessionCwd } = await import('../lib/runtime.js')
  setSessionCwd(ws)
  try {
    const tools = envTools({
      cfg: { defaultDistribution: 'org', foamRoots: { org: '/opt/openfoam14' }, language: 'en' },
    })
    const clone = tools.find((t) => t.name === 'openfoam_case_clone')
    const ok = await clone.execute({ src: a, dst: join(ws, 'copy') }, {})
    assert.equal(ok.ok, true, ok.error)
    assert.equal(ok.dst, join(ws, 'copy'))
    const bad = await clone.execute({ src: a, dst: '/etc/ofw-should-not-exist' }, {})
    assert.equal(bad.ok, false)
    assert.match(bad.error, /outside the session workspace/)
  } finally {
    resetSessionCwd()
  }
})

test('the patch-type tool previews, writes, and refuses a processor patch', async () => {
  const dir = tmpCase({ 'system/controlDict': H, 'constant/polyMesh/boundary': BOUNDARY })
  const tools = caseTools({ cfg: { defaultDistribution: 'org', language: 'en' }, getApproval: () => undefined })
  const tool = tools.find((t) => t.name === 'openfoam_patch_set_type')

  const preview = await tool.execute({ casePath: dir, patches: ['inlet'], type: 'wall' }, {})
  assert.equal(preview.ok, true)
  assert.equal(preview.applied, false)
  assert.match(preview.note, /NOT APPLIED/)
  assert.equal(readFileSync(join(dir, 'constant/polyMesh/boundary'), 'utf8'), BOUNDARY, 'a preview writes nothing')

  const applied = await tool.execute({ casePath: dir, patches: ['inlet'], type: 'wall', write: true }, {})
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  const text = readFileSync(join(dir, 'constant/polyMesh/boundary'), 'utf8')
  assert.match(text, /type\s+wall;/)
  assert.equal(readFileSync(join(dir, 'constant/polyMesh/boundary.bak'), 'utf8'), BOUNDARY)

  const unknown = await tool.execute({ casePath: dir, patches: ['nozzle'], type: 'wall' }, {})
  assert.equal(unknown.ok, false)
  assert.deepEqual(unknown.available, ['inlet', 'walls', 'frontAndBack'])
})

test('the AMR rules are silent on a static case and fire on a broken refiner', () => {
  const plain = tmpCase({ 'system/controlDict': H })
  assert.deepEqual(checkDynamicMesh(plain), [])

  const broken = tmpCase({
    'constant/dynamicMeshDict': `${H}
topoChanger
{
    type            refiner;
    refineInterval  1;
    nBufferLayers   1;
    correctFluxes   ( (phi none) (rhoPhi linear) );
}
`,
  })
  const rules = checkDynamicMesh(broken).map((f) => f.rule)
  assert.deepEqual(rules, ['amr-required-key-missing', 'amr-without-pcorr', 'amr-correct-fluxes-method'])
})

test('a com refiner is judged by its own key set', () => {
  const com = tmpCase({
    'constant/dynamicMeshDict': `${H}
dynamicFvMesh   dynamicRefineFvMesh;
dynamicRefineFvMeshCoeffs
{
    refineInterval   3;
    maxCells         1000000;
}
`,
    'system/fvSolution': `${H}solvers { "pcorr.*" { tolerance 1e-4; } }\n`,
  })
  const rules = checkDynamicMesh(com).map((f) => f.rule)
  assert.deepEqual(rules, ['amr-required-key-missing'])
  const detail = checkDynamicMesh(com)[0]
  assert.match(detail.title, /correctFluxes/)
  assert.match(detail.title, /maxRefinement/)
})
