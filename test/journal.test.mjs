// cases/CASES.md is the answer to "what are all these variants?": a creation
// line from the tool that made the case, and one line per applied dict_set edit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { appendCaseEntry, appendRunEntry, journalCase, journaledCases } from '../lib/journal.js'
import workspaceTools from '../lib/tools/workspace.js'
import caseTools from '../lib/tools/case.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-jr-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# Workspace\n')
  mkdirSync(join(root, 'cases', 'base', 'system'), { recursive: true })
  writeFileSync(
    join(root, 'cases', 'base', 'system', 'controlDict'),
    'FoamFile { class dictionary; object controlDict; }\napplication foamRun;\nendTime 1;\n',
  )
  writeFileSync(
    join(root, 'cases', 'base', 'system', 'fvSchemes'),
    'FoamFile { class dictionary; object fvSchemes; }\nddtSchemes\n{\n    default         Euler;\n}\n',
  )
  return root
}

test('a creation line opens a section for the case', () => {
  const root = workspace()
  assert.equal(journalCase(join(root, 'cases', 'base'), 'created from mother-case · purpose: radiation on').appended, 1)
  const text = readFileSync(join(root, 'cases', 'CASES.md'), 'utf8')
  assert.match(text, /^## base$/m)
  assert.match(text, /created from mother-case · purpose: radiation on/)
  assert.ok(journaledCases(root).has('base'))
})

test('later changes land in the same section, in order, before the next case', () => {
  const root = workspace()
  const dir = join(root, 'cases', 'base')
  journalCase(dir, 'created from mother-case')
  mkdirSync(join(root, 'cases', 'rad'), { recursive: true })
  journalCase(join(root, 'cases', 'rad'), 'created from mother-case')
  appendCaseEntry(dir, ['constant/fvModels · radiation: off → on', 'system/controlDict · endTime: 1 → 100'])
  const text = readFileSync(join(root, 'cases', 'CASES.md'), 'utf8')
  const baseSection = text.slice(text.indexOf('## base'), text.indexOf('## rad'))
  assert.equal((baseSection.match(/→/g) || []).length, 2)
  assert.match(baseSection, /radiation: off → on[\s\S]*endTime: 1 → 100/)
})

test('a case outside cases/ is not journaled', () => {
  const root = workspace()
  mkdirSync(join(root, 'stray', 'system'), { recursive: true })
  writeFileSync(join(root, 'stray', 'system', 'controlDict'), 'application foamRun;\n')
  assert.equal(journalCase(join(root, 'stray'), 'created'), null)
  assert.equal(existsSync(join(root, 'cases', 'CASES.md')), false)
})

test('workspace_init seeds the journal and the audit flags an unjournaled case', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-jr-'))
  const tools = () => workspaceTools({ cfg: { ...cwdOf(root) } })
  await tools().find((t) => t.name === 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  assert.ok(existsSync(join(root, 'cases', 'CASES.md')))
  mkdirSync(join(root, 'cases', 'silent', 'system'), { recursive: true })
  writeFileSync(join(root, 'cases', 'silent', 'system', 'controlDict'), 'application foamRun;\n')
  const v = await tools().find((t) => t.name === 'openfoam_workspace_audit').execute({}, {})
  assert.ok(v.findings.some((f) => f.rule === 'case-not-journaled' && f.path === 'cases/silent/'))
})

test('an applied dict_set lands in the journal, a preview does not', async () => {
  const root = workspace()
  const set = caseTools({ cfg: { ...cwdOf(root), language: 'ru' } }).find((t) => t.name === 'openfoam_dict_set')
  const preview = await set.execute({ casePath: 'cases/base', file: 'fvSchemes', entry: 'ddtSchemes/default', value: 'backward' }, {})
  assert.notEqual(preview.applied, true)
  assert.equal(existsSync(join(root, 'cases', 'CASES.md')), false)

  const applied = await set.execute({ casePath: 'cases/base', file: 'fvSchemes', entry: 'ddtSchemes/default', value: 'backward', apply: true }, {})
  assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 300))
  assert.equal(applied.applied, true)
  const text = readFileSync(join(root, 'cases', 'CASES.md'), 'utf8')
  assert.match(text, /^## base$/m)
  assert.match(text, /fvSchemes · ddtSchemes\/default: Euler → backward/)
})

test('a finished run appends one line and dedups by run id; a cluster run dedups by command', () => {
  const root = workspace()
  const caseDir = join(root, 'cases', 'base')
  const local = { runId: 'run1', status: 'success', lastTime: '0.1', durationMs: 7200000, command: 'mpirun -np 8 foamMultiRun -parallel' }
  const a = appendRunEntry(caseDir, local)
  const b = appendRunEntry(caseDir, local)
  assert.equal(a.appended, 1)
  assert.equal(b.duplicate, true, 'the same run id never stacks a second line')

  const cluster = { status: 'success', lastTime: '0.5', durationMs: 14400000, command: 'валидационный прогон по очереди', site: 'slurm 14 nodes' }
  const c = appendRunEntry(caseDir, cluster)
  const d = appendRunEntry(caseDir, cluster)
  assert.equal(c.appended, 1)
  assert.equal(d.duplicate, true, 'a cluster run dedups by command + status')

  const text = readFileSync(join(root, 'cases', 'CASES.md'), 'utf8')
  assert.match(text, /run run1 · success · t=0\.1 · 7200 s · mpirun/)
  assert.match(text, /run cluster · success · t=0\.5 · 14400 s · site: slurm 14 nodes/)
  assert.equal(text.split('\n').filter((l) => l.includes('run run1')).length, 1)
})

test('openfoam_run_record writes a cluster run into the case section', async () => {
  const root = workspace()
  const rec = workspaceTools({ cfg: { ...cwdOf(root) } }).find((t) => t.name === 'openfoam_run_record')
  const first = await rec.execute({ case_path: 'cases/base', status: 'failed', command: 'mpirun -np 16 foamMultiRun -parallel', site: 'slurm 6 nodes', time: '0.0', wall_s: 180 }, {})
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 200))
  assert.equal(first.appended, true)
  const second = await rec.execute({ case_path: 'cases/base', status: 'failed', command: 'mpirun -np 16 foamMultiRun -parallel', site: 'slurm 6 nodes', time: '0.0', wall_s: 180 }, {})
  assert.equal(second.duplicate, true)
  const text = readFileSync(join(root, 'cases', 'CASES.md'), 'utf8')
  assert.match(text, /run cluster · failed · t=0\.0 · 180 s · site: slurm 6 nodes/)
})
