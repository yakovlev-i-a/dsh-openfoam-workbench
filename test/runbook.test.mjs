// The runbook is the human half of the run registry: a finished run appends one
// deterministic line to <workspace>/runbook.md, once, even across snapshots.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { appendRunbookLine } from '../lib/runbook.js'
import { findWorkspaceRoot } from '../lib/workspacepaths.js'
import { runSnapshot } from '../lib/runtime.js'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-rb-'))
  writeFileSync(join(root, 'WORKSPACE.md'), '# Workspace\n')
  writeFileSync(join(root, 'runbook.md'), '# Runbook\n\n| case | variant |\n|---|---|\n')
  const dir = join(root, 'cases', 'base')
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system', 'controlDict'), 'application foamRun;\n')
  return { root, dir }
}

test('findWorkspaceRoot walks up from the case to the workspace marker', () => {
  const { root, dir } = workspace()
  assert.equal(findWorkspaceRoot(dir), root)
  assert.equal(findWorkspaceRoot(join(dir, 'system')), root)
  assert.equal(findWorkspaceRoot(mkdtempSync(join(tmpdir(), 'ofw-empty-'))), null)
})

test('appendRunbookLine adds the section once and never duplicates the line', () => {
  const { root, dir } = workspace()
  const snap = {
    casePath: dir,
    runId: 'runA',
    command: 'foamRun -case .',
    status: 'success',
    startedAt: 1000,
    lastTime: 12.5,
    durationMs: 42000,
  }
  assert.equal(appendRunbookLine(root, snap).appended, true)
  assert.equal(appendRunbookLine(root, snap).appended, false)
  const text = readFileSync(join(root, 'runbook.md'), 'utf8')
  assert.equal(text.split('## Runs').length - 1, 1)
  assert.equal(text.split('run runA').length - 1, 1)
  assert.match(text, /cases\/base · success · t=12\.5 · 42 s · run runA/)
})

test('a finished run writes exactly one runbook line across snapshots', () => {
  const { root } = workspace()
  const dir = join(root, 'cases', 'base')
  const runsDir = join(dir, '.openfoam-runs')
  mkdirSync(runsDir, { recursive: true })
  const log = join(runsDir, 'runB.log')
  writeFileSync(log, 'Time = 1\nEnd\n')
  writeFileSync(
    join(runsDir, 'runB.json'),
    JSON.stringify({
      id: 'runB',
      casePath: dir,
      runsDir,
      command: 'foamRun -case .',
      argv: ['foamRun'],
      pid: 999999,
      startedAt: Date.now() - 5000,
      status: 'running',
      log,
    }),
  )
  const cfg = { caseRoots: [root] }
  const first = runSnapshot(cfg, 'runB')
  assert.equal(first.status, 'success')
  assert.equal(readFileSync(join(root, 'runbook.md'), 'utf8').split('run runB').length - 1, 1)
  runSnapshot(cfg, 'runB')
  assert.equal(readFileSync(join(root, 'runbook.md'), 'utf8').split('run runB').length - 1, 1)
})

test('a run with no workspace marker writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-bare-'))
  const runsDir = join(dir, '.openfoam-runs')
  mkdirSync(runsDir, { recursive: true })
  const log = join(runsDir, 'runC.log')
  writeFileSync(log, 'Time = 1\nEnd\n')
  writeFileSync(
    join(runsDir, 'runC.json'),
    JSON.stringify({ id: 'runC', casePath: dir, runsDir, command: 'foamRun', argv: ['foamRun'], pid: 999999, startedAt: Date.now() - 5000, status: 'running', log }),
  )
  const snap = runSnapshot({ caseRoots: [dir] }, 'runC')
  assert.equal(snap.status, 'success')
  const record = JSON.parse(readFileSync(join(runsDir, 'runC.json'), 'utf8'))
  assert.equal(record.runbookged, undefined, 'no workspace marker: nothing to write, no flag')
})
