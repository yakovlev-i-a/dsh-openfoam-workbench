import { existsSync, readdirSync } from 'node:fs'
import { basename, extname, isAbsolute, join } from 'node:path'
import { readText, resolveCase, resolveCaseInfo, resolveSource, caseLookupHint } from './runtime.js'
import { classifySolver } from './knowledge.js'
import { caseRegions, regionFiles, regionGroups, regionSolvers, zeroDirName, zeroDirOf } from './of-case.js'
import { parseBoundaryPatches } from './of-engine.js'

export function caseProbeFacts(cfg, args) {
  const requested = (args && (args.case_path || args.casePath)) || ''
  const cd = resolveCase(cfg, requested)
  if (!cd || !existsSync(cd)) {
    return { ok: false, error: 'case not found: ' + cd + caseLookupHint(cfg), hint: 'pass case_path (alias: casePath) — a directory inside the session workspace or an absolute path' }
  }
  const resolved = resolveCaseInfo(cfg, requested)
  const facts = { case_path: requested, resolvedFrom: resolved.resolvedFrom, solver: null, governing: null, compressible: null, phases: null, turbulence: null, dimensions_xyz: null, patches: [], fields_in_0: [], extras: {} }
  const cdText = readText(join(cd, 'system/controlDict'))
  if (cdText) {
    const m = cdText.match(/^\s*(?:application|solver)\s+(\w+)\s*;/m)
    if (m) {
      facts.solver = m[1]
      const cls = classifySolver(m[1])
      facts.governing = cls.governing
      facts.compressible = cls.compressible
      facts.phases = cls.phases
    }
    const lm = cdText.match(/libs\s*\(([^)]+)\)/)
    if (lm) facts.extras.libs = lm[1].trim()
  }
  for (const tf of ['constant/momentumTransport', 'constant/turbulenceProperties']) {
    const tp = readText(join(cd, tf))
    if (!tp) continue
    const mm = tp.match(/RAS\s*\{[^}]*model\s+(\w+)/) || tp.match(/LES\s*\{[^}]*model\s+(\w+)/) || tp.match(/(?:RASModel|LESModel|model)\s+(\w+)/)
    if (mm) { facts.turbulence = mm[1]; break }
    if (/simulationType\s+laminar/.test(tp)) { facts.turbulence = 'laminar'; break }
  }
  const bm = readText(join(cd, 'system/blockMeshDict'))
  if (bm) {
    const verts = [...bm.matchAll(/\(([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\)/g)].slice(0, 8).map((m) => m.slice(1, 4).map(Number))
    if (verts.length >= 8) {
      const xs = verts.map((v) => v[0]), ys = verts.map((v) => v[1]), zs = verts.map((v) => v[2])
      facts.dimensions_xyz = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), Math.max(...zs) - Math.min(...zs)].map((x) => +x.toFixed(6))
    }
  }
  try {
    const zeroDir = zeroDirOf(cd)
    facts.fields_in_0 = zeroDir ? readdirSync(zeroDir).filter((n) => !n.startsWith('.')) : []
    if (zeroDir) facts.fields_from = zeroDirName(cd)
    // patch names come from the mesh, not from a field file: a case whose
    // initial fields live in 0_orig/ still has a boundary file.
    const bndText = readText(join(cd, 'constant', 'polyMesh', 'boundary'))
    if (bndText) facts.patches = parseBoundaryPatches(bndText).slice(0, 60).map((p) => p.name)
    for (const fn of facts.fields_in_0.slice(0, 4)) {
      const txt = zeroDir ? readText(join(zeroDir, fn)) : null
      if (!txt) continue
      const bf = txt.match(/boundaryField\s*\{([\s\S]*?)\n\}/)
      if (bf) {
        const patches = [...bf[1].matchAll(/^\s*(\w+)\s*\n?\s*\{/gm)].map((m) => m[1])
        if (patches.length > facts.patches.length) facts.patches = patches
      }
    }
  } catch {}
  const regions = caseRegions(cd)
  if (regions.length) {
    const solvers = regionSolvers(cd)
    facts.multiRegion = true
    facts.regions = regions
    facts.region_solvers = solvers
    facts.region_groups = regionGroups(cd)
    facts.region_facts = regions.map((r) => {
      const f = regionFiles(cd, r)
      const bnd = readText(join(cd, 'constant', r, 'polyMesh', 'boundary'))
      const patches = bnd ? parseBoundaryPatches(bnd).slice(0, 60).map((p) => p.name) : []
      return { region: r, solver: solvers[r] || null, fields: f.fields, patches }
    })
    facts.fields_in_0 = [...new Set(facts.region_facts.flatMap((d) => d.fields))].sort()
    facts.patches = []
    facts.region_governing = regions.map((r) => ({ region: r, solver: solvers[r] || null, ...classifySolver(solvers[r] || '') }))
    if (facts.region_governing.some((g) => g.compressible === true)) facts.compressible = true
  }
  const tp = readText(join(cd, 'constant/transportProperties')) || readText(join(cd, 'constant/physicalProperties'))
  if (tp) {
    const ex = {}
    for (const k of ['nu', 'rho', 'mu', 'sigma']) {
      const mm = tp.match(new RegExp(`\\b${k}\\s+\\[[^\\]]+\\]\\s+([-\\d.eE+]+)`))
      if (mm) ex[k] = Number(mm[1])
    }
    if (Object.keys(ex).length) facts.extras.transport = ex
  }
  return { ok: true, ...facts }
}
