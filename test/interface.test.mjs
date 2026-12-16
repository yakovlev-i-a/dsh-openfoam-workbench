// openfoam_interface_check: two CHT patches that each pass checkMesh can still
// disagree on face count, normal direction or gap. The geometry is synthetic so
// every case is exact; the auto-pairing reads the real boundary/controlDict shape.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function mount(root) {
  const tools = {}
  apply({
    systemPrompt: { section() {} }, skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } }, on() {}, get() { return undefined },
  }, { ...cwdOf(root) })
  return tools
}

function writeRegion(root, region, { points, faces, patches }) {
  const dir = join(root, 'constant', region, 'polyMesh')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'points'), `FoamFile { version 2.0; format ascii; }\n${points.length}\n(\n${points.map((p) => '(' + p.join(' ') + ')').join('\n')}\n)\n`)
  writeFileSync(join(dir, 'faces'), `FoamFile { version 2.0; format ascii; }\n${faces.length}\n(\n${faces.map((f) => f.length + '(' + f.join(' ') + ')').join('\n')}\n)\n`)
  writeFileSync(join(dir, 'boundary'), `FoamFile { version 2.0; format ascii; }\n${patches.length}\n(\n${patches.map((p) => `${p.name}\n{\n    type ${p.type || 'patch'};\n    nFaces ${p.nFaces};\n    startFace ${p.startFace};\n}`).join('\n')}\n)\n`)
}

function makeCase() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-interface-'))
  const dir = join(root, 'caseA')
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), 'application foamMultiRun;\nregionSolvers\n{\n    fluid incompressibleFluid;\n    solid solid;\n}\n')
  // Fluid: interface quad at x=0 (normal +x) and an outlet at x=1.
  writeRegion(dir, 'fluid', {
    points: [[0, 0, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1], [1, 0, 0], [1, 0, 1], [1, 1, 1], [1, 1, 0]],
    faces: [[0, 1, 2, 3], [4, 5, 6, 7]],
    patches: [{ name: 'solid_to_fluid', nFaces: 1, startFace: 0 }, { name: 'outlet', nFaces: 1, startFace: 1 }],
  })
  // Solid: the same interface with reversed winding (normal -x) and a back face.
  writeRegion(dir, 'solid', {
    points: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0], [-1, 0, 0], [-1, 0, 1], [-1, 1, 1], [-1, 1, 0]],
    faces: [[0, 1, 2, 3], [4, 5, 6, 7]],
    patches: [{ name: 'fluid_to_solid', nFaces: 1, startFace: 0 }, { name: 'back', nFaces: 1, startFace: 1 }],
  })
  return { root, dir }
}

const call = (tools, dir, extra = {}) => tools.openfoam_interface_check.execute({ casePath: dir, ...extra }, {})

test('an exact one-to-one interface is ok with opposite normals and equal area', async () => {
  const { root, dir } = makeCase()
  try {
    const r = await call(mount(root), dir)
    assert.equal(r.ok, true, r.error)
    assert.equal(r.mapping, 'one-to-one')
    assert.equal(r.oneToOne, true)
    assert.equal(r.nFacesA, 1)
    assert.equal(r.nFacesB, 1)
    assert.equal(r.maxGap, 0)
    assert.ok(Math.abs(r.normalDotMean + 1) < 1e-12)
    assert.ok(Math.abs(r.areaA - 1) < 1e-12)
    assert.ok(Math.abs(r.areaB - 1) < 1e-12)
    assert.equal(r.verdict, 'ok')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a 1:2 interface is reported as nearest mapping, not one-to-one', async () => {
  const { root, dir } = makeCase()
  try {
    // Split the solid interface into two quads of half the area.
    writeRegion(dir, 'solid', {
      points: [[0, 0, 0], [0, 0, 1], [0, 0.5, 1], [0, 0.5, 0], [0, 0.5, 0], [0, 0.5, 1], [0, 1, 1], [0, 1, 0], [-1, 0, 0], [-1, 0, 1], [-1, 1, 1], [-1, 1, 0]],
      faces: [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11]],
      patches: [{ name: 'fluid_to_solid', nFaces: 2, startFace: 0 }, { name: 'back', nFaces: 1, startFace: 2 }],
    })
    const r = await call(mount(root), dir)
    assert.equal(r.ok, true, r.error)
    assert.equal(r.mapping, 'nearest')
    assert.equal(r.oneToOne, false)
    assert.equal(r.complete, true)
    assert.equal(r.nFacesA, 1)
    assert.equal(r.nFacesB, 2)
    assert.equal(r.multiA, 1)
    assert.ok(Math.abs(r.maxGap - 0.25) < 1e-12)
    assert.equal(r.verdict, 'warn')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a gap beyond a strict tolerance is a failed interface', async () => {
  const { root, dir } = makeCase()
  try {
    writeRegion(dir, 'solid', {
      points: [[0.01, 0, 0], [0.01, 0, 1], [0.01, 1, 1], [0.01, 1, 0], [-1, 0, 0], [-1, 0, 1], [-1, 1, 1], [-1, 1, 0]],
      faces: [[0, 1, 2, 3], [4, 5, 6, 7]],
      patches: [{ name: 'fluid_to_solid', nFaces: 1, startFace: 0 }, { name: 'back', nFaces: 1, startFace: 1 }],
    })
    const r = await call(mount(root), dir, { tolerance: 1e-4 })
    assert.equal(r.ok, true, r.error)
    assert.equal(r.verdict, 'fail')
    assert.equal(r.mapping, 'incomplete')
    assert.equal(r.unmatchedA, 1)
    assert.equal(r.unmatchedB, 1)
    assert.ok(Math.abs(r.maxGap - 0.01) < 1e-12)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('same-direction normals are a warning even when the faces coincide', async () => {
  const { root, dir } = makeCase()
  try {
    writeRegion(dir, 'solid', {
      points: [[0, 0, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1], [-1, 0, 0], [-1, 0, 1], [-1, 1, 1], [-1, 1, 0]],
      faces: [[0, 1, 2, 3], [4, 5, 6, 7]],
      patches: [{ name: 'fluid_to_solid', nFaces: 1, startFace: 0 }, { name: 'back', nFaces: 1, startFace: 1 }],
    })
    const r = await call(mount(root), dir)
    assert.equal(r.ok, true, r.error)
    assert.ok(Math.abs(r.normalDotMean - 1) < 1e-12)
    assert.equal(r.oneToOne, true)
    assert.equal(r.verdict, 'warn')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the patch pair is auto-detected, and a missing pair names the available patches', async () => {
  const { root, dir } = makeCase()
  try {
    const tools = mount(root)
    const explicit = await call(tools, dir, { regionA: 'fluid', regionB: 'solid', patchA: 'solid_to_fluid', patchB: 'fluid_to_solid' })
    assert.equal(explicit.ok, true, explicit.error)
    writeRegion(dir, 'solid', {
      points: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]],
      faces: [[0, 1, 2, 3]],
      patches: [{ name: 'foo', nFaces: 1, startFace: 0 }],
    })
    const missing = await call(tools, dir)
    assert.equal(missing.ok, false)
    assert.match(missing.error, /no interface pair detected/)
    assert.deepEqual(missing.available.patchesB, ['foo'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an unknown explicit patch is refused with the patch list', async () => {
  const { root, dir } = makeCase()
  try {
    const r = await call(mount(root), dir, { patchA: 'solid_to_fluid', patchB: 'no_such_patch' })
    assert.equal(r.ok, false)
    assert.match(r.error, /patchB "no_such_patch" is not a patch/)
    assert.deepEqual(r.available.patchesB, ['fluid_to_solid', 'back'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
