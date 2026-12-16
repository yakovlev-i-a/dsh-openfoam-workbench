// openfoam_compare_series: the numeric half of "did the curve move?".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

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

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-compare-'))
  mkdirSync(join(root, 'postprocessing'), { recursive: true })
  return root
}

function write(root, name, text) {
  writeFileSync(join(root, 'postprocessing', name), text)
}

const near = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`)

test('identical histories have zero error and match', async () => {
  const root = makeRoot()
  try {
    const text = '# t y\n0 0\n1 2\n2 4\n'
    write(root, 'a.dat', text)
    write(root, 'b.dat', text)
    const r = await mount(root).openfoam_compare_series.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' },
    }, {})
    assert.equal(r.ok, true, r.error)
    assert.equal(r.n, 3)
    assert.equal(r.rms, 0)
    assert.equal(r.bias, 0)
    assert.equal(r.maxAbs, 0)
    assert.equal(r.relativeRms, 0)
    assert.equal(r.verdict, 'match')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a constant offset is reported with its sign', async () => {
  const root = makeRoot()
  try {
    write(root, 'a.dat', '# t y\n0 0\n1 1\n2 2\n')
    write(root, 'b.dat', '# t y\n0 0.1\n1 1.1\n2 2.1\n')
    const tool = mount(root).openfoam_compare_series
    const up = await tool.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' },
    }, {})
    assert.equal(up.ok, true, up.error)
    near(up.bias, 0.1)
    near(up.rms, 0.1)
    near(up.maxAbs, 0.1)
    assert.equal(up.verdict, 'drift')
    write(root, 'b.dat', '# t y\n0 -0.1\n1 0.9\n2 1.9\n')
    const down = await tool.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' },
    }, {})
    near(down.bias, -0.1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('different x grids are aligned by linear interpolation on their union', async () => {
  const root = makeRoot()
  try {
    write(root, 'a.dat', '# t y\n0 0\n1 1\n2 2\n')
    write(root, 'b.dat', '# t y\n0 0\n0.5 1\n1.5 3\n2 4\n')
    const r = await mount(root).openfoam_compare_series.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' },
    }, {})
    assert.equal(r.ok, true, r.error)
    assert.equal(r.n, 5)
    assert.deepEqual(r.overlap, [0, 2])
    near(r.bias, 1)
    near(r.rms, Math.sqrt(1.5))
    near(r.relativeRms, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the peak shift says which way the curve moved', async () => {
  const root = makeRoot()
  try {
    write(root, 'a.dat', '# t y\n0 0\n1 1\n2 0\n')
    write(root, 'b.dat', '# t y\n0 0\n1 0\n2 1\n')
    const r = await mount(root).openfoam_compare_series.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' },
    }, {})
    assert.equal(r.ok, true, r.error)
    assert.equal(r.xPeakA, 1)
    assert.equal(r.xPeakB, 2)
    assert.equal(r.peakShift, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a threshold turns a 5% offset into match or drift', async () => {
  const root = makeRoot()
  try {
    write(root, 'a.dat', '# t y\n0 1\n1 1\n2 1\n')
    write(root, 'b.dat', '# t y\n0 1.05\n1 1.05\n2 1.05\n')
    const tool = mount(root).openfoam_compare_series
    const loose = await tool.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' }, threshold: 0.1,
    }, {})
    assert.equal(loose.verdict, 'match')
    const tight = await tool.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' }, threshold: 0.01,
    }, {})
    assert.equal(tight.verdict, 'drift')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('non-overlapping ranges and a bad column are refused with the reason', async () => {
  const root = makeRoot()
  try {
    write(root, 'a.dat', '# t y\n0 0\n1 1\n')
    write(root, 'b.dat', '# t y\n2 0\n3 1\n')
    const tool = mount(root).openfoam_compare_series
    const gap = await tool.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'y' }, b: { path: 'postprocessing/b.dat', y: 'y' },
    }, {})
    assert.equal(gap.ok, false)
    assert.match(gap.error, /do not overlap/)
    const bad = await tool.execute({
      casePath: root, a: { path: 'postprocessing/a.dat', y: 'nope' }, b: { path: 'postprocessing/b.dat', y: 'y' },
    }, {})
    assert.equal(bad.ok, false)
    assert.match(bad.error, /"nope" is not a column/)
    assert.deepEqual(bad.columns, ['t', 'y'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
