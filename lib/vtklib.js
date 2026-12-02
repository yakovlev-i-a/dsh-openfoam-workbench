// VTK export: run foamToVTK and turn its log into a time -> file map.
//
// The reason this module exists at all is the naming: foamToVTK names its files by
// a numeric index by default (`case_500.vtk` for t = 0.5 s, on one build, and
// something else after a restart), which is exactly how a session compared two
// pictures from different times without noticing. With `-useTimeName` the file
// carries the time; the log carries the same answer for the builds that have no
// such flag, because it prints every file it writes under its `Time:` line.
import { statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'

/** `Time: 0.5` blocks, each with the internal file and the patch files it wrote. */
export function parseVtkLog(text) {
  const times = []
  let cur = null
  for (const line of String(text || '').split('\n')) {
    const header = /^Time:\s*(\S+)\s*$/.exec(line)
    if (header) {
      cur = { time: header[1], timeValue: Number(header[1]), internal: null, patches: [] }
      times.push(cur)
      continue
    }
    if (!cur) continue
    const internal = /^\s*Internal\s*:\s*"([^"]+)"/.exec(line)
    if (internal) {
      cur.internal = internal[1]
      continue
    }
    // org writes `Patch     : "…/VTK/inlet/inlet_0.vtk"`; com writes
    // `Boundary  : "VTK/<case>_500/boundary/inlet.vtp"` — the keyword differs,
    // and com's paths are relative to the case.
    const patch = /^\s*(?:Patch|Boundary)\s*:\s*"([^"]+)"/.exec(line)
    if (patch) {
      cur.patches.push({ patch: patchNameOf(patch[1]), file: patch[1] })
    }
  }
  return times
}

/** The patch a VTK path belongs to: `.../VTK/<patch>/<name>_<index>.vtk`. */
export function patchNameOf(file) {
  const text = String(file)
  // org: VTK/<patch>/<name>_<index>.vtk
  const org = /[\\/]VTK[\\/]([^\\/]+)[\\/][^\\/]+\.(?:vtk|vtu|vtp)$/i.exec(text)
  if (org) return org[1]
  // com: VTK/<case>_<index>/boundary/<patch>.vtp — the patch is the file name
  return basename(text).replace(/\.(?:vtk|vtu|vtp|vtm)$/i, '')
}

/** True when the file really is on disk with a non-zero size. */
export function wasWritten(file) {
  try {
    return statSync(file).size > 0
  } catch {
    return false
  }
}

/** The time a written file belongs to, when the name carries it. */
export function timeOfVtkFile(file) {
  const m = /_(-?[0-9][0-9eE.+-]*)\.vtk$/i.exec(basename(String(file)))
  return m ? m[1] : null
}

/** argv for one conversion. `fields` becomes one `(a b)` argument, never shell text. */
export function vtkArgv({
  region = '',
  fields = [],
  times = '',
  latestTime = false,
  useTimeName = false,
  noZero = false,
  noInternal = false,
  ascii = false,
  parallel = null,
  nprocs = 1,
} = {}) {
  const argv = []
  if (parallel && nprocs > 1) argv.push('mpirun', '-np', String(nprocs))
  argv.push('foamToVTK')
  if (parallel && nprocs > 1) argv.push('-parallel')
  if (region) argv.push('-region', String(region))
  if (asList(fields).length) argv.push('-fields', `(${asList(fields).join(' ')})`)
  if (times) argv.push('-time', String(times))
  if (latestTime) argv.push('-latestTime')
  if (useTimeName) argv.push('-useTimeName')
  if (noZero) argv.push('-noZero')
  if (noInternal) argv.push('-noInternal')
  if (ascii) argv.push('-ascii')
  return argv
}

function asList(v) {
  if (Array.isArray(v)) return v.map(String).filter(Boolean)
  if (typeof v === 'string' && v.trim()) return v.trim().split(/[\s,]+/).filter(Boolean)
  return []
}

/**
 * The map a reader actually needs: one row per time with the file that holds the
 * internal field (what a picture is made from) and the patch files beside it.
 */
export function timeMap(entries, caseDir = '') {
  const abs = (f) => (caseDir && !isAbsolute(f) ? join(caseDir, f) : f)
  return (entries || []).map((e) => ({
    time: e.time,
    ...(Number.isFinite(e.timeValue) ? { timeValue: e.timeValue } : {}),
    file: e.internal ? basename(e.internal) : null,
    ...(e.internal ? { path: abs(e.internal) } : {}),
    patches: (e.patches || []).length,
  }))
}

/**
 * What a conversion really achieved. `foamToVTK` exits 0 after printing every
 * path even when the case directory is read-only, so the exit code alone must
 * never be reported as success.
 */
export function conversionVerdict({ exitCode, files = 0, written = 0 } = {}) {
  if (exitCode !== 0) return { ok: false, kind: 'exit' }
  if (!files) return { ok: false, kind: 'nothing-listed' }
  if (!written) return { ok: false, kind: 'not-written' }
  if (written < files) return { ok: false, kind: 'partial' }
  return { ok: true, kind: 'ok' }
}
