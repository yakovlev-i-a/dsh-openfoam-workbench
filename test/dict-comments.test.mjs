// A comment that belongs to an entry is a claim about another case. When the
// value moves, the note has three honest fates: keep it (reported), drop it, or
// append what changed. Undo has to restore the note as well as the value.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { attachedComments } from '../lib/tools/case.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const DICT = `FoamFile { version 2.0; format ascii; class dictionary; object fvSolution; }
// ************************************************************************* //
solvers
{
}
PIMPLE
{
    maxCo        1;      // CFL for LTS
    maxDeltaT    1e-4;   // LTS local step cap (u=0.5 m/s: CFL 0.05 per 1e-4 s)
    // keep the outer loop cheap
    // two corrections are enough here
    nOuterCorrectors 2;
}
// ************************************************************************* //
`

function mount(root, extra = {}) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: () => undefined,
  }, { ...cwdOf(root), writeMode: 'apply', ...extra })
  return tools
}

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-comment-'))
  const dir = join(root, 'case')
  mkdirSync(join(dir, 'system'), { recursive: true })
  mkdirSync(join(dir, 'constant/polyMesh'), { recursive: true })
  writeFileSync(join(dir, 'system/fvSolution'), DICT)
  return { root, dir, clean: () => { try { rmSync(root, { recursive: true, force: true }) } catch {} } }
}

test('attachedComments finds the inline note and the block directly above', () => {
  const lines = DICT.split('\n')
  const line = lines.findIndex((l) => l.includes('maxDeltaT')) + 1
  const c = attachedComments(DICT, line)
  assert.match(c.inline.text, /LTS local step cap/)
  assert.equal(c.above.length, 0)
  const outer = lines.findIndex((l) => l.includes('nOuterCorrectors')) + 1
  const o = attachedComments(DICT, outer)
  assert.deepEqual(o.above.map((a) => a.text), ['// keep the outer loop cheap', '// two corrections are enough here'])
  assert.equal(o.inline, null)
})

test('a separator banner and a comment across a blank line are not attached', () => {
  // A banner is structure; a blank line detaches a note from the entry below it.
  const text = '// ************************************************************************* //\nfoo 1;\n\n// far away\n\nbar 2;\n'
  assert.equal(attachedComments(text, 2), null)
  assert.equal(attachedComments(text, 6), null)
})

test('comment:keep reports the note it leaves behind and changes nothing', async () => {
  const ws = workspace()
  const r = await mount(ws.root).openfoam_dict_set.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '5e-5' })
  assert.equal(r.applied, true)
  assert.equal(r.comment.action, 'keep')
  assert.equal(r.comment.changed, false)
  assert.match(r.comment.inline, /u=0\.5 m\/s/)
  assert.match(r.comment.note, /comment:"drop"/)
  // keep: the note stays, and the aligned column survives the edit
  assert.match(readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8'), /maxDeltaT {4}5e-5; {3}\/\/ LTS local step cap/)
  ws.clean()
})

test('comment:drop removes the inline note and the block above, keeping the banner', async () => {
  const ws = workspace()
  const t = mount(ws.root).openfoam_dict_set
  await t.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '5e-5', comment: 'drop' })
  let text = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  assert.match(text, /maxDeltaT {4}5e-5;\s*\n/)
  assert.doesNotMatch(text, /u=0\.5 m\/s/)
  assert.match(text, /\*{5}/, 'the separator banner is structure, not a note')
  await t.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/nOuterCorrectors', value: '3', comment: 'drop' })
  text = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  assert.doesNotMatch(text, /keep the outer loop cheap/)
  assert.match(text, /nOuterCorrectors 3;/)
  ws.clean()
})

test('comment:append keeps every original word and records that the value moved', async () => {
  const ws = workspace()
  const t = mount(ws.root).openfoam_dict_set
  await t.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '5e-5', comment: 'append' })
  let text = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  assert.match(text, /\/\/ LTS local step cap \(u=0\.5 m\/s: CFL 0\.05 per 1e-4 s\) \(was 1e-4; changed by openfoam_dict_set to 5e-5\)/)
  // a block above, no inline note: the fact is added underneath the entry
  await t.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/nOuterCorrectors', value: '3', comment: 'append' })
  text = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  assert.match(text, /nOuterCorrectors 3;\n {4}\/\/ was 2; changed by openfoam_dict_set to 3/)
  assert.match(text, /two corrections are enough here/)
  ws.clean()
})

test('undo of a comment edit restores the file byte for byte', async () => {
  const ws = workspace()
  const before = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  const t = mount(ws.root).openfoam_dict_set
  const r = await t.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '5e-5', comment: 'drop' })
  assert.equal(r.applied, true)
  assert.notEqual(readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8'), before)
  const u = await mount(ws.root).openfoam_dict_undo.execute({ casePath: 'case', changeId: r.changeId })
  assert.equal(u.ok, true)
  assert.match(u.restoredFrom, /snapshot/)
  assert.equal(readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8'), before)
  ws.clean()
})

test('an unknown comment mode is refused before any write', async () => {
  const ws = workspace()
  const before = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  const r = await mount(ws.root).openfoam_dict_set.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '5e-5', comment: 'erase' })
  assert.equal(r.applied, false)
  assert.match(r.error, /comment must be one of/)
  assert.equal(readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8'), before)
  ws.clean()
})

const BLOCK_DICT = `FoamFile { version 2.0; format ascii; class dictionary; object fvSolution; }
/*--------------------------------*- C++ -*----------------------------------*\\
PIMPLE
{
    /* the cap this case was tuned with
       (0.5 m/s, CFL 0.05) */
    maxDeltaT 1e-4;
    maxCo 1;
}
`

function blockWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-blocknote-'))
  const dir = join(root, 'case')
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system/fvSolution'), BLOCK_DICT)
  return { root, dir, clean: () => { try { rmSync(root, { recursive: true, force: true }) } catch {} } }
}

test('a block comment above an entry is a note, and drop removes all of it', async () => {
  const lines = BLOCK_DICT.split('\n')
  const line = lines.findIndex((l) => l.includes('maxDeltaT')) + 1
  const c = attachedComments(BLOCK_DICT, line)
  assert.deepEqual(c.above.map((a) => a.text), ['/* the cap this case was tuned with', '(0.5 m/s, CFL 0.05) */'])
  assert.equal(c.inline, null)
  // the C++ banner above PIMPLE is structure, not a note
  assert.equal(attachedComments(BLOCK_DICT, 3), null)

  const ws = blockWorkspace()
  const t = mount(ws.root).openfoam_dict_set
  const dropped = await t.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '5e-5', comment: 'drop' })
  assert.equal(dropped.applied, true)
  let text = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  assert.doesNotMatch(text, /tuned with|CFL 0\.05/)
  assert.match(text, /maxDeltaT 5e-5;/)
  assert.match(text, /C\+\+/, 'the banner survives')

  ws.clean()
})

test('append keeps a block note and records that the value moved', async () => {
  const ws = blockWorkspace()
  const t = mount(ws.root).openfoam_dict_set
  const r = await t.execute({ casePath: 'case', file: 'fvSolution', entry: 'PIMPLE/maxDeltaT', value: '5e-5', comment: 'append' })
  assert.equal(r.applied, true)
  const text = readFileSync(join(ws.dir, 'system/fvSolution'), 'utf8')
  assert.match(text, /tuned with/)
  assert.match(text, /maxDeltaT 5e-5;\n {4}\/\/ was 1e-4; changed by openfoam_dict_set to 5e-5/)
  ws.clean()
})
