// Field-level edits that do not fit a dictionary scalar: the internalField of a
// field (uniform, or a nonuniform list assigned per connected mesh component)
// and the boundary condition of one patch (type and value, the rest of the
// block kept — a nonuniform value list must survive a type change).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cellCount, fieldClass, parseInternalField } from './fields.js'
import { appendCaseEntry } from './journal.js'
import { readMeshGeometry } from './flowcheck.js'
import { patchBcText } from './restart.js'

const NUM_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g

function readTextOrNull(p) {
  try { return readFileSync(p, 'utf8') } catch { return null }
}

function fmt(v) {
  const n = Number(v)
  return Number.isFinite(n) ? String(n) : String(v)
}

/** The 0/ field file of a field (0/<region>/<field> for a multi-region case). */
function zeroFieldPath(caseDir, field, region = '') {
  return region ? join(caseDir, '0', region, field) : join(caseDir, '0', field)
}

function loadField(caseDir, field, region = '') {
  const path = zeroFieldPath(caseDir, field, region)
  const text = readTextOrNull(path)
  if (text === null) {
    return {
      ok: false,
      error: `field file not found: 0/${region ? region + '/' : ''}${field}`,
      hint: existsSync(join(caseDir, '0.orig')) ? 'this case has 0.orig/; edit the field there or copy it into 0/ first' : 'check the field name with openfoam_inspect_case',
    }
  }
  const cls = fieldClass(text)
  return { ok: true, path, text, cls: cls.cls, component: cls.component || 1 }
}

function writeWithBackup(path, text) {
  const old = readTextOrNull(path)
  if (old !== null) {
    try { writeFileSync(path + '.bak', old) } catch { /* a read-only .bak is not a reason to lose the edit log */ }
  }
  writeFileSync(path, text)
}

function listOf(text) {
  if (!text || text.indexOf('\u0000') >= 0) return []
  const open = text.indexOf('(')
  if (open < 0) return []
  const close = text.indexOf(')', open)
  const body = close < 0 ? text.slice(open + 1) : text.slice(open + 1, close)
  return (body.match(/\d+/g) || []).map(Number)
}

function meshDirOf(caseDir, region = '') {
  const bases = region
    ? [join(caseDir, 'constant', region, 'polyMesh'), join(caseDir, 'constant', 'polyMesh')]
    : [join(caseDir, 'constant', 'polyMesh')]
  return bases.find((b) => existsSync(join(b, 'owner'))) || null
}

/**
 * Connected components of the cell graph (cells joined by an interior face).
 * Components are ordered by size, largest first; equal sizes keep the order of
 * their smallest cell index, so the assignment is deterministic.
 */
export function meshComponents(caseDir, region = '') {
  const base = meshDirOf(caseDir, region)
  if (!base) return { ok: false, error: `polyMesh/owner not found${region ? ` (region ${region})` : ''}`, hint: 'this edit needs an ascii mesh with owner/neighbour' }
  const owners = listOf(readTextOrNull(join(base, 'owner')))
  const neighbours = listOf(readTextOrNull(join(base, 'neighbour')))
  if (!owners.length) return { ok: false, error: 'polyMesh/owner is binary, empty or unreadable (only ascii meshes are supported)', hint: 'convert with `foamFormatConvert` or run the edit on a serial ascii case' }
  const fromHeader = cellCount(caseDir, { region })
  const nCells = fromHeader || (Math.max(...owners, ...neighbours, 0) + 1)
  if (!nCells || nCells > 5_000_000) return { ok: false, error: `unreasonable cell count ${nCells} for ${base}` }
  const parent = new Int32Array(nCells)
  for (let i = 0; i < nCells; i += 1) parent[i] = i
  const find = (a) => {
    let x = a
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] }
    return x
  }
  for (let f = 0; f < neighbours.length; f += 1) {
    const o = owners[f]
    const n = neighbours[f]
    if (o === undefined || n === undefined || o >= nCells || n >= nCells) continue
    const ao = find(o)
    const an = find(n)
    if (ao !== an) parent[an] = ao
  }
  const groups = new Map()
  for (let c = 0; c < nCells; c += 1) {
    const r = find(c)
    let g = groups.get(r)
    if (!g) { g = { cells: [], minCell: c, size: 0 }; groups.set(r, g) }
    g.cells.push(c)
    g.size += 1
  }
  const list = [...groups.values()].sort((a, b) => b.size - a.size || a.minCell - b.minCell)

  // Cell centres (mean of the cell's vertices) and a component centre: the
  // reader recognises which component is which ball/region from the centroid.
  const centres = new Float64Array(nCells * 3).fill(NaN)
  const geom = readMeshGeometry(caseDir, region)
  if (geom) {
    const perCell = new Map()
    const touch = (cell, face) => {
      let s = perCell.get(cell)
      if (!s) { s = new Set(); perCell.set(cell, s) }
      for (const p of geom.faces[face] || []) s.add(p)
    }
    for (let f = 0; f < geom.faces.length; f += 1) {
      if (owners[f] !== undefined) touch(owners[f], f)
      if (f < neighbours.length) touch(neighbours[f], f)
    }
    for (const [cell, set] of perCell) {
      if (cell >= nCells || !set.size) continue
      let x = 0
      let y = 0
      let z = 0
      for (const p of set) {
        const pt = geom.points[p] || [0, 0, 0]
        x += pt[0]; y += pt[1]; z += pt[2]
      }
      centres[cell * 3] = x / set.size
      centres[cell * 3 + 1] = y / set.size
      centres[cell * 3 + 2] = z / set.size
    }
  }
  const components = list.map((g, id) => {
    let x = 0; let y = 0; let z = 0; let n = 0
    for (const c of g.cells) {
      if (Number.isFinite(centres[c * 3])) { x += centres[c * 3]; y += centres[c * 3 + 1]; z += centres[c * 3 + 2]; n += 1 }
    }
    return {
      id,
      cells: g.size,
      ...(n ? { centre: [Number((x / n).toFixed(6)), Number((y / n).toFixed(6)), Number((z / n).toFixed(6))] } : {}),
    }
  })
  const labels = new Int32Array(nCells)
  list.forEach((g, id) => { for (const c of g.cells) labels[c] = id })
  return { ok: true, nCells, components, labels }
}

/** Where the internalField entry ends, respecting comments and parentheses. */
function internalFieldEnd(text, from) {
  let depth = 0
  let i = from
  while (i < text.length) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '/') { const nl = text.indexOf('\n', i); i = nl < 0 ? text.length : nl + 1; continue }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 2; continue }
    if (c === '"') {
      let j = i + 1
      while (j < text.length) { if (text[j] === '\\') { j += 2; continue } if (text[j] === '"') { j += 1; break } j += 1 }
      i = j
      continue
    }
    if (c === '(') depth += 1
    else if (c === ')') depth -= 1
    else if (c === ';' && depth === 0) return i
    i += 1
  }
  return -1
}

function replaceInternalField(text, expr) {
  const m = /\binternalField\b/.exec(text)
  if (!m) return { ok: false, error: 'the field file has no internalField entry' }
  const end = internalFieldEnd(text, m.index + m[0].length)
  if (end < 0) return { ok: false, error: 'unterminated internalField entry' }
  return { ok: true, text: text.slice(0, m.index) + 'internalField ' + expr + ';' + text.slice(end + 1) }
}

/** nonuniform list body for one flat value array. */
function nonuniformText(flat, component) {
  const n = Math.round(flat.length / component)
  if (component === 1) {
    return `nonuniform List<scalar>\n${n}\n(\n${flat.map(fmt).join('\n')}\n)`
  }
  if (component === 3) {
    const rows = []
    for (let i = 0; i < n; i += 1) rows.push(`(${fmt(flat[i * 3])} ${fmt(flat[i * 3 + 1])} ${fmt(flat[i * 3 + 2])})`)
    return `nonuniform List<vector>\n${n}\n(\n${rows.join('\n')}\n)`
  }
  return null
}

function describeOld(text) {
  const p = parseInternalField(text)
  if (p.error) return { text: p.error }
  if (p.kind === 'uniform') return { kind: 'uniform', value: p.values.length === 1 ? p.values[0] : p.values.slice() }
  const lo = Math.min(...p.values)
  const hi = Math.max(...p.values)
  return { kind: 'nonuniform', count: p.count, min: lo, max: hi }
}

/** Set internalField to `uniform <value>` (scalar or "(x y z)"). */
export function setFieldUniform(caseDir, { field, region = '', value }) {
  const load = loadField(caseDir, field, region)
  if (!load.ok) return load
  const v = String(value == null ? '' : value).trim()
  const nums = (v.match(NUM_RE) || []).map(Number)
  const want = load.component
  if (!nums.length || nums.some((x) => !Number.isFinite(x))) return { ok: false, error: `cannot parse value "${v}"` }
  if (nums.length !== want) return { ok: false, error: `${field} is a ${want}-component field; the value has ${nums.length} number(s)` }
  const expr = `uniform ${v}`
  const edited = replaceInternalField(load.text, expr)
  if (!edited.ok) return edited
  writeWithBackup(load.path, edited.text)
  try { appendCaseEntry(caseDir, [`openfoam_field_edit: 0/${region ? region + '/' : ''}${field} internalField -> ${expr}`]) } catch {}
  return { ok: true, field, region: region || null, path: load.path, action: 'uniform', from: describeOld(load.text), to: { kind: 'uniform', value: nums.length === 1 ? nums[0] : nums } }
}

/**
 * Write a nonuniform internalField with one value per connected mesh component.
 * `values[i]` is the value of component i (ordered by cell count, largest
 * first; ties by smallest cell index — the reply carries each size and centre).
 */
export function setFieldByComponent(caseDir, { field, region = '', values }) {
  const load = loadField(caseDir, field, region)
  if (!load.ok) return load
  if (!Array.isArray(values) || !values.length) return { ok: false, error: 'values must list one value per connected component' }
  const comp = meshComponents(caseDir, region)
  if (!comp.ok) return comp
  if (values.length !== comp.components.length) {
    return {
      ok: false,
      error: `the mesh has ${comp.components.length} connected component(s) but ${values.length} value(s) were given`,
      components: comp.components,
      hint: 'pass one value per component; components are ordered by cell count, largest first',
    }
  }
  const want = load.component
  const flat = []
  for (const raw of values) {
    if (want === 1) {
      const n = Number(raw)
      if (!Number.isFinite(n)) return { ok: false, error: `component value "${String(raw)}" is not a number` }
      flat.push(n)
    } else if (want === 3) {
      const tup = Array.isArray(raw) ? raw.map(Number) : null
      if (!tup || tup.length !== 3 || tup.some((x) => !Number.isFinite(x))) return { ok: false, error: `component value for a vector field must be [x, y, z] (got ${JSON.stringify(raw)})` }
      flat.push(...tup)
    } else {
      return { ok: false, error: `${field} has ${want} components; byComponent supports scalar and vector fields` }
    }
  }
  const perCell = []
  for (let c = 0; c < comp.nCells; c += 1) {
    const v = values[comp.labels[c]]
    if (want === 1) perCell.push(Number(v))
    else perCell.push(...v.map(Number))
  }
  const list = nonuniformText(perCell, want)
  if (!list) return { ok: false, error: `cannot write a nonuniform list for ${want} components` }
  const edited = replaceInternalField(load.text, list)
  if (!edited.ok) return edited
  writeWithBackup(load.path, edited.text)
  const summary = `${comp.components.length} component(s) [${comp.components.map((c) => c.cells).join(', ')} cells] -> ${JSON.stringify(values)}`
  try { appendCaseEntry(caseDir, [`openfoam_field_edit: 0/${region ? region + '/' : ''}${field} internalField byComponent ${summary}`]) } catch {}
  return {
    ok: true,
    field,
    region: region || null,
    path: load.path,
    action: 'byComponent',
    nCells: comp.nCells,
    components: comp.components,
    values: values.map((v) => (Array.isArray(v) ? v.map(Number) : Number(v))),
    from: describeOld(load.text),
  }
}

/**
 * Change one patch boundary condition: the `type` (and `value` when given).
 * Every other entry of the patch block — a nonuniform value list, Tnbr,
 * kappaMethod — is kept as it was.
 */
export function setFieldPatchBc(caseDir, { field, region = '', patch, type, value }) {
  const load = loadField(caseDir, field, region)
  if (!load.ok) return load
  const edited = patchBcText(load.text, patch, { type: String(type), ...(value !== undefined && value !== null ? { value: String(value) } : {}) })
  if (!edited.ok) return { ok: false, error: `0/${region ? region + '/' : ''}${field}: ${edited.error}` }
  writeWithBackup(load.path, edited.text)
  const what = `${edited.type.from ?? '(none)'} -> ${edited.type.to}${edited.value ? `, value ${String(edited.value.from ?? '(none)')} -> ${String(edited.value.to)}` : ''}`
  try { appendCaseEntry(caseDir, [`openfoam_field_edit: 0/${region ? region + '/' : ''}${field} patch ${patch}: ${what}`]) } catch {}
  return {
    ok: true,
    field,
    region: region || null,
    path: load.path,
    action: 'patch',
    patch,
    type: edited.type,
    ...(edited.value ? { value: edited.value } : {}),
  }
}

/** Which fields a case has in 0/ (or 0/<region>/), for a helpful error. */
export function zeroFieldsOf(caseDir, region = '') {
  const dir = region ? join(caseDir, '0', region) : join(caseDir, '0')
  try { return readdirSync(dir).filter((n) => !n.startsWith('.')) } catch { return [] }
}
