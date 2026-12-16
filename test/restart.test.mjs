// openfoam_case_restart: snapshot a written time into a new case and keep the
// provenance. The hard parts are the two layouts (single/multi-region) and the
// boundary edit that must change one patch without touching its neighbours.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { setSessionCwd } from '../lib/runtime.js'
import { writtenTimes } from '../lib/restart.js'

const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function mount(root) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: () => undefined,
  }, { ...cwdOf(root) })
  return tools
}

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-restart-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# workspace\n')
  mkdirSync(join(root, 'cases'), { recursive: true })
  return { root, clean: () => { try { rmSync(root, { recursive: true, force: true }) } catch {} } }
}

function write(path, text) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

function singleCase(root, name = 'mother') {
  const dir = join(root, 'cases', name)
  write(join(dir, 'system/controlDict'), 'application icoFoam;\nstartTime 0;\nendTime 1;\n')
  write(join(dir, 'constant/polyMesh/points'), '0\n(\n)\n')
  write(join(dir, '0/U'), 'internalField uniform (0 0 0);\nboundaryField { walls { type noSlip; } }\n')
  write(join(dir, '0/p'), 'internalField uniform 0;\n')
  write(join(dir, '0.5/U'), 'internalField uniform (1 0 0);\nboundaryField { walls { type noSlip; } }\n')
  write(join(dir, '0.5/p'), 'internalField uniform 10;\n')
  mkdirSync(join(dir, 'processor0/0.5'), { recursive: true })
  return dir
}

function multiCase(root, name = 'cht') {
  const dir = join(root, 'cases', name)
  write(join(dir, 'system/controlDict'), 'application foamMultiRun;\nstartTime 0;\nendTime 1;\nregionSolvers { fluid fluid; solid solid; }\n')
  write(join(dir, 'constant/fluid/polyMesh/points'), '0\n(\n)\n')
  write(join(dir, 'constant/solid/polyMesh/points'), '0\n(\n)\n')
  const T = (t, patch) => `internalField uniform ${t};\nboundaryField\n{\n    ${patch}\n    {\n        type coupledTemperature;\n        Tnbr solid;\n    }\n    top\n    {\n        type zeroGradient;\n    }\n}\n`
  write(join(dir, '0/fluid/T'), T(300, 'solid_to_fluid'))
  write(join(dir, '0/fluid/p'), 'internalField uniform 1e5;\n')
  write(join(dir, '0/solid/T'), T(300, 'fluid_to_solid'))
  write(join(dir, '0.2/fluid/T'), T(450, 'solid_to_fluid'))
  write(join(dir, '0.2/fluid/p'), 'internalField uniform 1e5;\n')
  write(join(dir, '0.2/solid/T'), T(400, 'fluid_to_solid'))
  return dir
}

test('a single-region restart takes the fields of the chosen time into 0/ and sets startTime', async () => {
  const ws = workspace()
  const src = singleCase(ws.root)
  const dst = join(ws.root, 'cases/restarted')
  const t = mount(ws.root).openfoam_case_restart
  const r = await t.execute({ src, dst, time: '0.5', note: 'restart from 0.5' }, {})
  assert.equal(r.ok, true, r.error)
  assert.equal(r.time, '0.5')
  assert.deepEqual(r.startTime, { from: '0', to: '0.5', inserted: false })
  assert.match(readFileSync(join(dst, '0/U'), 'utf8'), /uniform \(1 0 0\)/)
  assert.match(readFileSync(join(dst, '0/p'), 'utf8'), /uniform 10/)
  assert.match(readFileSync(join(dst, 'system/controlDict'), 'utf8'), /startTime 0\.5;/)
  assert.equal(existsSync(join(dst, '0.5')), false, 'time directories are not copied')
  assert.equal(existsSync(join(dst, 'processor0')), false)
  const reg = readFileSync(join(ws.root, 'cases/CASES.md'), 'utf8')
  assert.match(reg, /restart from mother at t=0\.5 \(openfoam_case_restart\)/)
  assert.match(reg, /restart from 0\.5/)
  ws.clean()
})

test('a multi-region restart copies each region from the time and can freeze one interface patch', async () => {
  const ws = workspace()
  const src = multiCase(ws.root)
  const dst = join(ws.root, 'cases/frozen')
  const t = mount(ws.root).openfoam_case_restart
  const r = await t.execute({
    src, dst, time: '0.2',
    bc: [{ region: 'solid', field: 'T', patch: 'fluid_to_solid', type: 'fixedValue', value: 'uniform 350' }],
  }, {})
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(r.regions, ['fluid', 'solid'])
  assert.match(readFileSync(join(dst, '0/fluid/T'), 'utf8'), /uniform 450/)
  assert.match(readFileSync(join(dst, '0/solid/T'), 'utf8'), /uniform 400/)
  const solidT = readFileSync(join(dst, '0/solid/T'), 'utf8')
  assert.match(solidT, /type fixedValue;/, 'the interface type was rewritten')
  assert.match(solidT, /value uniform 350;/, 'the value entry was inserted')
  assert.match(solidT, /Tnbr solid;/, 'the block keeps other keys unless asked to drop them')
  assert.match(solidT, /top\s*\{\s*type zeroGradient;/, 'the other patch is untouched')
  assert.equal(r.bcChanges.length, 1)
  assert.equal(r.bcChanges[0].type.from, 'coupledTemperature')
  assert.equal(r.bcChanges[0].type.to, 'fixedValue')
  ws.clean()
})

test('a regions subset leaves the other region at its initial state and says so', async () => {
  const ws = workspace()
  const src = multiCase(ws.root)
  const dst = join(ws.root, 'cases/fluidonly')
  const r = await mount(ws.root).openfoam_case_restart.execute({ src, dst, time: '0.2', regions: ['fluid'] }, {})
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(r.regions, ['fluid'])
  assert.match(readFileSync(join(dst, '0/fluid/T'), 'utf8'), /uniform 450/)
  assert.match(readFileSync(join(dst, '0/solid/T'), 'utf8'), /uniform 300/, 'the solid keeps its initial field')
  ws.clean()
})

test('a missing time, an unknown region or a bad bc target fail before anything is written', async () => {
  const ws = workspace()
  const src = multiCase(ws.root)
  const t = mount(ws.root).openfoam_case_restart
  const badTime = await t.execute({ src, dst: join(ws.root, 'cases/a'), time: '7' }, {})
  assert.equal(badTime.ok, false)
  assert.match(badTime.error, /not a written time/)
  assert.ok(badTime.available.includes('0.2'))
  const badRegion = await t.execute({ src, dst: join(ws.root, 'cases/b'), regions: ['plasma'] }, {})
  assert.equal(badRegion.ok, false)
  assert.match(badRegion.error, /unknown region/)
  const badBc = await t.execute({ src, dst: join(ws.root, 'cases/c'), bc: [{ region: 'solid', field: 'T', patch: 'nope', type: 'fixedValue' }] }, {})
  assert.equal(badBc.ok, false)
  assert.match(badBc.error, /patch nope not found/)
  assert.equal(existsSync(join(ws.root, 'cases/c')), false, 'nothing was written for a failed plan')
  ws.clean()
})

test('a mesh inside the chosen time (AMR) becomes the mesh of the new case', async () => {
  const ws = workspace()
  const src = singleCase(ws.root)
  write(join(src, '0.5/polyMesh/points'), '1\n(\n(0 0 0)\n)\n')
  const dst = join(ws.root, 'cases/amr')
  const r = await mount(ws.root).openfoam_case_restart.execute({ src, dst, time: '0.5' }, {})
  assert.equal(r.ok, true, r.error)
  assert.equal(r.meshFromTime, true)
  assert.match(readFileSync(join(dst, 'constant/polyMesh/points'), 'utf8'), /\(0 0 0\)/)
  ws.clean()
})

test('writtenTimes lists the times that carry field files, not the artefact directories', () => {
  const ws = workspace()
  const src = singleCase(ws.root)
  mkdirSync(join(src, '0.7'), { recursive: true })
  assert.deepEqual(writtenTimes(src, []), ['0.5'])
  assert.deepEqual(writtenTimes(multiCase(ws.root), ['fluid', 'solid']), ['0.2'])
  ws.clean()
})
