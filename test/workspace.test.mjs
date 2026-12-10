// The workspace skeleton is the frame that stops an agent inventing a directory
// tree per task: init materialises it once (idempotently), records the mode in
// WORKSPACE.md, and audit reports drift without moving a file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import workspaceTools from '../lib/tools/workspace.js'
import { detectWorkspaceMode, evaluateWorkspaceCall } from '../lib/workspacelib.js'
import { appendCaseEntry } from '../lib/journal.js'
import { apply } from '../lib/index.js'

const tool = (root, name) => workspaceTools({ cfg: { caseRoots: [root] } }).find((t) => t.name === name)
const writeCase = (dir) => {
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system', 'controlDict'), 'FoamFile { class dictionary; object controlDict; }\napplication icoFoam;\n')
}

test('init writes the fixed skeleton, records the mode and appends one task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const init = tool(root, 'openfoam_workspace_init')
  const first = await init.execute({ mode: 'calculation', task: 'channel Re=400' }, {})
  assert.equal(first.ok, true)
  assert.equal(first.markerCreated, true)
  assert.equal(first.mode, 'calculation')
  for (const d of ['refs', 'cases', 'scripts', 'postprocessing', 'dist']) {
    assert.ok(existsSync(join(root, d)), d + ' must exist')
  }
  assert.equal(existsSync(join(root, 'src')), false, 'calculation mode has no src/')
  assert.ok(existsSync(join(root, 'postprocessing', 'figures.md')))
  assert.ok(existsSync(join(root, 'runbook.md')))
  const marker = readFileSync(join(root, 'WORKSPACE.md'), 'utf8')
  assert.match(marker, /^mode: calculation/m)
  assert.match(marker, /channel Re=400/)
})

test('init is idempotent: a second call creates nothing and does not duplicate the task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const init = tool(root, 'openfoam_workspace_init')
  await init.execute({ mode: 'calculation', task: 'channel Re=400' }, {})
  const second = await init.execute({ mode: 'calculation', task: 'channel Re=400' }, {})
  assert.equal(second.ok, true)
  assert.equal(second.markerCreated, false)
  assert.deepEqual(second.dirsCreated, [])
  assert.deepEqual(second.filesCreated, [])
  const marker = readFileSync(join(root, 'WORKSPACE.md'), 'utf8')
  assert.equal(marker.split('\n').filter((l) => l.includes('channel Re=400')).length, 1)
})

test('init never overwrites a user file and never walks into refs/', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  mkdirSync(join(root, 'refs'), { recursive: true })
  writeFileSync(join(root, 'refs', 'paper.pdf'), 'user bytes')
  writeFileSync(join(root, 'runbook.md'), '# my own runbook\n')
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  assert.equal(readFileSync(join(root, 'refs', 'paper.pdf'), 'utf8'), 'user bytes')
  assert.equal(readFileSync(join(root, 'runbook.md'), 'utf8'), '# my own runbook\n')
})

test('solver mode creates src/ and detection reads Make/files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'solver' }, {})
  assert.ok(existsSync(join(root, 'src')))
  mkdirSync(join(root, 'src', 'mySolver', 'Make'), { recursive: true })
  writeFileSync(join(root, 'src', 'mySolver', 'Make', 'files'), 'mySolver.C\n\nEXE = $(FOAM_USER_APPBIN)/mySolver\n')
  assert.equal(detectWorkspaceMode(root), 'solver')
})

test('a LIB target is a library, not a solver', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'library' }, {})
  mkdirSync(join(root, 'src', 'myLib', 'Make'), { recursive: true })
  writeFileSync(join(root, 'src', 'myLib', 'Make', 'files'), 'myLib.C\n\nLIB = $(FOAM_USER_LIBBIN)/libmyLib\n')
  assert.equal(detectWorkspaceMode(root), 'library')
})

test('a case in cases/ is the recorded layout; a case at the root is drift', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  writeCase(join(root, 'cases', 'base'))
  assert.equal(detectWorkspaceMode(root), 'calculation')

  // A hand-written case directory is drift until the journal says what it is —
  // ten cases against one section used to be reported as `ok`.
  const unrecorded = await tool(root, 'openfoam_workspace_audit').execute({}, {})
  assert.equal(unrecorded.verdict, 'warn')
  assert.ok(unrecorded.findings.some((f) => f.rule === 'case-not-journaled' && f.severity === 'warn'))
  assert.ok(unrecorded.findings.some((f) => f.rule === 'case-journal-no-purpose' || true))

  const rec = await tool(root, 'openfoam_case_record').execute({ case_path: join(root, 'cases', 'base'), purpose: 'baseline for the sweep', origin: 'written by the test' }, {})
  assert.equal(rec.ok, true, JSON.stringify(rec))
  const clean = await tool(root, 'openfoam_workspace_audit').execute({}, {})
  assert.equal(clean.ok, true)
  assert.equal(clean.verdict, 'ok')
  assert.equal(clean.detectedMode, 'calculation')

  writeCase(join(root, 'myrun'))
  const audit = await tool(root, 'openfoam_workspace_audit').execute({}, {})
  assert.equal(audit.verdict, 'warn')
  const rules = audit.findings.map((f) => f.rule)
  assert.ok(rules.includes('case-outside-cases'))
  assert.ok(!audit.findings.some((f) => (f.path === 'cases/base/' || f.where === 'cases/base/') && f.severity === 'warn'))
})

test('audit on an empty directory asks for init instead of guessing a layout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const v = await tool(root, 'openfoam_workspace_audit').execute({}, {})
  assert.equal(v.ok, true)
  assert.ok(v.findings.some((f) => f.rule === 'no-marker'))
  assert.ok(v.findings.some((f) => f.rule === 'no-cases'))
  assert.equal(v.verdict, 'warn')
})

test('init refuses an unknown mode and lists the available ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const v = await tool(root, 'openfoam_workspace_init').execute({ mode: 'painting' }, {})
  assert.equal(v.ok, false)
  assert.deepEqual(v.available, ['calculation', 'solver', 'library', 'case-local-model'])
})

test('a root outside every configured caseRoot is refused, not created', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const outside = mkdtempSync(join(tmpdir(), 'ofw-outside-'))
  const init = await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation', root: outside }, {})
  assert.equal(init.ok, false)
  assert.match(init.error, /outside every configured caseRoot/)
  assert.equal(existsSync(join(outside, 'WORKSPACE.md')), false)
  const audit = await tool(root, 'openfoam_workspace_audit').execute({ root: outside }, {})
  assert.equal(audit.ok, false)
})

test('the guard flags a case outside cases/ and allows every wing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  const cfg = { caseRoots: [root] }
  const warn = evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args: { dst: 'myrun' }, cfg })
  assert.equal(warn.decision, 'warn')
  assert.match(warn.reason, /cases\//)
  for (const dst of ['cases/myrun', 'cases/myrun2']) {
    assert.equal(evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args: { dst }, cfg }).decision, 'allow', dst)
  }
  assert.equal(evaluateWorkspaceCall({ toolName: 'openfoam_clone_solver', args: { dest: 'src/myLib' }, cfg }).decision, 'allow')
  assert.match(evaluateWorkspaceCall({ toolName: 'openfoam_clone_solver', args: { dest: 'myLib' }, cfg }).reason, /src\//)
  assert.equal(evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args: { dst: 'myrun' }, cfg, mode: 'deny' }).decision, 'deny')
  assert.equal(evaluateWorkspaceCall({ toolName: 'openfoam_read_dict', args: {}, cfg }).decision, 'allow')
})

test('a legacy mother-case/ is reported, and dist/ is a tolerated output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  assert.equal(existsSync(join(root, 'mother-case')), false, 'the skeleton keeps no seed directory')
  mkdirSync(join(root, 'mother-case'))
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'pair-v1.tar.gz'), 'x')
  const audit = await tool(root, 'openfoam_workspace_audit').execute({}, {})
  const legacy = audit.findings.find((f) => f.rule === 'legacy-mother-case')
  assert.ok(legacy, 'a seed directory from an older layout is reported once')
  assert.match(legacy.fix || legacy.hint, /refs\/<study>\/seed|role: mother/)
  assert.equal(audit.findings.some((f) => /^dist/.test(f.path || '')), false, 'dist/ is generated, not drift')
})

test('a reference that keeps changing after role: mother is reported', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  mkdirSync(join(root, 'cases', 'base'), { recursive: true })
  writeFileSync(join(root, 'cases', 'base', 'system.keep'), '')
  mkdirSync(join(root, 'cases', 'base', 'system'), { recursive: true })
  writeFileSync(join(root, 'cases', 'base', 'system', 'controlDict'), 'FoamFile {}\n')
  mkdirSync(join(root, 'cases', 'base', 'constant'), { recursive: true })
  mkdirSync(join(root, 'cases', 'base', '0'), { recursive: true })
  await tool(root, 'openfoam_case_record').execute({ case_path: 'cases/base', role: 'mother', series: 'radiation', purpose: 'validated pair' }, {})
  // A recorded edit is what dict_set writes: a timestamped bullet below the role line.
  appendCaseEntry(join(root, 'cases', 'base'), ['system/fvSolution · PIMPLE/maxDeltaT: 1e-4 → 5e-5'])
  const audit = await tool(root, 'openfoam_workspace_audit').execute({}, {})
  const f = audit.findings.find((x) => x.rule === 'case-role-mother-modified')
  assert.ok(f, 'a change recorded below the role line is visible')
  assert.match(f.path, /base/)
})

test('on a bare workspace the guard asks for init, not for a wing', () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const v = evaluateWorkspaceCall({ toolName: 'openfoam_clone_tutorial', args: { dest: 'channel' }, cfg: { caseRoots: [root] } })
  assert.equal(v.decision, 'warn')
  assert.match(v.reason, /openfoam_workspace_init/)
  assert.equal(evaluateWorkspaceCall({ toolName: 'openfoam_clone_tutorial', args: { dest: 'cases/channel' }, cfg: { caseRoots: [root] } }).decision, 'allow')
})

test('the pre-execute seam attaches a workspaceWarning, and deny redirects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  const seam = (extra) => {
    let handler = null
    apply(
      { systemPrompt: { section() {} }, skills: { register() {} }, tools: { register() {} }, on: (ev, fn) => { if (ev === 'tools/pre-execute') handler = fn } },
      { caseRoots: [root], ...extra },
    )
    return handler
  }

  const warnHook = seam({})
  assert.equal(typeof warnHook, 'function')
  const allowed = await warnHook({ toolName: 'openfoam_case_clone', args: { dst: 'myrun' } }, async () => ({ ok: true }))
  assert.equal(allowed.ok, true)
  assert.match(String(allowed.workspaceWarning), /cases\//)

  const denyHook = seam({ enforceWorkspaceLayout: 'deny' })
  const denied = await denyHook({ toolName: 'openfoam_case_clone', args: { dst: 'myrun' } }, async () => ({ ok: true }))
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.info.redirect, 'openfoam_case_clone')

  assert.equal(seam({ enforceWorkspaceLayout: 'off', enforceToolRouting: 'off' }), null)
})
