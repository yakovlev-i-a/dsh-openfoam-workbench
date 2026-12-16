// A restart is a state snapshot: take the fields written at one time of a case,
// put them into a fresh case as 0/, point controlDict startTime at it, and keep
// the provenance. The one thing that makes it a case and not a copy is the
// bookkeeping: the time directory of a decomposed run is not a starting point,
// the 0/ of the new case is.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { caseRegions } from './of-case.js'
import { recordCaseBlock } from './journal.js'

const TIME_DIR = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/
const SKIP = /^(processor\d+|\.openfoam-runs|\.openfoam-changes|VTK|vtk|dynamicCode|postProcessing)$/

function readTextOrNull(p) {
  try { return readFileSync(p, 'utf8') } catch { return null }
}

/** Written times that carry field data (a multi-region time holds region dirs). */
export function writtenTimes(caseDir, regions = []) {
  const times = []
  let entries = []
  try { entries = readdirSync(caseDir, { withFileTypes: true }) } catch { return times }
  for (const e of entries) {
    if (!e.isDirectory() || !TIME_DIR.test(e.name) || e.name === '0') continue
    const dir = join(caseDir, e.name)
    let has = false
    if (regions.length) has = regions.some((r) => existsSync(join(dir, r)))
    else {
      try { has = readdirSync(dir, { withFileTypes: true }).some((x) => x.isFile()) } catch { has = false }
    }
    if (has) times.push(e.name)
  }
  return times.sort((a, b) => Number(a) - Number(b))
}

function skipStringsOnly(text, i) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (text.startsWith('//', i)) { const nl = text.indexOf('\n', i); i = nl < 0 ? text.length : nl + 1; continue }
    if (text.startsWith('/*', i)) { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; continue }
    return i
  }
}

function scanBlock(text, open) {
  let depth = 0
  let i = open
  while (i < text.length) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '/') { const nl = text.indexOf('\n', i); i = nl < 0 ? text.length : nl + 1; continue }
    if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; continue }
    if (c === '"') {
      let j = i + 1
      while (j < text.length) { if (text[j] === '\\') { j += 2; continue } if (text[j] === '"') { j += 1; break } j += 1 }
      i = j
      continue
    }
    if (c === '{') depth += 1
    else if (c === '}') { depth -= 1; if (depth === 0) return i }
    i += 1
  }
  return -1
}

/** Find `boundaryField { ... <patch> { ... } }` and return the patch block span. */
function findPatchBlock(text, patch) {
  const bf = /\bboundaryField\b/.exec(text)
  if (!bf) return null
  let i = skipStringsOnly(text, bf.index + 'boundaryField'.length)
  if (text[i] !== '{') return null
  const open = i
  const close = scanBlock(text, open)
  if (close < 0) return null
  let k = skipStringsOnly(text, open + 1)
  while (k < close) {
    let name
    let j = k
    if (text[j] === '"') {
      let q = j + 1
      while (q < close) { if (text[q] === '\\') { q += 2; continue } if (text[q] === '"') break; q += 1 }
      name = text.slice(j + 1, q)
      j = q + 1
    } else if (text[j] === '#') {
      const nl = text.indexOf('\n', j)
      k = nl < 0 ? close : skipStringsOnly(text, nl + 1)
      continue
    } else {
      while (j < close && !/[\s{;()]/.test(text[j])) j += 1
      name = text.slice(k, j)
    }
    let p = skipStringsOnly(text, j)
    if (text[p] === '{') {
      const end = scanBlock(text, p)
      if (end < 0) return null
      if (name === patch) return { open: p, close: end, name }
      k = skipStringsOnly(text, end + 1)
      continue
    }
    // A list entry like `symmF ( ... )` or a plain `value ...;`: skip to its end.
    let depthP = 0
    let depthB = 0
    while (p < close) {
      const c = text[p]
      if (c === '/' && text[p + 1] === '/') { const nl = text.indexOf('\n', p); p = nl < 0 ? close : nl + 1; continue }
      if (c === '/' && text[p + 1] === '*') { const end = text.indexOf('*/', p + 2); p = end < 0 ? close : end + 2; continue }
      if (c === '"') {
        let q = p + 1
        while (q < close) { if (text[q] === '\\') { q += 2; continue } if (text[q] === '"') { q += 1; break } q += 1 }
        p = q
        continue
      }
      if (c === '(') depthP += 1
      else if (c === ')') depthP -= 1
      else if (c === '{') depthB += 1
      else if (c === '}') { if (depthB === 0) break; depthB -= 1 }
      else if (c === ';' && depthP === 0 && depthB === 0) { p += 1; break }
      p += 1
    }
    k = skipStringsOnly(text, p)
  }
  return null
}

/**
 * Rewrite the boundary condition of one patch: the type word (and, when given,
 * the `value` entry) — other keys of the block stay as they are.
 */
export function patchBcText(text, patch, { type, value } = {}) {
  const span = findPatchBlock(text, patch)
  if (!span) return { ok: false, error: `patch ${patch} not found in boundaryField` }
  if (!type || /\s/.test(String(type))) return { ok: false, error: 'type must be one word' }
  const inner = text.slice(span.open + 1, span.close)
  const typeRe = /\btype\s+([^;]+);/
  const tm = typeRe.exec(inner)
  let next = inner
  let typeFrom = null
  if (tm) {
    typeFrom = tm[1].trim()
    next = inner.replace(typeRe, `type ${type};`)
  } else {
    next = `\n        type ${type};\n    ` + inner
  }
  let valueFrom = undefined
  const valueRe = /\bvalue\s+([^;]+);/
  if (value !== undefined && value !== null) {
    const vm = valueRe.exec(next)
    if (vm) {
      valueFrom = vm[1].trim()
      next = next.replace(valueRe, `value ${value};`)
    } else {
      // insert before the closing brace, at the indentation of the type line
      const tIdx = next.search(/\btype\s+/)
      const lineStart = tIdx < 0 ? 0 : next.lastIndexOf('\n', tIdx) + 1
      const indent = (next.slice(lineStart, lineStart + 200).match(/^[ \t]*/) || [''])[0] || '        '
      const trimmedEnd = next.replace(/\s*$/, '')
      next = trimmedEnd + `\n${indent}value ${value};\n`
    }
  }
  return {
    ok: true,
    text: text.slice(0, span.open + 1) + next + text.slice(span.close),
    patch,
    type: { from: typeFrom, to: type },
    ...(value !== undefined && value !== null ? { value: { from: valueFrom ?? null, to: value } } : {}),
  }
}

/** Replace the top-level startTime entry, or insert one before endTime. */
function setStartTimeText(text, time) {
  const re = /^([ \t]*startTime[ \t]+)([^;]*)(;)/m
  const m = re.exec(text)
  if (m) {
    const from = m[2].trim()
    return { ok: true, text: text.replace(re, `$1${time}$3`), from, to: time, inserted: false }
  }
  const insert = `startTime   ${time};\n`
  const et = /^([ \t]*endTime[ \t]+)/m.exec(text)
  if (et) return { ok: true, text: text.slice(0, et.index) + insert + text.slice(et.index), from: null, to: time, inserted: true }
  return { ok: true, text: text.replace(/\s*$/, '\n') + insert, from: null, to: time, inserted: true }
}

function listFieldFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((x) => x.isFile()).map((x) => x.name)
  } catch { return [] }
}

/**
 * Snapshot `src` at `time` into a new case `dst`.
 *
 * @param {{src:string, dst:string, time?:string, regions?:string[], bc?:object[], force?:boolean, note?:string, series?:string}} args
 */
export function restartCase({ src, dst, time = 'latest', regions = null, bc = [], force = false, note = null, series = null }) {
  if (!existsSync(src)) return { ok: false, error: 'source case not found: ' + src }
  const allRegions = caseRegions(src)
  const multi = allRegions.length > 0
  let wanted = allRegions
  if (Array.isArray(regions) && regions.length) {
    wanted = regions.map(String)
    const unknown = wanted.filter((r) => !allRegions.includes(r))
    if (unknown.length) return { ok: false, error: `unknown region(s): ${unknown.join(', ')}`, regions: allRegions }
    if (!multi) wanted = []
  }
  const times = writtenTimes(src, allRegions)
  let t
  if (time === 'latest' || time === undefined || time === null || time === '') t = times[times.length - 1]
  else t = String(time)
  if (!t) return { ok: false, error: 'no written time directories in ' + src, hint: 'write a time step first, or pass time explicitly' }
  if (!times.includes(t)) {
    return { ok: false, error: `time ${t} is not a written time of ${basename(src)}`, available: times.slice(-12), hint: 'available times: ' + (times.slice(-12).join(', ') || 'none') }
  }
  if (existsSync(dst)) {
    if (!force) return { ok: false, error: 'destination exists: ' + dst, hint: 'pass force: true to reuse the directory (existing files are overwritten)' }
  }
  const timeDir = join(src, t)

  // Validate and prepare boundary-condition edits against the source text before
  // touching the destination.
  const bcPlan = []
  for (const change of Array.isArray(bc) ? bc : []) {
    if (!change || !change.field || !change.patch || !change.type) {
      return { ok: false, error: 'each bc change needs field, patch and type' }
    }
    let candidates
    if (multi) {
      const pool = change.region ? [String(change.region)] : wanted
      candidates = pool.map((r) => ({
        region: r,
        src: existsSync(join(timeDir, r, change.field)) ? join(timeDir, r, change.field) : join(src, '0', r, change.field),
        dst: join(dst, '0', r, change.field),
      }))
    } else {
      candidates = [{ region: null, src: existsSync(join(timeDir, change.field)) ? join(timeDir, change.field) : join(src, '0', change.field), dst: join(dst, '0', change.field) }]
    }
    const hit = candidates.find((c) => existsSync(c.src))
    if (!hit) return { ok: false, error: `bc change target not found: ${change.region ? change.region + '/' : ''}${change.field}`, hint: 'the field must exist in 0/ or at time ' + t }
    const text = readTextOrNull(hit.src)
    if (text === null) return { ok: false, error: 'cannot read ' + hit.src }
    const edited = patchBcText(text, change.patch, { type: change.type, value: change.value })
    if (!edited.ok) return { ok: false, error: `${change.region ? change.region + '/' : ''}${change.field}: ${edited.error}` }
    bcPlan.push({ dst: hit.dst, text: edited.text, region: hit.region, field: change.field, ...edited })
  }

  // 1) copy the skeleton of the case (dictionaries, mesh, files), no time dirs
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const name = entry.name
    if (SKIP.test(name)) continue
    if (TIME_DIR.test(name)) continue
    if (/^(log|log\.|no[hH]up)/i.test(name)) continue
    if (/\.(log|foam)$/i.test(name)) continue
    cpSync(join(src, name), join(dst, name), { recursive: true, force: true })
  }

  // 2) put the fields of the chosen time into 0/ (region by region) and, when
  // the time carries a mesh (AMR), use that mesh as the case mesh.
  const missingRegions = []
  let meshFromTime = false
  const copyMesh = (from) => {
    const to = multi ? null : join(dst, 'constant', 'polyMesh')
    if (to) { rmSync(to, { recursive: true, force: true }); cpSync(from, to, { recursive: true, force: true }) }
  }
  const copiedFields = []
  if (multi) {
    for (const region of wanted) {
      const rt = join(timeDir, region)
      const outRegion = join(dst, '0', region)
      mkdirSync(outRegion, { recursive: true })
      if (existsSync(rt)) {
        const mesh = join(rt, 'polyMesh')
        if (existsSync(mesh) && statSync(mesh).isDirectory()) {
          const target = join(dst, 'constant', region, 'polyMesh')
          rmSync(target, { recursive: true, force: true })
          cpSync(mesh, target, { recursive: true, force: true })
          meshFromTime = true
        }
        for (const f of listFieldFiles(rt)) {
          cpSync(join(rt, f), join(outRegion, f), { force: true })
          copiedFields.push(`${region}/${f}`)
        }
      } else {
        // The region has no state at this time: keep its initial field, say so.
        const initial = join(src, '0', region)
        for (const f of listFieldFiles(initial)) {
          if (!existsSync(join(outRegion, f))) cpSync(join(initial, f), join(outRegion, f), { force: true })
        }
        missingRegions.push(region)
      }
    }
    // Regions not selected keep their initial 0/<region> (the case must stay whole).
    for (const region of allRegions) {
      if (wanted.includes(region)) continue
      const initial = join(src, '0', region)
      for (const f of listFieldFiles(initial)) {
        mkdirSync(join(dst, '0', region), { recursive: true })
        cpSync(join(initial, f), join(dst, '0', region, f), { force: true })
      }
    }
  } else {
    const mesh = join(timeDir, 'polyMesh')
    if (existsSync(mesh) && statSync(mesh).isDirectory()) {
      copyMesh(mesh)
      meshFromTime = true
    }
    mkdirSync(join(dst, '0'), { recursive: true })
    for (const f of listFieldFiles(timeDir)) {
      cpSync(join(timeDir, f), join(dst, '0', f), { force: true })
      copiedFields.push(f)
    }
  }
  if (!copiedFields.length) {
    rmSync(dst, { recursive: true, force: true })
    return { ok: false, error: `time ${t} carries no field files`, hint: 'the time directory is empty or has only subdirectories' }
  }

  // 3) startTime = the chosen time
  const ctrlPath = join(dst, 'system', 'controlDict')
  const ctrl = readTextOrNull(ctrlPath)
  let startTime = null
  if (ctrl === null) {
    return { ok: true, src, dst, time: t, startTime: null, copiedFields, meshFromTime, missingRegions, bcChanges: [], warning: 'system/controlDict not found in the source: startTime was not set' }
  }
  const st = setStartTimeText(ctrl, t)
  writeFileSync(ctrlPath, st.text)
  startTime = { from: st.from, to: st.to, inserted: st.inserted }

  // 4) apply the boundary edits planned above
  const bcChanges = []
  for (const plan of bcPlan) {
    mkdirSync(join(plan.dst, '..'), { recursive: true })
    writeFileSync(plan.dst, plan.text)
    bcChanges.push({ region: plan.region, field: plan.field, patch: plan.patch, type: plan.type, ...(plan.value ? { value: plan.value } : {}) })
  }

  // 5) provenance in cases/CASES.md (only when the destination is a case of a workspace)
  let provenance = null
  try {
    provenance = recordCaseBlock(dst, {
      origin: `restart from ${basename(src)} at t=${t} (openfoam_case_restart)`,
      purpose: note || 'no purpose recorded',
      series: series || undefined,
    })
  } catch { /* provenance is best effort, never a failed restart */ }

  const warnings = []
  if (missingRegions.length) warnings.push(`region(s) with no state at t=${t} kept their initial 0/ fields: ${missingRegions.join(', ')}`)
  return {
    ok: true,
    src,
    dst,
    time: t,
    times: times.slice(-12),
    regions: multi ? wanted : [],
    copiedFields,
    meshFromTime,
    missingRegions,
    startTime,
    bcChanges,
    ...(provenance ? { provenance: { file: provenance.file, section: provenance.section } } : {}),
    ...(warnings.length ? { warnings } : {}),
    hint: 'openfoam_check on the new case, then openfoam_run_solver_async from the new 0/',
  }
}
