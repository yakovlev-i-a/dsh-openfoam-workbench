// Guards that answer "is the physics on?", all static and all without OpenFOAM:
// the source-root resolver, the inlet-versus-patch geometry check, the reacting
// case checks and the local-time-stepping report.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSource } from '../lib/runtime.js'
import { checkChemistry, checkInletDirection } from '../lib/of-engine.js'
import { ltsReport, parseLtsLog } from '../lib/ltsreport.js'

const dir = () => mkdtempSync(join(tmpdir(), 'ofw-guard-'))
const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

// ---------------------------------------------------------------- source roots
test('a path relative to the install root is found, not hidden under src/', () => {
  const root = dir()
  const foam = join(root, 'foam')
  write(join(foam, 'src', 'finiteVolume', 'x.C'), 'x')
  write(join(foam, 'applications', 'modules', 'multicomponentFluid', 'setRDeltaT.C'), 'y')
  const cfg = { foamRoot: foam }
  assert.equal(resolveSource(cfg, 'applications/modules/multicomponentFluid/setRDeltaT.C').path, join(foam, 'applications', 'modules', 'multicomponentFluid', 'setRDeltaT.C'))
  assert.equal(resolveSource(cfg, 'src/finiteVolume/x.C').path, join(foam, 'src', 'finiteVolume', 'x.C'))
  // relative to a root, not to the install root
  assert.equal(resolveSource(cfg, 'finiteVolume/x.C').path, join(foam, 'src', 'finiteVolume', 'x.C'))
  // an absolute path is still confined to the roots
  assert.equal(resolveSource(cfg, '/etc/passwd').ok, false)
})

// ------------------------------------------------------- inlet versus the patch
const PLATE = {
  points: 'FoamFile { class vectorField; object points; }\n\n4\n(\n(0 0 0)\n(0 1 0)\n(0 1 1)\n(0 0 1)\n)\n',
  faces: 'FoamFile { class faceList; object faces; }\n\n1\n(\n4(0 1 2 3)\n)\n',
  boundary: 'FoamFile { class polyBoundaryMesh; object boundary; }\n\n1\n(\n    inlet\n    {\n        type            patch;\n        nFaces          1;\n        startFace       0;\n    }\n)\n',
}

function plateCase(uValue) {
  const c = dir()
  write(join(c, 'constant/polyMesh/points'), PLATE.points)
  write(join(c, 'constant/polyMesh/faces'), PLATE.faces)
  write(join(c, 'constant/polyMesh/boundary'), PLATE.boundary)
  write(join(c, 'system/controlDict'), 'FoamFile { class dictionary; object controlDict; }\napplication foamRun;\nstartTime 0;\nendTime 1;\ndeltaT 1e-4;\n')
  write(join(c, '0/U'), `FoamFile { class volVectorField; object U; }\n\ndimensions [0 1 -1 0 0 0 0];\ninternalField   uniform (${uValue});\n\nboundaryField\n{\n    inlet\n    {\n        type            fixedValue;\n        value           uniform (${uValue});\n    }\n}\n`)
  return c
}

test('an inlet whose velocity lies in the patch plane is reported', () => {
  const bad = checkInletDirection(plateCase('0 0 1'))
  assert.equal(bad.length, 1)
  assert.equal(bad[0].rule, 'inlet-parallel-to-patch')
  assert.equal(bad[0].severity, 'warn')
  assert.match(bad[0].title, /90\.0° from the patch normal/)
  assert.match(bad[0].fix, /openfoam_flow_check/)
  // the same mesh with the velocity along the normal is fine
  assert.deepEqual(checkInletDirection(plateCase('1 0 0')), [])
})

test('a partly oblique inlet (20–30°) is still caught, 60° is not', () => {
  // normal is +x; cos(30°) = 0.866 > 0.2 passes, cos(80°) = 0.17 fails
  assert.deepEqual(checkInletDirection(plateCase('0.866 0.5 0')), [])
  assert.equal(checkInletDirection(plateCase('0.17 0.98 0')).length, 1)
})

/** The same plate, but multi-region: everything sits under `<root>/fluid/`. */
function regionPlateCase(uValue) {
  const c = dir()
  write(join(c, 'constant/fluid/polyMesh/points'), PLATE.points)
  write(join(c, 'constant/fluid/polyMesh/faces'), PLATE.faces)
  write(join(c, 'constant/fluid/polyMesh/boundary'), PLATE.boundary)
  write(join(c, '0/fluid/U'), `FoamFile { class volVectorField; object U; }\n\ndimensions [0 1 -1 0 0 0 0];\ninternalField   uniform (${uValue});\n\nboundaryField\n{\n    inlet\n    {\n        type            fixedValue;\n        value           uniform (${uValue});\n    }\n}\n`)
  return c
}

test('a wall with a tangential velocity is a moving lid, not an inlet without flux', () => {
  // Lid-driven cavity: the lid is a WALL with a prescribed tangential velocity and
  // zero flux is correct there, so the rule must not fire (it did, on a tutorial).
  const c = dir()
  const wallBoundary = 'FoamFile { class polyBoundaryMesh; object boundary; }\n\n1\n(\n    lid\n    {\n        type            wall;\n        nFaces          1;\n        startFace       0;\n    }\n)\n'
  write(join(c, 'constant/polyMesh/points'), PLATE.points)
  write(join(c, 'constant/polyMesh/faces'), PLATE.faces)
  write(join(c, 'constant/polyMesh/boundary'), wallBoundary)
  write(join(c, '0/U'), 'FoamFile { class volVectorField; object U; }\n\ndimensions [0 1 -1 0 0 0 0];\ninternalField   uniform (0 0 0);\n\nboundaryField\n{\n    lid\n    {\n        type            fixedValue;\n        value           uniform (0 0 1);\n    }\n}\n')
  assert.deepEqual(checkInletDirection(c), [], 'a tangential wall is not a dead inlet')
})

test('a multi-region case reads 0/<region>/U, not 0/U', () => {
  // Fields of a CHT case live in 0/<region>/; reading 0/U returned null and the
  // whole inlet check went silent on exactly the cases it was written for.
  const bad = checkInletDirection(regionPlateCase('0 0 1'), 'fluid')
  assert.equal(bad.length, 1)
  assert.equal(bad[0].rule, 'inlet-parallel-to-patch')
  assert.deepEqual(checkInletDirection(regionPlateCase('1 0 0'), 'fluid'), [])
  // region given but no region-prefixed field: fall back to the single-region file
  assert.equal(checkInletDirection(plateCase('0 0 1'), 'fluid').length, 1)
})

// ------------------------------------------------------------------ chemistry
const CHEM_GOOD = `FoamFile { class dictionary; object chemistryProperties; }
chemistry       on;
initialChemicalTimeStep 1e-09;
ode
{
    solver          seulex;
    absTol          1e-12;
    relTol          1e-8;
}
`
const FVSOL_GOOD = `FoamFile { class dictionary; object fvSolution; }
PIMPLE
{
    nCorrectors 2;
    alphaTemp 0.012;
    alphaY 0.018;
}
`
const FVSCHEMES_GOOD = `FoamFile { class dictionary; object fvSchemes; }
divSchemes
{
    div(phi,U)      Gauss limitedLinearV 1;
    div(phi,Yi_h)   Gauss limitedLinear 1;
}
`

function chemCase({ chem = CHEM_GOOD, fvsol = FVSOL_GOOD, schemes = FVSCHEMES_GOOD } = {}) {
  const c = dir()
  write(join(c, 'constant/chemistryProperties'), chem)
  write(join(c, 'system/fvSolution'), fvsol)
  write(join(c, 'system/fvSchemes'), schemes)
  return c
}

test('a well-set reacting case produces no chemistry findings', () => {
  assert.deepEqual(checkChemistry(chemCase()), [])
})

test('loose tolerances, missing limiters and unbounded species convection are reported', () => {
  const rules = checkChemistry(
    chemCase({
      chem: 'FoamFile { class dictionary; object chemistryProperties; }\nchemistry on;\node\n{\n    solver Euler;\n    absTol 1e-3;\n    relTol 1e-2;\n}\n',
      fvsol: 'FoamFile { class dictionary; object fvSolution; }\nPIMPLE\n{\n    nCorrectors 2;\n}\n',
      schemes: 'FoamFile { class dictionary; object fvSchemes; }\ndivSchemes\n{\n    div(phi,Yi_h)   Gauss linear;\n}\n',
    }),
  ).map((f) => f.rule)
  assert.deepEqual(rules, [
    'chem-tolerances-loose',
    'chem-rtol-loose',
    'chem-initial-step-missing',
    'chem-alphaY-missing',
    'chem-alphaTemp-missing',
    'chem-unbounded-yi',
  ])
})

test('alphaTemp 1 is reported as the limiter being off', () => {
  const rules = checkChemistry(
    chemCase({ fvsol: 'FoamFile { class dictionary; object fvSolution; }\nPIMPLE\n{\n    alphaTemp 1;\n    alphaY 0.02;\n}\n' }),
  ).map((f) => f.rule)
  assert.deepEqual(rules, ['chem-alphaTemp-off'])
})

test('a non-reacting case has no chemistryProperties and no findings', () => {
  const c = dir()
  write(join(c, 'system/fvSolution'), FVSOL_GOOD)
  assert.deepEqual(checkChemistry(c), [])
})

// ------------------------------------------------------- local time stepping
const ltsLog = ({ clock = 0.1, local = 1e-5, steps = 10 }) => {
  const out = ['Create mesh for time = 0', 'Using LTS']
  for (let i = 1; i <= steps; i += 1) {
    out.push(`      Time = ${(i * clock).toPrecision(12)}s`)
    out.push(`fluid Flow time scale min/max = ${local}, ${local}`)
    out.push(`Smoothed flow time scale min/max = ${local}, ${local}`)
    out.push('solving for Ux, Initial residual = 1e-06, Final residual = 1e-09, No Iterations 2')
  }
  out.push('End')
  return out.join('\n')
}

test('parseLtsLog totals the local steps and prefers the smoothed value', () => {
  const p = parseLtsLog(ltsLog({ clock: 0.1, local: 1e-5, steps: 10 }))
  assert.equal(p.lts, true)
  assert.equal(p.steps, 10)
  assert.ok(Math.abs(p.effectiveTime - 1e-4) < 1e-18)
  assert.equal(p.smoothedCount, 10)
  assert.equal(p.lastMax, 1e-5)
})

test('the 10^4 decoupling is a fail: clock 1 s, gas 1e-4 s', () => {
  const r = ltsReport({ text: ltsLog({ clock: 0.1, local: 1e-5, steps: 10 }) })
  assert.equal(r.verdict, 'fail')
  assert.ok(Math.abs(r.clockTime - 1) < 1e-9)
  assert.ok(Math.abs(r.effectiveTime - 1e-4) < 1e-18)
  assert.match(r.reason, /barely moved/)
  assert.match(r.hint, /PIMPLE\/maxDeltaT/)
})

test('a run whose gas keeps up with the clock is ok', () => {
  const r = ltsReport({ text: ltsLog({ clock: 1e-4, local: 1e-4, steps: 10 }) })
  assert.equal(r.verdict, 'ok')
  assert.ok(Math.abs(r.clockTime - 1e-3) < 1e-12)
})

test('a log without LTS lines is refused, not guessed', () => {
  const r = ltsReport({ text: 'Time = 1\nEnd\n' })
  assert.equal(r.ok, false)
  assert.match(r.error, /not an LTS run/)
})

test('a limiter coefficient that is nearly central is reported, k = 1 is not', () => {
  const schemes = (s) => chemCase({ schemes: `FoamFile { class dictionary; object fvSchemes; }\ndivSchemes\n{\n    div(phi,Yi_h)   ${s};\n}\n` })
  assert.deepEqual(checkChemistry(schemes('Gauss limitedLinear 1')), [])
  assert.deepEqual(checkChemistry(schemes('Gauss limitedLinear 0.5')), [])
  const zero = checkChemistry(schemes('Gauss limitedLinear 0'))
  assert.deepEqual(zero.map((f) => f.rule), ['chem-limiter-near-central'])
  assert.match(zero[0].title, /nearly central/)
  assert.match(zero[0].detail, /tends to central|nearly central|central differencing/)
  // the vector form and the bounded prefix take the same coefficient
  assert.equal(checkChemistry(schemes('bounded Gauss limitedLinearV 0.1')).length, 1)
  assert.equal(checkChemistry(schemes('Gauss limitedLinearV 1')).length, 0)
})
