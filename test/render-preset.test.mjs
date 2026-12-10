// The camera preset of `openfoam_render` once read its region argument before
// declaring it, the ReferenceError was swallowed and "auto" silently became
// "custom" — a 2D plate rendered edge-on for several releases. These tests pin
// the behaviour of the whole path (bounds + region + preset), not just of
// viewPresetFor, because that helper never had a bug.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aspectHint, cropBox, renderPreset, slicePlane } from '../lib/presentation.js'

const HEADER = `FoamFile
{
    version     2.0;
    format      ascii;
    class       pointField;
    object      points;
}
`

function blockMeshCase(extents) {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-preset-'))
  mkdirSync(join(dir, 'system'), { recursive: true })
  const [lx, ly, lz] = extents
  const vertices = [[0, 0, 0], [lx, 0, 0], [lx, ly, 0], [0, ly, 0], [0, 0, lz], [lx, 0, lz], [lx, ly, lz], [0, ly, lz]]
    .map((v) => `    (${v.join(' ')})`).join('\n')
  writeFileSync(join(dir, 'system', 'blockMeshDict'), `FoamFile { version 2.0; format ascii; class dictionary; object blockMeshDict; }\nconvertToMeters 1;\nvertices\n(\n${vertices}\n);\n`)
  return dir
}

function regionPointsCase(extents) {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-preset-'))
  const [lx, ly, lz] = extents
  const pts = [[0, 0, 0], [lx, 0, 0], [lx, ly, 0], [0, ly, 0], [0, 0, lz], [lx, 0, lz], [lx, ly, lz], [0, ly, lz]]
    .map((v) => `(${v.join(' ')})`).join('\n')
  mkdirSync(join(dir, 'constant', 'fluid', 'polyMesh'), { recursive: true })
  writeFileSync(join(dir, 'constant', 'fluid', 'polyMesh', 'points'), `${HEADER}8\n(\n${pts}\n)\n`)
  return dir
}

test('a 2D plate gets the orthographic xy preset from "auto"', () => {
  const dir = blockMeshCase([0.1, 0.04, 0.001])
  const r = renderPreset(dir, { view: 'auto' })
  assert.equal(r.preset, 'xy')
  assert.equal(r.boundsError, null)
  assert.deepEqual(r.bounds.min, [0, 0, 0])
})

test('the region argument reaches the bounds lookup (the bug that hid here)', () => {
  // Region-passed geometry: constant/fluid/polyMesh/points, no system/blockMeshDict.
  const dir = regionPointsCase([0.1, 0.04, 0.001])
  const r = renderPreset(dir, { view: 'auto', region: 'fluid' })
  assert.equal(r.preset, 'xy', 'the region must not be read before it exists')
  assert.equal(r.bounds.source, 'constant/fluid/polyMesh/points')
})

test('a thick case stays perspective and an explicit preset wins', () => {
  const dir = blockMeshCase([0.1, 0.04, 0.01])
  assert.equal(renderPreset(dir, { view: 'auto' }).preset, 'custom')
  assert.equal(renderPreset(dir, { view: 'xz' }).preset, 'xz')
  assert.equal(renderPreset(dir, { view: 'auto', azimuth: 30 }).preset, 'custom')
})

test('no readable geometry is reported, not silently mistaken for a non-plate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-preset-'))
  const r = renderPreset(dir, { view: 'auto' })
  assert.equal(r.preset, 'custom')
  assert.equal(r.bounds, null)
})

test('a crop box is accepted in both spellings and validated per axis', () => {
  assert.deepEqual(cropBox(null), { box: null, text: '', error: null })
  assert.deepEqual(cropBox([[0, 0.033, 0], [0.0028, 0.0345, 0.0002]]), {
    box: [0, 0.033, 0, 0.0028, 0.0345, 0.0002],
    text: '0,0.033,0,0.0028,0.0345,0.0002',
    error: null,
  })
  assert.equal(cropBox([0, 0, 0, 1, 1, 1]).error, null)
  // The first version compared y0 with x0, so a valid box was refused as "unreadable".
  assert.equal(cropBox([[0.04, 0.015, 0], [0.06, 0.025, 0.01]]).error, null)
  assert.match(cropBox([[2, 0, 0], [1, 1, 1]]).error, /axis x: 2 -> 1/)
  assert.match(cropBox([0, 0, 0, 1, 1]).error, /six numbers/)
  assert.match(cropBox([[0, 0, 0], [1, 'x', 1]]).error, /six numbers/)
})

test('the aspect hint names bounds, and stays quiet when the frame is fine', () => {
  const flat = { min: [0, 0.00485, 0], max: [0.0028, 0.06305, 0.0002] }
  const hint = aspectHint(flat, null, 1)
  assert.match(hint, /bounds=\[\[x0,y0,z0\],\[x1,y1,z1\]\]/)
  assert.match(hint, /21:1|291:1|:\d+/)
  // A crop answers the question; so does a frame that is not a strip.
  assert.equal(aspectHint(flat, [0, 0.033, 0, 0.0028, 0.0345, 0.0002], 1), null)
  assert.equal(aspectHint({ min: [0, 0, 0], max: [1, 1, 0.5] }, null, 1), null)
  assert.equal(aspectHint(null, null, 1), null)
})

test('slice: an axis, an optional coordinate, and the view that makes it readable', () => {
  assert.deepEqual(slicePlane('y'), {
    axis: 'y', at: null, text: 'y', preset: 'xz', note: 'a slice through the middle of the mesh (axis y)',
  })
  assert.deepEqual(slicePlane('X:0.25'), { axis: 'x', at: 0.25, text: 'x:0.25', preset: 'yz', note: 'a slice at x = 0.25 m' })
  assert.equal(slicePlane({ axis: 'z', at: 0.15 }).text, 'z:0.15')
  assert.equal(slicePlane({ axis: 'z', at: 0.15 }).preset, 'xy')
  // The view follows the plane: a y-slice is looked at along y.
  assert.equal(slicePlane('x').preset, 'yz')
  assert.equal(slicePlane(null).text, 'none', 'no slice must not become a slice through the mesh')
  assert.match(slicePlane('q').error, /unknown slice axis: q/)
  assert.match(slicePlane('y:abc').error, /unknown slice axis/)
  assert.match(slicePlane(42).error, /slice must be an axis name/)
  assert.match(slicePlane({ axis: 'y', at: 'x' }).error, /must be a number in metres/)
})
