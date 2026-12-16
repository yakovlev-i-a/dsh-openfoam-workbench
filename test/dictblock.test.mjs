// `functions { … }` and `topoChanger { … }` are blocks, not keys: the entry
// editor rightly refuses them, and every session that needed one fell back to
// write/python. These tests pin the block engine and the `openfoam_dict_set`
// route that reaches it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import {
  blockPath, checkBody, findBlock, listBlocks, removeBlock, scanBlocks, setBlock,
} from '../lib/dictblock.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const CONTROL = [
  'application foamRun;',
  '',
  'functions',
  '{',
  '}',
  '',
  '// a banner',
  'topoChanger',
  '{',
  '    type none;',
  '}',
].join('\n') + '\n'

function registry(config = {}, approval = undefined) {
  const tools = {}
  const ctx = {
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    get(name) { return name === 'approval' ? approval : undefined },
  }
  apply(ctx, { ...config })
  return tools
}

function makeCase() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-dictblock-'))
  const dir = join(root, 'caseA')
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), CONTROL)
  return { root, dir }
}

const ALLOW = { request: async () => ({ ok: true, outcome: 'allowed-once' }) }
const EXEC = { agent: { id: 'test' }, callId: 'call-1' }

test('the block scanner sees names, nesting and the dotted path', () => {
  const text = 'a\n{\n    b\n    {\n        c 1;\n    }\n}\n'
  const blocks = scanBlocks(text)
  assert.deepEqual(blocks.map(blockPath), ['a', 'a/b'])
  const found = findBlock(text, 'a/b')
  assert.equal(found.ok, true)
  assert.equal(found.node.name, 'b')
  assert.equal(findBlock(text, 'a/missing').ok, false)
  assert.deepEqual(findBlock(text, 'a/missing').ok, false)
  assert.deepEqual(listBlocks(CONTROL).map((b) => b.path), ['functions', 'topoChanger'])
})

test('a closing brace inside a comment or a string does not close the block', () => {
  const text = 'functions\n{\n    f\n    {\n        // }\n        note "}";\n    }\n}\n'
  const found = findBlock(text, 'functions/f')
  assert.equal(found.ok, true, JSON.stringify(found))
  // The body closes at the brace after `note "}";` — the outer brace is later.
  assert.equal(text[found.node.close], '}')
  assert.match(text.slice(found.node.open, found.node.close), /note "}";/)
  assert.ok(found.node.close < text.lastIndexOf('}'), 'the string brace is not the block end')
})

test('setBlock creates a missing block inside its parent and re-indents the body', () => {
  const out = setBlock(CONTROL, 'functions/probe', 'type probes;\nfields (p U);\n')
  assert.equal(out.ok, true)
  assert.equal(out.action, 'created')
  assert.match(out.text, /functions\n\{\n {4}probe\n {4}\{\n {8}type probes;\n {8}fields \(p U\);\n {4}\}\n\}/)
  assert.match(out.text, /topoChanger\n\{\n {4}type none;\n\}/, 'sibling block untouched')
})

test('setBlock replaces an existing block in place and keeps every other line', () => {
  const withBlock = setBlock(CONTROL, 'topoChanger', 'type velocityLaplacian;\n').text
  const out = setBlock(withBlock, 'topoChanger', 'type none;\nmaxIter 10;')
  assert.equal(out.ok, true)
  assert.equal(out.action, 'replaced')
  assert.match(out.text, /type none;\n {4}maxIter 10;/)
  assert.match(out.text, /\/\/ a banner/, 'comment above the header survives')
})

test('a missing ancestor chain is created and ${…} bodies are left untouched', () => {
  const out = setBlock(CONTROL, 'topoChanger/mover', 'type velocityLaplacian;\n${FOAM_RUN}/x;')
  assert.equal(out.ok, true)
  assert.match(out.text, /\$\{FOAM_RUN\}\/x;/)
  assert.equal(findBlock(out.text, 'topoChanger/mover').ok, true)
})

test('removeBlock deletes the block and the line break that carried it', () => {
  const out = removeBlock(CONTROL, 'topoChanger')
  assert.equal(out.ok, true)
  assert.equal(out.action, 'removed')
  assert.doesNotMatch(out.text, /topoChanger/)
  assert.doesNotMatch(out.text, /type none/)
})

test('unbalanced or unterminated block text is refused, never written', () => {
  assert.equal(checkBody('a { b;').ok, false)
  assert.equal(checkBody('a (1 2;').ok, false)
  assert.equal(checkBody('${FOO} "a;b"; // fine\n').ok, true)
  const bad = setBlock(CONTROL, 'functions/x', 'a { b;')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /unbalanced/)
})

test('dict_set previews a critical block, applies it with approval, and undo restores it', async () => {
  const { root, dir } = makeCase()
  try {
    const preview = registry({ ...cwdOf(root), writeMode: 'preview' })
    const p = await preview.openfoam_dict_set.execute({ casePath: dir, file: 'controlDict', block: 'functions/probe', blockText: 'type probes;', dryRun: true }, EXEC)
    assert.equal(p.ok, true, JSON.stringify(p))
    assert.equal(p.applied, false)
    assert.equal(p.preview, true)
    assert.match(readFileSync(join(dir, 'system/controlDict'), 'utf8'), /functions\n\{\n\}/)

    const tools = registry({ ...cwdOf(root), writeMode: 'impact' }, ALLOW)
    const created = await tools.openfoam_dict_set.execute({ casePath: dir, file: 'controlDict', block: 'functions/probe', blockText: 'type probes;\nfields (p U);', apply: true }, EXEC)
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(created.applied, true)
    assert.equal(created.action, 'created')
    assert.equal(created.existedBefore, false)
    assert.match(readFileSync(join(dir, 'system/controlDict'), 'utf8'), /probe\n {4}\{\n {8}type probes;/)

    const removed = await tools.openfoam_dict_set.execute({ casePath: dir, file: 'controlDict', block: 'functions/probe', removeBlock: true, apply: true }, EXEC)
    assert.equal(removed.ok, true, JSON.stringify(removed))
    assert.equal(removed.action, 'removed')
    assert.doesNotMatch(readFileSync(join(dir, 'system/controlDict'), 'utf8'), /probe/)

    const undo = await tools.openfoam_dict_undo.execute({ casePath: dir, changeId: removed.changeId })
    assert.equal(undo.ok, true, JSON.stringify(undo))
    assert.match(readFileSync(join(dir, 'system/controlDict'), 'utf8'), /probe\n {4}\{\n {8}type probes;/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dict_set refuses mismatched block arguments and suggests existing blocks', async () => {
  const { root, dir } = makeCase()
  try {
    const tools = registry({ ...cwdOf(root), writeMode: 'apply' }, ALLOW)
    const both = await tools.openfoam_dict_set.execute({ casePath: dir, file: 'controlDict', block: 'functions/x', entry: 'a', value: '1' }, EXEC)
    assert.equal(both.ok, false)
    assert.match(both.error, /block edit takes block\/blockText/)

    const empty = await tools.openfoam_dict_set.execute({ casePath: dir, file: 'controlDict', block: 'functions/x' }, EXEC)
    assert.equal(empty.ok, false)
    assert.match(empty.error, /blockText is empty/)

    const missing = await tools.openfoam_dict_set.execute({ casePath: dir, file: 'controlDict', block: 'functions/nope', removeBlock: true, apply: true }, EXEC)
    assert.equal(missing.ok, false)
    assert.ok(Array.isArray(missing.blocks), 'the reply lists the blocks that do exist')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a batch can create several blocks and reports one changeId each', async () => {
  const { root, dir } = makeCase()
  try {
    const tools = registry({ ...cwdOf(root), writeMode: 'apply' }, ALLOW)
    const out = await tools.openfoam_dict_set.execute({
      casePath: dir,
      file: 'controlDict',
      edits: [
        { block: 'functions/p1', blockText: 'type probes;' },
        { block: 'functions/p2', blockText: 'type fieldMinMax;' },
      ],
      apply: true,
    }, EXEC)
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.applied, 2)
    assert.equal(out.changeIds.length, 2)
    const text = readFileSync(join(dir, 'system/controlDict'), 'utf8')
    assert.match(text, /p1\n {4}\{/)
    assert.match(text, /p2\n {4}\{/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
