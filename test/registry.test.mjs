// The registration choke point: lossless JSON, schema, safety flag, telemetry.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeRegistry, toLosslessJson } from '../lib/registry.js'
import { apply } from '../lib/index.js'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function fakeCtx() {
  const tools = {}
  return { tools: { register: (t) => { tools[t.name] = t } }, registered: tools }
}
function tool(over = {}) {
  return { name: 'openfoam_demo', description: 'demo tool', parameters: { type: 'object' }, execute: async () => ({ ok: true }), ...over }
}

test('toLosslessJson drops undefined, keeps null and rejects what JSON cannot carry', () => {
  assert.deepEqual(toLosslessJson({ a: 1, b: undefined, c: null }), { a: 1, c: null })
  assert.deepEqual(toLosslessJson([1, undefined, null]), [1, null, null])
  assert.throws(() => toLosslessJson({ f: () => 1 }), /cannot be a tool result/)
  assert.throws(() => toLosslessJson({ n: Number.NaN }), /non-finite/)
})

test('register validates the definition and refuses duplicates', () => {
  const ctx = fakeCtx()
  const reg = makeRegistry(ctx)
  assert.throws(() => reg.register(tool({ name: 'bad_name' })), /bad tool name/)
  assert.throws(() => reg.register(tool({ description: ' ' })), /description is required/)
  assert.throws(() => reg.register(tool({ parameters: null })), /parameters schema/)
  assert.throws(() => reg.register(tool({ execute: null })), /execute\(\) is required/)
  reg.register(tool())
  assert.throws(() => reg.register(tool()), /duplicate tool/)
})

test('register normalizes output: strict schema, render fallback, exclusive by default', () => {
  const ctx = fakeCtx()
  const reg = makeRegistry(ctx, { RENDERS: {} })
  reg.register(tool())
  const t = ctx.registered.openfoam_demo
  assert.deepEqual(t.output.schema.required, ['ok'])
  assert.equal(typeof t.output.render, 'function')
  assert.equal(t.isConcurrencySafe({}), false)
  assert.deepEqual(t.output.render({}, { ok: true }), [{ type: 'text', text: '{\n  "ok": true\n}' }])
})

test('register keeps a custom render and a custom safety classifier', () => {
  const ctx = fakeCtx()
  const render = () => [{ type: 'text', text: 'custom' }]
  const reg = makeRegistry(ctx, { RENDERS: { openfoam_demo: render } })
  reg.register(tool({ isConcurrencySafe: () => true }))
  const t = ctx.registered.openfoam_demo
  // the registry wraps render to surface needs_input, so compare behaviour, not identity
  assert.equal(t.output.render({}, { ok: true })[0].text, 'custom')
  const withQuestion = t.output.render({}, {
    ok: true,
    needs_input: { kind: 'geometry-scale', ask: 'Which units?', options: [{ id: 'm', label: 'metres' }, { id: 'mm', label: 'millimetres' }] },
  })
  assert.match(withQuestion[0].text, /ask_user_question/)
  assert.match(withQuestion[0].text, /\[geometry-scale\] Which units\?/)
  assert.match(withQuestion[0].text, /m: metres/)
  assert.equal(withQuestion[1].text, 'custom')
  assert.equal(t.isConcurrencySafe({}), true)
})

test('wrapped execute strips undefined from results and counts calls', async () => {
  const ctx = fakeCtx()
  const reg = makeRegistry(ctx)
  reg.register(tool({ execute: async () => ({ ok: true, region: undefined, n: 1 }) }))
  const r = await ctx.registered.openfoam_demo.execute({})
  assert.deepEqual(r, { ok: true, n: 1 })
  const rep = reg.report()
  assert.equal(rep.calls, 1)
  assert.deepEqual(rep.called, [{ name: 'openfoam_demo', count: 1, failed: 0 }])
  assert.deepEqual(rep.unused, [])
  reg.register(tool({ name: 'openfoam_never', execute: async () => ({ ok: true }) }))
  assert.deepEqual(reg.report().unused, ['openfoam_never'])
  reg.reset()
  assert.equal(reg.report().calls, 0)
})

test('wrapped execute records a failure and rethrows', async () => {
  const ctx = fakeCtx()
  const reg = makeRegistry(ctx)
  reg.register(tool({ name: 'openfoam_boom', execute: async () => { throw new Error('boom') } }))
  await assert.rejects(() => ctx.registered.openfoam_boom.execute({}), /boom/)
  const rep = reg.report()
  assert.equal(rep.called[0].failed, 1)
})

test('every registered tool has a working output.render (incl. the image tools)', () => {
  const tools = []
  apply({ systemPrompt: { section() {} }, skills: { register() {} }, tools: { register: (t) => tools.push(t) } }, {  })
  assert.equal(tools.length, 78)
  const value = { ok: true, image: { id: 'x' }, a: { image: { id: 'a' } }, b: { image: { id: 'b' } }, findings: [], runs: [], metrics: {} }
  for (const tool of tools) {
    assert.equal(typeof tool.output.render, 'function', `${tool.name}: output.render is missing`)
    const blocks = tool.output.render({}, value)
    assert.ok(Array.isArray(blocks) && blocks.length > 0, `${tool.name}: render returned nothing`)
    for (const b of blocks) assert.ok(b && typeof b.type === 'string', `${tool.name}: bad block`)
  }
  const byName = (n) => tools.find((t) => t.name === n)
  const image = (n) => byName(n).output.render({}, { ok: true, image: { id: 'x' } })
  assert.ok(image('openfoam_render').some((b) => b.type === 'image'), 'openfoam_render lost its image block')
  assert.ok(image('openfoam_stl_inspect').some((b) => b.type === 'image'), 'openfoam_stl_inspect lost its image block when render:true')
  assert.equal(byName('openfoam_compare_render'), undefined, 'compare_render is folded into openfoam_render')
})

test('the usage table shows this session and the accumulated total side by side', async () => {
  // The first column used to be "this process" and the second a separate list, so
  // a render made in an earlier session looked like a render the plugin never saw.
  const dir = mkdtempSync(join(tmpdir(), 'ofw-usage-'))
  const usagePath = join(dir, 'usage.json')
  writeFileSync(usagePath, JSON.stringify({ sessions: 3, perTool: { openfoam_render: { calls: 6, failed: 1 }, openfoam_run: { calls: 2, failed: 0 } }, lastAt: null }))
  const tools = {}
  const registry = makeRegistry({ tools: { register: (t) => { tools[t.name] = t } } }, { usagePath })
  registry.register({ name: 'openfoam_run', description: 'x', parameters: { type: 'object' }, execute: async () => ({ ok: true }) })
  await tools.openfoam_run.execute({}, {})
  const report = registry.report()
  const render = report.tools.find((t) => t.name === 'openfoam_render')
  const run = report.tools.find((t) => t.name === 'openfoam_run')
  // The cumulative object is shared per process on purpose, so an earlier test may
  // already have counts: assert the shape and the ordering, not exact totals.
  assert.equal(render.session, 0)
  assert.ok(render.total >= 6, `render total ${render.total}`)
  assert.equal(run.session, 1)
  assert.ok(run.total >= 3, `run total ${run.total}`)
  assert.ok(run.total >= run.session)
  assert.match(report.note, /session = calls in this DSH process/)
})

test('two usage files in one process keep separate counters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-usage-two-'))
  const pathA = join(dir, 'a.json')
  const pathB = join(dir, 'b.json')
  writeFileSync(pathA, JSON.stringify({ sessions: 1, perTool: { openfoam_render: { calls: 4, failed: 0 } }, lastAt: null }))
  writeFileSync(pathB, JSON.stringify({ sessions: 1, perTool: { openfoam_plot: { calls: 2, failed: 0 } }, lastAt: null }))
  const toolsA = {}
  const toolsB = {}
  const regA = makeRegistry({ tools: { register: (t) => { toolsA[t.name] = t } } }, { usagePath: pathA })
  regA.register({ name: 'openfoam_run', description: 'x', parameters: { type: 'object' }, execute: async () => ({ ok: true }) })
  await toolsA.openfoam_run.execute({}, {})
  const regB = makeRegistry({ tools: { register: (t) => { toolsB[t.name] = t } } }, { usagePath: pathB })
  regB.register({ name: 'openfoam_compare_series', description: 'x', parameters: { type: 'object' }, execute: async () => ({ ok: true }) })
  await toolsB.openfoam_compare_series.execute({}, {})
  const repA = regA.report()
  const repB = regB.report()
  const aRender = repA.tools.find((t) => t.name === 'openfoam_render')
  const aRun = repA.tools.find((t) => t.name === 'openfoam_run')
  const bPlot = repB.tools.find((t) => t.name === 'openfoam_plot')
  const bCompare = repB.tools.find((t) => t.name === 'openfoam_compare_series')
  assert.equal(aRender.total, 4)
  assert.equal(aRender.session, 0)
  assert.equal(aRun.total, 1)
  assert.equal(repA.tools.find((t) => t.name === 'openfoam_plot'), undefined)
  assert.equal(bPlot.total, 2)
  assert.equal(bPlot.session, 0)
  assert.equal(bCompare.total, 1)
  assert.equal(repB.tools.find((t) => t.name === 'openfoam_render'), undefined)
})
