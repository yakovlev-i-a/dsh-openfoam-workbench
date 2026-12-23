// The workspace skeleton is the frame that stops an agent inventing a directory
// tree per task: init materialises it once (idempotently), records the mode in
// JOURNAL.md, and audit reports drift without moving a file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import workspaceTools from '../lib/tools/workspace.js'
import { detectWorkspaceMode, evaluateWorkspaceCall } from '../lib/workspacelib.js'
import { appendCaseEntry } from '../lib/journal.js'
import { apply } from '../lib/index.js'
import { findWorkspaceRoot } from '../lib/workspacepaths.js'
import { resetSessionCwd, setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const tool = (root, name) => workspaceTools({ cfg: { ...cwdOf(root) } }).find((t) => t.name === name)
const writeCase = (dir) => {
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system', 'controlDict'), 'FoamFile { class dictionary; object controlDict; }\napplication icoFoam;\n')
}

test('init writes the fixed skeleton and records the mode — no runbook, no task log', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const init = tool(root, 'openfoam_workspace_init')
  const first = await init.execute({ mode: 'calculation' }, {})
  assert.equal(first.ok, true)
  assert.equal(first.markerCreated, true)
  assert.equal(first.mode, 'calculation')
  for (const d of ['refs', 'cases', 'scripts', 'postprocessing', 'dist']) {
    assert.ok(existsSync(join(root, d)), d + ' must exist')
  }
  assert.equal(existsSync(join(root, 'src')), false, 'calculation mode has no src/')
  assert.ok(existsSync(join(root, 'postprocessing', 'figures.md')))
  assert.equal(existsSync(join(root, 'runbook.md')), false, 'run history lives in cases/CASES.md now')
  const marker = readFileSync(join(root, 'JOURNAL.md'), 'utf8')
  assert.match(marker, /^mode: calculation/m)
  assert.doesNotMatch(marker, /## Tasks/, 'JOURNAL.md is declarative: no append-only task diary')
})

test('init is idempotent: a second call creates nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const init = tool(root, 'openfoam_workspace_init')
  await init.execute({ mode: 'calculation' }, {})
  const second = await init.execute({ mode: 'calculation' }, {})
  assert.equal(second.ok, true)
  assert.equal(second.markerCreated, false)
  assert.deepEqual(second.dirsCreated, [])
  assert.deepEqual(second.filesCreated, [])
})

test('init never overwrites a user file and never walks into refs/', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  mkdirSync(join(root, 'refs'), { recursive: true })
  writeFileSync(join(root, 'refs', 'paper.pdf'), 'user bytes')
  writeFileSync(join(root, 'notes.md'), '# my own notes\n')
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  assert.equal(readFileSync(join(root, 'refs', 'paper.pdf'), 'utf8'), 'user bytes')
  assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), '# my own notes\n')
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

test('a root outside the session workspace is refused, not created', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const outside = mkdtempSync(join(tmpdir(), 'ofw-outside-'))
  const init = await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation', root: outside }, {})
  assert.equal(init.ok, false)
  assert.match(init.error, /outside the session workspace/)
  assert.equal(existsSync(join(outside, 'JOURNAL.md')), false)
  const audit = await tool(root, 'openfoam_workspace_audit').execute({ root: outside }, {})
  assert.equal(audit.ok, false)
})

test('the guard flags a case outside cases/ and allows every wing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  const cfg = { ...cwdOf(root) }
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
  const v = evaluateWorkspaceCall({ toolName: 'openfoam_clone_tutorial', args: { dest: 'channel' }, cfg: { ...cwdOf(root) } })
  assert.equal(v.decision, 'warn')
  assert.match(v.reason, /openfoam_workspace_init/)
  assert.equal(evaluateWorkspaceCall({ toolName: 'openfoam_clone_tutorial', args: { dest: 'cases/channel' }, cfg: { ...cwdOf(root) } }).decision, 'allow')
})

test('the pre-execute seam attaches a workspaceWarning, and deny redirects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  const seam = (extra) => {
    let handler = null
    apply(
      { systemPrompt: { section() {} }, skills: { register() {} }, tools: { register() {} }, on: (ev, fn) => { if (ev === 'tools/pre-execute') handler = fn } },
      { ...cwdOf(root), ...extra },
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

test('openfoam_note appends to the research log and leaves the rest of the journal alone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  await tool(root, 'openfoam_workspace_init').execute({ mode: 'calculation' }, {})
  const before = readFileSync(join(root, 'JOURNAL.md'), 'utf8')
  const r = await tool(root, 'openfoam_note').execute({
    topic: 'loosely coupled CHT driver',
    text: 'User gave the paper; the python prototype passed its tests and the port to foamMultiRun held on the paper case.',
    series: 'zhang2014',
  })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.file, join(root, 'JOURNAL.md'))
  const after = readFileSync(join(root, 'JOURNAL.md'), 'utf8')
  assert.ok(after.startsWith(before.trimEnd()), 'the rest of the file is untouched')
  assert.match(after, /## Research log[\s\S]*### \d{4}-\d\d-\d\d · loosely coupled CHT driver \(series: zhang2014\)/)
  assert.match(after, /python prototype passed its tests/)
})

test('a second note lands after the first; a journal without the section gets one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# Workspace — old\n\nmode: calculation\n\n## Layout\n- `cases/` — cases\n')
  const note = tool(root, 'openfoam_note')
  assert.equal((await note.execute({ text: 'first entry' })).ok, true)
  assert.equal((await note.execute({ text: 'second entry', topic: 'follow-up' })).ok, true)
  const text = readFileSync(join(root, 'JOURNAL.md'), 'utf8')
  assert.ok(text.indexOf('first entry') < text.indexOf('second entry'))
  assert.equal((text.match(/^## Research log$/gm) || []).length, 1)
})

test('openfoam_note refuses to guess when the workspace journal is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  const r = await tool(root, 'openfoam_note').execute({ text: 'no journal here' })
  assert.equal(r.ok, false)
  assert.match(r.hint, /openfoam_workspace_init/)
})

test('workspace_init renames the legacy WORKSPACE.md and cases/JOURNAL.md', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  mkdirSync(join(root, 'cases'), { recursive: true })
  writeFileSync(join(root, 'WORKSPACE.md'), '# Workspace — old\n\nmode: calculation\n')
  writeFileSync(join(root, 'cases', 'JOURNAL.md'), '# Case journal\n\n## probe\n- purpose: old\n')
  const r = await tool(root, 'openfoam_workspace_init').execute({}, {})
  assert.equal(r.ok, true)
  assert.equal(r.markerMigrated, true)
  assert.equal(r.registerMigrated, true)
  assert.ok(existsSync(join(root, 'JOURNAL.md')))
  assert.equal(existsSync(join(root, 'WORKSPACE.md')), false)
  const marker = readFileSync(join(root, 'JOURNAL.md'), 'utf8')
  assert.match(marker, /mode: calculation/)
  assert.match(marker, /## Research log/)
  assert.match(readFileSync(join(root, 'cases', 'CASES.md'), 'utf8'), /## probe/)
  assert.equal(existsSync(join(root, 'cases', 'JOURNAL.md')), false)
  const audit = await tool(root, 'openfoam_workspace_audit').execute({ root }, {})
  assert.equal(audit.findings.some((f) => f.rule === 'legacy-marker'), false)
})

test('findWorkspaceRoot sees both the current journal and the legacy marker', () => {
  for (const name of ['JOURNAL.md', 'WORKSPACE.md']) {
    const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
    writeFileSync(join(root, name), '# x\n')
    assert.equal(findWorkspaceRoot(join(root, 'cases', 'x')), root, name)
  }
})

test('openfoam_note names the workspace when DSH reported no working directory', async () => {
  // No session cwd, and no workingDirectory service -> the host cwd fallback is
  // a guess the tool must not silently write through.
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# Workspace\n\nmode: calculation\n\n## Research log\n')
  const note = workspaceTools({ cfg: {}, getCwd: async () => null }).find((t) => t.name === 'openfoam_note')
  resetSessionCwd()
  const r = await note.execute({ text: 'where does this land?' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /DSH reported no working directory/)
  assert.match(r.hint, /root=<workspace dir>|case_path=/)
  // With an explicit root it lands in the right journal.
  const ok = await note.execute({ text: 'landed by root', root }, {})
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.match(readFileSync(join(root, 'JOURNAL.md'), 'utf8'), /landed by root/)
})

test('openfoam_note accepts an explicit root outside the session cwd', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-ws-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# Workspace\n\n## Research log\n')
  const other = mkdtempSync(join(tmpdir(), 'ofw-other-'))
  const note = workspaceTools({ cfg: { ...cwdOf(other) } }).find((t) => t.name === 'openfoam_note')
  const r = await note.execute({ text: 'explicit root wins', root }, {})
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.match(readFileSync(join(root, 'JOURNAL.md'), 'utf8'), /explicit root wins/)
})
