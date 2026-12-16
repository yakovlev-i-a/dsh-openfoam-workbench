// A crash must not make an earlier entry edit impossible to undo. When the file
// changed elsewhere, undo reverts only the entry this change wrote, provided that
// entry still carries the written value; a conflicting entry is still refused.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const FV_SOLUTION = `FoamFile
{
    version     2.0;
}
PIMPLE
{
    nOuterCorrectors 2;
    maxCo 0.3;
}
`

function mount(root) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on() {},
    get() { return undefined },
  }, { ...cwdOf(root) })
  return tools
}

function makeCase() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-undo3-'))
  const dir = join(root, 'caseA')
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system/fvSolution'), FV_SOLUTION)
  writeFileSync(join(dir, 'system/controlDict'), 'application foamRun;\nendTime 1;\n')
  return { root, dir, fv: join(dir, 'system/fvSolution') }
}

test('undo reverts only the entry when the file changed elsewhere after the edit', async () => {
  const { root, dir, fv } = makeCase()
  try {
    const tools = mount(root)
    const set = await tools.openfoam_dict_set.execute({
      casePath: dir, file: 'fvSolution', entry: 'PIMPLE/maxCo', value: '0.5', apply: true,
    }, {})
    assert.equal(set.ok, true, set.error)
    assert.equal(set.applied, true)
    writeFileSync(fv, readFileSync(fv, 'utf8') + '\ndeltaT 0.01;\n')
    const undo = await tools.openfoam_dict_undo.execute({ casePath: dir, changeId: set.changeId }, {})
    assert.equal(undo.ok, true, undo.error)
    assert.equal(undo.threeWay, true)
    assert.equal(undo.restored, '0.3')
    const text = readFileSync(fv, 'utf8')
    assert.match(text, /maxCo 0\.3;/)
    assert.match(text, /deltaT 0\.01;/)
    assert.match(text, /nOuterCorrectors 2;/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('undo removes an appended entry and keeps a later change', async () => {
  const { root, dir, fv } = makeCase()
  try {
    const tools = mount(root)
    const set = await tools.openfoam_dict_set.execute({
      casePath: dir, file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '0.05', append: true, apply: true,
    }, {})
    assert.equal(set.ok, true, set.error)
    assert.equal(set.applied, true)
    writeFileSync(fv, readFileSync(fv, 'utf8') + '\ndeltaT 0.01;\n')
    const undo = await tools.openfoam_dict_undo.execute({ casePath: dir, changeId: set.changeId }, {})
    assert.equal(undo.ok, true, undo.error)
    assert.equal(undo.threeWay, true)
    assert.equal(undo.removed, true)
    const text = readFileSync(fv, 'utf8')
    assert.doesNotMatch(text, /maxDeltaT/)
    assert.match(text, /deltaT 0\.01;/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('undo refuses when the same entry no longer holds the written value', async () => {
  const { root, dir, fv } = makeCase()
  try {
    const tools = mount(root)
    const set = await tools.openfoam_dict_set.execute({
      casePath: dir, file: 'fvSolution', entry: 'PIMPLE/maxCo', value: '0.5', apply: true,
    }, {})
    assert.equal(set.ok, true, set.error)
    const changed = readFileSync(fv, 'utf8').replace('maxCo 0.5;', 'maxCo 0.7;') + '\ndeltaT 0.01;\n'
    writeFileSync(fv, changed)
    const undo = await tools.openfoam_dict_undo.execute({ casePath: dir, changeId: set.changeId }, {})
    assert.equal(undo.ok, false)
    assert.match(undo.error, /refusing a whole-file undo/)
    assert.match(undo.conflict, /0\.7/)
    const text = readFileSync(fv, 'utf8')
    assert.match(text, /maxCo 0\.7;/)
    assert.match(text, /deltaT 0\.01;/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a plain undo without later changes still restores the whole entry', async () => {
  const { root, dir, fv } = makeCase()
  try {
    const tools = mount(root)
    const set = await tools.openfoam_dict_set.execute({
      casePath: dir, file: 'fvSolution', entry: 'PIMPLE/maxCo', value: '0.5', apply: true,
    }, {})
    assert.equal(set.ok, true, set.error)
    const undo = await tools.openfoam_dict_undo.execute({ casePath: dir, changeId: set.changeId }, {})
    assert.equal(undo.ok, true, undo.error)
    assert.notEqual(undo.threeWay, true)
    assert.match(readFileSync(fv, 'utf8'), /maxCo 0\.3;/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
