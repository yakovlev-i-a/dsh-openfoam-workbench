// Radiation is the case where the cheapest mistake is silence: a dictionary with
// no fvModel solves nothing, a missing dictionary stops org-14 but only warns in
// com, fvDOM refuses to exist without its angles, and two boundary conditions are
// not where the flavour expects them. Each rule here is pinned by a fixture that
// reproduces exactly that, plus the stock tutorials that must stay silent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkRadiation } from '../lib/of-engine.js'

const dir = () => mkdtempSync(join(tmpdir(), 'ofw-rad-'))
const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

const RAD = (body) => `FoamFile { version 2.0; format ascii; class dictionary; object radiationProperties; }\n\n${body}\n`
const FV = (libs = true) => `FoamFile { version 2.0; format ascii; class dictionary; object fvModels; }\n\nradiation\n{\n    type    radiation;\n${libs ? '    libs    ("libradiationModels.so");\n' : ''}}\n`

const FVDOM = RAD(`radiation on;

radiationModel  fvDOM;

fvDOM
{
    nPhi        4;
    nTheta      0;
    tolerance   1e-2;
    maxIter     4;
}

solverFreq 10;

absorptionEmissionModel constant;

constant
{
    absorptivity    0.01;
    emissivity      0.01;
    E               0;
}`)

const IDEFAULT = (type) => `FoamFile { version 2.0; format ascii; class volScalarField; object IDefault; }\n\ndimensions [1 0 -2 0 0 0 0];\n\ninternalField uniform 0;\n\nboundaryField\n{\n    inlet\n    {\n        type ${type};\n        value uniform 0;\n    }\n}\n`

const orgCase = (rad, idt = 'greyDiffusiveRadiation', fv = true) => {
  const root = dir()
  const c = join(root, 'case')
  write(join(c, 'constant/physicalProperties'), 'FoamFile { class dictionary; object physicalProperties; }\nthermoType hePsiThermo;\n')
  if (rad) write(join(c, 'constant/radiationProperties'), rad)
  if (fv) write(join(c, 'constant/fvModels'), FV())
  write(join(c, '0/IDefault'), IDEFAULT(idt))
  return c
}

test('a stock fvDOM set-up is silent', () => {
  assert.deepEqual(checkRadiation(orgCase(FVDOM)), [])
})

test('a dictionary without the fvModel is reported: nothing instantiates the model', () => {
  const out = checkRadiation(orgCase(FVDOM, 'greyDiffusiveRadiation', false))
  assert.equal(out.length, 1)
  assert.equal(out[0].rule, 'radiation-not-solved')
  assert.equal(out[0].severity, 'warn')
  assert.match(out[0].fix, /constant\/\[<region>\/\]fvModels/)
})

test('the fvModel without a dictionary is an error for org and a warning for com', () => {
  const org = orgCase(null)
  const orgFindings = checkRadiation(org)
  assert.equal(orgFindings[0].rule, 'radiation-properties-missing')
  assert.equal(orgFindings[0].severity, 'error', 'org-14 opens it with MUST_READ')
  assert.match(orgFindings[0].detail, /MUST_READ|FOAM FATAL/)

  const com = dir()
  const cc = join(com, 'case')
  write(join(cc, 'constant/thermophysicalProperties'), 'FoamFile { class dictionary; object thermophysicalProperties; }\ntype heRhoThermo;\n')
  write(join(cc, 'constant/fvModels'), FV())
  const comFindings = checkRadiation(cc)
  assert.equal(comFindings[0].rule, 'radiation-properties-missing')
  assert.equal(comFindings[0].severity, 'warn', 'com says "Radiation model not active" and continues')
  assert.match(comFindings[0].detail, /not active|silently off/)
})

test('fvDOM without nPhi/nTheta is an error before the first step', () => {
  const noAngles = RAD(`radiationModel  fvDOM;\n\nfvDOM\n{\n    tolerance 1e-2;\n}\n`)
  const out = checkRadiation(orgCase(noAngles))
  assert.equal(out.length, 1)
  assert.equal(out[0].rule, 'radiation-fvdom-angles-missing')
  assert.equal(out[0].severity, 'error')
  assert.match(out[0].title, /nPhi\/nTheta/)
  assert.match(out[0].detail, /fvDOM\.C:290-291/)
})

test('specularRadiation is a com boundary, not an org one', () => {
  const out = checkRadiation(orgCase(FVDOM, 'specularRadiation'))
  assert.equal(out.length, 1)
  assert.equal(out[0].rule, 'radiation-bc-not-in-this-flavour')
  // A warning, not an error: a case may register the type from its own library
  // (this repository's case does exactly that with libspecularRadiation.so).
  assert.equal(out[0].severity, 'warn')
  assert.match(out[0].detail, /supplies the boundary itself/)
  assert.match(out[0].title, /specularRadiation/)
  // The same file is fine on a com case: the boundary exists there.
  const com = dir()
  const cc = join(com, 'case')
  write(join(cc, 'constant/thermophysicalProperties'), 'FoamFile { class dictionary; object thermophysicalProperties; }\ntype heRhoThermo;\n')
  write(join(cc, 'constant/radiationProperties'), FVDOM)
  write(join(cc, 'constant/fvModels'), FV())
  write(join(cc, '0/IDefault'), IDEFAULT('specularRadiation'))
  assert.deepEqual(checkRadiation(cc), [])
})

test('specularRadiation is only info when the case loads its own library', () => {
  const c = orgCase(FVDOM, 'specularRadiation')
  write(join(c, 'system/controlDict'), 'application foamRun;\nlibs ("libspecularRadiation.so");\n')
  const out = checkRadiation(c)
  assert.equal(out.length, 1)
  assert.equal(out[0].rule, 'radiation-bc-not-in-this-flavour')
  assert.equal(out[0].severity, 'info')
  assert.match(out[0].detail, /controlDict/)
})

test('MarshakRadiation belongs to P1 and is refused for fvDOM', () => {
  const out = checkRadiation(orgCase(FVDOM, 'MarshakRadiation'))
  assert.equal(out.length, 1)
  assert.equal(out[0].rule, 'radiation-bc-not-in-this-flavour')
  assert.match(out[0].title, /P1/)
  // P1 solves `G`, so the P1 set-up reads G, not IDefault, and is silent.
  const p1 = RAD(`radiationModel  P1;\n\nsolverFreq 1;\n\nabsorptionEmissionModel constant;\n\nconstant\n{\n    absorptivity 0.01;\n    emissivity 0.01;\n    E 0;\n}\n`)
  const root = dir()
  const c = join(root, 'case')
  write(join(c, 'constant/physicalProperties'), 'FoamFile { class dictionary; object physicalProperties; }\nthermoType hePsiThermo;\n')
  write(join(c, 'constant/radiationProperties'), p1)
  write(join(c, 'constant/fvModels'), FV())
  write(join(c, '0/G'), IDEFAULT('MarshakRadiation'))
  assert.deepEqual(checkRadiation(c), [])
})

test('noRadiation is a choice, not a finding', () => {
  const none = RAD('radiationModel  noRadiation;\n')
  assert.deepEqual(checkRadiation(orgCase(none)), [])
})

test('a case with no radiation at all says nothing', () => {
  const root = dir()
  const c = join(root, 'case')
  write(join(c, 'constant/physicalProperties'), 'FoamFile { class dictionary; object physicalProperties; }\n')
  write(join(c, '0/T'), 'FoamFile { class volScalarField; object T; }\n')
  assert.deepEqual(checkRadiation(c), [])
  assert.equal(existsSync(join(c, 'constant/radiationProperties')), false)
})
