// Ported from dsh-openfoam-doctor (MIT) engine tests, adapted to lib/of-engine.js.
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkCase,
  checkControlDict,
  checkPhysics,
  num,
  parseCheckMesh,
  parseDict,
  parseRunLog,
  strayTimeDirs,
  fieldFiles,
  checkBlockMeshDict,
  checkFvSchemes,
  checkFvSolution,
} from '../lib/of-engine.js'

const BANNER = `/*--------------------------------*- C++ -*----------------------------------*\\
| =========                 |                                                 |
| \\\\      /  F ield         | OpenFOAM: The Open Source CFD Toolbox           |
\\*---------------------------------------------------------------------------*/
`

test('parseDict reads the banner case and flat entries', () => {
  const d = parseDict(
    BANNER +
      `FoamFile
{
    format      ascii;
    class       dictionary;
    object      controlDict;
}

application     foamRun;
endTime         3000;
deltaT          1;
purgeWrite      0;
runTimeModifiable true;
`,
  )
  assert.equal(d.application, 'foamRun')
  assert.equal(d.endTime, '3000')
  assert.equal(d.deltaT, '1')
  assert.equal(d.purgeWrite, '0')
  assert.equal(d.runTimeModifiable, 'true')
  assert.equal(d.format, undefined)
})

test('parseDict handles nested sub-dicts and lists', () => {
  const d = parseDict(
    `solvers
{
    p
    {
        solver          GAMG;
        tolerance       1e-07;
        relTol          0.05;
    }
    "(U|k|epsilon)"
    {
        solver          smoothSolver;
        smoother        symGaussSeidel;
    }
}

divSchemes
{
    default         none;
    div(phi,U)      bounded Gauss linearUpwind grad(U);
    div(phi,k)      bounded Gauss limitedLinear 1;
}
`,
  )
  assert.equal(d.solvers.p.solver, 'GAMG')
  assert.equal(d.solvers.p.tolerance, '1e-07')
  assert.ok(d.solvers['(U|k|epsilon)'], 'quoted key must survive')
  assert.equal(d.solvers['(U|k|epsilon)'].smoother, 'symGaussSeidel')
  assert.equal(d.divSchemes['div(phi,U)'], 'bounded Gauss linearUpwind grad(U)')
  assert.equal(d.divSchemes['div(phi,k)'], 'bounded Gauss limitedLinear 1')
})

test('parseDict handles paren lists and // comments', () => {
  const d = parseDict(
    `// a leading comment
functions
{
    probes
    {
        type            probes;
        fields          (U);              // trailing comment
        probeLocations
        (
            (1 0.5 0)
            (3 0.5 0)
        );
    }
}
`,
  )
  const p = d.functions.probes
  assert.equal(p.type, 'probes')
  assert.equal(p.fields, '(U)')
  assert.ok(String(p.probeLocations).includes('(1 0.5 0)'))
  assert.ok(String(p.probeLocations).includes('(3 0.5 0)'))
})

test('parseDict terminates on the inputs that used to hang it', () => {
  const started = Date.now()
  assert.equal(parseDict('deltaT          ${dt};').deltaT, '${dt}')
  assert.deepEqual(parseDict('foo\n}'), { foo: '' })
  const inc = parseDict(
    `boundaryField
{
    movingWall
    {
        type            movingWallVelocity;
        value           uniform (0 0 0);
    }
    #includeEtc "caseDicts/setConstraintTypes"
    outlet
    {
        type            zeroGradient;
    }
}
`,
  )
  assert.ok(inc.boundaryField.outlet, 'the entry after #include was swallowed')
  assert.equal(inc.boundaryField.outlet.type, 'zeroGradient')
  const vars = parseDict('x $FOAM_CASE;\ny ${internalField};\n')
  assert.equal(vars.x, '$FOAM_CASE')
  assert.equal(vars.y, '${internalField}')
  assert.ok(Date.now() - started < 2000, 'parseDict is still slow enough to hang the host')
})

test('num parses OF numeric tokens', () => {
  assert.equal(num('3000'), 3000)
  assert.equal(num('1e-07'), 1e-7)
  assert.equal(num('0.05'), 0.05)
  assert.equal(num('-2'), -2)
  assert.ok(Number.isNaN(num('steadyState')))
  assert.ok(Number.isNaN(num(undefined)))
})

test('parseCheckMesh extracts the metrics that matter', () => {
  const text = `
Mesh stats
    cells:            124800
    faces:            378912
    points:           131712
    boundary patches: 6

Check topology
    Max aspect ratio = 4.3
    Mesh non-orthogonality Max: 63.2
    Max skewness = 1.84
`
  const m = parseCheckMesh(text)
  assert.equal(m.cells, '124800')
  assert.equal(m['max aspect ratio'], '4.3')
  assert.equal(m['max non-orthogonality'], '63.2')
  assert.equal(m.failed, false)
  assert.deepEqual(m.problems, [])
})

test('parseCheckMesh flags a failed mesh', () => {
  const m = parseCheckMesh('Max aspect ratio: 2400\nMesh non-orthogonality Max: 82\nFailed 2 mesh checks.\n')
  assert.equal(m.failed, true)
  assert.equal(m.problems.length, 2)
})

test('parseRunLog reports finish, iterations and residual floor', () => {
  const text = `Starting time loop
smoothSolver:  Solving for Ux, Initial residual = 0.01, Final residual = 0.001, No Iterations 2
Time = 635
smoothSolver:  Solving for k, Initial residual = 5.92713e-05, Final residual = 1.3681e-06, No Iterations 4
ExecutionTime = 635.237 s  ClockTime = 635 s

End
`
  const r = parseRunLog(text)
  assert.equal(r.finished, true)
  assert.equal(r.iterations, '635')
  assert.equal(r.residualFloor, '5.92713e-05')
  assert.deepEqual(r.errors, [])
})

test('parseRunLog catches a fatal error', () => {
  const r = parseRunLog('--> FOAM FATAL ERROR:\nCannot find file "U"\n')
  assert.equal(r.finished, false)
  assert.ok(r.errors.length > 0)
})

/** Build a throwaway case from {relativePath: text}. */
function makeCase(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ofwb-'))
  for (const [rel, body] of Object.entries(files)) {
    const p = join(dir, rel)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, body)
  }
  return dir
}

test('strayTimeDirs lists numeric time dirs but not 0/uniform', () => {
  const dir = makeCase({ '0/U': 'internalField uniform 0;\n', '1/U': 'internalField uniform 0;\n', 'uniform/time': 'internalField uniform 0;\n' })
  try {
    const stray = strayTimeDirs(dir)
    assert.ok(stray.includes('1'))
    assert.ok(!stray.includes('0'))
    assert.ok(!stray.includes('uniform'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fieldFiles lists the scalar/vector fields in 0/', () => {
  const dir = makeCase({ '0/U': '', '0/k': '', '0/epsilon': '', '0/p': '', '0/notes': '' })
  try {
    const fields = fieldFiles(dir)
    assert.ok(fields.includes('U') && fields.includes('k') && fields.includes('epsilon') && fields.includes('p'))
    assert.ok(!fields.includes('notes'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCase warns when limitedLinear k disables the limiter', () => {
  const dir = makeCase({
    'system/controlDict': 'application icoFoam;\nstartTime 0;\nendTime 100;\ndeltaT 1;\nwriteControl timeStep;\nwriteInterval 10;\npurgeWrite 0;\n',
    'system/fvSchemes': 'ddtSchemes { default Euler; }\ndivSchemes { default none; div(phi,k) bounded Gauss limitedLinear 0.05; div((nuEff*dev2(T(grad(U))))) Gauss linear; }\n',
    '0/k': 'boundaryField { inlet { type fixedValue; value uniform 0; } }\n',
  })
  try {
    const findings = checkCase(dir)
    const rules = findings.map((f) => f.rule)
    assert.ok(rules.includes('limiter-wide-open'), `expected limiter-wide-open, got ${rules.join(',')}`)
    const viscous = findings.find((f) => f.rule === 'unbounded-viscous')
    if (viscous) assert.equal(viscous.severity, 'info')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the real checkMesh log is parsed into the metrics that matter', () => {
  const text = readFileSync(new URL('./fixtures/log.checkMesh.sample', import.meta.url), 'utf8')
  const m = parseCheckMesh(text)
  assert.equal(m.cells, '82238')
  assert.equal(m['boundary patches'], '6')
  assert.equal(m['max non-orthogonality'], '69.9787')
  assert.equal(m['max skewness'], '22.2796')
  assert.equal(m.skewFaces, '734')
  assert.equal(m.failed, true)
  assert.deepEqual(m.problems, ['skewness 22.2796 (want < 4)'])
  assert.equal(num(m['min volume']), 1.3951e-7)
  assert.equal(num(m['max volume']), 0.00223393)
})

test('checkControlDict catches a time-based writeInterval the run never reaches', () => {
  const control = (writeControl, writeInterval) =>
    `application icoFoam;\nstartTime 0;\nendTime 10;\ndeltaT 0.001;\nwriteControl ${writeControl};\nwriteInterval ${writeInterval};\n`
  const never = makeCase({ 'system/controlDict': control('runTime', 50), 'system/fvSchemes': 'ddtSchemes { default Euler; }\n' })
  const fires = makeCase({ 'system/controlDict': control('runTime', 2), 'system/fvSchemes': 'ddtSchemes { default Euler; }\n' })
  const steps = makeCase({ 'system/controlDict': control('timeStep', 50), 'system/fvSchemes': 'ddtSchemes { default Euler; }\n' })
  try {
    assert.deepEqual(checkControlDict(never).map((f) => f.rule), ['write-never-fires'])
    assert.deepEqual(checkControlDict(fires).map((f) => f.rule), [])
    assert.ok(!checkControlDict(steps).some((f) => f.rule === 'write-never-fires'))
  } finally {
    for (const d of [never, fires, steps]) rmSync(d, { recursive: true, force: true })
  }
})

test('checkPhysics flags a wall function on a laminar case', () => {
  const dir = makeCase({
    'constant/momentumTransport': 'simulationType laminar;\n',
    '0/k': 'boundaryField { wall { type kqRWallFunction; value uniform 0; } }\n',
  })
  try {
    assert.deepEqual(checkPhysics(dir).map((f) => f.rule), ['wall-function-on-laminar'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkPhysics flags p_rgh without constant/g, and a wrong g dimension', () => {
  const noG = makeCase({ '0/p_rgh': 'internalField uniform 0;\n' })
  const badG = makeCase({
    '0/p_rgh': 'internalField uniform 0;\n',
    'constant/g': 'dimensions [0 1 -1 0 0 0 0];\nvalue (0 -9.81 0);\n',
  })
  const okG = makeCase({
    '0/p_rgh': 'internalField uniform 0;\n',
    'constant/g': 'dimensions [0 1 -2 0 0 0 0];\nvalue (0 -9.81 0);\n',
  })
  try {
    assert.deepEqual(checkPhysics(noG).map((f) => f.rule), ['buoyant-without-g'])
    assert.deepEqual(checkPhysics(badG).map((f) => f.rule), ['buoyant-g-dimensions'])
    assert.deepEqual(checkPhysics(okG), [])
  } finally {
    for (const d of [noG, badG, okG]) rmSync(d, { recursive: true, force: true })
  }
})

test('checkPhysics flags a floating pressure level, and not a duct with an outlet', () => {
  const closed = makeCase({
    '0/p': 'boundaryField { left { type zeroGradient; } right { type zeroGradient; } }\n',
    'system/fvSolution': 'solvers { p { solver GAMG; } }\n',
  })
  const duct = makeCase({
    '0/p': 'boundaryField { inlet { type zeroGradient; } outlet { type fixedValue; value uniform 0; } }\n',
    'system/fvSolution': 'solvers { p { solver GAMG; } }\n',
  })
  const referenced = makeCase({
    '0/p': 'boundaryField { left { type zeroGradient; } right { type zeroGradient; } }\n',
    'system/fvSolution': 'pRefCell 0;\npRefValue 0;\nsolvers { p { solver GAMG; } }\n',
  })
  // org 14 keeps the reference INSIDE the algorithm sub-dictionary; a top-level
  // lookup called this a closed domain (reported from a real session).
  const nestedRef = makeCase({
    '0/p': 'boundaryField { left { type zeroGradient; } right { type zeroGradient; } }\n',
    'system/fvSolution': 'solvers { p { solver GAMG; } }\nPIMPLE\n{\n    nOuterCorrectors 1;\n    pRefCell 0;\n    pRefValue 0;\n}\n',
  })
  const transmissive = makeCase({
    '0/p': 'boundaryField { left { type zeroGradient; } right { type waveTransmissive; } }\n',
    'system/fvSolution': 'solvers { p { solver GAMG; } }\n',
  })
  try {
    assert.deepEqual(checkPhysics(closed).map((f) => f.rule), ['closed-domain-no-pref'])
    assert.deepEqual(checkPhysics(duct), [])
    assert.deepEqual(checkPhysics(referenced), [])
    assert.deepEqual(checkPhysics(nestedRef), [], 'pRefCell inside PIMPLE is a reference, not a closed domain')
    assert.deepEqual(checkPhysics(transmissive), [], 'a waveTransmissive outlet is a pressure reference, not a closed domain')
  } finally {
    for (const d of [closed, duct, referenced]) rmSync(d, { recursive: true, force: true })
  }
})

test('parseRunLog parses indented multi-region time lines and ignores the sigFpe banner', () => {
  const text = `sigFpe : Enabling floating point exception trapping (FOAM_SIGFPE).
Create mesh fluid for time = 0
      Time = 0.001s
fluid GAMG:  Solving for p, Initial residual = 0.01, Final residual = 1e-06, No Iterations 3
      ExecutionTime = 9.1 s  ClockTime = 10 s
      Time = 0.002s
fluid GAMG:  Solving for p, Initial residual = 0.005, Final residual = 1e-06, No Iterations 3
      ExecutionTime = 18.2 s  ClockTime = 20 s
`
  const r = parseRunLog(text)
  assert.equal(r.diverged, false)
  assert.deepEqual(r.times, [0.001, 0.002])
  assert.equal(r.iterations, '0.002')
  // the last visible block is still in progress -> the complete step decides
  assert.equal(r.residualFloor, '0.01')
  assert.equal(r.execSeconds, 18.2)
})

test('parseRunLog reads the trimmed real multi-region running log', () => {
  const text = readFileSync(new URL('./fixtures/log.foamMultiRun.running', import.meta.url), 'utf8')
  const r = parseRunLog(text)
  assert.equal(r.finished, false)
  assert.equal(r.diverged, false)
  assert.deepEqual(r.errors, [])
  assert.ok(r.times.length >= 5, `expected several time steps, got ${r.times.length}`)
  assert.equal(r.iterations, String(r.times[r.times.length - 1]))
  assert.ok(Number(r.residualFloor) > 0)
})

test('parseCheckMesh uses the verdict checkMesh prints, not only thresholds', () => {
  const ok = parseCheckMesh('Max aspect ratio = 5.3\nMesh non-orthogonality Max: 37.9\n\nMesh OK.\n')
  assert.equal(ok.meshOk, true)
  assert.equal(ok.failed, false)
  assert.deepEqual(ok.problems, [])
  const bad = parseCheckMesh('***Concave cells (using face planes) found, number of cells: 264\nFailed 2 mesh checks.\n')
  assert.equal(bad.meshOk, false)
  assert.equal(bad.failed, true)
  assert.equal(bad.failedChecks, 2)
})

test('parseCheckMesh surfaces the threshold lines behind Failed N checks', () => {
  const m = parseCheckMesh('Mesh stats\n    cells: 2000\n\nChecking geometry...\n    faces with face pyramid volume < 2e-11 : 10001\n    faces with skewness > 4 (internal) or 20 (boundary) : 0\nFailed 1 mesh checks.\n')
  assert.equal(m.failed, true)
  assert.equal(m.meshOk, false)
  assert.ok(m.problems.some((p) => /face pyramid volume < 2e-11: 10001/.test(p)), JSON.stringify(m.problems))
})

test('blockMesh vertex heuristics do not fire on legit shared-vertex meshes', () => {
  const bm = 'vertices\n(\n    (0 0 0) (1 0 0) (1 1 0) (0 1 0) (0 0 1) (1 0 1) (1 1 1) (0 1 1)\n    (2 0 0) (2 1 0) (2 0 1) (2 1 1)\n);\nblocks\n(\n    hex (0 1 2 3 4 5 6 7) (5 5 5)\n    hex (1 8 9 2 5 10 11 6) (5 5 5)\n);\n'
  const dir = makeCase({ 'system/blockMeshDict': bm })
  try {
    const findings = checkBlockMeshDict(dir)
    assert.ok(!findings.some((f) => f.rule === 'block-vertex-mismatch'), 'the *8 heuristic was removed')
    const vertex = findings.find((f) => f.rule === 'vertex-count')
    assert.ok(!vertex || vertex.severity === 'info', 'a non-multiple-of-8 count is advice, not an error')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('u-empty-patch is one finding per case, not per empty patch', async () => {
  const dir = makeCase({
    '0/U': 'boundaryField { sides { type empty; } frontAndBack { type empty; } inlet { type fixedValue; value uniform (1 0 0); } }\ninternalField uniform (0 0 0);\n',
  })
  try {
    const fs = fieldFiles(dir)
    const { checkBoundaryFields } = await import('../lib/of-engine.js')
    const findings = checkBoundaryFields(dir)
    const empties = findings.filter((f) => f.rule === 'u-empty-patch')
    assert.equal(empties.length, 1, JSON.stringify(empties))
    assert.match(empties[0].title, /sides, frontAndBack/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('transient cases take non-orthogonal correctors from PIMPLE, not SIMPLE', () => {
  const transient = makeCase({
    'system/controlDict': 'application foamRun;\nsolver fluid;\n',
    'system/fvSchemes': 'ddtSchemes { default Euler; }\n',
    'system/fvSolution': 'solvers { p { solver GAMG; } }\nSIMPLE { nNonOrthogonalCorrectors 0; }\nPIMPLE { nCorrectors 2; nNonOrthogonalCorrectors 1; }\n',
    'system/snappyHexMeshDict': 'castellatedMesh true;\n',
  })
  const steady = makeCase({
    'system/controlDict': 'application foamRun;\n',
    'system/fvSchemes': 'ddtSchemes { default steadyState; }\n',
    'system/fvSolution': 'solvers { p { solver GAMG; } }\nSIMPLE { nNonOrthogonalCorrectors 0; }\n',
    'system/snappyHexMeshDict': 'castellatedMesh true;\n',
  })
  try {
    assert.deepEqual(checkFvSolution(transient).filter((f) => f.rule === 'no-nonortho-correctors'), [])
    assert.equal(checkFvSolution(steady).filter((f) => f.rule === 'no-nonortho-correctors').length, 1)
  } finally {
    rmSync(transient, { recursive: true, force: true })
    rmSync(steady, { recursive: true, force: true })
  }
})

test('unknown patchField types become info when the case loads its own libraries', async () => {
  const { checkBoundaryFields } = await import('../lib/of-engine.js')
  const withLibs = makeCase({
    'system/controlDict': 'application foamRun;\nlibs ("libspecularRadiation.so");\n',
    '0/T': 'boundaryField { walls { type specularRadiation; value uniform 0; } }\ninternalField uniform 300;\n',
  })
  const noLibs = makeCase({
    'system/controlDict': 'application foamRun;\n',
    '0/T': 'boundaryField { walls { type specularRadiation; value uniform 0; } }\ninternalField uniform 300;\n',
  })
  try {
    const a = checkBoundaryFields(withLibs).filter((x) => x.rule === 'unknown-bc-type')
    assert.equal(a.length, 1)
    assert.equal(a[0].severity, 'info')
    assert.match(a[0].detail, /libspecularRadiation\.so/)
    const b = checkBoundaryFields(noLibs).filter((x) => x.rule === 'unknown-bc-type')
    assert.equal(b.length, 1)
    assert.equal(b[0].severity, 'warn')
  } finally {
    for (const d of [withLibs, noLibs]) rmSync(d, { recursive: true, force: true })
  }
})

test('unknown patchField types are reported, compressible:: variants are accepted', async () => {
  const { checkBoundaryFields } = await import('../lib/of-engine.js')
  const bad = makeCase({
    '0/alphat': 'boundaryField { walls { type alphatWallFunction; value uniform 0; } }\ninternalField uniform 0;\n',
  })
  const good = makeCase({
    '0/alphat': 'boundaryField { walls { type compressible::alphatWallFunction; Prt 0.85; value uniform 0; } }\ninternalField uniform 0;\n',
  })
  const plain = makeCase({
    '0/U': 'boundaryField { inlet { type fixedValue; value uniform (1 0 0); } }\ninternalField uniform (0 0 0);\n',
  })
  try {
    const f = checkBoundaryFields(bad).filter((x) => x.rule === 'unknown-bc-type')
    assert.equal(f.length, 1)
    assert.match(f[0].title, /alphatWallFunction/)
    assert.deepEqual(checkBoundaryFields(good).filter((x) => x.rule === 'unknown-bc-type'), [])
    assert.deepEqual(checkBoundaryFields(plain).filter((x) => x.rule === 'unknown-bc-type'), [])
  } finally {
    for (const d of [bad, good, plain]) rmSync(d, { recursive: true, force: true })
  }
})

test('a compressible case without an energy or pressure-work scheme is flagged', () => {
  const noEnergy = makeCase({
    'system/controlDict': 'application foamRun;\nsolver fluid;\n',
    'system/fvSchemes': 'ddtSchemes { default Euler; }\ndivSchemes { div(phi,U) Gauss upwind; }\n',
  })
  const internal = makeCase({
    'system/controlDict': 'application foamRun;\nsolver fluid;\n',
    'system/fvSchemes': 'ddtSchemes { default Euler; }\ndivSchemes { div(phi,U) Gauss upwind; div(phi,e) Gauss upwind; }\n',
  })
  const complete = makeCase({
    'system/controlDict': 'application foamRun;\nsolver fluid;\n',
    'system/fvSchemes': 'ddtSchemes { default Euler; }\ndivSchemes { div(phi,U) Gauss upwind; div(phi,e) Gauss upwind; div(phi,(p|rho)) Gauss upwind; }\n',
  })
  const enthalpy = makeCase({
    'system/controlDict': 'application rhoPimpleFoam;\n',
    'system/fvSchemes': 'ddtSchemes { default Euler; }\ndivSchemes { div(phi,U) Gauss upwind; div(phi,h) Gauss limitedLinear 1; }\n',
  })
  try {
    assert.ok(checkFvSchemes(noEnergy).some((f) => f.rule === 'no-energy-flux-scheme'))
    assert.ok(checkFvSchemes(internal).some((f) => f.rule === 'no-pressure-work-scheme'))
    assert.deepEqual(checkFvSchemes(complete).filter((f) => /scheme/.test(f.rule)), [])
    assert.deepEqual(checkFvSchemes(enthalpy).filter((f) => /scheme/.test(f.rule)), [])
  } finally {
    for (const d of [noEnergy, internal, complete, enthalpy]) rmSync(d, { recursive: true, force: true })
  }
})

test('multi-region fields must name the patches the region actually has', async () => {
  const { checkRegionFieldPatches } = await import('../lib/of-engine.js')
  const dir = mkdtempSync(join(tmpdir(), 'ofwb-region-'))
  try {
    mkdirSync(join(dir, 'constant/fluid/polyMesh'), { recursive: true })
    mkdirSync(join(dir, '0/fluid'), { recursive: true })
    writeFileSync(join(dir, 'constant/fluid/polyMesh/boundary'), [
      'FoamFile { version 2.0; }',
      '',
      '3',
      '(',
      '    inlet',
      '    {',
      '        type            patch;',
      '        nFaces          10;',
      '        startFace       0;',
      '    }',
      '    walls',
      '    {',
      '        type            wall;',
      '        nFaces          10;',
      '        startFace       10;',
      '    }',
      '    fluid_to_solid',
      '    {',
      '        type            mappedWall;',
      '        nFaces          10;',
      '        startFace       20;',
      '    }',
      ')',
      '',
    ].join('\n'))
    writeFileSync(join(dir, '0/fluid/T'), 'internalField uniform 300;\nboundaryField\n{\n    inlet { type fixedValue; value uniform 300; }\n    wall { type coupledTemperature; }\n    walls { type coupledTemperature; }\n}\n')
    const found = checkRegionFieldPatches(dir, 'fluid')
    const unknown = found.filter((f) => f.rule === 'region-field-unknown-patch')
    const missing = found.filter((f) => f.rule === 'region-field-missing-patch')
    const coupled = found.filter((f) => f.rule === 'coupled-bc-on-wall')
    assert.equal(unknown.length, 1)
    assert.equal(unknown[0].severity, 'warn', 'a stray entry is ignored by the solver')
    assert.match(unknown[0].title, /wall/)
    assert.equal(missing.length, 1)
    assert.match(missing[0].title, /fluid_to_solid/)
    assert.equal(coupled.length, 1, 'coupledTemperature on a plain wall must be an error')
    assert.match(coupled[0].title, /coupledTemperature on patch wall/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
