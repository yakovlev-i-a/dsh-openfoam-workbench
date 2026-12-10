// figures.md documents the pictures that are KEPT, and it has to be checkable:
// an entry names the files it owns, and the directory is compared with the file.
// The old version appended anonymous lines under `## Renders` and left the summary
// table empty, so two PNGs and no records looked exactly like a clean workspace.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FIGURES_HEADER, figureState, recordFigure } from '../lib/figures.js'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-fig-'))
  mkdirSync(join(root, 'postprocessing'), { recursive: true })
  writeFileSync(join(root, 'postprocessing', 'figures.md'), FIGURES_HEADER)
  mkdirSync(join(root, 'cases', 'base'), { recursive: true })
  return root
}

test('a kept picture becomes a named entry with its files, case, time and field', () => {
  const root = workspace()
  writeFileSync(join(root, 'postprocessing', 'u_t1.png'), 'png')
  const rec = recordFigure(root, {
    name: 'velocity-t1',
    files: ['postprocessing/u_t1.png'],
    casePath: 'cases/base',
    time: 1.5,
    field: 'U',
    shows: 'streamwise velocity, coarse mesh',
    caveat: 'no wall refinement, so y+ is not resolved',
    at: 1000,
  })
  assert.equal(rec.created, true)
  const text = readFileSync(join(root, 'postprocessing', 'figures.md'), 'utf8')
  assert.match(text, /### velocity-t1/)
  assert.match(text, /- files: `postprocessing\/u_t1\.png`/)
  assert.match(text, /- case: cases\/base/)
  assert.match(text, /- times: 1\.5/)
  assert.match(text, /- field: U/)
  assert.match(text, /- caveat: no wall refinement/)
})

test('one entry owns a script, its PDF and its PNG; a second write replaces it', () => {
  const root = workspace()
  for (const f of ['postprocessing/plot.png', 'postprocessing/plot.pdf']) writeFileSync(join(root, f), 'x')
  recordFigure(root, { name: 'mesh-quarter', files: ['postprocessing/plot.png', 'postprocessing/plot.pdf'], casePath: 'cases/base', shows: 'quarter mesh' })
  recordFigure(root, { name: 'mesh-quarter', files: ['postprocessing/plot.png', 'postprocessing/plot.pdf'], casePath: 'cases/base', shows: 'quarter mesh, with the seam marked' })
  const entries = figureState(root).records
  assert.equal(entries.length, 1, 'the same name is one entry, not two')
  assert.equal(entries[0].files.length, 2)
  assert.match(entries[0].shows, /seam marked/)
})

test('a file with no entry is drift, and an entry pointing nowhere is drift too', () => {
  const root = workspace()
  writeFileSync(join(root, 'postprocessing', 'recorded.png'), 'x')
  writeFileSync(join(root, 'postprocessing', 'stray.png'), 'y')
  recordFigure(root, { name: 'recorded', files: ['postprocessing/recorded.png'], casePath: 'cases/base' })
  recordFigure(root, { name: 'ghost', files: ['postprocessing/ghost.png'], casePath: 'cases/base' })
  const state = figureState(root)
  assert.deepEqual(state.unrecordedFiles, ['postprocessing/stray.png'])
  assert.deepEqual(state.missingFiles, ['postprocessing/ghost.png'])
})

test('a workspace without figures.md gets one, and the entry is still written', () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-fig-'))
  const rec = recordFigure(root, { name: 'first', files: ['postprocessing/a.png'], shows: 'anything' })
  assert.equal(rec.created, true)
  const text = readFileSync(join(root, 'postprocessing', 'figures.md'), 'utf8')
  assert.match(text, /## Entries/)
  assert.match(text, /### first/)
})
