// The function-object reader: `postProcessing/<region?>/<function>/<startTime>/`.
// A restart splits one history over several start-time directories, so merging
// and de-duplicating by time is the operation worth testing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describePath, listObjects, parseDat, readObject, seriesOf } from '../lib/foio.js'

const DAT = (rows, cols = ['Time', 'Cd']) => ['# Time\t' + cols.slice(1).join('\t'), ...rows.map((r) => r.join('\t')), ''].join('\n')

function tmpCase() {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-fo-'))
  return { root, clean: () => { try { rmSync(root, { recursive: true, force: true }) } catch {} } }
}

test('parseDat reads the column header and the rows', () => {
  const t = ['# Selection : patch(inlet)', '# Faces : 12', '# Time\tCd\tCl', '0\t1.5\t-0.25', '0.5\t1.6\t-0.3', ''].join('\n')
  const d = parseDat(t)
  assert.deepEqual(d.columns, ['Time', 'Cd', 'Cl'])
  assert.equal(d.rows.length, 2)
  assert.deepEqual(d.rows[1], { time: 0.5, values: [1.6, -0.3] })
})

test('a row wider than its header is padded, not dropped', () => {
  const d = parseDat(['# Time\tvalue', '0\t1\t2', ''].join('\n'))
  assert.deepEqual(d.columns, ['Time', 'value', 'column2'])
  assert.deepEqual(d.rows[0].values, [1, 2])
})

test('a nested object is attributed to its region and first start time', () => {
  const { root, clean } = tmpCase()
  mkdirSync(join(root, 'constant/fluid/polyMesh'), { recursive: true })
  mkdirSync(join(root, 'postProcessing/fluid/inletFlux/0'), { recursive: true })
  const file = join(root, 'postProcessing/fluid/inletFlux/0/surfaceFieldValue.dat')
  writeFileSync(file, DAT([[0, 1]]))
  const regions = new Set(['fluid'])
  const d = describePath(join(root, 'postProcessing'), file, regions)
  assert.deepEqual({ region: d.region, fn: d.function, start: d.startTime }, { region: 'fluid', fn: 'inletFlux', start: 0 })
  clean()
})

test('a single-region case has no region directory to confuse it', () => {
  const { root, clean } = tmpCase()
  mkdirSync(join(root, 'postProcessing/forces/0'), { recursive: true })
  const file = join(root, 'postProcessing/forces/0/forceCoeffs.dat')
  writeFileSync(file, DAT([[0, 1]]))
  const d = describePath(join(root, 'postProcessing'), file, new Set())
  assert.equal(d.region, '')
  assert.equal(d.function, 'forces')
  clean()
})

test('a restart merges into one history and the later start time wins', () => {
  const mk = (start, rows) => ({ startTime: start, name: 'x.dat', parsed: parseDat(DAT(rows)) })
  const entries = [mk(0, [[0, 1], [1, 2], [2, 3]]), mk(2, [[2, 9], [3, 4]])]
  const s = seriesOf(entries)
  assert.deepEqual(s.series.map((p) => [p.time, p.values[0]]), [[0, 1], [1, 2], [2, 9], [3, 4]])
  assert.equal(s.points, 4)
})

test('a time window and a field selection narrow the answer', () => {
  const entries = [{ startTime: 0, name: 'x.dat', parsed: parseDat(DAT([[0, 1, 10], [1, 2, 20], [2, 3, 30]], ['Time', 'a', 'b'])) }]
  const s = seriesOf(entries, { from: 1, to: 2, field: 'b' })
  assert.deepEqual(s.series, [{ time: 1, value: 20 }, { time: 2, value: 30 }])
  assert.match(seriesOf(entries, { field: 'zzz' }).error, /no column "zzz"/)
})

test('maxPoints keeps the ends', () => {
  const rows = Array.from({ length: 100 }, (_, i) => [i, i * 2])
  const s = seriesOf([{ startTime: 0, name: 'x.dat', parsed: parseDat(DAT(rows)) }], { maxPoints: 10 })
  assert.ok(s.series.length <= 11)
  assert.equal(s.series[0].time, 0)
  assert.equal(s.series[s.series.length - 1].time, 99)
})

test('listObjects and readObject work on a two-region case with restarts', () => {
  const { root, clean } = tmpCase()
  for (const region of ['fluid', 'solid']) mkdirSync(join(root, 'constant', region, 'polyMesh'), { recursive: true })
  const write = (region, start, rows, name = 'surfaceFieldValue.dat') => {
    const dir = join(root, 'postProcessing', region, 'inletFlux', String(start))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), DAT(rows))
  }
  write('fluid', 0, [[0, 1], [1, 2]])
  write('fluid', 1, [[1, 3], [2, 4]])
  write('solid', 0, [[0, 7]])
  const objects = listObjects(root)
  assert.deepEqual(objects.map((o) => `${o.region}/${o.function}`), ['fluid/inletFlux', 'solid/inletFlux'])
  assert.equal(objects[0].points, 3)
  const one = readObject(root, { function: 'inletFlux', region: 'fluid' })
  assert.equal(one.ok, true)
  assert.deepEqual(one.series.map((p) => p.time), [0, 1, 2])
  assert.equal(one.files.length, 2)
  const missing = readObject(root, { function: 'nope' })
  assert.equal(missing.ok, false)
  assert.equal(missing.available.length, 2)
  clean()
})

test('a function that only exists as "<region>/<name>" is pointed at, not just denied', () => {
  const { root, clean } = tmpCase()
  const dir = join(root, 'case')
  // The merged history lands in postProcessing/fluid/inletFlux/0/1/.
  const w = (rel, text) => { const full = join(dir, rel); mkdirSync(join(full, '..'), { recursive: true }); writeFileSync(full, text) }
  w('postProcessing/inletFlux/0/surfaceFieldValue.dat', '# Time\tsum(phi)\n0\t1\n1\t2\n')
  const out = readObject(dir, { function: 'p' , region: '' })
  assert.equal(out.ok, false)
  assert.match(out.hint, /available lists what postProcessing\/ holds|has it as/)
  clean()
})
