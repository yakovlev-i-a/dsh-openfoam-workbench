// The 0.9.56 fixes, each one pinned by the failure it prevents.
//
// The theme is "a check that could not tell clean from could not read": three of
// these were a check answering confidently with the wrong dialect, one was a
// build command whose options came after the target, and one was a reader that
// silently looked in the wrong place.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const root = new URL('..', import.meta.url).pathname

function tmpCase(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-0956-'))
  for (const [rel, text] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
  }
  return dir
}

const schemes = (div, extra = '') => `FoamFile { version 2.0; format ascii; class dictionary; object fvSchemes; }
ddtSchemes { default Euler; }
gradSchemes { default Gauss linear; }
divSchemes { default none; ${div} }
laplacianSchemes { default Gauss linear corrected; }
interpolationSchemes { default linear; }
snGradSchemes { default corrected; }
${extra}`

test('wmake receives its jobs option before the target', async () => {
  const { wmakeArgv } = await import(join(root, 'lib/tools/build.js'))
  assert.deepEqual(wmakeArgv(true, 4), ['wmake', '-j4', 'libso'])
  assert.deepEqual(wmakeArgv(false, 1), ['wmake', '-j1'])
  // The failure mode: `wmake libso -j4` -> "could not change to directory '-j4'".
  assert.notDeepEqual(wmakeArgv(true, 4), ['wmake', 'libso', '-j4'])
})

test('a reacting energy flux is recognised as one', async () => {
  const { checkFvSchemes } = await import(join(root, 'lib/of-engine.js'))
  // Only the enthalpy groups assemble an energy equation: a kinetic-energy
  // scheme on its own is not one, and the error must say so.
  for (const term of ['div(phi,Yi_h) Gauss limitedLinear 1;']) {
    const dir = tmpCase({
      'system/controlDict': 'FoamFile { class dictionary; }\napplication multicomponentFluid;\n',
      'system/fvSchemes': schemes(term),
      'constant/momentumTransport': 'simulationType RAS;\n',
    })
    const found = checkFvSchemes(dir).filter((f) => f.rule === 'no-energy-flux-scheme')
    assert.equal(found.length, 0, `${term} must not be reported as a missing energy flux`)
  }
  const plain = tmpCase({
    'system/controlDict': 'FoamFile { class dictionary; }\napplication multicomponentFluid;\n',
    'system/fvSchemes': schemes('div(phi,U) Gauss limitedLinearV 1;'),
    'constant/momentumTransport': 'simulationType RAS;\n',
  })
  const missing = checkFvSchemes(plain).filter((f) => f.rule === 'no-energy-flux-scheme')
  assert.equal(missing.length, 1)
  assert.match(missing[0].fix, /div\(phi,Yi_h\)/)
})

test('a region solver name comes from regionSolvers', async () => {
  const { checkFvSchemes } = await import(join(root, 'lib/of-engine.js'))
  const dir = tmpCase({
    'system/controlDict': 'FoamFile { class dictionary; }\nregionSolvers { fluid multicomponentFluid; solid solid; }\n',
    'system/fluid/fvSchemes': schemes('div(phi,U) Gauss limitedLinearV 1;'),
    'constant/fluid/momentumTransport': 'simulationType RAS;\n',
  })
  // The dictionary names no application: without the regionSolvers fallback the
  // compressible check never ran on this case at all.
  assert.equal(checkFvSchemes(dir, 'fluid').filter((f) => f.rule === 'no-energy-flux-scheme').length, 1)
})

test('a laminar case is not told to bound nuEff', async () => {
  const { checkFvSchemes } = await import(join(root, 'lib/of-engine.js'))
  const body = schemes('div(((rho*nuEff)*dev2(T(grad(U))))) Gauss linear;')
  const laminar = tmpCase({
    'system/controlDict': 'FoamFile { class dictionary; }\napplication icoFoam;\n',
    'system/fvSchemes': body,
    'constant/momentumTransport': 'simulationType laminar;\n',
  })
  const turbulent = tmpCase({
    'system/controlDict': 'FoamFile { class dictionary; }\napplication icoFoam;\n',
    'system/fvSchemes': body,
    'constant/momentumTransport': 'simulationType RAS;\n',
  })
  assert.equal(checkFvSchemes(laminar).filter((f) => f.rule === 'unbounded-viscous').length, 0)
  assert.equal(checkFvSchemes(turbulent).filter((f) => f.rule === 'unbounded-viscous').length, 1)
})

test('a page range is parsed the way pdftotext wants it', async () => {
  const { parsePageRange } = await import(join(root, 'lib/paperlib.js'))
  assert.deepEqual(parsePageRange('7'), { ok: true, pages: { from: 7, to: null } })
  assert.deepEqual(parsePageRange('3-9'), { ok: true, pages: { from: 3, to: 9 } })
  assert.deepEqual(parsePageRange('12-'), { ok: true, pages: { from: 12, to: null } })
  assert.deepEqual(parsePageRange(''), { ok: true, pages: null })
  assert.equal(parsePageRange('9-3').ok, false)
  assert.equal(parsePageRange('0').ok, false)
  assert.equal(parsePageRange('abc').ok, false)
})

test('dict_set applies a batch and reports one changeId per edit', async () => {
  const { apply } = await import(join(root, 'lib/index.js'))
  const dir = tmpCase({
    'system/controlDict': 'FoamFile { class dictionary; }\napplication icoFoam;\ndeltaT 0.001;\nendTime 1;\nwriteInterval 100;\n',
    'system/fvSchemes': 'FoamFile { class dictionary; }\nddtSchemes { default Euler; }\n',
  })
  const tools = {}
  apply(
    { systemPrompt: { section() {} }, skills: { register() {} }, tools: { register: (t) => (tools[t.name] = t) }, get: () => undefined, on: () => {} },
    { ...cwdOf(dir) },
  )
  const exec = { agent: { id: 'a' }, callId: 'c' }

  const preview = await tools.openfoam_dict_set.execute({ casePath: dir, file: 'controlDict', entry: 'endTime', value: '5' }, exec)
  assert.equal(preview.ok, true)
  assert.equal(preview.changed, true)

  const batch = await tools.openfoam_dict_set.execute(
    {
      casePath: dir,
      apply: true,
      edits: [
        { file: 'controlDict', entry: 'deltaT', value: '0.002' },
        { file: 'controlDict', entry: 'endTime', value: '10', expect: '1' },
        { file: 'fvSchemes', entry: 'ddtSchemes/default', value: 'backward' },
      ],
    },
    exec,
  )
  assert.equal(batch.ok, true)
  assert.equal(batch.applied, 3)
  assert.equal(batch.failed.length, 0)
  assert.equal(batch.changeIds.length, 3)
  assert.match(batch.hint, /openfoam_dict_undo changeId:/)

  const { readFileSync } = await import('node:fs')
  const control = readFileSync(join(dir, 'system/controlDict'), 'utf8')
  assert.match(control, /deltaT 0\.002;/)
  assert.match(control, /endTime 10;/)
  assert.match(readFileSync(join(dir, 'system/fvSchemes'), 'utf8'), /default backward;/)
})

test('clean can keep the latest time and a pattern', async () => {
  const { apply } = await import(join(root, 'lib/index.js'))
  const dir = tmpCase({ 'system/controlDict': 'FoamFile { class dictionary; }\napplication icoFoam;\n' })
  for (const t of ['1', '2', '3.5']) {
    mkdirSync(join(dir, t), { recursive: true })
    writeFileSync(join(dir, t, 'p'), 'x')
  }
  const tools = {}
  apply(
    { systemPrompt: { section() {} }, skills: { register() {} }, tools: { register: (t) => (tools[t.name] = t) }, get: () => undefined, on: () => {} },
    { ...cwdOf(dir) },
  )
  // Dry run by default: `candidates` is the plan, `removed` stays null.
  const latest = await tools.openfoam_clean.execute({ casePath: dir, what: ['timeDirs'], keepLatest: true }, { agent: { id: 'a' }, callId: 'c' })
  assert.equal(latest.ok, true)
  assert.deepEqual(latest.candidates.map((c) => c.rel).sort(), ['1', '2'])

  const pattern = await tools.openfoam_clean.execute({ casePath: dir, what: ['timeDirs'], keepRegex: '^(1|3)' }, { agent: { id: 'a' }, callId: 'c' })
  assert.equal(pattern.ok, true)
  assert.deepEqual(pattern.candidates.map((c) => c.rel), ['2'])

  const bad = await tools.openfoam_clean.execute({ casePath: dir, what: ['timeDirs'], keepRegex: '([' }, { agent: { id: 'a' }, callId: 'c' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /not a valid regular expression/)
})
