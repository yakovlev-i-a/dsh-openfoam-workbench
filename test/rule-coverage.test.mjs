// Every doctor rule must be provably reachable.
//
// The v0.9.50 audit found two rules that could never fire on a multi-region case
// (the region path was wrong) while the suite stayed green. A rule that cannot
// fire is worse than a missing rule: it reads as coverage. This test extracts the
// rule ids from the source and demands a fixture for each — a new rule without a
// fixture fails here, and a rule whose trigger stops working fails too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCase } from '../lib/of-engine.js'
import { tmpCase } from './helpers/case-fixture.mjs'

const SOURCE = readFileSync(fileURLToPath(new URL('../lib/of-engine.js', import.meta.url)), 'utf8')
const H = 'FoamFile { version 2.0; format ascii; }\n'

const control = (extra = '') =>
  `${H}application icoFoam;\nstartTime 0;\nendTime 1;\ndeltaT 0.001;\nwriteControl runTime;\nwriteInterval 1;\n${extra}`
const schemes = (div = '"div(phi,U)" Gauss upwind;', ddt = 'steadyState') =>
  `${H}ddtSchemes { default ${ddt}; }\ngradSchemes { default Gauss linear; }\ndivSchemes { default none; ${div} }\nlaplacianSchemes { default Gauss linear corrected; }\n`
const solution = (body = '') => `${H}solvers { p { solver GAMG; tolerance 1e-7; relTol 0; } }\n${body}`
const field = (cls, extra = '') => `${H}class ${cls};\ndimensions [0 0 0 0 0 0 0];\n${extra}`
const bf = (patches) => `boundaryField\n{\n${patches}\n}\n`

// One face per direction on a 1 x 1 x 0.1 box: `+x` is 4(1 5 6 2), `+z` is
// 4(4 5 6 7) and `-z` is 4(0 3 2 1). Vertices are shared, as in a real mesh.
const POINTS = `${H}8\n(\n(0 0 0)\n(1 0 0)\n(1 1 0)\n(0 1 0)\n(0 0 0.1)\n(1 0 0.1)\n(1 1 0.1)\n(0 1 0.1)\n)\n`
const faces = (list) => `${H}${list.length}\n(\n${list.join('\n')}\n)\n`
const boundary = (patches) =>
  `${H}${patches.length}\n(\n${patches
    .map((p, i) => `    ${p.name}\n    {\n        type ${p.type};\n        nFaces 1;\n        startFace ${i};\n    }`)
    .join('\n')}\n)\n`

const INLET_X = { name: 'inlet', type: 'patch' }
const OUTLET_X = { name: 'outlet', type: 'patch' }
const FRONT = { name: 'front', type: 'empty' }
const BACK = { name: 'back', type: 'empty' }

/** Fixtures keyed by rule id: the files that must make that rule fire. */
const FIXTURES = {
  'missing-file': { files: { 'system/fvSchemes': schemes() } },
  'steady-write-flood': {
    files: {
      'system/controlDict': control('writeControl timeStep;\nwriteInterval 1;\nendTime 100;\n'),
      'system/fvSchemes': schemes(),
    },
  },
  'write-interval-fractional': {
    files: {
      'system/controlDict': control('writeControl timeStep;\nwriteInterval 0.5;\n'),
      'system/fvSchemes': schemes(),
    },
  },
  'no-purge': { files: { 'system/controlDict': control('endTime 20;\nwriteInterval 1;\npurgeWrite 0;\n') } },
  'start-after-end': { files: { 'system/controlDict': control('startTime 10;\nendTime 5;\nstopAt endTime;\n') } },
  'write-never-fires': { files: { 'system/controlDict': control('endTime 10;\nwriteInterval 100;\n') } },
  'probes-no-fields': {
    files: { 'system/controlDict': control('functions { probes { type probes; fields (U p); probeLocations ((0.5 0.5 0.05)); } }\n') },
  },
  'no-ddt': {
    files: {
      'system/controlDict': control(),
      'system/fvSchemes': `${H}gradSchemes { default Gauss linear; }\ndivSchemes { default none; }\nlaplacianSchemes { default Gauss linear corrected; }\n`,
    },
  },
  'no-grad': {
    files: {
      'system/controlDict': control(),
      'system/fvSchemes': `${H}ddtSchemes { default steadyState; }\ndivSchemes { default none; }\nlaplacianSchemes { default Gauss linear corrected; }\n`,
    },
  },
  'no-laplacian': {
    files: {
      'system/controlDict': control(),
      'system/fvSchemes': `${H}ddtSchemes { default steadyState; }\ngradSchemes { default Gauss linear; }\ndivSchemes { default none; }\n`,
    },
  },
  'limiter-wide-open': {
    files: { 'system/controlDict': control(), 'system/fvSchemes': schemes('"div(phi,k)" Gauss limitedLinear 0.05;') },
  },
  'unbounded-scalar-advection': {
    files: { 'system/controlDict': control(), 'system/fvSchemes': schemes('"div(phi,k)" Gauss linear;') },
  },
  'unbounded-viscous': {
    files: {
      'system/controlDict': control(),
      'system/fvSchemes': schemes('"div((nuEff*dev2(T(grad(U)))))" Gauss linear;'),
    },
  },
  'no-energy-flux-scheme': {
    files: {
      'system/controlDict': `${H}application multicomponentFluid;\nstartTime 0;\nendTime 1;\ndeltaT 0.001;\n`,
      'system/fvSchemes': schemes('"div(phi,U)" Gauss upwind;'),
    },
  },
  'no-pressure-work-scheme': {
    files: {
      'system/controlDict': `${H}application multicomponentFluid;\nstartTime 0;\nendTime 1;\ndeltaT 0.001;\n`,
      'system/fvSchemes': schemes('"div(phi,U)" Gauss upwind; "div(phi,e)" Gauss upwind;'),
    },
  },
  'no-nonortho-correctors': {
    files: {
      'system/controlDict': control(),
      'system/fvSchemes': schemes(),
      'system/fvSolution': solution('SIMPLE { nNonOrthogonalCorrectors 0; }\n'),
      'system/snappyHexMeshDict': `${H}castellatedMesh true;\n`,
    },
  },
  'loose-tolerance': {
    files: { 'system/fvSolution': `${H}solvers { p { solver GAMG; tolerance 0.01; relTol 0; } }\n` },
  },
  'loose-reltol': {
    files: { 'system/fvSolution': `${H}solvers { U { solver smoothSolver; tolerance 1e-8; relTol 0.5; } }\n` },
  },
  'pimple-no-outer': {
    files: {
      'system/fvSchemes': schemes('"div(phi,U)" Gauss upwind;', 'Euler'),
      'system/fvSolution': solution('PIMPLE { nCorrectors 2; }\n'),
    },
  },
  'non-unit-scale': { files: { 'system/blockMeshDict': `${H}scale 0.001;\nvertices\n(\n(0 0 0)\n(1 0 0)\n(1 1 0)\n(0 1 0)\n(0 0 1)\n(1 0 1)\n(1 1 1)\n(0 1 1)\n);\n` } },
  'vertex-count': {
    files: { 'system/blockMeshDict': `${H}vertices\n(\n(0 0 0)\n(1 0 0)\n(1 1 0)\n);\n` },
  },
  'stray-time-dirs': { files: { 'system/controlDict': control('startFrom startTime;\n'), '1/U': field('volVectorField', 'internalField uniform (0 0 0);\n') } },
  'stray-foam-file': { files: { 'case.foam': '' } },
  'stale-render-script': { files: { '.pv_render.py': 'print(1)\n' } },
  'no-boundary-field': { files: { '0/U': field('volVectorField', 'internalField uniform (0 0 0);\n') } },
  'p-fixed-value': {
    files: {
      '0/p': field('volScalarField', `internalField uniform 0;\n${bf('    wall { type fixedValue; value uniform 0; }')}`),
    },
  },
  'unknown-bc-type': {
    files: {
      '0/U': field('volVectorField', `internalField uniform (0 0 0);\n${bf('    inlet { type fixedValu; value uniform (1 0 0); }')}`),
    },
  },
  'u-empty-patch': {
    files: {
      '0/U': field('volVectorField', `internalField uniform (1 0 0);\n${bf('    front { type empty; }')}`),
    },
  },
  'no-internal-field': { files: { '0/U': field('volVectorField', bf('    inlet { type fixedValue; value uniform (1 0 0); }')) } },
  'wall-function-on-laminar': {
    files: {
      'constant/momentumTransport': `${H}simulationType laminar;\n`,
      '0/nut': field('volScalarField', `internalField uniform 0;\n${bf('    wall { type nutkWallFunction; value uniform 0; }')}`),
    },
  },
  'buoyant-without-g': {
    files: { '0/p_rgh': field('volScalarField', `internalField uniform 0;\n${bf('    outlet { type fixedValue; value uniform 0; }')}`) },
  },
  'buoyant-g-dimensions': {
    files: {
      '0/p_rgh': field('volScalarField', `internalField uniform 0;\n${bf('    outlet { type fixedValue; value uniform 0; }')}`),
      'constant/g': `${H}dimensions [0 1 -1 0 0 0 0];\nvalue (0 -9.81 0);\n`,
    },
  },
  'closed-domain-no-pref': {
    files: {
      '0/p': field('volScalarField', `internalField uniform 0;\n${bf('    inlet { type zeroGradient; }\n    outlet { type zeroGradient; }')}`),
      'system/fvSolution': `${H}solvers { p { solver GAMG; tolerance 1e-7; relTol 0; } }\n`,
    },
  },
  'region-field-unknown-patch': {
    files: {
      'constant/fluid/polyMesh/boundary': boundary([INLET_X, OUTLET_X]),
      '0/fluid/U': field('volVectorField', `internalField uniform (1 0 0);\n${bf('    wall { type noSlip; }')}`),
    },
    opts: { regions: ['fluid'] },
  },
  'region-field-missing-patch': {
    files: {
      'constant/fluid/polyMesh/boundary': boundary([INLET_X, OUTLET_X]),
      '0/fluid/U': field('volVectorField', `internalField uniform (1 0 0);\n${bf('    inlet { type fixedValue; value uniform (1 0 0); }')}`),
    },
    opts: { regions: ['fluid'] },
  },
  'coupled-bc-on-wall': {
    files: {
      'constant/fluid/polyMesh/boundary': boundary([{ name: 'wall', type: 'wall' }]),
      '0/fluid/T': field('volScalarField', `internalField uniform 300;\n${bf('    wall { type compressible::turbulentTemperatureCoupledBaffleMixed; value uniform 300; }')}`),
    },
    opts: { regions: ['fluid'] },
  },
  'case-library-missing': {
    files: { 'system/controlDict': control('libs ("libnotbuilt.so");\n') },
    opts: (dir) => ({ libDirs: [dir], searchDirs: [] }),
  },
  'case-library-shadowed': {
    // Two copies of one library on the loader path: the first wins, and a rebuild
    // of the other one changes nothing — the bug that cost a session hours.
    files: {
      'system/controlDict': control('libs ("libamrTopoChanger.so");\n'),
      'build/libamrTopoChanger.so': 'newer build, 4095 kB worth of text here',
      'installed/libamrTopoChanger.so': 'older build',
    },
    opts: (dir) => ({ libDirs: [join(dir, 'installed'), join(dir, 'build')], searchDirs: [] }),
  },
  'inlet-parallel-to-patch': {
    files: {
      'constant/polyMesh/boundary': boundary([INLET_X]),
      'constant/polyMesh/points': POINTS,
      'constant/polyMesh/faces': faces(['4(1 5 6 2)']),
      '0/U': field('volVectorField', `internalField uniform (0 1 0);\n${bf('    inlet { type fixedValue; value uniform (0 1 0); }')}`),
    },
  },
  'vector-along-empty-axis': {
    files: {
      'constant/polyMesh/boundary': boundary([INLET_X, FRONT, BACK]),
      'constant/polyMesh/points': POINTS,
      'constant/polyMesh/faces': faces(['4(1 5 6 2)', '4(4 5 6 7)', '4(0 3 2 1)']),
      '0/U': field('volVectorField', `internalField uniform (0 0 1);\n${bf('    inlet { type fixedValue; value uniform (1 0 0); }\n    front { type empty; }\n    back { type empty; }')}`),
    },
  },
  'chem-ode-block-missing': { files: { 'constant/chemistryProperties': `${H}chemistry on;\n` } },
  'chem-tolerances-loose': {
    files: { 'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-6; relTol 1e-8; }\ninitialChemicalTimeStep 1e-9;\n` },
  },
  'chem-rtol-loose': {
    files: { 'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1; }\ninitialChemicalTimeStep 1e-9;\n` },
  },
  'chem-initial-step-missing': {
    files: { 'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-8; }\n` },
  },
  'chem-alphaY-missing': {
    files: {
      'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-8; }\ninitialChemicalTimeStep 1e-9;\n`,
      'system/fvSolution': `${H}PIMPLE { alphaTemp 0.05; }\nsolvers { p { tolerance 1e-7; relTol 0; } }\n`,
    },
  },
  'chem-alphaY-range': {
    files: {
      'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-8; }\ninitialChemicalTimeStep 1e-9;\n`,
      'system/fvSolution': `${H}PIMPLE { alphaY 1.5; alphaTemp 0.05; }\nsolvers { p { tolerance 1e-7; relTol 0; } }\n`,
    },
  },
  'chem-alphaTemp-missing': {
    files: {
      'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-8; }\ninitialChemicalTimeStep 1e-9;\n`,
      'system/fvSolution': `${H}PIMPLE { alphaY 0.05; }\nsolvers { p { tolerance 1e-7; relTol 0; } }\n`,
    },
  },
  'chem-alphaTemp-off': {
    files: {
      'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-8; }\ninitialChemicalTimeStep 1e-9;\n`,
      'system/fvSolution': `${H}PIMPLE { alphaY 0.05; alphaTemp 1; }\nsolvers { p { tolerance 1e-7; relTol 0; } }\n`,
    },
  },
  'chem-unbounded-yi': {
    files: {
      'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-8; }\ninitialChemicalTimeStep 1e-9;\n`,
      'system/fvSchemes': schemes('"div(phi,Yi_h)" Gauss linear;'),
    },
  },
  'chem-limiter-near-central': {
    files: {
      'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-8; }\ninitialChemicalTimeStep 1e-9;\n`,
      'system/fvSchemes': schemes('"div(phi,Yi_h)" Gauss limitedLinearV 0.1;'),
    },
  },
  // --- adaptive refinement (org 14 refiner, constant/dynamicMeshDict) ---
  'amr-required-key-missing': {
    files: {
      'constant/dynamicMeshDict': `${H}topoChanger\n{\n    type refiner;\n    maxCells 200000;\n}\n`,
    },
  },
  'amr-without-pcorr': {
    files: {
      'constant/dynamicMeshDict': `${H}topoChanger\n{\n    type refiner;\n    refineInterval 1;\n    maxCells 200000;\n    nBufferLayers 1;\n    dumpLevel true;\n}\n`,
      'system/fvSolution': `${H}solvers { p { tolerance 1e-7; relTol 0; } }\n`,
    },
  },
  'amr-correct-fluxes-method': {
    files: {
      'constant/dynamicMeshDict': `${H}topoChanger\n{\n    type refiner;\n    refineInterval 1;\n    maxCells 200000;\n    nBufferLayers 1;\n    dumpLevel true;\n    correctFluxes ( (phi none) (rhoPhi linear) );\n}\n`,
      'system/fvSolution': `${H}solvers { "pcorr.*" { tolerance 1e-4; relTol 0; } p { tolerance 1e-7; relTol 0; } }\n`,
    },
  },
  'amr-refinement-zone-missing': {
    files: {
      'constant/dynamicMeshDict': `${H}topoChanger\n{\n    type refiner;\n    refineInterval 1;\n    maxCells 200000;\n    nBufferLayers 1;\n    dumpLevel true;\n    refinementRegions\n    {\n        box1\n        {\n            cellZone refinementBox;\n            field alpha.water;\n            lowerRefineLevel 0.001;\n            upperRefineLevel 0.999;\n            maxRefinement 2;\n            unrefineLevel 10;\n        }\n    }\n}\n`,
      'system/fvSolution': `${H}solvers { "pcorr.*" { tolerance 1e-4; relTol 0; } p { tolerance 1e-7; relTol 0; } }\n`,
      'constant/polyMesh/cellZones': `${H}1\n(\n    otherZone\n    {\n        type cellZone;\n        cellLabels List<label> 0();\n    }\n)\n`,
    },
  },
  // --- a chemistry block with no reaction model, dead fvModels, legacy sample sets ---
  'chem-reaction-model-missing': {
    files: {
      'constant/chemistryProperties': `${H}chemistry   on;\ninitialChemicalTimeStep 1e-9;\node { solver seulex; absTol 1e-12; relTol 1e-6; }\n`,
      '0/CH4': field('volScalarField', 'internalField uniform 0.1;\n'),
      '0/O2': field('volScalarField', 'internalField uniform 0.2;\n'),
      '0/T': field('volScalarField', 'internalField uniform 300;\n'),
    },
  },
  'decompose-mesh-only-at-a-time': {
    files: {
      'system/decomposeParDict': `${H}numberOfSubdomains 2;\nmethod simple;\n`,
      'processor0/0.5/polyMesh/points': 'FoamFile { version 2.0; format ascii; }\n',
      'processor1/0.5/polyMesh/points': 'FoamFile { version 2.0; format ascii; }\n',
    },
  },
  'decompose-subdomains-mismatch': {
    files: {
      'system/decomposeParDict': `${H}numberOfSubdomains 5;\nmethod simple;\nsimpleCoeffs { n (2 2 1); }\n`,
      'processor0/.keep': '',
      'processor1/.keep': '',
      'processor2/.keep': '',
    },
  },
  'fvmodels-dead-location': {
    files: {
      'system/fvModels': `${H}heat\n{\n    type semiImplicitSource;\n}\n`,
    },
  },
  'fvmodels-wrapped': {
    files: {
      'constant/fvModels': `${H}fvModels\n{\n    heat\n    {\n        type semiImplicitSource;\n    }\n}\n`,
    },
  },
  'source-volume-mode-absolute': {
    files: {
      'constant/fvModels': `${H}burner\n{\n    type semiImplicitSource;\n    volumeMode absolute;\n    selectionMode cellZone;\n    cellZone burner;\n    sources\n    {\n        h\n        {\n            explicit 1.94e11;\n            implicit -2e8;\n        }\n    }\n}\n`,
    },
  },
  'sample-set-legacy-type': {
    files: {
      'system/sampleDict': `${H}interpolationScheme cellPoint;\nsetFormat raw;\nsets\n{\n    axis\n    {\n        type uniform;\n        axis x;\n        start (0 0 0);\n        end (1 0 0);\n        nPoints 50;\n    }\n}\n`,
    },
  },
  'outlet-inletvalue-fresh': {
    files: {
      'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-6; }\n`,
      'constant/reactionProperties': `${H}reactionModel laminar;\n`,
      '0/T': field(
        'volScalarField',
        `internalField uniform 300;\n${bf(
          `    inlet\n    {\n        type fixedValue;\n        value uniform 496;\n    }\n    outlet\n    {\n        type inletOutlet;\n        inletValue\n        {\n            T uniform 496;\n            CH4 0.09;\n        }\n        value uniform 1200;\n    }`,
        )}`,
      ),
      '0/CH4': field(
        'volScalarField',
        `internalField uniform 0.09;\n${bf(
          `    inlet\n    {\n        type fixedValue;\n        value uniform 0.09;\n    }\n    outlet\n    {\n        type inletOutlet;\n        inletValue uniform 0.09;\n    }`,
        )}`,
      ),
      '0/U': field(
        'volVectorField',
        `internalField uniform (0.5 0 0);\n${bf(
          `    inlet\n    {\n        type fixedValue;\n        value uniform (0.5 0 0);\n    }\n    outlet\n    {\n        type zeroGradient;\n    }`,
        )}`,
      ),
    },
  },
  // --- radiation (the fvModel is the switch; the flavours differ) ---
  'radiation-properties-missing': {
    files: {
      'constant/physicalProperties': `${H}thermoType hePsiThermo;\n`,
      'constant/fvModels': `${H}radiation\n{\n    type radiation;\n    libs ("libradiationModels.so");\n}\n`,
    },
  },
  'radiation-not-solved': {
    files: {
      'constant/physicalProperties': `${H}thermoType hePsiThermo;\n`,
      'constant/radiationProperties': `${H}radiationModel P1;\n`,
    },
  },
  'radiation-fvdom-angles-missing': {
    files: {
      'constant/physicalProperties': `${H}thermoType hePsiThermo;\n`,
      'constant/radiationProperties': `${H}radiationModel fvDOM;\nfvDOM { tolerance 1e-2; }\n`,
      'constant/fvModels': `${H}radiation\n{\n    type radiation;\n    libs ("libradiationModels.so");\n}\n`,
    },
  },
  'radiation-bc-not-in-this-flavour': {
    files: {
      'constant/physicalProperties': `${H}thermoType hePsiThermo;\n`,
      'constant/radiationProperties': `${H}radiationModel fvDOM;\nfvDOM { nPhi 4; nTheta 0; tolerance 1e-2; maxIter 4; }\n`,
      'constant/fvModels': `${H}radiation\n{\n    type radiation;\n    libs ("libradiationModels.so");\n}\n`,
      '0/IDefault': `${H}class volScalarField;\ndimensions [1 0 -2 0 0 0 0];\ninternalField uniform 0;\n${bf('    inlet\n    {\n        type specularRadiation;\n        value uniform 0;\n    }')}`,
    },
  },
}

/** Rule ids the source can emit — capitals are legal (`chem-alphaY-missing`). */
function ruleIds() {
  const ids = new Set()
  for (const m of SOURCE.matchAll(/F\(\s*(?:'([A-Za-z0-9_-]+)'|"([A-Za-z0-9_-]+)")/g)) ids.add(m[1] || m[2])
  return [...ids].sort()
}

test('every rule id in the source has a fixture', () => {
  const ids = ruleIds()
  assert.ok(ids.length > 40, `expected dozens of rules, found ${ids.length}`)
  const missing = ids.filter((id) => !(id in FIXTURES))
  assert.deepEqual(missing, [], `new rule(s) without a fixture — add one to FIXTURES: ${missing.join(', ')}`)
  const stale = Object.keys(FIXTURES).filter((id) => !ids.includes(id))
  assert.deepEqual(stale, [], `fixture(s) for a rule that no longer exists: ${stale.join(', ')}`)
})

for (const [rule, spec] of Object.entries(FIXTURES)) {
  test(`rule ${rule} fires on its fixture`, () => {
    const dir = tmpCase(spec.files)
    const opts = typeof spec.opts === 'function' ? spec.opts(dir) : spec.opts || {}
    const findings = checkCase(dir, { skip: () => {}, ...opts })
    const hit = findings.filter((f) => f.rule === rule)
    assert.ok(
      hit.length > 0,
      `rule ${rule} did not fire; findings: ${JSON.stringify(findings.map((f) => f.rule))}`,
    )
    for (const f of hit) {
      assert.ok(f.title && f.detail && f.fix, `rule ${rule} must carry a title, a detail and a fix`)
      assert.ok(['error', 'warn', 'info', 'ask'].includes(f.severity), `rule ${rule} has severity ${f.severity}`)
    }
  })
}
