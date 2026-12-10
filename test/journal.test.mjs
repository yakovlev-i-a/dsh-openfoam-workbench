// cases/JOURNAL.md is the answer to "what are all these variants?": a creation
// line from the tool that made the case, and one line per applied dict_set edit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { appendCaseEntry, journalCase, journaledCases } from '../lib/journal.js'
import workspaceTools from '../lib/tools/workspace.js'
import caseTools from '../lib/tools/case.js'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-jr-'))
  writeFileSync(join(root, 'WORKSPACE.md'), '# Workspace\n')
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
  const text = readFileSync(join(root, 'cases', 'JOURNAL.md'), 'utf8')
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
  const text = readFileSync(join(root, 'cases', 'JOURNAL.md'), 'utf8')
  const baseSection = text.slice(text.indexOf('## base'), text.indexOf('## rad'))
  assert.equal((baseSection.match(/→/g) || []).length, 2)
  assert.match(baseSection, /radiation: off → on[\s\S]*endTime: 1 → 100/)
})

test('a case outside cases/ is not journaled', () => {
  const root = workspace()
  mkdirSync(join(root, 'stray', 'system'), { recursive: true })
  writeFileSync(join(root, 'stray', 'system', 'controlDict'), 'application foamRun;\n')
  assert.equal(journalCase(join(root, 'stray'), 'created'), null)
  assert.equal(existsSync(join(root, 'cases', 'JOURNAL.md')), false)
})

test('workspace_init seeds the journal and the audit flags an unjournaled case', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-jr-'))
  const tools = () => workspaceTools({ cfg: { caseRoots: [root] } })
  await tools().find((t) => t.name === 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  assert.ok(existsSync(join(root, 'cases', 'JOURNAL.md')))
  mkdirSync(join(root, 'cases', 'silent', 'system'), { recursive: true })
  writeFileSync(join(root, 'cases', 'silent', 'system', 'controlDict'), 'application foamRun;\n')
  const v = await tools().find((t) => t.name === 'openfoam_workspace_audit').execute({}, {})
  assert.ok(v.findings.some((f) => f.rule === 'case-not-journaled' && f.path === 'cases/silent/'))
})

test('an applied dict_set lands in the journal, a preview does not', async () => {
  const root = workspace()
  const set = caseTools({ cfg: { caseRoots: [root], language: 'ru' } }).find((t) => t.name === 'openfoam_dict_set')
  const preview = await set.execute({ casePath: 'cases/base', file: 'fvSchemes', entry: 'ddtSchemes/default', value: 'backward' }, {})
  assert.notEqual(preview.applied, true)
  assert.equal(existsSync(join(root, 'cases', 'JOURNAL.md')), false)

  const applied = await set.execute({ casePath: 'cases/base', file: 'fvSchemes', entry: 'ddtSchemes/default', value: 'backward', apply: true }, {})
  assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 300))
  assert.equal(applied.applied, true)
  const text = readFileSync(join(root, 'cases', 'JOURNAL.md'), 'utf8')
  assert.match(text, /^## base$/m)
  assert.match(text, /fvSchemes · ddtSchemes\/default: Euler → backward/)
})
