// One table -> one (x, y) column pair, and two pairs -> a comparable history.
// openfoam_plot needs the first half; openfoam_compare_series needs both. The
// alignment is linear interpolation on the union of the two x grids, deliberately
// not an exact-time intersection: two solvers rarely write the same steps.
import { existsSync, readFileSync } from 'node:fs'
import { parseTable, resolveColumn } from './plotlib.js'

/** A JSONL table: one JSON object per line, columns in first-seen order. */
function parseJsonlTable(text) {
  const rows = []
  const columns = []
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    const t = raw.trim()
    if (!t) continue
    let obj
    try { obj = JSON.parse(t) } catch (e) {
      return { ok: false, error: `invalid JSONL line: ${String((e && e.message) || e).slice(0, 80)}` }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'a JSONL line must be a JSON object' }
    for (const k of Object.keys(obj)) if (!columns.includes(k)) columns.push(k)
    rows.push(obj)
  }
  if (!rows.length) return { ok: false, error: 'the JSONL table has no rows' }
  const tableRows = rows.map((o) => columns.map((c) => {
    const v = o[c]
    if (typeof v === 'number') return v
    if (v === null || v === undefined || v === '') return NaN
    return Number(v)
  }))
  const bad = columns.findIndex((_, ci) => !tableRows.some((r) => Number.isFinite(r[ci])))
  if (bad >= 0) return { ok: false, error: `JSONL column "${columns[bad]}" is not numeric` }
  return { ok: true, columns, rows: tableRows, comments: [] }
}

export function readSeriesFile(path, spec = {}) {
  if (!path) return { ok: false, error: 'series.path is required' }
  if (!existsSync(path)) return { ok: false, error: `series file does not exist: ${path}`, path }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    return { ok: false, error: `could not read ${path}: ${String(e.message || e)}`, path }
  }
  const trimmed = text.trimStart()
  const isJsonl = /\.(?:jsonl|ndjson)$/i.test(path) || trimmed.startsWith('{')
  const table = isJsonl ? parseJsonlTable(text) : parseTable(text)
  if (!table.ok) return { ok: false, error: `${path}: ${table.error}`, path }
  const xi = resolveColumn(table.columns, spec.x == null ? 0 : spec.x, 'x')
  if (!xi.ok) return { ok: false, error: `${path}: ${xi.error}`, path, columns: xi.columns }
  const yi = resolveColumn(table.columns, spec.y, 'y')
  if (!yi.ok) return { ok: false, error: `${path}: ${yi.error}`, path, columns: yi.columns }
  return {
    ok: true,
    path,
    x: table.rows.map((r) => r[xi.index]),
    y: table.rows.map((r) => r[yi.index]),
    xName: xi.name,
    yName: yi.name,
    columns: table.columns,
  }
}

/** Sort by x and keep the last point for an exact duplicate x. */
function sortedPairs(x, y) {
  const pairs = x.map((v, i) => [v, y[i]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out = []
  for (const p of pairs) {
    if (out.length && out[out.length - 1][0] === p[0]) out[out.length - 1][1] = p[1]
    else out.push(p)
  }
  return out
}

function interpolate(pairs, x) {
  let lo = 0
  let hi = pairs.length - 1
  if (x < pairs[lo][0] || x > pairs[hi][0]) return NaN
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (pairs[mid][0] <= x) lo = mid
    else hi = mid
  }
  if (pairs[lo][0] === x) return pairs[lo][1]
  if (pairs[hi][0] === x) return pairs[hi][1]
  const t = (x - pairs[lo][0]) / (pairs[hi][0] - pairs[lo][0])
  return pairs[lo][1] + t * (pairs[hi][1] - pairs[lo][1])
}

/**
 * Compare two histories on their shared x range. `b - a` is the sign convention:
 * a positive bias means b sits above a. `relativeRms` is RMS(a-b) / RMS(a), so a
 * near-zero baseline falls back to the absolute RMS in the verdict instead of
 * dividing by nothing.
 */
export function compareSeriesValues(a, b, { threshold = 0.02 } = {}) {
  if (!a || !b || !Array.isArray(a.x) || !Array.isArray(b.x) || !a.x.length || !b.x.length) {
    return { ok: false, error: 'both series need at least one point' }
  }
  const pa = sortedPairs(a.x, a.y)
  const pb = sortedPairs(b.x, b.y)
  const lo = Math.max(pa[0][0], pb[0][0])
  const hi = Math.min(pa[pa.length - 1][0], pb[pb.length - 1][0])
  if (!(lo < hi)) return { ok: false, error: `the x ranges do not overlap (a: ${pa[0][0]}..${pa[pa.length - 1][0]}, b: ${pb[0][0]}..${pb[pb.length - 1][0]})` }
  const xs = [...new Set([...pa, ...pb].map((p) => p[0]).filter((x) => x >= lo && x <= hi))].sort((p, q) => p - q)
  if (xs.length < 2) return { ok: false, error: 'the shared x range has fewer than two points' }
  const av = xs.map((x) => interpolate(pa, x))
  const bv = xs.map((x) => interpolate(pb, x))
  const n = xs.length
  let sum2 = 0
  let sum = 0
  let maxAbs = 0
  let a2 = 0
  let aMin = Infinity
  let aMax = -Infinity
  let iPeakA = 0
  let iPeakB = 0
  for (let i = 0; i < n; i += 1) {
    const d = bv[i] - av[i]
    sum += d
    sum2 += d * d
    maxAbs = Math.max(maxAbs, Math.abs(d))
    a2 += av[i] * av[i]
    if (av[i] < aMin) aMin = av[i]
    if (av[i] > aMax) aMax = av[i]
    if (Math.abs(av[i]) > Math.abs(av[iPeakA])) iPeakA = i
    if (Math.abs(bv[i]) > Math.abs(bv[iPeakB])) iPeakB = i
  }
  const rms = Math.sqrt(sum2 / n)
  const bias = sum / n
  const aRms = Math.sqrt(a2 / n)
  const relativeRms = aRms > 0 ? rms / aRms : (rms === 0 ? 0 : Infinity)
  const match = Number.isFinite(relativeRms) ? relativeRms <= threshold : false
  return {
    ok: true,
    n,
    overlap: [lo, hi],
    rms,
    bias,
    maxAbs,
    aRms,
    relativeRms,
    aRange: [aMin, aMax],
    peakShift: xs[iPeakB] - xs[iPeakA],
    xPeakA: xs[iPeakA],
    xPeakB: xs[iPeakB],
    threshold,
    verdict: match ? 'match' : 'drift',
    reason: match
      ? `relative RMS ${(relativeRms * 100).toFixed(2)}% is within ${(threshold * 100).toFixed(1)}%`
      : `relative RMS ${Number.isFinite(relativeRms) ? (relativeRms * 100).toFixed(2) + '%' : 'infinite'} exceeds ${(threshold * 100).toFixed(1)}%`,
  }
}
