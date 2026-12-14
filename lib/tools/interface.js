// openfoam_interface_check: a CHT interface can pass checkMesh on both regions and
// still be wrong, because the two patches are checked separately. The failure shows
// up later as a heat-flux mismatch (one real session: 201 vs 200 faces). This tool
// compares the patches themselves: face count, area, normals and centre gap.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { caseRegions } from '../of-case.js'
import { parseBoundaryPatches } from '../of-engine.js'
import { readMeshGeometry } from '../flowcheck.js'
import { checkInterface, patchFaceGeometry } from '../interface.js'
import { readText, resolveCase } from '../runtime.js'

const fmt = (v, digits = 6) => (Number.isFinite(v) ? Number(v).toPrecision(digits) : 'n/a')

function boundaryPath(dir, region) {
  return region
    ? join(dir, 'constant', region, 'polyMesh', 'boundary')
    : join(dir, 'constant', 'polyMesh', 'boundary')
}

function patchesOf(dir, region) {
  const text = readText(boundaryPath(dir, region))
  return text ? parseBoundaryPatches(text) : []
}

function pairNames(dir, regionA, regionB) {
  const patchesA = patchesOf(dir, regionA)
  const patchesB = patchesOf(dir, regionB)
  const namesA = patchesA.map((p) => p.name)
  const namesB = patchesB.map((p) => p.name)
  const pairs = []
  const expectedA = regionA && regionB ? `${regionB}_to_${regionA}` : ''
  const expectedB = regionA && regionB ? `${regionA}_to_${regionB}` : ''
  if (expectedA && expectedB && namesA.includes(expectedA) && namesB.includes(expectedB)) pairs.push([expectedA, expectedB])
  for (const name of namesA) {
    const m = /^(.+)_to_(.+)$/.exec(name)
    if (!m) continue
    const other = `${m[2]}_to_${m[1]}`
    if (namesB.includes(other)) pairs.push([name, other])
  }
  if (!pairs.length && regionA === regionB) {
    for (const [x, y] of [['interfaceA', 'interfaceB'], ['interfaceB', 'interfaceA'], ['interface_a', 'interface_b'], ['interface_b', 'interface_a']]) {
      if (namesA.includes(x) && namesB.includes(y)) pairs.push([x, y])
    }
  }
  return { patchesA, patchesB, namesA, namesB, pairs: [...new Map(pairs.map((p) => [p.join('|'), p])).values()] }
}

function resolveTargets(dir, args) {
  const regions = caseRegions(dir)
  let regionA = args.regionA || ''
  let regionB = args.regionB || ''
  if (!regionA && !regionB) {
    if (regions.length === 2) [regionA, regionB] = regions
    else if (regions.length === 1) regionA = regionB = regions[0]
    else if (regions.length > 2) {
      return { ok: false, error: `the case has ${regions.length} regions; name regionA and regionB`, available: { regions } }
    }
  } else if (regionA && !regionB) {
    regionB = regions.length === 2 && regions.includes(regionA) ? regions.find((r) => r !== regionA) : regionA
  } else if (!regionA && regionB) {
    regionA = regions.length === 2 && regions.includes(regionB) ? regions.find((r) => r !== regionB) : regionB
  }
  const found = pairNames(dir, regionA, regionB)
  if (!found.patchesA.length) {
    return { ok: false, error: `no readable constant/${regionA || ''}polyMesh/boundary`, available: { regions } }
  }
  if (!found.patchesB.length) {
    return { ok: false, error: `no readable constant/${regionB || ''}polyMesh/boundary`, available: { regions } }
  }
  let patchA = args.patchA || ''
  let patchB = args.patchB || ''
  if (!patchA && !patchB) {
    if (found.pairs.length === 1) [patchA, patchB] = found.pairs[0]
    else if (found.pairs.length > 1) {
      return {
        ok: false,
        error: `several interface pairs found: ${found.pairs.map((p) => p.join(' <-> ')).join(', ')}; pass patchA and patchB`,
        available: { regions, patchesA: found.namesA, patchesB: found.namesB },
      }
    } else {
      return {
        ok: false,
        error: 'no interface pair detected; pass patchA and patchB',
        hint: 'CHT patches are usually <otherRegion>_to_<thisRegion>',
        available: { regions, patchesA: found.namesA, patchesB: found.namesB },
      }
    }
  } else if (patchA && !patchB) {
    const m = /^(.+)_to_(.+)$/.exec(patchA)
    const guess = m ? `${m[2]}_to_${m[1]}` : patchA
    if (found.namesB.includes(guess)) patchB = guess
    else {
      return { ok: false, error: `patchB not given and "${guess}" is not a patch of ${regionB || 'the root mesh'}`, available: { patchesA: found.namesA, patchesB: found.namesB } }
    }
  } else if (!patchA && patchB) {
    const m = /^(.+)_to_(.+)$/.exec(patchB)
    const guess = m ? `${m[2]}_to_${m[1]}` : patchB
    if (found.namesA.includes(guess)) patchA = guess
    else {
      return { ok: false, error: `patchA not given and "${guess}" is not a patch of ${regionA || 'the root mesh'}`, available: { patchesA: found.namesA, patchesB: found.namesB } }
    }
  }
  if (!found.namesA.includes(patchA)) {
    return { ok: false, error: `patchA "${patchA}" is not a patch of ${regionA || 'the root mesh'}`, available: { regions, patchesA: found.namesA, patchesB: found.namesB } }
  }
  if (!found.namesB.includes(patchB)) {
    return { ok: false, error: `patchB "${patchB}" is not a patch of ${regionB || 'the root mesh'}`, available: { regions, patchesA: found.namesA, patchesB: found.namesB } }
  }
  return { ok: true, regions, regionA, regionB, patchesA: found.patchesA, patchesB: found.patchesB, patchA, patchB }
}

export default function interfaceTools({ cfg }) {
  return [
    {
      name: 'openfoam_interface_check',
      description: 'Compare the two sides of a conjugate-heat-transfer interface: face count, areas, normals and centre gaps. Auto-detects a two-region case and its <other>_to_<this> patch pair; a matched 201-vs-200 face count is reported as a mapping, not hidden. Read-only; ASCII polyMesh points/faces only.',
      parameters: {
        type: 'object',
        properties: {
          casePath: { type: 'string', description: 'Case directory (relative to the session workspace).' },
          regionA: { type: 'string', description: 'First region; inferred from regionSolvers when omitted.' },
          regionB: { type: 'string', description: 'Second region; inferred when omitted.' },
          patchA: { type: 'string', description: 'Patch on regionA; inferred from the A_to_B/B_to_A names when omitted.' },
          patchB: { type: 'string', description: 'Patch on regionB; inferred when omitted.' },
          tolerance: { type: 'number', description: 'Match radius in metres. Default: half a mean A-face size, which accepts non-conformal 1:2 interfaces but reports the gap.' },
        },
        required: ['casePath'],
      },
      output: {
        schema: { type: 'object' },
        render: (_a, v) => {
          if (!v) return [{ type: 'text', text: 'openfoam_interface_check: no result' }]
          if (!v.ok) return [{ type: 'text', text: 'openfoam_interface_check failed: ' + String(v.error || 'unknown error') }]
          const lines = [
            `${v.regionA || '(root)'}:${v.patchA} <-> ${v.regionB || '(root)'}:${v.patchB}`,
            `faces: ${v.nFacesA} vs ${v.nFacesB}; mapping: ${v.mapping}; verdict: ${String(v.verdict || '?').toUpperCase()}`,
            `max gap: ${fmt(v.maxGap)} m (tolerance ${fmt(v.tolerance)} m); mean normal dot: ${fmt(v.normalDotMean)} (opposite is -1)`,
            `area: ${fmt(v.areaA)} vs ${fmt(v.areaB)} m^2 (${Number.isFinite(v.areaMismatch) ? (v.areaMismatch * 100).toFixed(2) : '?'}% mismatch)`,
            ...(Array.isArray(v.findings) ? v.findings : []),
          ]
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      timeoutMs: 120000,
      isConcurrencySafe: () => true,
      execute: async (args) => {
        const dir = resolveCase(cfg, args.casePath)
        if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir }
        const targets = resolveTargets(dir, args)
        if (!targets.ok) return targets
        const geomA = readMeshGeometry(dir, targets.regionA)
        const geomB = readMeshGeometry(dir, targets.regionB)
        if (!geomA) {
          return { ...targets, ok: false, error: `cannot read ASCII points/faces of region ${targets.regionA || '(root)'}`, hint: 'the interface check needs constant/<region>/polyMesh/points and faces; convert a binary mesh first' }
        }
        if (!geomB) {
          return { ...targets, ok: false, error: `cannot read ASCII points/faces of region ${targets.regionB || '(root)'}`, hint: 'the interface check needs constant/<region>/polyMesh/points and faces; convert a binary mesh first' }
        }
        const pa = targets.patchesA.find((p) => p.name === targets.patchA)
        const pb = targets.patchesB.find((p) => p.name === targets.patchB)
        const aFaces = patchFaceGeometry(geomA, pa)
        const bFaces = patchFaceGeometry(geomB, pb)
        if (!aFaces.length) return { ok: false, error: `patch ${targets.patchA} has no readable faces` }
        if (!bFaces.length) return { ok: false, error: `patch ${targets.patchB} has no readable faces` }
        const c = checkInterface(aFaces, bFaces, { tolerance: args.tolerance })
        if (!c.ok) return c
        return {
          ok: true,
          tool: 'openfoam_interface_check',
          case: dir,
          regionA: targets.regionA,
          regionB: targets.regionB,
          patchA: targets.patchA,
          patchB: targets.patchB,
          facesReadA: aFaces.length,
          facesReadB: bFaces.length,
          ...c,
          hint: c.verdict === 'ok'
            ? undefined
            : 'a non-conformal interface needs a mapped/AMI boundary; a conformal one should have equal face counts and zero gap',
        }
      },
    },
  ]
}
