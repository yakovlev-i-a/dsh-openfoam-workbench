// openfoam_plot: the table reader and the one tool that turns a .dat/.csv into
// a recorded PNG. The parser is tested on the shapes OpenFOAM actually writes;
// the drawing test is skipped when this machine has no matplotlib.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { parseTable, resolveColumn } from '../lib/plotlib.js'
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

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-plot-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# workspace\n')
  mkdirSync(join(root, 'postprocessing'), { recursive: true })
  writeFileSync(join(root, 'postprocessing/cd.dat'), '# Time Cd Cl\n0 0.0 0.20\n1 0.1 0.15\n2 0.4 0.05\n')
  writeFileSync(join(root, 'postprocessing/cl.dat'), '# Time Cl\n0 0.20\n1 0.15\n2 0.05\n')
  return root
}

const noMatplotlib = (r) => !r.ok && /matplotlib|python3|python .*not found|cannot import/i.test(String(r.error || ''))

test('a .dat header is the last # line, and a title line above it is ignored', () => {
  const t = parseTable('# Force coefficients\n# Time Cd Cl\n0 0 1\n1 2 3\n')
  assert.equal(t.ok, true, t.error)
  assert.deepEqual(t.columns, ['Time', 'Cd', 'Cl'])
  assert.deepEqual(t.rows, [[0, 0, 1], [1, 2, 3]])
})

test('a quoted CSV header is read as names, not as a numeric row', () => {
  const t = parseTable('"Time","Cd"\n0,0.5\n1,0.7\n')
  assert.equal(t.ok, true, t.error)
  assert.deepEqual(t.columns, ['Time', 'Cd'])
  assert.deepEqual(t.rows, [[0, 0.5], [1, 0.7]])
})

test('a trailing comment after the data does not replace the header', () => {
  const t = parseTable('# Time p\n0 1\n1 2\n# end of file\n')
  assert.equal(t.ok, true, t.error)
  assert.deepEqual(t.columns, ['Time', 'p'])
  assert.deepEqual(t.rows, [[0, 1], [1, 2]])
})

test('a headerless table gets col0..colN', () => {
  const t = parseTable('0 1\n1 2\n')
  assert.equal(t.ok, true, t.error)
  assert.deepEqual(t.columns, ['col0', 'col1'])
  assert.deepEqual(t.rows, [[0, 1], [1, 2]])
})

test('a header width that disagrees with the data is an error, not a shift', () => {
  const t = parseTable('# a b\n1 2 3\n')
  assert.equal(t.ok, false)
  assert.match(t.error, /header has 2 column\(s\) but the data has 3/)
})

test('a non-numeric cell names its line and column', () => {
  const t = parseTable('# t U\n0 1\n1 nope\n')
  assert.equal(t.ok, false)
  assert.match(t.error, /line 3, column 2 \(U\)/)
})

test('inline comments after a data row are stripped', () => {
  const t = parseTable('# Time p\n0 1 # initial\n1 2 # final\n')
  assert.equal(t.ok, true, t.error)
  assert.deepEqual(t.rows, [[0, 1], [1, 2]])
})

test('resolveColumn prefers a name, then case-insensitive, then a digit index', () => {
  const cols = ['Time', 'Cd', 'Cl']
  assert.deepEqual(resolveColumn(cols, 'Cd'), { ok: true, index: 1, name: 'Cd' })
  assert.deepEqual(resolveColumn(cols, 'cl'), { ok: true, index: 2, name: 'Cl' })
  assert.deepEqual(resolveColumn(cols, '1'), { ok: true, index: 1, name: 'Cd' })
  assert.deepEqual(resolveColumn(cols, 2), { ok: true, index: 2, name: 'Cl' })
  assert.equal(resolveColumn(cols, 'nope').ok, false)
  assert.deepEqual(resolveColumn(cols, 'nope').columns, cols)
})

test('openfoam_plot draws, keeps the script+data, and records the figure', async (t) => {
  const root = makeWorkspace()
  try {
    const tool = mount(root).openfoam_plot
    assert.ok(tool, 'the tool is registered')
    const r = await tool.execute({
      casePath: root,
      series: [
        { path: 'postprocessing/cd.dat', x: 'Time', y: 'Cd', label: 'C_d' },
        { path: 'postprocessing/cl.dat', x: 'Time', y: 'Cl', label: 'C_l' },
      ],
      out_path: 'postprocessing/plot-cd-cl.png',
      xlabel: 't, s',
      ylabel: 'C',
      title: 'Coefficients',
      note: 'Drag and lift coefficients against time.',
      caveat: 'Three points only; this is not a convergence check.',
    }, {})
    if (noMatplotlib(r)) {
      t.skip(r.error)
      return
    }
    assert.equal(r.ok, true, r.error + '\n' + (r.stderr || ''))
    assert.equal(existsSync(join(root, 'postprocessing/plot-cd-cl.png')), true)
    assert.equal(existsSync(join(root, 'postprocessing/plot-cd-cl.py')), true)
    assert.equal(existsSync(join(root, 'postprocessing/plot-cd-cl.json')), true)
    assert.equal(r.figureRecord.name, 'postprocessing/plot-cd-cl.png')
    const md = readFileSync(join(root, 'postprocessing/figures.md'), 'utf8')
    assert.match(md, /### postprocessing\/plot-cd-cl\.png/)
    assert.match(md, /`postprocessing\/plot-cd-cl\.py`/)
    assert.match(md, /shows: Drag and lift coefficients against time\./)
    assert.match(md, /caveat: Three points only; this is not a convergence check\./)
    const data = JSON.parse(readFileSync(r.data, 'utf8'))
    assert.equal(data.panels.length, 1)
    assert.equal(data.panels[0].series.length, 2)
    assert.deepEqual(data.panels[0].series[0].y, [0, 0.1, 0.4])
    assert.equal(r.series[0].points, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('openfoam_plot splits series into panels and keeps titles in the data', async (t) => {
  const root = makeWorkspace()
  try {
    const tool = mount(root).openfoam_plot
    const r = await tool.execute({
      casePath: root,
      series: [
        { path: 'postprocessing/cd.dat', x: 'Time', y: 'Cd', label: 'C_d' },
        { path: 'postprocessing/cl.dat', x: 'Time', y: 'Cl', label: 'C_l', axis: 'right' },
      ],
      panels: [[0], [1]],
      panelTitles: ['Drag', 'Lift'],
      panelYlabels: ['C_d', 'C_l'],
      ylabelRight: 'C_l',
      out_path: 'postprocessing/panels.png',
    }, {})
    if (noMatplotlib(r)) {
      t.skip(r.error)
      return
    }
    assert.equal(r.ok, true, r.error + '\n' + (r.stderr || ''))
    const data = JSON.parse(readFileSync(r.data, 'utf8'))
    assert.equal(data.panels.length, 2)
    assert.equal(data.panels[0].title, 'Drag')
    assert.equal(data.panels[1].title, 'Lift')
    assert.equal(data.panels[1].series[0].axis, 'right')
    assert.equal(data.ylabel_right, 'C_l')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('openfoam_plot reports the available columns for a bad y', async () => {
  const root = makeWorkspace()
  try {
    const tool = mount(root).openfoam_plot
    const r = await tool.execute({
      casePath: root,
      series: [{ path: 'postprocessing/cd.dat', x: 'Time', y: 'nope' }],
      out_path: 'postprocessing/bad.png',
    }, {})
    assert.equal(r.ok, false)
    assert.match(r.error, /"nope" is not a column/)
    assert.deepEqual(r.columns, ['Time', 'Cd', 'Cl'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('openfoam_plot refuses a non-PNG output and a series missing from panels', async () => {
  const root = makeWorkspace()
  try {
    const tool = mount(root).openfoam_plot
    const pdf = await tool.execute({
      casePath: root,
      series: [{ path: 'postprocessing/cd.dat', x: 'Time', y: 'Cd' }],
      out_path: 'postprocessing/x.pdf',
    }, {})
    assert.equal(pdf.ok, false)
    assert.match(pdf.error, /must end in \.png/)
    const panels = await tool.execute({
      casePath: root,
      series: [
        { path: 'postprocessing/cd.dat', x: 'Time', y: 'Cd' },
        { path: 'postprocessing/cl.dat', x: 'Time', y: 'Cl' },
      ],
      panels: [[0]],
      out_path: 'postprocessing/x.png',
    }, {})
    assert.equal(panels.ok, false)
    assert.match(panels.error, /series 1 appear in no panel/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a case outside the workspace still records its figure in the session workspace', async (t) => {
  const root = makeWorkspace()
  const outside = mkdtempSync(join(tmpdir(), 'ofwb-plot-case-'))
  writeFileSync(join(outside, 'series.dat'), '# Time T\n0 300\n1 350\n')
  const tools = mount(root)
  try {
    const r = await tools.openfoam_plot.execute({
      casePath: outside,
      series: [{ path: 'series.dat', y: 'T' }],
      out_path: join(root, 'postprocessing/from-case.png'),
      note: 'a series kept beside the case, plotted into the session workspace.',
    }, {})
    if (noMatplotlib(r)) { t.skip(r.error); return }
    assert.equal(r.ok, true, r.error + '\n' + (r.stderr || ''))
    assert.ok(r.figureRecord, 'figures.md is written even when the case is outside the workspace')
    const md = readFileSync(join(root, 'postprocessing/figures.md'), 'utf8')
    assert.match(md, /from-case\.png/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a JSONL table is read like a CSV: one object per line becomes columns', async () => {
  const { readSeriesFile } = await import('../lib/series.js')
  const dir = mkdtempSync(join(tmpdir(), 'ofw-jsonl-'))
  try {
    const f = join(dir, 'history.jsonl')
    writeFileSync(f, ['{"Time":0,"Tmax":300}','{"Time":0.1,"Tmax":410}','{"Time":0.2,"Tmax":520}'].join('\n') + '\n')
    const r = readSeriesFile(f, { x: 'Time', y: 'Tmax' })
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(r.x, [0, 0.1, 0.2])
    assert.deepEqual(r.y, [300, 410, 520])
    const bad = join(dir, 'bad.jsonl')
    writeFileSync(bad, '{not json}\n')
    assert.equal(readSeriesFile(bad, { x: 0, y: 1 }).ok, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('xlim/ylim, sharedX, vlines, markers and xRange/every reach the data and the figure', async (t) => {
  const root = makeWorkspace()
  writeFileSync(join(root, 'postprocessing/hist.jsonl'), [
    '{"t":0,"T":300}', '{"t":0.1,"T":350}', '{"t":0.2,"T":400}', '{"t":0.3,"T":450}', '{"t":0.4,"T":500}', '{"t":0.5,"T":550}',
  ].join('\n') + '\n')
  const tools = mount(root)
  try {
    const r = await tools.openfoam_plot.execute({
      series: [
        { path: 'postprocessing/hist.jsonl', x: 't', y: 'T', marker: 'o', xRange: [0.1, 0.5], every: 2, label: 'T max' },
        { path: 'postprocessing/cd.dat', x: 'Time', y: 'Cd', label: 'Cd' },
      ],
      panels: [[0], [1]],
      sharedX: true,
      xlim: [0, 0.5],
      ylim: [300, 600],
      vlines: [0.2, { x: 0.35, label: 'ignition', style: 'solid', color: 'red' }],
      out_path: 'postprocessing/hist.png',
      note: 'Tmax and Cd with two event lines.',
    }, {})
    if (noMatplotlib(r)) { t.skip(r.error); return }
    assert.equal(r.ok, true, r.error + '\n' + (r.stderr || ''))
    const data = JSON.parse(readFileSync(r.data, 'utf8'))
    assert.deepEqual(data.xlim, [0, 0.5])
    assert.deepEqual(data.ylim, [300, 600])
    assert.equal(data.shared_x, true)
    assert.equal(data.vlines.length, 2)
    assert.equal(data.vlines[1].label, 'ignition')
    assert.equal(data.vlines[1].linestyle, 'solid')
    assert.equal(data.panels[0].series[0].marker, 'o')
    // xRange [0.1,0.5] keeps 0.1..0.5, every 2 keeps 0.1, 0.3, 0.5
    assert.deepEqual(data.panels[0].series[0].x, [0.1, 0.3, 0.5])
    assert.equal(r.series[0].points, 3)
    assert.deepEqual(r.series[0].filters, { xRange: [0.1, 0.5], every: 2 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('bad plot options are refused before drawing', async () => {
  const root = makeWorkspace()
  const tools = mount(root)
  try {
    const badArg = async (extra) => tools.openfoam_plot.execute({
      series: [{ path: 'postprocessing/cd.dat', x: 'Time', y: 'Cd' }],
      out_path: 'postprocessing/x.png',
      ...extra,
    }, {})
    const lim = await badArg({ xlim: [1, 0] })
    assert.equal(lim.ok, false)
    assert.match(lim.error, /xlim must be \[lo, hi\]/)
    const vl = await badArg({ vlines: ['not a number'] })
    assert.equal(vl.ok, false)
    assert.match(vl.error, /vlines entry/)
    const rng = await tools.openfoam_plot.execute({
      series: [{ path: 'postprocessing/cd.dat', x: 'Time', y: 'Cd', xRange: [0.9, 0.1] }],
      out_path: 'postprocessing/x.png',
    }, {})
    assert.equal(rng.ok, false)
    assert.match(rng.error, /xRange must be \[lo, hi\]/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
