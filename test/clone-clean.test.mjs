// Series-level plumbing: copy a mother case, clean a list of cases in one call,
// and judge a bare polyMesh directory without a case around it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { resetSessionCwd, setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function mount(cfg) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: () => undefined,
  }, cfg)
  return tools
}

function caseFixture(root, name) {
  const dir = join(root, name)
  mkdirSync(join(dir, 'system'), { recursive: true })
  mkdirSync(join(dir, 'constant/polyMesh'), { recursive: true })
  mkdirSync(join(dir, '0'), { recursive: true })
  mkdirSync(join(dir, 'processor0'), { recursive: true })
  mkdirSync(join(dir, '.openfoam-runs'), { recursive: true })
  mkdirSync(join(dir, 'postProcessing'), { recursive: true })
  mkdirSync(join(dir, '0.5'), { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), 'application foamRun;\nendTime 1;\n')
  writeFileSync(join(dir, 'constant/polyMesh/points'), '0\n(\n)\n')
  writeFileSync(join(dir, 'constant/polyMesh/boundary'), '0\n(\n)\n')
  writeFileSync(join(dir, '0/U'), 'internalField uniform (0 0 0);\n')
  writeFileSync(join(dir, 'log.runFlow'), 'End\n')
  return dir
}

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-clone-'))
  return { root, clean: () => { try { rmSync(root, { recursive: true, force: true }) } catch {} } }
}

test('a clone carries the dictionaries and fields, not the run artefacts', async () => {
  const ws = workspace()
  const src = caseFixture(ws.root, 'mother')
  const t = mount({ ...cwdOf(ws.root) }).openfoam_case_clone
  const r = await t.execute({ src, dst: 'child' })
  assert.equal(r.ok, true)
  const dst = join(ws.root, 'child')
  assert.ok(existsSync(join(dst, 'system/controlDict')))
  assert.ok(existsSync(join(dst, '0/U')))
  for (const junk of ['processor0', '.openfoam-runs', 'postProcessing', '0.5', 'log.runFlow']) {
    assert.equal(existsSync(join(dst, junk)), false, junk + ' must not be copied')
  }
  assert.equal(r.foamFile, 'child.foam')
  ws.clean()
})

test('times: true also copies the numeric time directories and postProcessing', async () => {
  const ws = workspace()
  const src = caseFixture(ws.root, 'mother')
  const r = await mount({ ...cwdOf(ws.root) }).openfoam_case_clone.execute({ src, dst: 'withtimes', times: true })
  assert.equal(r.ok, true)
  assert.ok(existsSync(join(ws.root, 'withtimes/0.5')))
  assert.ok(existsSync(join(ws.root, 'withtimes/postProcessing')))
  assert.equal(existsSync(join(ws.root, 'withtimes/processor0')), false)
  ws.clean()
})

test('times: an array copies only the named times; .openfoam-changes never', async () => {
  const ws = workspace()
  const src = caseFixture(ws.root, 'mother')
  mkdirSync(join(src, '1.0'), { recursive: true })
  mkdirSync(join(src, '.openfoam-changes'), { recursive: true })
  const r = await mount({ ...cwdOf(ws.root) }).openfoam_case_clone.execute({ src, dst: 'selected', times: ['0.5'] })
  assert.equal(r.ok, true)
  assert.ok(existsSync(join(ws.root, 'selected/0.5')))
  assert.equal(existsSync(join(ws.root, 'selected/1.0')), false, 'a time not named is not copied')
  assert.ok(existsSync(join(ws.root, 'selected/postProcessing')))
  assert.equal(existsSync(join(ws.root, 'selected/.openfoam-changes')), false)
  assert.deepEqual(r.times, ['0.5'])
  ws.clean()
})

test('a clone refuses to leave the session workspace, to overwrite, or to nest inside the source', async () => {
  const ws = workspace()
  const src = caseFixture(ws.root, 'mother')
  const t = mount({ ...cwdOf(ws.root) }).openfoam_case_clone
  const outside = await t.execute({ src, dst: '/tmp/ofw-escape' })
  assert.equal(outside.ok, false)
  // The message has to name the destination that was refused, not only the root
  // it should have been inside: the reader is looking for a path to fix.
  assert.match(outside.error, /outside the session workspace/)
  assert.match(outside.error, /\/tmp\/ofw-escape/)
  await t.execute({ src, dst: 'child' })
  const again = await t.execute({ src, dst: 'child' })
  assert.equal(again.ok, false)
  assert.match(again.error, /destination exists/)
  const nested = await t.execute({ src, dst: 'mother/inner' })
  assert.equal(nested.ok, false)
  assert.match(nested.error, /inside the source/)
  ws.clean()
})

test('a list of cases is cleaned in one call with a per-case verdict', async () => {
  const ws = workspace()
  caseFixture(ws.root, 'a')
  caseFixture(ws.root, 'b')
  const t = mount({ ...cwdOf(ws.root) }).openfoam_clean
  const r = await t.execute({ cases: ['a', 'b', 'missing'], what: ['logs', 'processorDirs'] })
  assert.equal(r.ok, true)
  assert.equal(r.dryRun, true)
  assert.equal(r.cases.length, 3)
  assert.equal(r.cases[0].count, 2) // log.runFlow + processor0
  assert.equal(r.cases[1].ok, true)
  assert.equal(r.cases[2].ok, false)
  assert.match(r.cases[2].error, /case not found/)
  // dry run really deleted nothing
  assert.ok(existsSync(join(ws.root, 'a/processor0')))
  ws.clean()
})

test('a missing casePath and cases is refused with a readable message', async () => {
  const ws = workspace()
  const r = await mount({ ...cwdOf(ws.root) }).openfoam_clean.execute({})
  assert.equal(r.ok, false)
  assert.match(r.error, /casePath or cases is required/)
  ws.clean()
})

test('mesh_verify judges a bare polyMesh directory through a temporary skeleton', async (t) => {
  const ws = workspace()
  const src = caseFixture(ws.root, 'gen')
  const meshDir = join(src, 'constant/polyMesh')
  const tool = mount({ ...cwdOf(ws.root) }).openfoam_mesh_verify
  const r = await tool.execute({ polyMeshPath: meshDir })
  if (r.ok === false && /bashrc\/foamRoot not configured/.test(String(r.error))) {
    t.skip('no OpenFOAM on this machine')
    ws.clean()
    return
  }
  // The fixture mesh is empty, so checkMesh may fail — what matters is that it
  // ran at all and that the caller's directory was only read.
  assert.equal(r.ok, true)
  assert.equal(r.source, 'a temporary case skeleton around the given polyMesh')
  assert.deepEqual(readdirSync(meshDir).sort(), ['boundary', 'points'])
  const notMesh = await tool.execute({ polyMeshPath: join(src, '0') })
  assert.equal(notMesh.ok, false)
  assert.match(notMesh.error, /not a polyMesh directory/)
  ws.clean()
})

test('mesh_verify without any input says what it needs, not "case not found"', async () => {
  const t = mount({ ...cwdOf(process.cwd()) }).openfoam_mesh_verify
  const r = await t.execute({})
  assert.equal(r.ok, false)
  assert.match(r.error, /casePath, polyMeshPath or log_path is required/)
})


test('a clone lands in the session workspace DSH reports, even when a previous session directory differs', async () => {
  const donor = workspace()
  const session = workspace()
  const src = caseFixture(donor.root, 'mother')
  mkdirSync(join(session.root, 'cases'), { recursive: true })
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => session.root } : undefined),
  }, { ...cwdOf(donor.root), enforceWorkspaceLayout: 'off' })
  const t = tools.openfoam_case_clone
  const exec = { agent: { id: 'a' }, signal: undefined }
  const abs = await t.execute({ src, dst: join(session.root, 'cases/absclone') }, exec)
  assert.equal(abs.ok, true, abs.error)
  assert.equal(abs.dst, join(session.root, 'cases/absclone'))
  assert.ok(existsSync(join(abs.dst, 'system/controlDict')))
  const rel = await t.execute({ src, dst: 'cases/relclone' }, exec)
  assert.equal(rel.ok, true, rel.error)
  assert.equal(rel.dst, join(session.root, 'cases/relclone'))
  const bad = await t.execute({ src, dst: '/tmp/ofw-escape-session' }, exec)
  assert.equal(bad.ok, false)
  assert.match(bad.error, /outside the session workspace/)
  donor.clean()
  session.clean()
  resetSessionCwd()
})
