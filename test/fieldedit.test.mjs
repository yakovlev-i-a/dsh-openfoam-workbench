// openfoam_field_edit: a nonuniform internalField per connected mesh component,
// a uniform value, and a patch BC change that keeps the rest of the block.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { setSessionCwd } from '../lib/runtime.js'
import { parseInternalField } from '../lib/fields.js'
import { meshComponents } from '../lib/fieldops.js'

const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-fieldedit-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# workspace\n')
  mkdirSync(join(root, 'cases'), { recursive: true })
  return { root, clean: () => rmSync(root, { recursive: true, force: true }) }
}

function write(path, text) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

/** Two disconnected unit cubes at x=0..1 and x=2..3: two connected components. */
function twoComponentMesh(caseDir, name = 'two') {
  const dir = join(caseDir, name)
  const pts = []
  for (const ox of [0, 2]) {
    for (const z of [0, 1]) for (const y of [0, 1]) for (const x of [0, 1]) pts.push([ox + x, y, z])
  }
  // 8 points per cube, order chosen so the face quads below match
  const P = (c, i) => {
    const base = c * 8
    const [x, y, z] = pts[base + i]
    return `(${x} ${y} ${z})`
  }
  const quads = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]
  const faces = []
  for (const c of [0, 1]) {
    for (const q of quads) faces.push(q.map((i) => {
      const base = c * 8
      const [x, y, z] = pts[base + i]
      const idx = pts.findIndex((p) => p[0] === x && p[1] === y && p[2] === z)
      return idx
    }))
  }
  const header = (cls, obj, note) => `FoamFile\n{\n    version 2.0;\n    format ascii;\n    class ${cls};\n${note ? `    note "${note}";\n` : ''}    object ${obj};\n}\n`
  write(join(dir, 'constant/polyMesh/points'), header('vectorField', 'points', 'nPoints:16') + `${pts.length}\n(\n${pts.map((p) => `(${p[0]} ${p[1]} ${p[2]})`).join('\n')}\n)\n`)
  write(join(dir, 'constant/polyMesh/faces'), header('faceList', 'faces') + `${faces.length}\n(\n${faces.map((f) => `4(${f.join(' ')})`).join('\n')}\n)\n`)
  write(join(dir, 'constant/polyMesh/owner'), header('labelList', 'owner', 'nPoints:16 nCells:2 nFaces:12 nInternalFaces:0') + `12\n(\n${[...Array(6).fill(0), ...Array(6).fill(1)].join('\n')}\n)\n`)
  write(join(dir, 'constant/polyMesh/neighbour'), header('labelList', 'neighbour') + '0\n(\n)\n')
  write(join(dir, 'constant/polyMesh/boundary'), 'FoamFile\n{\n    version 2.0; format ascii; class polyBoundaryMesh; object boundary;\n}\n0\n(\n)\n')
  write(join(dir, 'system/controlDict'), 'application icoFoam;\nstartTime 0;\nendTime 1;\n')
  write(join(dir, '0/T'), 'FoamFile { class volScalarField; object T; }\ndimensions [0 0 0 1 0 0 0];\ninternalField uniform 300;\nboundaryField\n{\n    walls\n    {\n        type coupledTemperature;\n        Tnbr solid;\n    }\n    top\n    {\n        type fixedValue;\n        value nonuniform List<scalar>\n2\n(\n10\n20\n)\n;\n    }\n}\n')
  write(join(dir, '0/U'), 'FoamFile { class volVectorField; object U; }\ndimensions [0 1 -1 0 0 0 0];\ninternalField uniform (0 0 0);\nboundaryField\n{\n    walls { type noSlip; }\n}\n')
  return dir
}

function mount(root) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: () => undefined,
  }, { ...cwdOf(root), enforceWorkspaceLayout: 'off' })
  return tools
}

test('meshComponents finds the two disconnected cells and their centres', () => {
  const ws = workspace()
  try {
    const dir = twoComponentMesh(join(ws.root, 'cases'))
    const r = meshComponents(dir)
    assert.equal(r.ok, true, r.error)
    assert.equal(r.nCells, 2)
    assert.equal(r.components.length, 2)
    assert.deepEqual(r.components.map((c) => c.cells), [1, 1])
    assert.deepEqual(r.components[0].centre, [0.5, 0.5, 0.5])
    assert.deepEqual(r.components[1].centre, [2.5, 0.5, 0.5])
  } finally { ws.clean() }
})

test('byComponent writes one value per connected component into a nonuniform internalField', async () => {
  const ws = workspace()
  try {
    const dir = twoComponentMesh(join(ws.root, 'cases'))
    const t = mount(ws.root).openfoam_field_edit
    const r = await t.execute({ casePath: dir, field: 'T', action: 'byComponent', values: [350, 400] }, {})
    assert.equal(r.ok, true, r.error)
    assert.equal(r.components.length, 2)
    assert.deepEqual(r.values, [350, 400])
    const text = readFileSync(join(dir, '0/T'), 'utf8')
    const parsed = parseInternalField(text)
    assert.equal(parsed.error, undefined, parsed.error)
    assert.equal(parsed.kind, 'nonuniform')
    assert.deepEqual(parsed.values, [350, 400])
    assert.ok(existsSync(join(dir, '0/T.bak')), 'a backup of the edited file is kept')
    assert.match(readFileSync(join(ws.root, 'cases/CASES.md'), 'utf8'), /openfoam_field_edit: 0\/T internalField byComponent/)
  } finally { ws.clean() }
})

test('byComponent on a vector field takes [x,y,z] per component', async () => {
  const ws = workspace()
  try {
    const dir = twoComponentMesh(join(ws.root, 'cases'))
    const r = await mount(ws.root).openfoam_field_edit.execute({ casePath: dir, field: 'U', action: 'byComponent', values: [[1, 0, 0], [0, 1, 0]] }, {})
    assert.equal(r.ok, true, r.error)
    const parsed = parseInternalField(readFileSync(join(dir, '0/U'), 'utf8'))
    assert.equal(parsed.error, undefined, parsed.error)
    assert.deepEqual(parsed.values, [1, 0, 0, 0, 1, 0])
  } finally { ws.clean() }
})

test('uniform sets the internalField value and keeps boundaryField', async () => {
  const ws = workspace()
  try {
    const dir = twoComponentMesh(join(ws.root, 'cases'))
    const r = await mount(ws.root).openfoam_field_edit.execute({ casePath: dir, field: 'T', action: 'uniform', value: '320' }, {})
    assert.equal(r.ok, true, r.error)
    const text = readFileSync(join(dir, '0/T'), 'utf8')
    assert.match(text, /internalField uniform 320;/)
    assert.match(text, /type coupledTemperature;/)
    const parsed = parseInternalField(text)
    assert.equal(parsed.kind, 'uniform')
    assert.deepEqual(parsed.values, [320])
  } finally { ws.clean() }
})

test('patch changes the type and value of one patch, keeping Tnbr and the nonuniform list of another', async () => {
  const ws = workspace()
  try {
    const dir = twoComponentMesh(join(ws.root, 'cases'))
    const t = mount(ws.root).openfoam_field_edit
    const a = await t.execute({ casePath: dir, field: 'T', action: 'patch', patch: 'walls', type: 'fixedValue', patchValue: 'uniform 350' }, {})
    assert.equal(a.ok, true, a.error)
    assert.equal(a.type.from, 'coupledTemperature')
    assert.equal(a.type.to, 'fixedValue')
    assert.equal(a.value.from, null)
    assert.equal(a.value.to, 'uniform 350')
    let text = readFileSync(join(dir, '0/T'), 'utf8')
    assert.match(text, /walls\s*\{\s*type fixedValue;\s*Tnbr solid;\s*value uniform 350;/)
    assert.match(text, /top\s*\{\s*type fixedValue;\s*value nonuniform List<scalar>/)
    const b = await t.execute({ casePath: dir, field: 'T', action: 'patch', patch: 'top', type: 'fixedGradient' }, {})
    assert.equal(b.ok, true, b.error)
    text = readFileSync(join(dir, '0/T'), 'utf8')
    assert.match(text, /top\s*\{\s*type fixedGradient;\s*value nonuniform List<scalar>\s*2\s*\(\s*10\s*20\s*\)/)
  } finally { ws.clean() }
})

test('field_edit refuses a wrong value count, a wrong component count and an unknown patch', async () => {
  const ws = workspace()
  try {
    const dir = twoComponentMesh(join(ws.root, 'cases'))
    const t = mount(ws.root).openfoam_field_edit
    const bad = await t.execute({ casePath: dir, field: 'T', action: 'byComponent', values: [1, 2, 3] }, {})
    assert.equal(bad.ok, false)
    assert.match(bad.error, /2 connected component\(s\) but 3 value/)
    const vec = await t.execute({ casePath: dir, field: 'T', action: 'uniform', value: '(1 0 0)' }, {})
    assert.equal(vec.ok, false)
    assert.match(vec.error, /1-component field/)
    const patch = await t.execute({ casePath: dir, field: 'T', action: 'patch', patch: 'nope', type: 'fixedValue' }, {})
    assert.equal(patch.ok, false)
    assert.match(patch.error, /patch nope not found/)
    const missing = await t.execute({ casePath: dir, field: 'p', action: 'uniform', value: '1' }, {})
    assert.equal(missing.ok, false)
    assert.match(missing.error, /field file not found/)
  } finally { ws.clean() }
})
