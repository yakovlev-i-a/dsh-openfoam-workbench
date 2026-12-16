// The lexical call graph: who calls a method, what it calls, cycles, and the
// calls OpenFOAM writes with the parenthesis on the next line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { buildCallIndex, extractCalls, findDefinitions, graphFor, graphForIndex, suggestSymbols } from '../lib/callgraph.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const A = [
  'namespace Foam',
  '{',
  'void outer()',
  '{',
  '    inner();',
  '    if (ready()) { work(); }',
  '    std::move(x);',
  '}',
  'void inner()',
  '{',
  '    outer();',
  '    missing();',
  '}',
  'void proc::run()',
  '{',
  '    coupledPolyPatch::order',
  '    (',
  '        a, b',
  '    );',
  '}',
  'void work() {}',
  '}',
].join('\n')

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

test('extractCalls sees a qualified call split across lines and filters keywords', () => {
  const src = A.split('\n').join('\n')
  const fns = buildCallIndex([{ path: 'a.C', text: src }]).functions
  const run = fns.find((f) => f.qualified === 'proc::run')
  assert.ok(run, 'proc::run parsed')
  assert.deepEqual(run.calls.map((c) => c.name), ['coupledPolyPatch::order'])
  const outer = fns.find((f) => f.qualified === 'outer')
  const names = outer.calls.map((c) => c.name)
  assert.ok(names.includes('inner'))
  assert.ok(names.includes('ready'))
  assert.ok(names.includes('work'))
  assert.ok(!names.includes('if'), 'keywords are not calls')
  assert.ok(!names.some((n) => n.startsWith('std::')), 'std is skipped')
})

test('graphFor: calls, callers, cycles and unresolved names', () => {
  const r = graphFor([{ path: 'a.C', text: A }], 'outer', { direction: 'both', depth: 2 })
  assert.equal(r.ok, true)
  assert.equal(r.definitions.length, 1)
  const names = r.calls[0].calls.map((c) => c.qualified)
  assert.ok(names.includes('inner'))
  assert.ok(names.includes('work'))
  const inner = r.calls[0].calls.find((c) => c.qualified === 'inner')
  assert.ok(inner.calls.some((c) => c.qualified === 'outer' && c.cycle === true), 'cycle marked')
  assert.ok(r.unresolved.includes('missing'))
  assert.ok(r.callers.some((c) => c.qualified === 'inner'), 'inner calls outer')
})

test('graphFor finds a qualified method by its bare name and suggests near misses', () => {
  const index = buildCallIndex([{ path: 'a.C', text: A }])
  assert.equal(findDefinitions(index, 'run').length, 1)
  assert.equal(findDefinitions(index, 'proc::run').length, 1)
  const miss = graphForIndex(index, 'ordr', {})
  assert.equal(miss.ok, false)
  const sug = suggestSymbols(index, 'ru')
  assert.ok(sug.some((s) => s.qualified === 'proc::run'))
})

test('overload sets are capped and counted, not expanded', () => {
  const src = [
    'void target() { f(1); }',
    'void f(int) {}',
    'void f(double) {}',
    'void f(char) {}',
    'void f(long) {}',
    'void f(short) {}',
    'void f(float) {}',
  ].join('\n')
  const r = graphFor([{ path: 'a.C', text: src }], 'target', { direction: 'calls', depth: 1 })
  const kids = r.calls[0].calls
  assert.equal(kids.length, 4)
  assert.equal(kids[0].overloaded, 6)
  assert.equal(kids[0].omittedSites, 2)
})

test('openfoam_call_graph scans a workspace tree and reports callers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-cg-'))
  try {
    writeFileSync(join(root, 'lib.C'), [
      'void changeMesh() { resetPrimitives(); }',
      'void resetPrimitives() { syncGeometry(); }',
      'void syncGeometry() {}',
      'void unrelated() { resetPrimitives(); }',
    ].join('\n'))
    const tools = mount(root)
    const tool = tools.openfoam_call_graph
    assert.ok(tool, 'tool registered')
    const r = await tool.execute({ symbol: 'resetPrimitives', root: 'workspace', direction: 'both', depth: 1 })
    assert.equal(r.ok, true)
    assert.equal(r.definitions[0].qualified, 'resetPrimitives')
    const callers = r.callers.map((c) => c.qualified).sort()
    assert.deepEqual(callers, ['changeMesh', 'unrelated'])
    assert.equal(r.calls[0].calls[0].qualified, 'syncGeometry')
    assert.ok(r.scanned.functions >= 4)

    const miss = await tool.execute({ symbol: 'noSuchFn', root: 'workspace' })
    assert.equal(miss.ok, false)
    assert.ok(miss.error.includes('noSuchFn'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
