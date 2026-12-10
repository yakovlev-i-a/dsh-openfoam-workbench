// figures.md documents the pictures that are KEPT: a render saved with out_path
// gets one provenance line, and a missing note stays visible as a gap.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FIGURES_HEADER, appendFigureLine } from '../lib/figures.js'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-fig-'))
  mkdirSync(join(root, 'postprocessing'), { recursive: true })
  writeFileSync(join(root, 'postprocessing', 'figures.md'), FIGURES_HEADER)
  mkdirSync(join(root, 'cases', 'base'), { recursive: true })
  return root
}

test('a saved render appends one provenance line with the note', () => {
  const root = workspace()
  const rec = appendFigureLine(root, {
    outPath: join(root, 'postprocessing', 'u_t1.png'),
    casePath: join(root, 'cases', 'base'),
    time: 1.5,
    field: 'U',
    view: 'xy',
    note: 'streamwise velocity, coarse mesh',
    at: 1000,
  })
  assert.equal(rec.appended, true)
  const text = readFileSync(join(root, 'postprocessing', 'figures.md'), 'utf8')
  assert.equal(text.split('## Renders').length - 1, 1)
  assert.match(text, /postprocessing\/u_t1\.png · cases\/base · t=1\.5 · field U · view xy · streamwise velocity, coarse mesh/)
})

test('a missing note is recorded as a visible gap, not silently dropped', () => {
  const root = workspace()
  appendFigureLine(root, { outPath: join(root, 'postprocessing', 'p.png'), casePath: join(root, 'cases', 'base'), time: 2, field: 'p' })
  const text = readFileSync(join(root, 'postprocessing', 'figures.md'), 'utf8')
  assert.match(text, /field p · view \? · — \(no note\)/)
})

test('a workspace without figures.md records nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-fig-'))
  assert.equal(appendFigureLine(root, { outPath: join(root, 'x.png'), casePath: root, time: 1, field: 'U' }), null)
})
