// Interface geometry: two patches of a conjugate-heat-transfer case are supposed
// to cover the same surface with opposite normals. A 201-vs-200 face count is
// invisible in checkMesh and only shows up as a late heat-flux error, so this
// module compares the faces themselves: centres, areas and normals.
//
// Pure geometry: the caller supplies the face records, which keeps the matching
// testable without a mesh on disk.

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/**
 * Face centres, areas and unit normals for one polyMesh patch.
 * `patch` is `{startFace, nFaces}` from parseBoundaryPatches.
 */
export function patchFaceGeometry(geom, patch) {
  const out = []
  if (!geom || !patch || !Number.isFinite(patch.startFace) || !Number.isFinite(patch.nFaces)) return out
  for (let i = patch.startFace; i < patch.startFace + patch.nFaces; i += 1) {
    const face = geom.faces[i]
    if (!face || face.length < 3) continue
    let cx = 0
    let cy = 0
    let cz = 0
    let ax = 0
    let ay = 0
    let az = 0
    for (let k = 0; k < face.length; k += 1) {
      const p = geom.points[face[k]]
      const q = geom.points[face[(k + 1) % face.length]]
      if (!p || !q) continue
      cx += p[0]
      cy += p[1]
      cz += p[2]
      ax += p[1] * q[2] - p[2] * q[1]
      ay += p[2] * q[0] - p[0] * q[2]
      az += p[0] * q[1] - p[1] * q[0]
    }
    const n = face.length
    ax *= 0.5
    ay *= 0.5
    az *= 0.5
    const area = Math.hypot(ax, ay, az)
    out.push({
      index: i,
      center: [cx / n, cy / n, cz / n],
      area,
      normal: area > 0 ? [ax / area, ay / area, az / area] : [0, 0, 0],
    })
  }
  return out
}

function bbox(centers) {
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  for (const c of centers) {
    for (let k = 0; k < 3; k += 1) {
      if (c[k] < lo[k]) lo[k] = c[k]
      if (c[k] > hi[k]) hi[k] = c[k]
    }
  }
  return { lo, hi, diag: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) }
}

/**
 * For every A face: the nearest B face, plus every B within `tolerance`.
 * A uniform grid keeps a 45k-face CHT interface out of the O(n*m) trap; the
 * cell size is at least the tolerance, so one ring of bins contains every
 * candidate within tolerance.
 */
function matchFaces(aFaces, bFaces, { tolerance }) {
  const nA = aFaces.length
  const nB = bFaces.length
  if (!nA || !nB) return { nA, nB, nearest: [], touchA: [], touchB: [], unmatchedA: 0, unmatchedB: 0, maxGap: null, matchedGaps: [], faceSize: null }
  const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : 1e-12
  const nearest = new Array(nA).fill(null)
  const touchA = new Array(nA).fill(0)
  const touchB = new Array(nB).fill(0)
  // A 45k-face interface is 2e9 pairs; a small one is cheaper brute-forced, and
  // brute force also settles the corner case of a single face, where a grid has
  // no extent to size its cells from.
  if (nA * nB <= 1_000_000) {
    for (let i = 0; i < nA; i += 1) {
      let best = -1
      let bestDist = Infinity
      for (let j = 0; j < nB; j += 1) {
        const d = dist(aFaces[i].center, bFaces[j].center)
        if (d < bestDist) {
          bestDist = d
          best = j
        }
        if (d <= tol) {
          touchA[i] += 1
          touchB[j] += 1
        }
      }
      nearest[i] = best < 0 ? null : { j: best, distance: bestDist }
    }
  } else {
    const box = bbox([...aFaces, ...bFaces].map((f) => f.center))
    const cell = Math.max(tol, box.diag / 256, 1e-12)
    const grid = new Map()
    const key = (x, y, z) => x + ',' + y + ',' + z
    for (let j = 0; j < nB; j += 1) {
      const c = bFaces[j].center
      const k = key(Math.floor(c[0] / cell), Math.floor(c[1] / cell), Math.floor(c[2] / cell))
      if (!grid.has(k)) grid.set(k, [])
      grid.get(k).push(j)
    }
    const maxRing = 4
    for (let i = 0; i < nA; i += 1) {
      const c = aFaces[i].center
      const ix = Math.floor(c[0] / cell)
      const iy = Math.floor(c[1] / cell)
      const iz = Math.floor(c[2] / cell)
      let best = -1
      let bestDist = Infinity
      for (let r = 0; r <= maxRing; r += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          for (let dy = -r; dy <= r; dy += 1) {
            for (let dz = -r; dz <= r; dz += 1) {
              if (r > 0 && Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== r) continue
              const list = grid.get(key(ix + dx, iy + dy, iz + dz))
              if (!list) continue
              for (const j of list) {
                const d = dist(c, bFaces[j].center)
                if (d < bestDist) {
                  bestDist = d
                  best = j
                }
                if (d <= tol) {
                  touchA[i] += 1
                  touchB[j] += 1
                }
              }
            }
          }
        }
        // After ring 1, no unvisited bin can be closer than (r-1)*cell.
        if (r >= 1 && bestDist <= (r - 1) * cell) break
      }
      nearest[i] = best < 0 ? null : { j: best, distance: bestDist }
    }
  }
  const matchedGaps = []
  for (let i = 0; i < nA; i += 1) {
    const n = nearest[i]
    if (n && touchA[i] > 0) matchedGaps.push(n.distance)
  }
  const gaps = nearest.filter(Boolean).map((n) => n.distance)
  const maxGap = gaps.length ? gaps.reduce((m, d) => (d > m ? d : m), -Infinity) : null
  const unmatchedA = touchA.filter((n) => n === 0).length
  const unmatchedB = touchB.filter((n) => n === 0).length
  const areaA = aFaces.reduce((s, f) => s + f.area, 0)
  const faceSize = Math.sqrt(areaA / nA)
  return { nA, nB, nearest, touchA, touchB, unmatchedA, unmatchedB, maxGap, matchedGaps, faceSize }
}

function quantile(values, q) {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]
}

/**
 * Compare the two patch surfaces. `tolerance` is a match radius in metres;
 * the default is half a mean A-face size, which accepts a non-conformal
 * 1:2 interface while still reporting its gap and its mapping.
 */
export function checkInterface(aFaces, bFaces, { tolerance } = {}) {
  if (!aFaces || !bFaces || !aFaces.length || !bFaces.length) {
    return { ok: false, error: 'both patches need at least one readable face' }
  }
  const areaA = aFaces.reduce((s, f) => s + f.area, 0)
  const areaB = bFaces.reduce((s, f) => s + f.area, 0)
  const faceSizeA = Math.sqrt(areaA / aFaces.length)
  const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : 0.5 * faceSizeA
  const m = matchFaces(aFaces, bFaces, { tolerance: tol })
  const sharedB = m.touchB.filter((n) => n > 1).length
  const multiA = m.touchA.filter((n) => n > 1).length
  const complete = m.unmatchedA === 0 && m.unmatchedB === 0
  const oneToOne = complete && m.nA === m.nB && sharedB === 0 && multiA === 0
  const mapping = oneToOne ? 'one-to-one' : complete ? 'nearest' : 'incomplete'
  const dots = []
  for (let i = 0; i < m.nA; i += 1) {
    const n = m.nearest[i]
    if (n && m.touchA[i] > 0) dots.push(dot(aFaces[i].normal, bFaces[n.j].normal))
  }
  const normalDotMean = dots.length ? dots.reduce((s, d) => s + d, 0) / dots.length : null
  const normalDotMin = dots.length ? dots.reduce((m, d) => (d < m ? d : m), Infinity) : null
  const normalDotMax = dots.length ? dots.reduce((m, d) => (d > m ? d : m), -Infinity) : null
  const oppositeFraction = dots.length ? dots.filter((d) => d < -0.9).length / dots.length : null
  const areaRatio = areaA > 0 ? areaB / areaA : null
  const areaMismatch = Math.abs(areaB - areaA) / Math.max(areaA, areaB, 1e-300)
  const meanGap = m.matchedGaps.length ? m.matchedGaps.reduce((s, d) => s + d, 0) / m.matchedGaps.length : null
  const p95Gap = quantile(m.matchedGaps, 0.95)
  const normalsOpposite = normalDotMean != null && normalDotMean < -0.99
  const gapWarn = m.maxGap != null && faceSizeA > 0 && m.maxGap > 0.1 * faceSizeA
  let verdict = 'ok'
  if (!complete || areaMismatch > 0.05) verdict = 'fail'
  else if (!oneToOne || !normalsOpposite || areaMismatch > 0.01 || gapWarn) verdict = 'warn'
  const findings = [
    `face count: ${m.nA} vs ${m.nB}`,
    `mapping: ${mapping}${m.nA !== m.nB ? ' (face counts differ)' : ''}`,
    `max gap: ${m.maxGap == null ? 'not found' : m.maxGap.toExponential(3) + ' m'} (tolerance ${tol.toExponential(3)} m)`,
    `mean normal dot: ${normalDotMean == null ? 'n/a' : normalDotMean.toFixed(4)} (opposite is -1)`,
    `area: ${areaA.toExponential(4)} vs ${areaB.toExponential(4)} m^2 (${(areaMismatch * 100).toFixed(2)}% mismatch)`,
  ]
  if (m.unmatchedA) findings.push(`${m.unmatchedA} face(s) of A have no B face within tolerance`)
  if (m.unmatchedB) findings.push(`${m.unmatchedB} face(s) of B are unused`)
  if (sharedB) findings.push(`${sharedB} B face(s) are shared by more than one A face`)
  if (multiA) findings.push(`${multiA} A face(s) see more than one B face (mapping)`)
  return {
    ok: true,
    nFacesA: m.nA,
    nFacesB: m.nB,
    matchedA: m.nA - m.unmatchedA,
    unmatchedA: m.unmatchedA,
    unmatchedB: m.unmatchedB,
    sharedB,
    multiA,
    complete,
    oneToOne,
    mapping,
    maxGap: m.maxGap,
    meanGap,
    p95Gap,
    tolerance: tol,
    faceSizeA,
    normalDotMean,
    normalDotMin,
    normalDotMax,
    oppositeFraction,
    areaA,
    areaB,
    areaRatio,
    areaMismatch,
    faceCountMismatch: m.nA !== m.nB,
    verdict,
    findings,
    message: verdict === 'ok'
      ? 'one-to-one, opposite normals and matching area'
      : verdict === 'warn'
        ? 'the interface is usable only with a mapping or deserves a second look (see findings)'
        : 'the interface does not match (see findings); a late heat-flux error is likely',
  }
}
