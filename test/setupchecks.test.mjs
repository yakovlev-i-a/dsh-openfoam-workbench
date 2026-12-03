// The other half of a doctor rule: it must stay silent on a correct case.
//
// Each new setup rule is paired with a case that is right — a source written per
// m^3, a chemistry block that names its reaction model, an fvModels file without
// the wrapper, a v14 sample-set type, an outlet that injects products, and a
// decomposition that matches its processor directories.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkCase } from '../lib/of-engine.js'
import { tmpCase } from './helpers/case-fixture.mjs'

const H = 'FoamFile { version 2.0; format ascii; }\n'
const bf = (patches) => `boundaryField\n{\n${patches}\n}\n`
const T = (extra) => `${H}class volScalarField;\ndimensions [0 0 0 1 0 0 0];\n${extra}`
const U = (extra) => `${H}class volVectorField;\ndimensions [0 1 -1 0 0 0 0];\n${extra}`

const rules = (findings) => findings.map((f) => f.rule)

test('a source written per m^3 (volumeMode specific) is not a finding', () => {
  const root = tmpCase({
    'constant/fvModels': `${H}burner { type semiImplicitSource; volumeMode specific; sources { h { explicit 1.94e11; } } }\n`,
  })
  assert.ok(!rules(checkCase(root)).includes('source-volume-mode-absolute'))
})

test('a small absolute source (a real total in W) is not a finding', () => {
  const root = tmpCase({
    'constant/fvModels': `${H}burner { type semiImplicitSource; volumeMode absolute; sources { h { explicit 1500; } } }\n`,
  })
  assert.ok(!rules(checkCase(root)).includes('source-volume-mode-absolute'))
})

test('a chemistry block that names its reaction model is not a finding', () => {
  const root = tmpCase({
    'constant/chemistryProperties': `${H}chemistry on;\node { solver seulex; absTol 1e-12; relTol 1e-6; }\n`,
    'constant/reactionProperties': `${H}reactionModel laminar;\n`,
    '0/CH4': T('internalField uniform 0.1;\n'),
    '0/O2': T('internalField uniform 0.2;\n'),
  })
  assert.ok(!rules(checkCase(root)).includes('chem-reaction-model-missing'))
})

test('models at the top level of constant/fvModels are not a finding', () => {
  const root = tmpCase({
    'constant/fvModels': `${H}heat { type semiImplicitSource; volumeMode specific; sources { h { explicit 1e5; } } }\n`,
  })
  assert.ok(!rules(checkCase(root)).includes('fvmodels-wrapped'))
})

test('a v14 sample-set type is not a finding', () => {
  const root = tmpCase({
    'system/sampleDict': `${H}sets { axis { type lineUniform; axis x; start (0 0 0); end (1 0 0); nPoints 50; } }\n`,
  })
  assert.ok(!rules(checkCase(root)).includes('sample-set-legacy-type'))
})

test('an outlet that injects products is not a finding', () => {
  const root = tmpCase({
    'constant/chemistryProperties': `${H}chemistry on;\n`,
    'constant/reactionProperties': `${H}reactionModel laminar;\n`,
    '0/T': T(
      `internalField uniform 300;\n${bf(
        '    inlet\n    {\n        type fixedValue;\n        value uniform 496;\n    }\n    outlet\n    {\n        type inletOutlet;\n        inletValue uniform 1500;\n        value uniform 1500;\n    }',
      )}`,
    ),
    '0/U': U(
      `internalField uniform (0.5 0 0);\n${bf(
        '    inlet\n    {\n        type fixedValue;\n        value uniform (0.5 0 0);\n    }\n    outlet\n    {\n        type zeroGradient;\n    }',
      )}`,
    ),
  })
  assert.ok(!rules(checkCase(root)).includes('outlet-inletvalue-fresh'))
})

test('a decomposition that matches its processor directories is not a finding', () => {
  const root = tmpCase({
    'system/decomposeParDict': `${H}numberOfSubdomains 2;\n`,
    'processor0/.keep': '',
    'processor1/.keep': '',
  })
  assert.ok(!rules(checkCase(root)).includes('decompose-subdomains-mismatch'))
})

// Measured on a two-time case: `decomposePar -time 0.5` writes processor*/0.5/
// with the mesh and no processor*/constant/, and a solver starting from constant
// stops with `Cannot find file "points" in directory "polyMesh"`.
const PROC_MESH = 'FoamFile { version 2.0; format ascii; }\n'

test('a decomposition that also holds the constant mesh is not a finding', () => {
  const root = tmpCase({
    'processor0/constant/polyMesh/points': PROC_MESH,
    'processor0/0.5/polyMesh/points': PROC_MESH,
  })
  assert.ok(!rules(checkCase(root)).includes('decompose-mesh-only-at-a-time'))
})

test('a decomposition whose mesh is only at a time is reported', () => {
  const root = tmpCase({
    'processor0/0.5/polyMesh/points': PROC_MESH,
    'processor1/0.5/polyMesh/points': PROC_MESH,
    'system/decomposeParDict': `${H}numberOfSubdomains 2;\nmethod simple;\n`,
  })
  const found = checkCase(root).find((f) => f.rule === 'decompose-mesh-only-at-a-time')
  assert.ok(found, 'the rule must fire')
  assert.equal(found.severity, 'warn')
  assert.match(found.title, /only at t = 0\.5/)
  assert.match(found.fix, /decomposePar -time 0\.5 -constant/)
})
