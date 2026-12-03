// Axis profiles of a written field.
//
// A 1D or 2D case is usually judged on a curve: temperature or velocity along
// the channel, or the position of a flame front. Extracting that curve by hand
// is the most-repeated script around this plugin (a profile, then the same
// profile at a second time, then interpolate a reference onto it). The pieces
// exist already — the field reader and the mesh geometry reader — so this module
// only has to place cells on an axis and average them into bins.
//
// Read-only: it never runs a utility and never writes; a decomposed case is read
// through its `processor*/` directories by the field reader.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readInternalValues } from './fields.js'
import { processorIds, readMeshGeometry } from './flowcheck.js'

const MAX_OWNER_BYTES = 64 * 1024 * 1024
const AXIS_INDEX = { x: 0, y: 1, z: 2 }

function axisIndex(axis) {
  const key = String(axis || '').toLowerCase()
  return Object.prototype.hasOwnProperty.call(AXIS_INDEX, key) ? AXIS_INDEX[key] : null
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function meshDirOf(caseDir, region = '') {
  const bases = region
    ? [join(caseDir, 'constant', region, 'polyMesh'), join(caseDir, 'constant', 'polyMesh')]
    : [join(caseDir, 'constant', 'polyMesh')]
  return bases.find((b) => existsSync(join(b, 'points')) && existsSync(join(b, 'faces'))) || null
}

/**
 * The `owner`/`neighbour` lists, as flat integer arrays.
 *
 * OpenFOAM writes them as an ascii list of one number per line. A binary mesh
 * has no readable list, and the caller then falls back to the field reader's
 * own aggregation instead of guessing coordinates.
 */
function readConnectivity(caseDir, region = '') {
  const base = meshDirOf(caseDir, region)
  if (!base) return null
  const ownerPath = join(base, 'owner')
  const neighbourPath = join(base, 'neighbour')
  try {
    if (statSync(ownerPath).size > MAX_OWNER_BYTES) return null
  } catch {
    return null
  }
  const ownerText = readText(ownerPath)
  if (!ownerText || ownerText.indexOf('\u0000') >= 0) return null
  // The list body sits between the first `(` and its `)`: the bare number
  // before it is the list size, and counting it would shift every owner.
  const listOf = (text) => {
    if (!text || text.indexOf('\u0000') >= 0) return []
    const open = text.indexOf('(')
    if (open < 0) return []
    const close = text.indexOf(')', open)
    const body = close < 0 ? text.slice(open + 1) : text.slice(open + 1, close)
    return (body.match(/\d+/g) || []).map(Number)
  }
  const owners = listOf(ownerText)
  const neighbours = listOf(readText(neighbourPath))
  if (!owners.length) return null
  return { owners, neighbours }
}

/**
 * Cell centres along one axis, from the mesh alone (no written `C` required).
 *
 * The centre is the mean of the cell's own vertices, which is exact for a box
 * cell and close enough for the bins a profile uses. Averaging face centres
 * instead looks tempting but is wrong at the boundary: the wall faces of a
 * corner cell are far larger than its internal face, so the average drifts
 * towards the middle of the domain — caught by a fixture whose first cell came
 * out at x = 2.8 instead of 0.5.
 */
function cellAxisCentres(caseDir, region = '', axis = 'y') {
  const ai = axisIndex(axis)
  if (ai === null) return { ok: false, error: `axis must be x, y or z (got "${axis}")` }
  const geom = readMeshGeometry(caseDir, region)
  if (!geom) return { ok: false, error: 'the mesh is not readable as ascii (points/faces are binary, missing or too large)' }
  const conn = readConnectivity(caseDir, region)
  if (!conn) return { ok: false, error: 'polyMesh/owner is not readable as ascii' }
  const { points, faces } = geom
  const { owners, neighbours } = conn
  const cellsOf = new Map()
  const touch = (cell, face) => {
    let set = cellsOf.get(cell)
    if (!set) {
      set = new Set()
      cellsOf.set(cell, set)
    }
    for (const p of faces[face] || []) set.add(p)
  }
  for (let f = 0; f < faces.length; f += 1) {
    if (owners[f] !== undefined) touch(owners[f], f)
    if (f < neighbours.length) touch(neighbours[f], f)
  }
  if (!cellsOf.size) return { ok: false, error: 'the mesh has no cells in its owner list' }
  const nCells = Math.max(...cellsOf.keys()) + 1
  const coords = new Float64Array(nCells)
  let bad = 0
  for (let cell = 0; cell < nCells; cell += 1) {
    const set = cellsOf.get(cell)
    if (!set || !set.size) {
      coords[cell] = NaN
      bad += 1
      continue
    }
    let sum = 0
    let n = 0
    for (const p of set) {
      const v = points[p]
      if (!v || !Number.isFinite(v[ai])) continue
      sum += v[ai]
      n += 1
    }
    coords[cell] = n ? sum / n : NaN
    if (!n) bad += 1
  }
  return { ok: true, axis, axisIndex: ai, coords, cells: nCells, missing: bad, source: 'constant/polyMesh vertex averages per cell' }
}

/** `min`, `max` and the largest extent of the mesh, from the same geometry. */
export function meshExtents(caseDir, region = '') {
  const geom = readMeshGeometry(caseDir, region)
  if (!geom) return null
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const p of geom.points) {
    for (let i = 0; i < 3; i += 1) {
      if (p[i] < min[i]) min[i] = p[i]
      if (p[i] > max[i]) max[i] = p[i]
    }
  }
  const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]]
  const axis = ['x', 'y', 'z'][ext.indexOf(Math.max(...ext))]
  return { min, max, extents: ext, longestAxis: axis }
}

/**
 * Average a per-cell value into `bins` equal-width bins along the axis.
 *
 * Equal width, not equal count: a residual or a flame front lives in a narrow
 * band, and equal-count bins would stretch that band over a tenth of the domain.
 */
function binProfile({ coords, values, bins = 100 }) {
  const n = Math.min(coords.length, values.length)
  if (!n) return { ok: false, error: 'no cells to bin' }
  let lo = Infinity
  let hi = -Infinity
  for (let i = 0; i < n; i += 1) {
    const c = coords[i]
    if (!Number.isFinite(c)) continue
    if (c < lo) lo = c
    if (c > hi) hi = c
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { ok: false, error: 'the cells have no finite coordinates' }
  const count = Math.max(2, Math.min(Number(bins) || 100, 2000))
  // The bin centres sit ON the data range, one bin per cell when the counts
  // match: spanning [lo, hi] instead would put the first and last cell on a bin
  // edge and hand the inner cells an uneven share of the bins.
  const width = count > 1 && hi > lo ? (hi - lo) / (count - 1) : 1
  const acc = Array.from({ length: count }, () => ({ n: 0, sum: 0, min: Infinity, max: -Infinity }))
  for (let i = 0; i < n; i += 1) {
    const c = coords[i]
    const v = values[i]
    if (!Number.isFinite(c) || !Number.isFinite(v)) continue
    const k = Math.min(count - 1, Math.max(0, Math.round((c - lo) / width)))
    const b = acc[k]
    b.n += 1
    b.sum += v
    if (v < b.min) b.min = v
    if (v > b.max) b.max = v
  }
  const pos = []
  const mean = []
  const min = []
  const max = []
  const counts = []
  for (let k = 0; k < count; k += 1) {
    const b = acc[k]
    pos.push(lo + k * width)
    counts.push(b.n)
    mean.push(b.n ? b.sum / b.n : null)
    min.push(b.n ? b.min : null)
    max.push(b.n ? b.max : null)
  }
  return { ok: true, bins: count, from: lo - width / 2, to: hi + width / 2, width, pos, mean, min, max, counts, filled: acc.filter((b) => b.n).length }
}

/** The scalar per cell: the magnitude of a vector field, or one component. */
function cellValues(values, component) {
  if (!Array.isArray(values) || !values.length) return null
  const first = values[0]
  if (typeof first === 'number') return values
  if (Array.isArray(first)) {
    const comp = String(component || 'magnitude').toLowerCase()
    if (comp === 'magnitude' || comp === '') return values.map((v) => Math.hypot(v[0] || 0, v[1] || 0, v[2] || 0))
    const i = AXIS_INDEX[comp] ?? (Number.isFinite(Number(comp)) ? Number(comp) : null)
    if (i === null || i === undefined) return null
    return values.map((v) => v[i])
  }
  return null
}

/**
 * The profile of one field at one written time.
 *
 * `time` may be omitted: the latest written time that carries the field wins,
 * which is what "give me the current curve" means in practice.
 */
export function fieldProfile(caseDir, { field, time = null, region = '', axis = 'auto', bins, component = 'magnitude', processors = null } = {}) {
  if (!field) return { ok: false, error: 'field is required' }
  // A decomposed case keeps the field under processor<N>/<time>/, and the mesh
  // under constant/polyMesh, so the reader has to be told which ranks to read.
  const procs = processors === null ? processorIds(caseDir) : processors
  const read = readInternalValues(caseDir, { field, time, region, processors: procs })
  if (!read.ok) return read
  let usedAxis = String(axis || 'auto').toLowerCase()
  if (usedAxis === 'auto') {
    const ext = meshExtents(caseDir, region)
    if (!ext) return { ok: false, error: 'cannot pick an axis automatically: the mesh geometry is not readable — pass axis: "x", "y" or "z"' }
    usedAxis = ext.longestAxis
  }
  const centers = cellAxisCentres(caseDir, region, usedAxis)
  if (!centers.ok) return centers
  const values = cellValues(read.values, component)
  if (!values) return { ok: false, error: `cannot read ${read.kind || 'field'} ${field} as scalars — pass component: x|y|z|magnitude` }
  // One bin per cell by default. `cells/8` used to smear exactly the feature a
  // profile is asked about — a 0.2 mm dip in a 35 mm flame was spread over 0.9 mm
  // bins and read as "no effect". The cap keeps a million-cell case readable.
  const cellCount = values.length
  const auto = bins === undefined || bins === null ? Math.max(10, Math.min(200, cellCount)) : bins
  const prof = binProfile({ coords: centers.coords, values, bins: auto })
  if (!prof.ok) return prof
  const perBin = prof.bins ? cellCount / prof.bins : null
  return {
    ok: true,
    field,
    region: region || null,
    time: read.time,
    component: read.kind === 'vector' ? String(component) : null,
    axis: usedAxis,
    cells: Math.min(read.values.length, centers.cells),
    // What the curve averages away: a bin wider than a few cells hides any
    // structure of one or two cells, and the caller should know that before
    // concluding "no effect".
    binResolution: perBin === null ? null : Number(perBin.toFixed(2)),
    ...(perBin && perBin > 4
      ? { binNote: `each bin averages about ${perBin.toFixed(0)} cells (bin width ${prof.width.toPrecision(3)}) — features thinner than that are invisible; pass bins: ${Math.min(200, cellCount)} for one bin per cell.` }
      : {}),
    source: read.source,
    ...prof,
  }
}

/**
 * Two written times of the same field, on the same bins.
 *
 * The report answers "did it move": the position of the peak, how far it went,
 * and how much the curve changed (RMS over the bins both times fill). That is
 * the check that a settled-looking transient needs.
 */
export function compareProfiles(a, b) {
  if (!a || !a.ok || !b || !b.ok) return { ok: false, error: 'both profiles must be readable' }
  const n = Math.min(a.mean.length, b.mean.length)
  let sum = 0
  let k = 0
  let peakA = null
  let peakB = null
  for (let i = 0; i < n; i += 1) {
    const va = a.mean[i]
    const vb = b.mean[i]
    if (va !== null && vb !== null) {
      sum += (vb - va) * (vb - va)
      k += 1
    }
    if (va !== null && (peakA === null || va > a.mean[peakA])) peakA = i
    if (vb !== null && (peakB === null || vb > b.mean[peakB])) peakB = i
  }
  const rms = k ? Math.sqrt(sum / k) : null
  const from = peakA === null ? null : a.pos[peakA]
  const to = peakB === null ? null : b.pos[peakB]
  return {
    ok: true,
    binsCompared: k,
    rms,
    peak: { from, to, shift: from !== null && to !== null ? to - from : null },
    times: { from: a.time, to: b.time },
  }
}
