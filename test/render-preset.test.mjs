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
import { renderPreset } from '../lib/presentation.js'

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
