// Axis profiles: the curve a 1D or 2D case is judged on.
//
// The fixture is a real minimal mesh (8x1x1 hexahedra) written by hand, because
// the whole point of the module is that it reads geometry and fields without a
// solver and without a utility: a test that needed OpenFOAM would not cover the
// case this exists for (a read-only case on a machine without the install).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = new URL('..', import.meta.url).pathname

// 8 cells along x from 0 to 8, one cell in y and z. Points are indexed
// i*4 + j*2 + k with i in 0..8, j in 0..1, k in 0..1.
//
// Every face belongs to exactly one cell (the internal planes are shared), the
// way blockMesh writes them: a boundary face that spanned the whole domain
// would pull a corner cell's centre towards the middle — the mistake this
// fixture made once and the module was fixed against.
function channelCase({ t0, t1 }) {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-profile-'))
  const pts = (i, j, k) => i * 4 + j * 2 + k
  const lines = []
  for (let i = 0; i <= 8; i += 1) {
    for (let j = 0; j <= 1; j += 1) {
      for (let k = 0; k <= 1; k += 1) lines.push(`(${i} ${j} ${k})`)
    }
  }
  const faces = []
  const owners = []
  const neighbours = []
  for (let i = 0; i < 7; i += 1) {
    faces.push([pts(i + 1, 0, 0), pts(i + 1, 1, 0), pts(i + 1, 1, 1), pts(i + 1, 0, 1)])
    owners.push(i)
    neighbours.push(i + 1)
  }
  faces.push([pts(0, 0, 0), pts(0, 1, 0), pts(0, 1, 1), pts(0, 0, 1)])
  owners.push(0)
  faces.push([pts(8, 0, 0), pts(8, 0, 1), pts(8, 1, 1), pts(8, 1, 0)])
  owners.push(7)
  for (let i = 0; i < 8; i += 1) {
    faces.push([pts(i, 0, 0), pts(i + 1, 0, 0), pts(i + 1, 0, 1), pts(i, 0, 1)])
    owners.push(i)
    faces.push([pts(i, 1, 0), pts(i, 1, 1), pts(i + 1, 1, 1), pts(i + 1, 1, 0)])
    owners.push(i)
    faces.push([pts(i, 0, 0), pts(i, 1, 0), pts(i + 1, 1, 0), pts(i + 1, 0, 0)])
    owners.push(i)
    faces.push([pts(i, 0, 1), pts(i + 1, 0, 1), pts(i + 1, 1, 1), pts(i, 1, 1)])
    owners.push(i)
  }

  const write = (rel, text) => {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
  }
  write('constant/polyMesh/points', `FoamFile { class vectorField; }\n${lines.length}\n(\n${lines.join('\n')}\n)\n`)
  write(
    'constant/polyMesh/faces',
    `FoamFile { class faceList; }\n${faces.length}\n(\n${faces.map((f) => `${f.length}(${f.join(' ')})`).join('\n')}\n)\n`,
  )
  write(
    'constant/polyMesh/owner',
    `FoamFile { class labelList; note "nPoints:36 nCells:8 nFaces:${faces.length} nInternalFaces:7"; }\n${owners.length}\n(\n${owners.join('\n')}\n)\n`,
  )
  write('constant/polyMesh/neighbour', `FoamFile { class labelList; }\n${neighbours.length}\n(\n${neighbours.join('\n')}\n)\n`)
  write('system/controlDict', 'FoamFile { class dictionary; }\napplication icoFoam;\n')
  const list = (vals) => `FoamFile { class volScalarField; }\ninternalField nonuniform List<scalar> ${vals.length}(${vals.join(' ')}) ;\n`
  if (t0) write('0/T', list(t0))
  if (t1) write('1/T', list(t1))
  return dir
}

test('an axis profile averages cells into equal-width bins', async () => {
  const { fieldProfile } = await import(join(root, 'lib/profile.js'))
  const dir = channelCase({ t0: [300, 310, 320, 330, 340, 350, 360, 370] })
  const p = fieldProfile(dir, { field: 'T', time: '0', axis: 'x', bins: 8 })
  assert.equal(p.ok, true, p.error)
  assert.equal(p.cells, 8)
  assert.equal(p.axis, 'x')
  // One cell per bin, cell k centred at k + 0.5.
  assert.deepEqual(p.pos.map((v) => Number(v.toFixed(3))), [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5])
  assert.deepEqual(p.mean.map((v) => Math.round(v)), [300, 310, 320, 330, 340, 350, 360, 370])
  assert.equal(p.filled, 8)
})

test('the peak moves when the field moves, and the rms says how much', async () => {
  const { fieldProfile, compareProfiles } = await import(join(root, 'lib/profile.js'))
  // A hot spot at cell 1, then the same spot one cell downstream.
  const dir = channelCase({ t0: [300, 900, 300, 300, 300, 300, 300, 300], t1: [300, 300, 900, 300, 300, 300, 300, 300].map((v) => v) })
  const a = fieldProfile(dir, { field: 'T', time: '0', axis: 'x', bins: 8 })
  const b = fieldProfile(dir, { field: 'T', time: '1', axis: 'x', bins: 8 })
  const cmp = compareProfiles(a, b)
  assert.equal(cmp.ok, true)
  assert.equal(cmp.peak.from, 1.5)
  assert.equal(cmp.peak.to, 2.5)
  assert.equal(cmp.peak.shift, 1)
  assert.ok(cmp.rms > 100, `rms ${cmp.rms} should see a 600 K step`)
})

test('the axis follows the longest extent when asked for auto', async () => {
  const { fieldProfile, meshExtents } = await import(join(root, 'lib/profile.js'))
  const dir = channelCase({ t0: [300, 310, 320, 330, 340, 350, 360, 370] })
  const ext = meshExtents(dir)
  assert.equal(ext.longestAxis, 'x')
  assert.deepEqual(ext.extents, [8, 1, 1])
  const p = fieldProfile(dir, { field: 'T', time: '0' })
  assert.equal(p.axis, 'x')
  // The default bin count keeps a few cells per bin, not one per hundred.
  assert.ok(p.bins >= 10 && p.bins <= 200, `bins ${p.bins}`)
})

test('a missing field and a bad axis say which one is wrong', async () => {
  const { fieldProfile } = await import(join(root, 'lib/profile.js'))
  const dir = channelCase({ t0: [300, 310, 320, 330, 340, 350, 360, 370] })
  const noTime = fieldProfile(dir, { field: 'p' })
  assert.equal(noTime.ok, false)
  assert.match(noTime.error, /no written time carries p/)
  const explicit = fieldProfile(dir, { field: 'p', time: '0' })
  assert.equal(explicit.ok, false)
  assert.match(explicit.error, /no readable p file at time 0/)
  const axis = fieldProfile(dir, { field: 'T', time: '0', axis: 'w' })
  assert.equal(axis.ok, false)
  assert.match(axis.error, /axis must be x, y or z/)
})

test('a uniform field is expanded to the cells it stands for', async () => {
  const { readInternalValues } = await import(join(root, 'lib/fields.js'))
  const dir = channelCase({ t0: null })
  mkdirSync(join(dir, '0'), { recursive: true })
  writeFileSync(join(dir, '0/T'), 'FoamFile { class volScalarField; }\ninternalField   uniform 305;\n')
  const read = readInternalValues(dir, { field: 'T', time: '0' })
  assert.equal(read.ok, true, read.error)
  assert.equal(read.values.length, 8)
  assert.equal(read.values[3], 305)
})
