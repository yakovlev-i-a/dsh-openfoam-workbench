// dsh-openfoam-doctor engine: an OpenFOAM dictionary parser plus the checks
// that catch the failures which do not announce themselves.
//
// The OpenFOAM dict format is not JSON and not YAML: C-style /* */ and //
// comments, nested braces, bare tokens as values, quoted keys like
// "(U|k|epsilon)", and a banner header of escaped backslashes. A generic
// parser either chokes on the banner or silently drops entries, so this one
// strips comments first, then walks braces while tracking a key stack.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { caseRegions, regionSolvers, strayFoamFiles } from './of-case.js'
import { classifySolver } from './knowledge.js'
import { emptyAxisFromMesh, patchNormal } from './flowcheck.js'

// Read a small text file, or null when it is missing, binary or too large. Used for
// artifacts the checks only need to search (polyMesh/cellZones is binary in a
// binary-format case, and silently skipping is the honest answer there).
function readTextIfSmall(file, maxBytes = 4 * 1024 * 1024) {
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size > maxBytes) return null
    const buf = readFileSync(file)
    if (buf.includes(0)) return null
    return buf.toString('utf8')
  } catch {
    return null
  }
}

// =====================================================================
// Dictionary parsing
// =====================================================================

// Remove block and line comments without touching strings or the banner.
// (The banner contains escaped backslashes, so a naive strip would eat it.)
function stripComments(text) {
  let out = ''
  let i = 0
  let inString = false
  while (i < text.length) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === '\\' && i + 1 < text.length) {
        out += text[i + 1]
        i += 2
        continue
      }
      if (c === '"') inString = false
      i++
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      i++
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
      out += ' '
      continue
    }
    if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i)
      i = end === -1 ? text.length : end
      out += '\n'
      continue
    }
    out += c
    i++
  }
  return out
}

/**
 * Parse an OpenFOAM dictionary into a nested plain object.
 * Values stay strings (OpenFOAM values are tokens, not JSON scalars); lists
 * become arrays of strings; sub-dictionaries become objects.
 */
export function parseDict(text) {
  const src = stripComments(text)
  const root = {}
  // stack of {obj, key} where key is the dictionary a `{` opened under
  const stack = [{ obj: root, key: null }]
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '{') {
      // open a sub-dict under the last seen key of the current object
      const top = stack.at(-1)
      const lastKey = top.key
      if (lastKey === null) {
        // the FoamFile header block: capture nothing, push a scratch object
        stack.push({ obj: {}, key: null })
        i++
        continue
      }
      const child = {}
      top.obj[lastKey] = child
      stack.push({ obj: child, key: null })
      i++
      continue
    }
    if (c === '}') {
      if (stack.length > 1) stack.pop()
      i++
      continue
    }
    if (c === ';') {
      i++
      continue
    }
    if (/\s/.test(c)) {
      i++
      continue
    }
    // read a token: quoted key, or bare run up to whitespace/;{}
    let token = ''
    if (c === '"') {
      let j = i + 1
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) {
          token += src[j + 1]
          j += 2
          continue
        }
        token += src[j]
        j++
      }
      i = j + 1
    } else {
      let j = i
      while (j < src.length && !/[\s;{}]/.test(src[j])) {
        token += src[j]
        j++
      }
      i = j
    }
    if (token === '') continue
    // after a token, either `key value`, or `key {`
    const after = src.slice(i)
    const braceAfter = /^\s*\{/.test(after)
    const semiAfter = /^\s*;/.test(after)
    if (braceAfter || semiAfter) {
      // this token is a key whose value is a dict (or an empty entry)
      stack.at(-1).key = token
      if (semiAfter) {
        // `key;` with no value — record as empty so the key exists
        stack.at(-1).obj[token] = ''
        stack.at(-1).key = null
        i = after.indexOf(';') + 1 + i
      }
      continue
    }
    // A preprocessor directive takes the rest of the line and nothing else.
    // Letting the normal token loop run on swallowed the following entry: on
    // OF11's movingCone/0/p the movingWall patch and its BC vanished into the
    // include's value (452 tutorial files carry an #include at the top of a
    // sub-dict).
    if (token.startsWith('#')) {
      let j = i
      while (j < src.length && src[j] !== '\n') j++
      stack.at(-1).obj[token] = src.slice(i, j).trim()
      stack.at(-1).key = null
      i = j
      continue
    }
    // read the value token(s) up to the statement end
    let value = ''
    let j = i
    while (j < src.length) {
      // skip whitespace
      while (j < src.length && /\s/.test(src[j])) j++
      if (j >= src.length || src[j] === ';') break
      if (src[j] === '{') break // value list handled below
      // A `}` while a value is pending means the dict closed early. Breaking
      // (rather than falling into the token reader, which cannot consume it and
      // therefore never advances j) is what kept parseDict spinning forever on
      // `foo\n}` — a hang that blocks the event loop, so no timeout can fire.
      if (src[j] === '}') break
      let v = ''
      if (src[j] === '$') {
        // ${deltaT} / $FOAM_CASE: one token, or the `{` opens a bogus dict level
        let k = j + 1
        if (src[k] === '{') {
          k++
          while (k < src.length && src[k] !== '}') k++
          k++
        } else {
          while (k < src.length && /[A-Za-z0-9_]/.test(src[k])) k++
        }
        v = src.slice(j, k)
        j = k
        value = value === '' ? v : `${value} ${v}`
        continue
      }
      if (src[j] === '"') {
        let k = j + 1
        while (k < src.length && src[k] !== '"') {
          if (src[k] === '\\' && k + 1 < src.length) {
            v += src[k + 1]
            k += 2
            continue
          }
          v += src[k]
          k++
        }
        j = k + 1
      } else {
        let k = j
        while (k < src.length && !/[\s;{}]/.test(src[k])) {
          v += src[k]
          k++
        }
        // never stall: an unconsumable character must still move j forward
        if (k === j) {
          v += src[j]
          k++
        }
        j = k
      }
      value = value === '' ? v : `${value} ${v}`
    }
    const top = stack.at(-1)
    // a `( ... )` list: collect until the closing paren
    if (value.startsWith('(') && !value.endsWith(')')) {
      let raw = value
      while (j < src.length && !raw.trimEnd().endsWith(')')) {
        raw += src[j]
        j++
      }
      value = raw.trim()
      // consume the trailing ;
      while (j < src.length && src[j] !== ';') j++
    }
    top.obj[token] = value.trim()
    top.key = null
    i = j
  }
  return root
}

// =====================================================================
// Case layout discovery
// =====================================================================
const CASE_FILES = {
  control: 'system/controlDict',
  schemes: 'system/fvSchemes',
  solution: 'system/fvSolution',
  blockMesh: 'system/blockMeshDict',
  snappyMesh: 'system/snappyHexMeshDict',
  decompose: 'system/decomposeParDict',
  surfaceFeatures: 'system/surfaceFeatureExtractDict',
}

const safeRead = (p) => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/**
 * `system/fvSchemes` -> `system/<region>/fvSchemes`, `0/U` -> `0/<region>/U`,
 * when the region-prefixed file exists.
 *
 * `0/` belongs in this list: a multi-region case keeps its fields in
 * `0/<region>/`, so `readCaseDict(caseDir, '0/U', 'fluid')` without the prefix
 * silently returned `null` — which made `checkInletDirection` and
 * `checkFlatAxisVectors` report nothing on exactly the multi-region cases they
 * were written for.
 */
const REGION_ROOTS = ['system', 'constant', '0', '0.orig', '0_orig']

function regionPath(caseDir, rel, region) {
  if (!region) return rel
  const parts = String(rel).split('/')
  if (REGION_ROOTS.includes(parts[0]) && parts.length >= 2) {
    const alt = [parts[0], region, ...parts.slice(1)].join('/')
    if (existsSync(join(caseDir, alt))) return alt
  }
  return rel
}

export function readCaseDict(caseDir, rel, region = '') {
  const text = safeRead(join(caseDir, regionPath(caseDir, rel, region)))
  return text === null ? null : parseDict(text)
}

/** Numeric-looking tokens: "3000" -> 3000, "1e-07" -> 1e-7, else NaN. */
export function num(value) {
  if (value === undefined || value === null) return NaN
  const s = String(value).trim()
  if (s === '') return NaN
  const m = /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.exec(s)
  return m ? Number(s) : NaN
}

/** Time directories that are not the expected start (stray run state). */
export function strayTimeDirs(caseDir) {
  if (!existsSync(caseDir)) return []
  const out = []
  for (const e of readdirSyncSafe(caseDir)) {
    if (!/^\d+(\.\d+)?$/.test(e)) continue
    // a time dir that holds field data rather than being the uniform start
    if (e === '0' || e === 'uniform') continue
    const p = join(caseDir, e)
    try {
      if (!statSync(p).isDirectory()) continue
    } catch {
      continue
    }
    out.push(e)
  }
  return out.sort((a, b) => Number(a) - Number(b))
}

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** Which field files exist under 0/ (or the first time dir). */
export function fieldFiles(caseDir, region = '') {
  const zeroCandidates = region
    ? ['0', '0.orig', '0_orig'].map((n) => join(caseDir, n, region))
    : ['0', '0.orig', '0_orig'].map((n) => join(caseDir, n))
  const zero = zeroCandidates.find((p) => existsSync(p))
  const dir = zero ?? caseDir
  // h/alphat/pcorr are what a compressible or transient case actually carries;
  // omitting them made `checkBoundaryFields` skip those cases silently.
  return readdirSyncSafe(dir).filter((f) => /^(U|k|epsilon|p|p_rgh|T|nut|nuTilda|omega|phi|h|alphat|pcorr)$/.test(f))
}

// =====================================================================
// Checks. Each returns findings: {rule, severity, title, detail, fix}
// =====================================================================

const F = (rule, severity, title, detail, fix) => ({ rule, severity, title, detail, fix })

// Patch-field types the workbench is confident about. Anything else is reported
// as advice: the solver prints its own valid list, which is the authority.
const KNOWN_BC_TYPES = new Set([
  'fixedValue', 'fixedGradient', 'zeroGradient', 'calculated', 'mixed', 'uniformFixedValue',
  'noSlip', 'slip', 'partialSlip', 'symmetry', 'symmetryPlane', 'empty', 'wedge', 'cyclic', 'cyclicSlip',
  'inletOutlet', 'outletInlet', 'inletOutletTotalTemperature', 'pressureInletOutletVelocity',
  'pressureInletOutletParSlipVelocity', 'totalPressure', 'fixedFluxPressure', 'fixedMean',
  'waveTransmissive', 'advective', 'freestream', 'freestreamVelocity', 'freestreamPressure',
  'turbulentInlet', 'turbulentIntensityKineticEnergyInlet', 'turbulentMixingLengthDissipationRateInlet',
  'turbulentMixingLengthFrequencyInlet', 'turbulentKineticEnergy', 'turbulentOmega',
  // org-14 ships `turbulentEpsilon` as the epsilon inlet (not the com spelling).
  'turbulentEpsilon',
  'kqRWallFunction', 'kLowReWallFunction', 'epsilonWallFunction', 'omegaWallFunction',
  'nutkWallFunction', 'nutUWallFunction', 'nutLowReWallFunction', 'nutUSpaldingWallFunction',
  'v2WallFunction', 'fWallFunction',  // alphat wall functions exist only prefixed (compressible::)

  'prghPressure', 'prghTotalPressure', 'prghTotalHydrostaticPressure', 'fixedInternalValue',
  // external-radiation heat transfer on a solid wall (`externalTemperature` family).
  'externalTemperature', 'externalWallHeatFluxTemperature', 'externalCoupledTemperature',
  'extrapolatedCalculated',
  'codedFixedValue', 'codedMixed', 'timeVaryingMappedFixedValue', 'mapped', 'mappedValue',
  'interfaceCompression', 'flowRateInletVelocity', 'flowRateOutletVelocity', 'uniformInletOutlet',
  // multi-region / conjugate heat transfer
  'coupledTemperature', 'coupledPressure', 'externalWallHeatFluxTemperature', 'totalTemperature',
  'turbulentTemperatureCoupledBaffleMixed', 'turbulentTemperatureRadCoupledMixed',
  'fixedEnergy', 'gradientEnergy', 'mixedEnergy', 'mappedField', 'mappedInternalValue',
])

export function checkControlDict(caseDir, region = '') {
  const d = readCaseDict(caseDir, CASE_FILES.control)
  const out = []
  if (d === null) return [F('missing-file', 'error', 'system/controlDict not found', 'A case without controlDict cannot run.', 'Restore it from a working case or the tutorial.')]
  const schemes = readCaseDict(caseDir, CASE_FILES.schemes, region)
  const ddt = schemes?.ddtSchemes?.default ?? ''
  const isSteady = /steadyState/.test(ddt)
  const writeControl = String(d.writeControl ?? '')
  const writeInterval = String(d.writeInterval ?? '')
  const endTime = num(d.endTime)
  const deltaT = num(d.deltaT)
  const startTime = num(d.startTime)
  const stopAt = String(d.stopAt ?? '')
  const purgeWrite = num(d.purgeWrite)

  // 1. steadyState + timeStep writeInterval: writes are per iteration, so a
  //    steady case silently produces a huge number of time dirs.
  if (isSteady && writeControl === 'timeStep' && num(writeInterval) > 0 && endTime / num(writeInterval) > 20) {
    out.push(
      F(
        'steady-write-flood',
        'warn',
        `steady case writes ${Math.round(endTime / num(writeInterval))} time directories`,
        `ddtSchemes is steadyState but writeControl is timeStep with writeInterval ${writeInterval} over endTime ${endTime}. Every write becomes a time directory, so disk grows by that factor and foamToVTK/converting takes just as long.`,
        'For a steady run prefer writeControl runTime/writeInterval, or a much larger writeInterval (e.g. 500).',
      ),
    )
  }

  // 2. writeInterval not a multiple of the step: skipped writes look like lost data.
  if (writeControl === 'timeStep' && num(writeInterval) > 0 && Number.isFinite(deltaT) && deltaT > 0) {
    const perWrite = num(writeInterval)
    if (!Number.isInteger(perWrite)) {
      out.push(
        F(
          'write-interval-fractional',
          'error',
          `writeInterval ${writeInterval} is not an integer step count`,
          'writeControl timeStep interprets writeInterval as a number of time steps, so a fractional value is silently truncated and writes land where you do not expect.',
          'Use an integer number of steps.',
        ),
      )
    }
  }

  // 3. purgeWrite 0 with a long run: unbounded disk growth.
  if (purgeWrite === 0 && Number.isFinite(endTime) && endTime > 0 && num(writeInterval) > 0 && endTime / num(writeInterval) > 10) {
    out.push(
      F(
        'no-purge',
        'warn',
        'purgeWrite is 0 on a run that writes many times',
        'Nothing is ever deleted, so a long parameter sweep fills the disk. purgeWrite 2 keeps only the last two.',
        'Set purgeWrite 2 (or more) once you no longer need every step.',
      ),
    )
  }

  // 4. startTime/stopAt mismatch: restarting from the wrong time is silent.
  if (stopAt === 'endTime' && Number.isFinite(startTime) && Number.isFinite(endTime) && startTime > endTime) {
    out.push(F('start-after-end', 'error', `startTime ${startTime} is after endTime ${endTime}`, 'The solver exits immediately with nothing written.', 'Fix the times.'))
  }

  // 4b. writeInterval longer than the run: a time-based writeControl that is
  //     never reached writes nothing at all, and OpenFOAM says nothing — the run
  //     looks successful and there is no time directory to post-process.
  if (/^(adjustable)?[Rr]unTime$/.test(writeControl) && Number.isFinite(endTime) && Number.isFinite(startTime)) {
    const span = endTime - startTime
    const every = num(writeInterval)
    if (Number.isFinite(every) && every > 0 && span > 0 && every > span) {
      out.push(
        F(
          'write-never-fires',
          'warn',
          `writeControl ${writeControl} with writeInterval ${writeInterval} over a ${span} s run never writes`,
          'The first write is due at startTime + writeInterval, which is past endTime, so the run finishes with no time directory and nothing to post-process. purgeWrite and foamToVTK then act on an empty case.',
          `Set writeInterval below ${span} (e.g. ${Math.max(1, Math.round(span / 10))}).`,
        ),
      )
    }
  }

  // 5. functions referencing probeLocations on a case with no field files.
  const funcs = d.functions && typeof d.functions === 'object' ? Object.keys(d.functions) : []
  if (funcs.includes('probes')) {
    const fields = fieldFiles(caseDir)
    if (fields.length === 0) {
      out.push(
        F(
          'probes-no-fields',
          'warn',
          'controlDict defines a probes functionObject but 0/ has no field files',
          'probes reads the fields named in its `fields` entry; without them it writes empty or fails at the first write step.',
          'Ensure 0/ contains U, k, epsilon, p (or adjust the probes `fields` list).',
        ),
      )
    }
  }
  return out
}

export function checkFvSchemes(caseDir, region = '') {
  const d = readCaseDict(caseDir, CASE_FILES.schemes, region)
  const out = []
  const turbulence =
    readCaseDict(caseDir, 'constant/momentumTransport', region) ?? readCaseDict(caseDir, 'constant/turbulenceProperties', region)
  const laminar = /^laminar$/i.test(String(turbulence?.simulationType ?? ''))
  if (d === null) return [F('missing-file', 'error', `system/${region ? region + '/' : ''}fvSchemes not found`, 'The solver cannot start without numerical schemes.', 'Copy one from a tutorial and adapt it.')]
  if (!d.ddtSchemes?.default) {
    out.push(F('no-ddt', 'error', 'fvSchemes has no ddtSchemes default', 'The solver aborts with "no ddtSchemes" on the first iteration.', 'Add ddtSchemes { default steadyState; } for steady, or Euler for transient.'))
  }
  if (!d.gradSchemes?.default) {
    out.push(F('no-grad', 'error', 'fvSchemes has no gradSchemes default', 'Gradients are required by every convection term.', 'Add gradSchemes { default Gauss linear; }.'))
  }
  const div = d.divSchemes && typeof d.divSchemes === 'object' ? d.divSchemes : {}
  for (const [term, scheme] of Object.entries(div)) {
    const s = String(scheme)
    // limitedLinear k blends toward upwind with psi = clamp(2r/k, 0, 1)
    // (finiteVolume/.../limitedLinear/limitedLinear.H). k -> 0 gives psi -> 1,
    // i.e. plain linear with no limiting; k = 1 is the conservative default and
    // larger k limits harder. Warn only when the limiter is effectively off.
    const lim = /limitedLinear\s+(\S+)/.exec(s)
    const factor = lim ? num(lim[1]) : NaN
    if (Number.isFinite(factor) && factor < 0.1) {
      out.push(
        F(
          'limiter-wide-open',
          'warn',
          `${term} uses limitedLinear ${lim[1]}: the limiter is effectively off`,
          'In this scheme psi = clamp(2r/k, 0, 1), so k -> 0 approaches pure linear convection: the limiter stops blending toward upwind and scalar transport (k, epsilon, h, T) can overshoot near steep gradients, producing negative values that break the turbulence model. OpenFOAM accepts 0 < k <= 1; k = 1 is the strongest limiter of this family.',
          'Use limitedLinear 1 (the strongest allowed value) for transported scalars, or limitedLinearV 1 for velocity.',
        ),
      )
    }
    // unbounded linear advection of a transport scalar
    if (/^Gauss\s+linear\b/i.test(s) && /div\(phi,(k|epsilon|h|T)\)/.test(term)) {
      out.push(
        F(
          'unbounded-scalar-advection',
          'warn',
          `${term} uses unbounded Gauss linear`,
          'Transport scalars advected with plain Gauss linear overshoot near steep gradients, which for k/epsilon means negative values that then break the turbulence model.',
          'Prefer bounded Gauss linearUpwind grad(<field>) or a limited scheme.',
        ),
      )
    }
    // In a laminar case nuEff == nu: the term carries no eddy viscosity, so
    // there is nothing for a limiter to bound and the advice is noise.
    if (!laminar && /dev2\(T\(grad\(U\)\)\)/.test(term) && !/bounded/.test(s)) {
      // info, not warn: every stock OpenFOAM 11 tutorial ships the unbounded
      // form, so warning on it flagged the reference cases themselves. The
      // advice is still worth showing once, on skewed meshes.
      out.push(
        F(
          'unbounded-viscous',
          'info',
          `${term} is not bounded`,
          'The viscous term without `bounded` can overshoot on skewed cells, showing up as velocity spikes at the wall. OpenFOAM\'s own tutorials use the unbounded form, so this is advice, not a defect.',
          'On a skewed mesh, use bounded Gauss linear.',
        ),
      )
    }
  }
  // Compressible solvers assemble an energy flux; with sensible internal energy
  // (org `fluid` + hePsiThermo) they also need the pressure-work term. A missing
  // one kills the first time step with "Cannot find scheme for div(phi,(p|rho))".
  const control = readCaseDict(caseDir, CASE_FILES.control, '')
  // A multi-region org case names no `application`: the solver of each region
  // lives in controlDict -> regionSolvers (system/regionSolvers does not parse).
  const solverName = String(control?.solver ?? control?.application ?? (region ? regionSolvers(caseDir)[region] ?? '' : ''))
  const solverClass = classifySolver(solverName)
  const compressible = solverClass.compressible === true || /^(fluid|isothermalFluid|multicomponentFluid|shockFluid|XiFluid)$/i.test(solverName)
  if (compressible) {
    const terms = Object.keys(div)
    // hePsiThermo uses e; heRhoThermo uses h; a reacting solver advects the
    // species-weighted enthalpy group as div(phi,Yi_h) instead of div(phi,h).
    const hasE = terms.some((t) => /div\(phi,\s*e\)/.test(t))
    const hasH = terms.some((t) => /div\(phi,\s*h\)/.test(t) || /div\(phi,\s*Yi_h\)/.test(t))
    const hasK = terms.some((t) => /div\(phi,\s*K\)/.test(t))
    const hasP = terms.some((t) => /div\(phi,\(p\|rho\)\)|div\(phid,\s*p\)/.test(t))
    if (!hasE && !hasH) {
      out.push(F('no-energy-flux-scheme', 'error', 'compressible solver without an energy-flux scheme (div(phi,e), div(phi,h) or div(phi,Yi_h))', hasK ? 'The energy equation cannot be assembled, so the solver aborts before the first step.' : 'The energy equation cannot be assembled, so the solver aborts before the first step.', 'Add div(phi,e) for sensible internal energy (org), div(phi,h) for enthalpy (com), or div(phi,Yi_h) for a reacting mixture.'))
    } else if (hasE && !hasP) {
      out.push(F('no-pressure-work-scheme', 'warn', 'div(phi,e) is set but there is no div(phi,(p|rho))', 'With sensible internal energy the solver adds a pressure-work flux; without a scheme for it the first time step aborts with "Cannot find scheme for div(phi,(p|rho))".', 'Add div(phi,(p|rho)) Gauss upwind; (or use div(phi,h) with enthalpy).'))
    }
  }
  if (!d.laplacianSchemes?.default) {
    out.push(F('no-laplacian', 'error', 'fvSchemes has no laplacianSchemes default', 'Diffusion terms cannot be assembled.', 'Add laplacianSchemes { default Gauss linear corrected; }.'))
  }
  return out
}

export function checkFvSolution(caseDir, region = '') {
  const d = readCaseDict(caseDir, CASE_FILES.solution, region)
  const out = []
  if (d === null) return [F('missing-file', 'error', `system/${region ? region + '/' : ''}fvSolution not found`, 'The solver cannot start without linear solvers.', 'Copy one from a tutorial and adapt it.')]
  const blockMesh = readCaseDict(caseDir, CASE_FILES.blockMesh, region)
  // A transient case runs PIMPLE/PISO; the SIMPLE block may still exist with 0.
  // Take the correctors from the algorithm the ddt scheme implies.
  const regionSchemes = readCaseDict(caseDir, CASE_FILES.schemes, region)
  const transient = !/steadyState/.test(String(regionSchemes?.ddtSchemes?.default ?? ''))
  const algorithm = transient ? (d.PIMPLE ?? d.PISO ?? d.SIMPLE) : (d.SIMPLE ?? d.PIMPLE)
  const nNonOrtho = num(algorithm?.nNonOrthogonalCorrectors)
  const mesh = readCaseDict(caseDir, CASE_FILES.snappyMesh, region)
  // non-orthogonality comes from the mesh; snappy with high castellatin, or
  // a hand-built multi-block mesh, both raise it. `blocks ( … );` parses as a
  // STRING, and Object.keys on a string returns its indices — the old test was
  // really "the text is longer than 8 chars", so it fired on a single
  // orthogonal hex.
  const blockText = typeof blockMesh?.blocks === 'string' ? blockMesh.blocks : ''
  const blockCount = blockText ? (blockText.match(/\b(?:hex|tet|wedge|prism|splitHex|poly)\b/g) || []).length : Object.keys(blockMesh?.blocks || {}).length
  const skewLikely = Boolean(mesh?.castellatedMesh)
  if (nNonOrtho === 0 && skewLikely) {
    out.push(
      F(
        'no-nonortho-correctors',
        'warn',
        'nNonOrthogonalCorrectors is 0 on a mesh that is likely non-orthogonal',
        'On skewed cells the face-interpolation correction is what keeps the diffusion term second-order; skipping it makes SIMPLE stall at a residual plateau that looks like convergence trouble but is discretisation error.',
        'Set nNonOrthogonalCorrectors 1 (2 for strongly skewed meshes).',
      ),
    )
  }
  const solvers = d.solvers && typeof d.solvers === 'object' ? d.solvers : {}
  for (const [field, s] of Object.entries(solvers)) {
    if (!s || typeof s !== 'object') continue
    const tol = num(s.tolerance)
    const relTol = num(s.relTol)
    if (Number.isFinite(tol) && tol > 1e-3) {
      out.push(
        F(
          'loose-tolerance',
          'warn',
          `solver for ${field} has tolerance ${s.tolerance}`,
          'A loose linear tolerance leaves algebraic error in every iteration, which for pressure in SIMPLE shows up as a residual that will not drop further no matter how many iterations you run.',
          'Tighten to 1e-07 (pressure) / 1e-08 (transport fields).',
        ),
      )
    }
    if (Number.isFinite(relTol) && relTol > 0.2) {
      out.push(
        F(
          'loose-reltol',
          'warn',
          `solver for ${field} has relTol ${s.relTol}`,
          'A large relative tolerance stops the linear solve early. Steady sweeps tolerate it; transient runs do not, because the error accumulates in time.',
          'Use relTol 0 (absolute) or 0.01-0.05.',
        ),
      )
    }
  }
  // PIMPLE/pimple consistency: only transient runs need outer correctors; the
  // steady chtMultiRegionSimpleFoam tutorials use PIMPLE without them on purpose.
  if (d.PIMPLE && !d.PIMPLE.nOuterCorrectors) {
    const regionSchemes = readCaseDict(caseDir, CASE_FILES.schemes, region)
    const transient = !/steadyState/.test(String(regionSchemes?.ddtSchemes?.default ?? ''))
    if (transient) {
      out.push(F('pimple-no-outer', 'info', 'PIMPLE has no nOuterCorrectors', 'On a transient PIMPLE run the outer correctors are what re-solve pressure after the turbulence update; with one pass the run behaves like PISO with a large Courant limit and diverges instead of complaining.', 'Set nOuterCorrectors 2-3 for transient runs.'))
    }
  }
  return out
}

export function checkBlockMeshDict(caseDir, region = '') {
  const d = readCaseDict(caseDir, CASE_FILES.blockMesh, region)
  const out = []
  if (d === null) return out // many cases use snappy or an imported mesh only
  const scale = num(d.scale)
  if (Number.isFinite(scale) && scale !== 1) {
    out.push(
      F(
        'non-unit-scale',
        'info',
        `blockMeshDict scale is ${d.scale}`,
        'Every coordinate is multiplied by it, so a scale of 0.001 means your "metres" are millimetres. If you imported geometry in another unit and forgot, velocities and areas are wrong by the square of it.',
        'Keep scale 1 and convert geometry explicitly.',
      ),
    )
  }
  // Blocks share vertices, so "hexCount * 8 vs vertexCount" is not a valid check
  // (5 hex blocks legitimately list 24 shared vertices). Only the trivial
  // structural facts are worth reporting, as advice rather than an error.
  const vertices = String(d.vertices ?? '')
  const vertexCount = (vertices.match(/\(\s*[-+\d.eE]+\s+[-+\d.eE]+\s+[-+\d.eE]+\s*\)/g) || []).length
  if (vertexCount > 0 && vertexCount % 8 !== 0) {
    out.push(
      F(
        'vertex-count',
        'info',
        `blockMeshDict lists ${vertexCount} vertices, not a multiple of 8`,
        'Blocks share vertices, so this is usually fine; it only matters when a block references a label beyond the vertices list, which blockMesh reports with its own error.',
        'No action; trust blockMesh to report a truly missing vertex.',
      ),
    )
  }
  return out
}

/** Stray time directories left by a previous run inside the case. */
export function checkStrayTimes(caseDir) {
  const stray = strayTimeDirs(caseDir)
  if (stray.length === 0) return []
  // `startFrom latestTime` is a deliberate resume: those directories are the
  // restart point, not litter, so warning here is wrong.
  const startFrom = String(readCaseDict(caseDir, CASE_FILES.control)?.startFrom ?? '')
  if (/latestTime/.test(startFrom)) return []
  return [
    F(
      'stray-time-dirs',
      'warn',
      `case carries ${stray.length} time directories from an earlier run (${stray.slice(0, 6).join(', ')}${stray.length > 6 ? '…' : ''})`,
      'foamRun picks startFrom startTime/lt;startTime from controlDict, but a case littered with time dirs makes it easy to restart from the wrong one, and foamToVTK converts every directory it finds — turning a 30 s post-process into minutes.',
      'Keep the sweep results elsewhere (or archive them) and leave only 0/ and uniform/ in the working case.',
    ),
  ]
}

/**
 * The ParaView entry file, and the litter older versions left behind.
 *
 * The convention is one file named after the case directory: `findFoamFile`
 * accepts only that, and every creating path writes only that. A `case.foam` in a
 * case directory therefore comes from somewhere else — a copy of an older case, or
 * a render script written by a previous version — and ParaView will happily open
 * it, so it stays invisible until someone wonders why there are two.
 */
export function checkFoamEntry(caseDir) {
  const out = []
  const want = basename(caseDir) + '.foam'
  const strays = strayFoamFiles(caseDir)
  if (strays.length) {
    const hasWant = existsSync(join(caseDir, want))
    const listed = strays.map((f) => '`' + f + '`').join(', ')
    out.push(
      F(
        'stray-foam-file',
        'warn',
        listed + ' ' + (strays.length === 1 ? 'is' : 'are') + ' not the case entry file (the convention is `' + want + '`)',
        hasWant
          ? 'Two entry files open the same mesh in ParaView, and the stray one is the one a human is likely to click first; it also survives every copy of the case, so the confusion compounds.'
          : 'With only this file present, `openfoam_render` and `findFoamFile` see no entry file (they accept `<case-dir-name>.foam` only) and create the correct one next to it, leaving two.',
        hasWant
          ? 'Delete the stray: ' + strays.map((f) => "rm '" + f + "'").join(' && ')
          : "Rename it: mv '" + strays[0] + "' '" + want + "'",
      ),
    )
  }
  // Older builds wrote the pvpython helper into the case directory; the current
  // render keeps its script in a temp dir and never touches the case.
  let stale = []
  try {
    stale = readdirSync(caseDir).filter((f) => f === '.pv_render.py' || f.startsWith('.pv_render.'))
  } catch {}
  if (stale.length) {
    out.push(
      F(
        'stale-render-script',
        'warn',
        'the case carries a leftover render helper (' + stale.slice(0, 3).join(', ') + ')',
        'An older build of this plugin wrote its pvpython script into the case; the current one renders from a temp directory, so the file is dead weight and keeps the old entry-file name (`case.foam`) in place.',
        'Safe to delete: rm .pv_render.py (and any .pv_render.png).',
      ),
    )
  }
  return out
}

/** Boundary-condition sanity for the common fields. */
export function checkBoundaryFields(caseDir, region = '') {
  const out = []
  // A case that loads its own libraries may register a boundary type no stock
  // build has: only the loader knows, so the rule warns and does not guess.
  const ownLibs = caseLibNames(caseDir)
  const zero = [join(caseDir, '0'), join(caseDir, '0.orig'), join(caseDir, '0_orig')]
    .map((dir) => (region ? join(dir, region) : dir))
    .find((p) => existsSync(p))
  if (!zero || !existsSync(zero)) return out
  for (const field of fieldFiles(caseDir, region)) {
    const text = safeRead(join(zero, field))
    if (text === null) continue
    const d = parseDict(text)
    const bf = d.boundaryField && typeof d.boundaryField === 'object' ? d.boundaryField : {}
    const patches = Object.keys(bf)
    if (patches.length === 0) {
      out.push(F('no-boundary-field', 'error', `0/${field} declares no boundaryField`, 'The solver cannot map the initial field onto the mesh.', 'Add a boundaryField block with one entry per patch.'))
      continue
    }
    const emptyPatches = []
    for (const patch of patches) {
      const entry = bf[patch]
      const type = entry && typeof entry === 'object' ? String(entry.type ?? '') : ''
      if (field === 'p' && /fixedValue/.test(type)) {
        // An outlet fixing pressure is the standard way to set the pressure
        // level in a duct; only a *wall* doing it is the mistake, because it
        // pins the reference where the flow cannot adjust.
        const wallish = /wall|solid|building|geometry/i.test(patch)
        if (wallish) {
          out.push(
            F(
              'p-fixed-value',
              'warn',
              `0/p sets wall patch ${patch} to fixedValue`,
              'Pressure level in an incompressible closed domain is floating; fixing it at a wall pins the reference and shifts every reported pressure by a constant.',
              'Use zeroGradient on walls and fix the level at the outlet only.',
            ),
          )
        }
      }
      if (type && !type.includes('::') && !KNOWN_BC_TYPES.has(type)) {
        const custom = ownLibs.length > 0
        out.push(
          F(
            'unknown-bc-type',
            custom ? 'info' : 'warn',
            `0/${region ? region + '/' : ''}${field}: patch ${patch} uses an unknown type "${type}"`,
            custom
              ? `Not a stock type, and system/controlDict loads its own libraries (${ownLibs.slice(0, 3).join(', ')}${ownLibs.length > 3 ? ', …' : ''}) — one of them may register "${type}", which only the loader can confirm. A misspelling still aborts the run with "Unknown patchField type".`
              : `The solver builds the boundary field from this word; no stock type is named "${type}", so a misspelling aborts the run with "Unknown patchField type" and prints the valid list. Compressible variants are prefixed, e.g. compressible::alphatWallFunction.`,
            custom
              ? `No action if a loaded library registers "${type}"; otherwise compare with the valid list the solver prints.`
              : 'Compare with the valid list the solver prints, or use openfoam_find_source to check the type name.',
          ),
        )
      }
      if (field === 'U' && /empty/.test(type)) emptyPatches.push(patch)
    }
    if (field === 'U' && emptyPatches.length) {
      out.push(F('u-empty-patch', 'info', `0/U has empty patch(es): ${emptyPatches.join(', ')}`, 'Empty patches mean the case is 2D (or quasi-1D) — not a defect, but blockMesh must create the same empty patches and the flow is not 3D.', 'No action if a 2D/quasi-1D setup is intended.'))
    }
    // internalField must exist
    if (d.internalField === undefined) {
      out.push(F('no-internal-field', 'error', `0/${field} has no internalField`, 'The field cannot be initialised.', 'Add internalField uniform <value>;.'))
    }
  }
  return out
}

/**
 * Rules that need the case's own physics settings to be judged. Each one is a
 * case OpenFOAM accepts and then fails on for a reason it never names.
 */
export function checkPhysics(caseDir, region = '') {
  const out = []
  const zero = [join(caseDir, '0'), join(caseDir, '0.orig'), join(caseDir, '0_orig')]
    .map((dir) => (region ? join(dir, region) : dir))
    .find((p) => existsSync(p))
  if (!zero || !existsSync(zero)) return out
  const fields = fieldFiles(caseDir, region)
  const turbulence =
    readCaseDict(caseDir, 'constant/momentumTransport', region) ?? readCaseDict(caseDir, 'constant/turbulenceProperties', region)
  const simulationType = String(turbulence?.simulationType ?? '')
  const isLaminar = /^laminar$/i.test(simulationType)

  // 1. A wall function on a laminar case: OpenFOAM reads the patch type, not the
  //    model, so it applies a wall function that has no eddy viscosity to work
  //    with and the run either divides by zero or silently behaves as zeroGradient.
  if (isLaminar) {
    const WALL_FUNCTION = /(kqRWallFunction|epsilonWallFunction|omegaWallFunction|nutkWallFunction|nutUSpaldingWallFunction|nutLowReWallFunction|nutkAtmRoughWallFunction|alphatWallFunction)/
    for (const field of fields) {
      const text = safeRead(join(zero, field))
      if (text === null) continue
      const bf = parseDict(text)?.boundaryField
      if (!bf || typeof bf !== 'object') continue
      for (const patch of Object.keys(bf)) {
        const type = String(bf[patch]?.type ?? '')
        if (WALL_FUNCTION.test(type)) {
          out.push(
            F(
              'wall-function-on-laminar',
              'error',
              `0/${field} uses ${type} on ${patch} but the case is laminar`,
              'A wall function needs a turbulence model to produce a wall value; with simulationType laminar OpenFOAM has no nut field, so the boundary is either rejected or quietly treated as zeroGradient.',
              'Either switch to a RAS/LES model or change that patch to zeroGradient.',
            ),
          )
        }
      }
    }
  }

  // 2. Buoyancy without gravity: p_rgh means the solver subtracts rho*g*h, so a
  //    missing or dimensionally wrong constant/g gives a run with no buoyancy and
  //    no warning.
  if (fields.includes('p_rgh')) {
    const g = readCaseDict(caseDir, 'constant/g', region)
    if (g === null) {
      out.push(
        F(
          'buoyant-without-g',
          'error',
          '0/p_rgh exists but constant/g is missing',
          'The buoyant solvers build the hydrostatic part from constant/g; without it there is no body force, so the case runs and produces a purely isothermal-looking field.',
          'Add constant/g with `value (0 -9.81 0);` and `dimensions [0 1 -2 0 0 0 0];`.',
        ),
      )
    } else {
      const dims = Array.isArray(g.dimensions) ? g.dimensions.map(String) : String(g.dimensions ?? '').replace(/[[\]]/g, '').trim().split(/\s+/)
      // OpenFOAM.com accepts named dimension sets (`dimensions [acceleration];`)
      const named = dims.length === 1 && /^[A-Za-z_]\w*$/.test(dims[0])
      const ok = named || dims.join(' ') === '0 1 -2 0 0 0 0'
      if (!ok) {
        out.push(
          F(
            'buoyant-g-dimensions',
            'error',
            `constant/g dimensions are [${dims.join(' ')}], expected [0 1 -2 0 0 0 0]`,
            'The buoyant solvers dimension-check g against rho*g*h; a wrong dimension list aborts the run at the first pressure correction, far from this file.',
            'Set `dimensions [0 1 -2 0 0 0 0];`.',
          ),
        )
      }
    }
  }

  // 3. Closed domain with no pressure reference: every p patch is zeroGradient,
  //    so the pressure level is undefined and the linear solver diverges on the
  //    first correction with a matrix that is singular but not obviously so.
  //
  //    Only for an incompressible solver. With a compressible one the pressure
  //    comes from the equation of state (`rho = p/(R T)`) and is absolute, so a
  //    reference cell is not needed — `tutorials/multicomponentFluid/aachenBomb`
  //    is a closed bomb with no pRefCell and ran an error before this guard.
  const controlForP = readCaseDict(caseDir, CASE_FILES.control, '')
  const pSolverName = String(controlForP?.solver ?? controlForP?.application ?? (region ? regionSolvers(caseDir)[region] ?? '' : ''))
  const pCompressible = classifySolver(pSolverName).compressible === true ||
    /^(fluid|isothermalFluid|multicomponentFluid|shockFluid|XiFluid)$/i.test(pSolverName)
  if (!pCompressible && fields.includes('p') && !fields.includes('p_rgh')) {
    const text = safeRead(join(zero, 'p'))
    const bf = text === null ? null : parseDict(text)?.boundaryField
    const patches = bf && typeof bf === 'object' ? Object.keys(bf) : []
    // Any of these fixes the pressure level or propagates it from a known
// reference, so the domain is not closed:
const PRESSURE_BC = /fixedValue|totalPressure|waveTransmissive|fixedFluxPressure|prghPressure|advective|supersonicFreestream|pinnedValue/
const hasFixed = patches.some((patch) => PRESSURE_BC.test(String(bf[patch]?.type ?? '')))
    const solution = readCaseDict(caseDir, CASE_FILES.solution, region)
    // OpenFOAM 14 keeps `pRefCell`/`pRefValue` INSIDE the algorithm sub-dictionary
    // (`PIMPLE { pRefCell 0; }` — see tutorials/fluid/buoyantCavity), so a
    // top-level-only lookup called every closed domain an error.
    const hasRefKey = (d) =>
      d && typeof d === 'object'
        ? d.pRefCell !== undefined || d.pRefPoint !== undefined || d.pRefValue !== undefined ||
          Object.values(d).some((v) => v && typeof v === 'object' && !Array.isArray(v) && (v.pRefCell !== undefined || v.pRefPoint !== undefined || v.pRefValue !== undefined))
        : false
    const hasRef = hasRefKey(solution)
    if (patches.length > 0 && !hasFixed && !hasRef) {
      out.push(
        F(
          'closed-domain-no-pref',
          'error',
          'pressure has no fixedValue patch and fvSolution sets no pRefCell',
          `Every patch in 0/p is ${[...new Set(patches.map((patch) => String(bf[patch]?.type ?? '?')))].join('/')}, so the pressure level floats. The p matrix is singular and the first solve either diverges or returns a field offset by an arbitrary constant.`,
          'Set pRefCell 0, pRefValue 0 in fvSolution (or give one outlet a fixedValue).',
        ),
      )
    }
  }

  return out
}

/**
 * A patch key in `boundaryField` is a `wordRe`, not a literal patch name:
 * `".*"`, `"(inlet|outlet)"` and `"wall.*"` are all legal and match the real
 * patches. Judging them by string equality produces false "missing patch" and
 * "no such patch" errors on a case that runs.
 *
 * Returns null for a key this cannot judge (`#include…` directives, `$…`
 * macros), which suppresses the coverage verdict rather than guessing.
 */
/**
 * Uniform species values per patch, for a back-flow rule that must not fire on a
 * temperature-only `inletValue`. Returns `{patch: {species: value}}` using the
 * mass-fraction field files of the case, so an unrelated scalar in inletValue
 * (a pressure, a temperature) cannot be mistaken for a composition.
 */
function speciesUniformAt(caseDir, region, bfU, typeRe) {
  const out = {}
  const zero = zeroDirOf(caseDir, region)
  if (!zero) return out
  let files = []
  try { files = readdirSync(zero).filter((f) => !/\.(bak|orig|old)$/.test(f)) } catch { return out }
  const species = files.filter((f) => /^[A-Z][A-Za-z0-9]*\d$|^(Ar|He|Ne|Kr|Xe)$/.test(f))
  if (!species.length) return out
  const patches = new Set(Object.keys(bfU))
  for (const name of species) {
    const dict = readCaseDict(caseDir, '0/' + name, region)
    const bf = dict && dict.boundaryField && typeof dict.boundaryField === 'object' ? dict.boundaryField : null
    if (!bf) continue
    for (const [patch, bc] of Object.entries(bf)) {
      if (!bc || typeof bc !== 'object' || !patches.has(patch)) continue
      if (!typeRe.test(String(bc.type || ''))) continue
      // `inletOutlet` carries the injected value in inletValue, a fixedValue in value.
      const raw = bc.inletValue !== undefined ? bc.inletValue : bc.value
      const v = uniformNumber(raw)
      if (!Number.isFinite(v)) continue
      ;(out[patch] = out[patch] || {})[name] = v
    }
  }
  return out
}

function patchKeyMatcher(key) {
  const raw = String(key).replace(/^["']|["']$/g, '').trim()
  if (!raw || raw.startsWith('#') || raw.includes('$')) return null
  let re
  try { re = new RegExp('^(?:' + raw + ')$') } catch { return null }
  return (patch) => re.test(patch)
}

/**
 * Which patches the keys of one boundaryField cover, which keys match nothing,
 * and which patches nothing matches.
 */
export function patchCoverage(keys, patches) {
  const judged = []
  let unjudgeable = 0
  for (const key of keys) {
    const match = patchKeyMatcher(key)
    if (match) judged.push({ key, match })
    else unjudgeable += 1
  }
  const covered = new Map()
  for (const patch of patches) {
    const hit = judged.find((j) => j.match(patch))
    if (hit) covered.set(patch, hit.key)
  }
  return {
    covered,
    // A key that matches no patch is a typo or a stale interface name. With an
    // unjudgeable key present the coverage verdict is withheld instead.
    unmatchedKeys: judged.filter((j) => !patches.some((p) => j.match(p))).map((j) => j.key),
    missingPatches: unjudgeable ? [] : patches.filter((p) => !covered.has(p)),
    unjudgeable,
  }
}

/**
 * Multi-region trap: splitMeshRegions names interface patches
 * `<region>_to_<other>` and keeps the outer patches, while hand-written or
 * template dictionaries often still say `wall`. Compare every 0/<region>/*
 * boundaryField against the patches that region's polyMesh actually has.
 */
export function checkRegionFieldPatches(caseDir, region) {
  const out = []
  const boundaryFile = join(caseDir, 'constant', region, 'polyMesh', 'boundary')
  const boundaryText = safeRead(boundaryFile)
  if (boundaryText === null) return out
  const patchTypes = {}
  for (const m of boundaryText.matchAll(/\n    (\w+)\n    \{([\s\S]*?)\n    \}/g)) {
    const type = /\btype\s+(\w+)/.exec(m[2])
    patchTypes[m[1]] = type ? type[1] : ''
  }
  const patches = Object.keys(patchTypes).filter((n) => n !== 'FoamFile')
  if (!patches.length) return out
  const zero = join(caseDir, '0', region)
  let fields = []
  try { fields = readdirSync(zero).filter((f) => !f.startsWith('.')) } catch { return out }
  for (const field of fields) {
    const dict = readCaseDict(caseDir, `0/${region}/${field}`, region)
    if (!dict || typeof dict !== 'object') continue
    const bf = dict.boundaryField
    if (!bf || typeof bf !== 'object') continue
    const entries = Object.keys(bf).filter((k) => !k.startsWith('#'))
    const coverage = patchCoverage(entries, patches)
    const { missingPatches: missing, unmatchedKeys: extra } = coverage
    // A coupled/mapped field on a plain wall patch is the classic CHT trap: the
    // interface patch is <region>_to_<other>, and the outer wall is a real wall.
    for (const entry of entries) {
      const bcType = String(bf[entry]?.type || '')
      // The com interface type is `compressible::turbulentTemperatureCoupledBaffleMixed`,
      // so the test cannot be anchored at the start of the name.
      if (!/coupled|mapped/i.test(bcType)) continue
      // Expand the key: a regex such as ".*" applies to every patch it covers.
      const entryMatch = patchKeyMatcher(entry)
      const targets = entryMatch ? patches.filter((p) => entryMatch(p)) : []
      for (const patch of targets) {
        const patchType = patchTypes[patch]
        if (patchType && !/mapped|cyclic|nonConformal/.test(patchType)) {
          out.push(F(
            'coupled-bc-on-wall',
            'error',
            `0/${region}/${field}: ${bcType} on patch ${patch} (type ${patchType})`,
            'A coupled/mapped boundary condition needs a mapped interface patch; applied to a plain wall the solver aborts ("cannot apply to patch ... which should be a mappedPatchBaseBase type").',
            'Move the coupled condition to the interface patch (<region>_to_<other>) and give the outer wall a physical condition (zeroGradient, noSlip, ...).',
          ))
        }
      }
    }
    if (extra.length) {
      out.push(F(
        'region-field-unknown-patch',
        'warn',
        `0/${region}/${field}: boundaryField key(s) match no patch: ${extra.join(', ')}`,
        `Region "${region}" has patches ${patches.join(', ')}. A key is a wordRe, so it must match at least one patch; splitMeshRegions names interface patches <region>_to_<other>, and a template's "wall" entry matches nothing there.`,
        'Rename the key to the real interface patch (a regex such as ".*_to_.*" works) and add blocks for the outer patches (coupledTemperature on the interface, zeroGradient/noSlip on the walls).',
      ))
    }
    if (missing.length) {
      out.push(F(
        'region-field-missing-patch',
        'error',
        `0/${region}/${field}: no boundaryField entry for ${missing.join(', ')}`,
        'Every patch of a region needs a boundary condition in every field; the solver aborts with "Cannot find patchField entry for <patch>".',
        'Add the missing entries (or copy them from a field that has them).',
      ))
    }
  }
  return out
}

/**
 * `libs (...)` in system/controlDict names libraries the solver dlopen()s at
 * start-up. When one is not on the loader path the solver dies with
 * "Unknown fvMeshTopoChanger type" or a bare "dlopen error", which says nothing
 * about the real cause: the .so exists, but in a directory neither FOAM_LIBBIN
 * nor FOAM_USER_LIBBIN points at (the classic `env -i` build, where USER is
 * empty and wmake installs into ~/OpenFOAM/-<version>/).
 *
 * Pure: the caller supplies the directories to look in (`libDirs`) and the
 * fallback search roots (`searchDirs`), because only a probe of the sourced
 * bashrc knows them.
 */
/** Library names that system/controlDict asks the solver to load. */
export function caseLibNames(caseDir) {
  const d = readCaseDict(caseDir, CASE_FILES.control)
  if (d === null) return []
  const raw = d.libs
  // `libs (...)` reaches the parser as the raw list text, quotes and parens included.
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.replace(/^\s*\(/, '').replace(/\)\s*$/, '').split(/\s+/) : []
  return list
    .map((v) => String(v).replace(/^["'()]+|["'()]+$/g, '').trim())
    .filter((v) => v !== '')
}

export function checkCaseLibs(caseDir, { libDirs = null, searchDirs = null } = {}) {
  const out = []
  // `libs ("$FOAM_USER_LIBBIN/libX.so")` is legal and OpenFOAM expands it; we
  // cannot, and probing `lib$FOAM_USER_LIBBIN/libX.so.so` reported a false
  // "library is missing" for a case that runs.
  const names = caseLibNames(caseDir).filter((n) => !String(n).includes('$'))
  if (!names.length) return out
  if (!Array.isArray(libDirs) || !libDirs.length) return out // no probe: no false alarm
  // `libs ("libX.so")` and `libs (X)` are both legal spellings.
  const candidates = (name) => (/\.(?:so|dylib)$/i.test(name)
    ? [name]
    : [`lib${name}.so`, `${name}.so`, `lib${name}.dylib`, `${name}.dylib`])
  // Where does each name actually live? The first hit on the loader path wins, so
  // two copies of one library are a silent three-hour bug: you edit and rebuild
  // the copy in a build tree while the run loads an older one from
  // ~/OpenFOAM/<user>-<ver>/platforms/.../lib, and nothing changes.
  const found = new Map()
  for (const name of names) {
    const hits = []
    for (const dir of libDirs) {
      for (const f of candidates(name)) {
        const path = join(dir, f)
        if (!existsSync(path)) continue
        let size = null
        let mtime = null
        try { const st = statSync(path); size = st.size; mtime = st.mtime.toISOString() } catch {}
        hits.push({ dir, path, size, mtime })
      }
    }
    found.set(name, hits)
  }
  for (const [name, hits] of found) {
    if (hits.length < 2) continue
    const winner = hits[0]
    const others = hits.slice(1)
    const differs = others.some((h) => h.size !== winner.size)
    out.push(
      F(
        'case-library-shadowed',
        'warn',
        `system/controlDict loads "${name}", and ${hits.length} copies are on the loader path`,
        `The run loads ${winner.path} (${winner.size ?? '?'} bytes, ${winner.mtime || 'mtime unknown'}) because it comes first.${differs ? ' Another copy has a different size, so they are not the same build.' : ''} Later copies: ${others.map((h) => `${h.path} (${h.size ?? '?'} bytes, ${h.mtime || 'mtime unknown'})`).join('; ')}.`,
        `Make the intended file win: pass libPaths=["<dir of the copy you just built>"] to openfoam_run/openfoam_solver_build (a libPaths entry goes first), or remove/rename the stale copy. Rebuilding alone changes nothing here — the name is resolved by LD_LIBRARY_PATH order.`,
      ),
    )
  }
  const missing = names.filter((name) => !found.get(name) || !found.get(name).length)
  for (const name of missing) {
    // Where else does it live? Offering the path turns a 30-minute hunt into one
    // corrected call.
    const elsewhere = []
    for (const root of Array.isArray(searchDirs) ? searchDirs : []) {
      // The root itself and each of its subdirectories: `platforms/<plat>/lib`
      // holds the files directly, a build tree holds them one level down.
      const dirs = [root]
      let entries = []
      try { entries = readdirSync(root, { withFileTypes: true }) } catch { entries = [] }
      for (const e of entries) if (e.isDirectory()) dirs.push(join(root, e.name))
      for (const dir of dirs) {
        if (candidates(name).some((f) => existsSync(join(dir, f)))) elsewhere.push(dir)
      }
    }
    out.push(
      F(
        'case-library-missing',
        'error',
        `system/controlDict loads "${name}", which is not on the loader path`,
        elsewhere.length
          ? `The library exists in ${elsewhere.slice(0, 3).join(', ')} — outside the loader path of this run (${libDirs.slice(0, 4).join(', ')}). OpenFOAM then reports "dlopen error" or "Unknown fvMeshTopoChanger type" instead of naming the file.`
          : `No ${candidates(name).join(' / ')} was found in ${libDirs.slice(0, 4).join(', ')}; either the library was never built or it was installed somewhere else.`,
        elsewhere.length
          ? `Add that directory to the loader path: openfoam_run/field_stats with libPaths=["${elsewhere[0]}"] (or env.LD_LIBRARY_PATH), or rebuild with openfoam_solver_build libbin=<dir>.`
          : 'The library is not anywhere the workbench looked: build it first (openfoam_solver_build) and pass its directory as libPaths to the run, or remove the entry from libs (...) if it is no longer used.',
      ),
    )
  }
  return out
}

/**
 * Adaptive refinement (AMR) is a silent-failure surface of its own: the refiner
 * reads four keys with `lookup()` (so a missing one is a FATAL IO at startup, not a
 * warning), the flux mapping table accepts almost nothing, and a refinement zone
 * that no topoSet action ever created is simply never refined — the run is healthy
 * and half the domain stays coarse. All four rules come from
 * src/fvMeshTopoChangers/refiner/refiner_fvMeshTopoChanger.C in OpenFOAM 14.
 */
export function checkDynamicMesh(caseDir, region = '', skip = () => {}) {
  const out = []
  const dmd = readCaseDict(caseDir, 'constant/dynamicMeshDict', region)
  if (!dmd) return out
  const where = region ? `constant/${region}/dynamicMeshDict` : 'constant/dynamicMeshDict'

  const org = dmd.topoChanger && typeof dmd.topoChanger === 'object' && String(dmd.topoChanger.type || '') === 'refiner' ? dmd.topoChanger : null
  const com = String(dmd.dynamicFvMesh || '') === 'dynamicRefineFvMesh'
    ? (dmd.dynamicRefineFvMeshCoeffs && typeof dmd.dynamicRefineFvMeshCoeffs === 'object' ? dmd.dynamicRefineFvMeshCoeffs : dmd)
    : null
  if (!org && !com) return out
  const refiner = org || com

  // 1. Mandatory keys. The org refiner reads refineInterval/maxCells/nBufferLayers
  //    with lookup() and dumpLevel with Switch(lookup(...)); the com one reads its
  //    coefficients with get<>() — including correctFluxes, which has no default.
  const required = org
    ? ['refineInterval', 'maxCells', 'nBufferLayers', 'dumpLevel']
    : ['refineInterval', 'maxCells', 'maxRefinement', 'field', 'lowerRefineLevel', 'upperRefineLevel', 'nBufferLayers', 'correctFluxes']
  const missing = required.filter((k) => refiner[k] == null)
  if (missing.length) {
    out.push(
      F(
        'amr-required-key-missing',
        'error',
        `${where}: the refiner has no \`${missing.join('`, `')}\``,
        org
          ? 'The org refiner reads these keys with lookup(), so the solver dies at startup with FOAM FATAL IO ERROR before the first step: "keyword <key> is undefined in dictionary ... topoChanger".'
          : 'dynamicRefineFvMesh reads its coefficients with get<>(), so a missing key is a FOAM FATAL IO ERROR at startup before the first step.',
        org
          ? 'Add all four: `refineInterval 1; nBufferLayers 1; maxCells 200000; dumpLevel true;`.'
          : 'Add them to `dynamicRefineFvMeshCoeffs { refineInterval 1; maxRefinement 2; maxCells 200000; field gamma; lowerRefineLevel 0.01; upperRefineLevel 0.99; nBufferLayers 1; correctFluxes ((phi U) (nHatf none)); }`.',
      ),
    )
  }

  // 2. pcorr. Refinement replaces faces; the flux on them is only made consistent
  //    again by the pcorr the solver creates from its solver entry.
  const fvSol = readCaseDict(caseDir, 'system/fvSolution', region)
  const fvSys = readCaseDict(caseDir, 'system/fvSystem', region)
  const hasPcorr = (d) => {
    const s = d && d.solvers && typeof d.solvers === 'object' ? Object.keys(d.solvers) : []
    return s.some((k) => /^pcorr/i.test(k)) || Object.keys(d || {}).some((k) => /pcorr/i.test(k))
  }
  if (!hasPcorr(fvSol) && !hasPcorr(fvSys)) {
    out.push(
      F(
        'amr-without-pcorr',
        'warn',
        'no `pcorr` solver entry for a case that refines its mesh',
        'After a refinement step the flux on the new faces does not satisfy continuity, and a case without a `pcorr` entry starts the next step from that inconsistent flux. The stock refining tutorial (incompressibleVoF/damBreak3D) keeps a `"pcorr.*"` block in fvSolution.',
        `Add \`"pcorr.*" { $p_rghFinal; tolerance 1e-4; }\` (or the equivalent for your pressure field) to system/${region ? region + '/' : ''}fvSolution.`,
      ),
    )
  }

  // 3. Flux mapping. In the org refiner the second entry of a pair is a METHOD and
  //    only "none"/"NaN" are implemented; in the com refiner it is the velocity
  //    field the flux is reinterpolated from, so the check is org-only.
  if (org) {
    const table = typeof org.correctFluxes === 'string' ? org.correctFluxes : ''
    const pairs = [...table.matchAll(/\(\s*([\w.]+)\s+([\w.]+)\s*\)/g)]
    const bad = pairs.filter(([, , method]) => !/^(none|NaN)$/.test(method))
    if (bad.length) {
      out.push(
        F(
          'amr-correct-fluxes-method',
          'error',
          `correctFluxes maps ${bad.map(([, f, m]) => `${f} -> ${m}`).join(', ')}`,
          'The org refiner implements only `none` (and `NaN` while refining); any other second entry is a FatalError "Unknown refinement method <entry> for surfaceScalarField <field>" at the first mesh change, i.e. after the case has already run for a while.',
          'Use `none` for every flux you do not want reinterpolated and let pcorr fix the pressure flux: `correctFluxes ( (phi none) (nHatf none) (ghf none) );`.',
        ),
      )
    }
  }

  // 4. Refinement zones must exist. A cellZone named in refinementRegions that no
  //    topoSet action created is never refined, silently.
  const zones = refiner.refinementRegions && typeof refiner.refinementRegions === 'object' ? refiner.refinementRegions : null
  if (zones) {
    const zoneFile = `constant/${region ? region + '/' : ''}polyMesh/cellZones`
    const zoneText = readTextIfSmall(join(caseDir, zoneFile), 4 * 1024 * 1024)
    const topoSet = readCaseDict(caseDir, 'system/topoSetDict', region)
    const created = new Set()
    const walk = (d) => {
      for (const [, v] of Object.entries(d || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          if (v.name && v.action) created.add(String(v.name))
          walk(v)
        }
      }
    }
    walk(topoSet)
    for (const [name, cfg] of Object.entries(zones)) {
      const zone = cfg && typeof cfg === 'object' ? String(cfg.cellZone || '') : ''
      if (!zone) continue
      if (zoneText === null) {
        skip('amr-refinement-zone-missing', `${zoneFile} is binary, missing or too large to read`)
        continue
      }
      const inMesh = new RegExp(`(^|[^\\w])${zone}([^\\w]|$)`).test(zoneText)
      if (!inMesh && !created.has(zone)) {
        out.push(
          F(
            'amr-refinement-zone-missing',
            'warn',
            `refinement region "${name}" refines cellZone "${zone}", which no topoSet action creates`,
            'A refinement region whose cellZone does not exist refines nothing and says nothing: the run is healthy, the level field stays flat and that part of the domain stays coarse.',
            `Create it before the run — a topoSet action \`{ name ${zone}; type cellSet; action new; source boxToCell; ... }\` then \`topoSet\` — and confirm with \`checkMesh\` or the level field.`,
          ),
        )
      }
    }
  }

  return out
}

/** The `0/` (or `0.orig`) directory of a region, or null when there is none. */
function zeroDirOf(caseDir, region = '') {
  return ['0', '0.orig', '0_orig']
    .map((n) => (region ? join(caseDir, n, region) : join(caseDir, n)))
    .find((p) => existsSync(p)) || null
}

/** `uniform 300` / `uniform (1 0 0)` / a bare number -> the first number, or null. */
function uniformNumber(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') return raw
  const m = /(-?[\d.]+(?:[eE][+-]?\d+)?)/.exec(String(raw).replace(/^uniform\s+/, ''))
  return m ? Number(m[1]) : null
}

/**
 * The setup mistakes that cost a session and print nothing useful.
 *
 * All of them leave a case that starts, runs and reaches `End`. A chemistry block
 * with no reaction model solves species transport with zero source terms; an
 * `fvModels` written into `system/` is never opened; `semiImplicitSource` with
 * `volumeMode absolute` reads its numbers as a total over the zone (so a per-m3
 * value is amplified by 1/V); a `sets` entry of type `uniform` does not exist in
 * v14; and a back-flow boundary that injects the fresh mixture seeds a second flame
 * at the outlet. Sources: `src/fvModels/general/semiImplicitSource/
 * semiImplicitSource.C:138-146` (divide by `zone_.V()`), `fvModels.C`
 * `createIOobject` (constant/fvModels then constant/fvOptions, nothing in system/),
 * `reactionModel.C:36-38` (org: reactionProperties) and `combustionModel.C:38-40`
 * (com: combustionProperties), `src/sampling/sampledSet/*` (lineUniform, no uniform).
 */
function checkModelSetup(caseDir, region = '', skip = () => {}) {
  const out = []
  const at = (base, name) => (region ? `${base}/${region}/${name}` : `${base}/${name}`)

  // 1. A chemistry block with no reaction model: the species equations keep their
  //    transport terms and lose every source, and the log says only
  //    "Reaction model not active: reactionProperties not found".
  const chem = readCaseDict(caseDir, 'constant/chemistryProperties', region)
  if (chem) {
    const zero = zeroDirOf(caseDir, region)
    const species = zero ? readdirSyncSafe(zero).filter((f) => isSpeciesField(f)) : []
    const orgModel = readCaseDict(caseDir, 'constant/reactionProperties', region)
    const comModel = readCaseDict(caseDir, 'constant/combustionProperties', region)
    if (species.length >= 2 && !orgModel && !comModel) {
      out.push(
        F(
          'chem-reaction-model-missing',
          'error',
          `chemistry is configured, but neither ${at('constant', 'reactionProperties')} nor ${at('constant', 'combustionProperties')} exists`,
          `The case carries ${at('constant', 'chemistryProperties')} and ${species.length} species field(s) (${species.slice(0, 6).join(', ')}), yet no reaction model dictionary. OpenFOAM then prints "Reaction model not active" once, solves species transport with no source terms, and reaches End with a plausible-looking but non-reacting field. org-14 reads ${at('constant', 'reactionProperties')} (reactionModel.C:36-38), com reads ${at('constant', 'combustionProperties')} (combustionModel.C:38-40).`,
          `Add ${at('constant', 'reactionProperties')} with \`reactionModel laminar;\` plus \`laminarCoeffs {}\` (org-14), or the com equivalent in ${at('constant', 'combustionProperties')}. Then confirm in the log that the model is constructed rather than skipped.`,
        ),
      )
    }
  }

  // 2. An fvModels/fvOptions dictionary in system/: v14 never opens it.
  for (const name of ['fvModels', 'fvOptions']) {
    if (!existsSync(join(caseDir, at('system', name)))) continue
    out.push(
      F(
        'fvmodels-dead-location',
        'error',
        `${at('system', name)} is never read`,
        `OpenFOAM 14 opens the models dictionary at ${at('constant', 'fvModels')}, falls back to ${at('constant', 'fvOptions')}, and stops there (fvModels.C, createIOobject). A file in system/ is silently ignored: the models list is empty, no source is applied, and nothing in the log says why.`,
        `Move it: \`mv ${at('system', name)} ${at('constant', 'fvModels')}\` (and unwrap the outer dictionary — see the fvmodels-wrapped rule).`,
      ),
    )
  }

  // 3. The outer wrapper: the reader takes the wrapper for a model and dies on
  //    "keyword type is undefined" at startup.
  const fv = readCaseDict(caseDir, 'constant/fvModels', region)
  if (fv && typeof fv === 'object') {
    const keys = Object.keys(fv).filter((k) => !/^(FoamFile|note)$/.test(k))
    const wrapped = keys.length === 1 && /^(fvModels|fvOptions)$/.test(keys[0])
      && fv[keys[0]] && typeof fv[keys[0]] === 'object' && !fv[keys[0]].type
    if (wrapped) {
      out.push(
        F(
          'fvmodels-wrapped',
          'error',
          `${at('constant', 'fvModels')} wraps its models in \`${keys[0]} { ... }\``,
          'The models must sit at the top level of the file. With the wrapper the reader takes it for a model, finds no `type` entry and stops with "keyword type is undefined"; `foamDictionary` parses the same file happily, so a syntax check does not catch it.',
          `Remove the outer \`${keys[0]} { }\` braces and dedent the model entries by four spaces.`,
        ),
      )
    }

    // 4. semiImplicitSource with volumeMode absolute: the number is a TOTAL over the
    //    zone, so a per-m3 value is amplified by 1/V and the gas equilibrates at once.
    for (const [name, model] of Object.entries(fv)) {
      if (!model || typeof model !== 'object' || String(model.type || '') !== 'semiImplicitSource') continue
      if (String(model.volumeMode || 'absolute') !== 'absolute') continue
      const sources = model.sources && typeof model.sources === 'object' ? model.sources : {}
      for (const [field, spec] of Object.entries(sources)) {
        if (!spec || typeof spec !== 'object') continue
        for (const kind of ['explicit', 'implicit']) {
          const value = Math.abs(Number(uniformNumber(spec[kind])))
          if (!Number.isFinite(value) || value < 1e8) continue
          if (!/^(h|e|ha|ea|hs|es)$/.test(String(field))) continue
          out.push(
            F(
              'source-volume-mode-absolute',
              'warn',
              `${name}: \`${field}\` ${kind} ${value.toExponential(2)} with \`volumeMode absolute\``,
              `With \`absolute\` the number is divided by the volume of the whole source zone (semiImplicitSource.C:138-146), so this is the total power over the zone in W, not W/m^3. A number written as a volumetric quantity is therefore amplified by 1/V (about 1e13 for a 5e-14 m^3 cell), the zone jumps to equilibrium temperature and the excess leaves as an acoustic wave.`,
              `Use \`volumeMode specific;\` to write W/m^3, or convert: explicit_total = ${kind === 'explicit' ? 'q"' : 'Sp'} * V_zone. For a target gas temperature T_set, h(T_set) on the janaf scale (reference 298.15 K) is ${'Su/|Sp|'} and must be computed, not guessed.`,
            ),
          )
          break
        }
      }
    }
  }

  // 5. Sampled-set types: v14 knows lineUniform/lineCell/lineFace, not uniform/face/cell.
  const sampleDict = readCaseDict(caseDir, 'system/sampleDict', region)
  const collectSets = (dict) => {
    const sets = {}
    if (!dict || typeof dict !== 'object') return sets
    if (dict.sets && typeof dict.sets === 'object') Object.assign(sets, dict.sets)
    return sets
  }
  const sets = collectSets(sampleDict)
  const control = readCaseDict(caseDir, 'system/controlDict', region)
  if (control && control.functions && typeof control.functions === 'object') {
    for (const fn of Object.values(control.functions)) {
      if (!fn || typeof fn !== 'object' || String(fn.type || '') !== 'surfaces') continue
      Object.assign(sets, collectSets(fn))
    }
  }
  const legacy = []
  for (const [name, spec] of Object.entries(sets)) {
    const type = String((spec && spec.type) || '')
    if (/^(uniform|face|cell)$/i.test(type)) legacy.push(`${name} (type ${type})`)
  }
  if (legacy.length) {
    out.push(
      F(
        'sample-set-legacy-type',
        'error',
        `sample set type ${legacy.length === 1 ? 'is' : 'types are'} not known in OpenFOAM 14: ${legacy.slice(0, 4).join(', ')}`,
        'v14 registers lineUniform, lineCell, lineFace, arcUniform and boxUniform (src/sampling/sampledSet); the older names uniform, face and cell were renamed and now stop the utility with "Unknown sample set type".',
        'Rename: `uniform` -> `lineUniform`, `face` -> `lineFace`, `cell` -> `lineCell`.',
      ),
    )
  }

  // 7. A back-flow boundary that injects the fresh mixture grows a second flame at
  //    the outlet a few milliseconds after a clean start.
  const zero = zeroDirOf(caseDir, region)
  if (chem && zero) {
    const temp = readCaseDict(caseDir, '0/T', region)
    const vel = readCaseDict(caseDir, '0/U', region)
    const bfT = temp && temp.boundaryField && typeof temp.boundaryField === 'object' ? temp.boundaryField : null
    const bfU = vel && vel.boundaryField && typeof vel.boundaryField === 'object' ? vel.boundaryField : null
    if (bfT && bfU) {
      const inletT = []
      for (const [patch, bc] of Object.entries(bfU)) {
        if (!bc || typeof bc !== 'object') continue
        if (!/^(fixedValue|flowRateInletVelocity)$/.test(String(bc.type || ''))) continue
        const t = uniformNumber((bfT[patch] && bfT[patch].value) || null)
        if (Number.isFinite(t)) inletT.push(t)
      }
      if (inletT.length) {
        const cold = Math.min(...inletT)
        // A temperature alone is not the trap: `tutorials/multicomponentFluid/
        // counterFlowFlame2D` puts `inletValue uniform 293` on its outlet and that
        // is physically right (cold ambient at the far end). The defect is a
        // back-flow boundary that re-injects the *composition* of the fresh
        // mixture, so the warning needs a species value equal to an inlet.
        const inletY = speciesUniformAt(caseDir, region, bfU, /^(fixedValue|flowRateInletVelocity)$/)
        const outletY = speciesUniformAt(caseDir, region, bfT, /^inletOutlet/)
        // Compare with the composition of ANY inlet patch: the suspect is an
        // outlet patch, so there is no same-named inlet to look up.
        const inlets = Object.values(inletY)
        const suspects = []
        for (const [patch, injected] of Object.entries(outletY)) {
          const fresh = inlets.some((inlet) =>
            Object.entries(injected).some(([name, v]) => {
              const from = inlet[name]
              return from !== undefined && v > 0 && Math.abs(v - from) <= 1e-9
            }),
          )
          if (fresh) suspects.push(patch)
        }
        void cold
        if (suspects.length) {
          out.push(
            F(
              'outlet-inletvalue-fresh',
              'warn',
              `${suspects.join(', ')}: inletOutlet injects the fresh mixture (${cold} K) into the products on back-flow`,
              'An inletOutlet on T/Y at an outlet patch turns any reverse flow into a supply of cold reactants: the mixture burns at the outlet, the temperature there rises above the flame temperature, and the picture looks like a flame attached to the boundary. It appears several milliseconds after a clean start, which is why a short smoke run misses it.',
              `Set inletValue of ${suspects.join(', ')} to the equilibrium products (temperature and species of a burnt state), not to the inlet mixture. Changing 0/ does not affect a restart: patch values come from the start time directory.`,
            ),
          )
        }
      }
    }
  }

  return out
}

/**
 * `decomposePar` reads `numberOfSubdomains` from the dictionary, not from `-np`, so
 * a case inherited with 5 while the run uses 3 dies at decomposition — and a
 * leftover `processor*` set is the usual evidence of the mismatch.
 */
function checkDecomposition(caseDir) {
  const out = []
  // The mesh is not always in constant/: adaptive refinement and moving meshes
  // write polyMesh/ into a time directory. `decomposePar -time <t>` then
  // decomposes *that* mesh into processor*/<t>/polyMesh and writes no
  // processor*/constant/ at all, so a solver that starts from constant (or a
  // restart after the next write) stops with
  //   Cannot find file "points" in directory "polyMesh"
  // Measured on a two-time case: `-time 0.5` produced only processor0/0.5,
  // `-time 0.5 -constant` produced processor0/0.5 and processor0/constant.
  const procDirs = readdirSyncSafe(caseDir).filter((n) => /^processor\d+$/.test(n)).sort()
  if (procDirs.length) {
    const p0 = join(caseDir, procDirs[0])
    const hasConstantMesh = existsSync(join(p0, 'constant', 'polyMesh', 'points'))
    const meshTimes = readdirSyncSafe(p0).filter(
      (n) => /^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(n) && existsSync(join(p0, n, 'polyMesh', 'points')),
    ).sort()
    if (!hasConstantMesh && meshTimes.length) {
      const times = meshTimes.join(', ')
      out.push(
        F(
          'decompose-mesh-only-at-a-time',
          'warn',
          `the decomposition holds a mesh only at t = ${times}, not in ${procDirs[0]}/constant/polyMesh`,
          'decomposePar -time <t> decomposes the mesh of that time into processor*/<t>/polyMesh and writes no processor*/constant/polyMesh. A solver that starts from constant, and any restart that reads the constant mesh, stops with `Cannot find file "points" in directory "polyMesh"`.',
          `Decompose the constant mesh as well: \`decomposePar -time ${meshTimes[meshTimes.length - 1]} -constant\` (add -force when the partition or the mesh changed).`,
        ),
      )
    }
  }
  const dict = readCaseDict(caseDir, 'system/decomposeParDict')
  if (!dict) return out
  const declared = Number(uniformNumber(dict.numberOfSubdomains))
  if (!Number.isFinite(declared) || declared <= 0) return out
  const processors = readdirSyncSafe(caseDir).filter((n) => /^processor\d+$/.test(n)).length
  if (!processors || processors === declared) return out
  out.push(
    F(
      'decompose-subdomains-mismatch',
      'warn',
      `system/decomposeParDict declares ${declared} subdomains, but ${processors} processor director${processors === 1 ? 'y' : 'ies'} exist${processors === 1 ? 's' : ''}`,
      `decomposePar uses numberOfSubdomains, not the -np of the following mpirun: it writes ${declared} processor directories, and a run on ${processors} ranks then either reads the wrong partition or fails on a missing processor directory.`,
      processors < declared
        ? `Either decompose for ${processors} ranks (\`openfoam_dict_set entry="numberOfSubdomains" value="${processors}"\` then re-decompose), or run with -np ${declared}.`
        : `Remove the stale processor directories (openfoam_clean what:["processorDirs"]) and decompose again with -np ${declared}.`,
    ),
  )
  return out
}

export function checkCase(caseDir, { regions, libDirs = null, searchDirs = null, skip = () => {} } = {}) {
  // Time controls and stray time directories are case-global; the rest is
  // per region when the case has regions (system/<r>/..., 0/<r>/..., constant/<r>/...).
  //
  // A caller that does not pass `regions` must not be told a multi-region case is
  // missing system/fvSchemes: the dictionary simply lives in system/<region>/. The
  // tools pass the list explicitly; this fallback is what makes a direct call
  // behave the same way instead of reporting a false "not found".
  const regionList = Array.isArray(regions) ? regions : regions === undefined ? caseRegions(caseDir) : []
  const out = [...checkControlDict(caseDir), ...checkStrayTimes(caseDir), ...checkFoamEntry(caseDir),
    ...checkCaseLibs(caseDir, { libDirs, searchDirs }), ...checkDecomposition(caseDir)]
  if (!regionList.length) {
    out.push(...checkFvSchemes(caseDir), ...checkFvSolution(caseDir), ...checkBlockMeshDict(caseDir),
      ...checkBoundaryFields(caseDir), ...checkPhysics(caseDir), ...checkFlatAxisVectors(caseDir, '', skip),
      ...checkInletDirection(caseDir, '', skip), ...checkChemistry(caseDir), ...checkDynamicMesh(caseDir, '', skip),
      ...checkRadiation(caseDir, '', skip), ...checkModelSetup(caseDir, '', skip))
    return out
  }
  for (const region of regionList) {
    const tagged = [
      ...checkRegionFieldPatches(caseDir, region),
      ...checkFvSchemes(caseDir, region),
      ...checkFvSolution(caseDir, region),
      ...checkBlockMeshDict(caseDir, region),
      ...checkBoundaryFields(caseDir, region),
      ...checkPhysics(caseDir, region),
      ...checkFlatAxisVectors(caseDir, region, skip),
      ...checkInletDirection(caseDir, region, skip),
      ...checkChemistry(caseDir, region),
      ...checkDynamicMesh(caseDir, region, skip),
      ...checkRadiation(caseDir, region, skip),
      ...checkModelSetup(caseDir, region, skip),
    ].map((f) => ({ ...f, region }))
    out.push(...tagged)
  }
  return out
}

// =====================================================================
// log parsing
// =====================================================================

/**
 * checkMesh output -> the metrics that decide whether a mesh is usable.
 * OpenFOAM prints them as `Name: value` lines inside the report.
 */
/** First meaningful line of a FOAM error block (for results, not for logs). */
export function firstFatalLine(text) {
  const src = String(text || '')
  const fatal = /FOAM FATAL (?:IO )?ERROR:\s*([\s\S]{0,600}?)(?:\n\s*From function|\n\s*file:|$)/.exec(src)
  if (fatal) {
    const body = fatal[1].split('\n').map((l) => l.trim()).filter(Boolean)
    return (body[0] ? 'FOAM FATAL ERROR: ' + body[0] : 'FOAM FATAL ERROR').slice(0, 300)
  }
  const line = src.split('\n').map((l) => l.trim()).find((l) => /error|failed|not found/i.test(l))
  return line ? line.slice(0, 300) : ''
}

export function parseCheckMesh(text) {
  const out = {}
  const grab = (label, re) => {
    const m = re.exec(text)
    if (m) out[label] = m[1]
  }
  grab('cells', /^\s*cells:\s*(\d+)/m)
  grab('faces', /^\s*faces:\s*(\d+)/m)
  grab('points', /^\s*points:\s*(\d+)/m)
  grab('boundary patches', /^\s*boundary patches:\s*(\d+)/m)
  grab('max aspect ratio', /[Mm]ax aspect ratio\s*[:=]\s*([\d.eE+-]+)/)
  grab('max non-orthogonality', /Mesh non-orthogonality Max:\s*([\d.]+)/)
  // OpenFOAM prefixes out-of-range metrics with ***, e.g.
  //   ***Max skewness = 22.2796, 734 highly skew faces detected
  grab('max skewness', /\**\s*Max skewness\s*=\s*([\d.eE+-]+)/)
  grab('min volume', /Min volume\s*=\s*([\d.eE+-]+?)\.(?=\s)/)
  grab('max volume', /Max volume\s*=\s*([\d.eE+-]+?)\.(?=\s)/)
  const failedChecks = /Failed (\d+) mesh checks\./.exec(text)
  out.failedChecks = failedChecks ? Number(failedChecks[1]) : 0
  // The authoritative verdict is what checkMesh itself says, not our thresholds:
  // a snappy mesh with a few concave cells is a failed check, while a mesh with
  // 37.9 deg non-orthogonality is "Mesh OK." for OpenFOAM.
  out.meshOk = /^\s*Mesh OK\.\s*$/m.test(text)
  const failed = out.failedChecks > 0 || /^\s*Failed \d+ mesh checks\./m.test(text) || /FAILED/.test(text)
  out.failed = failed
  const bad = []
  if (out['max aspect ratio'] && Number(out['max aspect ratio']) > 1000) bad.push(`aspect ratio ${out['max aspect ratio']} (want < 1000)`)
  if (out['max non-orthogonality'] && Number(out['max non-orthogonality']) > 70) bad.push(`non-orthogonality ${out['max non-orthogonality']}° (want < 70°)`)
  if (out['max skewness'] && Number(out['max skewness']) > 4) bad.push(`skewness ${out['max skewness']} (want < 4)`)
  // The real reasons behind "Failed N mesh checks." are the threshold lines
  // (e.g. "faces with face pyramid volume < 2e-11 : 10001"); surface them so a
  // failure never comes back with an empty problems list.
  for (const m of text.matchAll(/^\s*([^\n:]{3,}?)\s*:\s*(\d+)\s*$/gm)) {
    const label = m[1].trim()
    const count = Number(m[2])
    if (count > 0 && /[<>]/.test(label)) bad.push(`${label}: ${count}`)
  }
  // the count of offending faces, when OpenFOAM reports one
  const skewCount = /(\d+)\s+highly skew faces/.exec(text)
  if (skewCount) out.skewFaces = skewCount[1]
  out.problems = [...new Set(bad)].slice(0, 8)
  return out
}

// polyMesh/boundary text -> [{name, type, nFaces, startFace}] (shared by the case tools)
export function parseBoundaryPatches(text) {
  const patches = []
  const re = /(\w+)\s*\{([^}]*)\}/g
  let m
  while ((m = re.exec(String(text)))) {
    const name = m[1]
    const block = m[2]
    const type = (block.match(/type\s+(\w+)\s*;/) || [])[1] || null
    if (!type) continue
    const nFaces = (block.match(/nFaces\s+(\d+)\s*;/) || [])[1] || null
    const startFace = (block.match(/startFace\s+(\d+)\s*;/) || [])[1] || null
    patches.push({ name, type, nFaces: nFaces ? Number(nFaces) : null, startFace: startFace ? Number(startFace) : null })
  }
  return patches
}

// ---------------------------------------------------------------------
// Geometry of the mesh and the 2D consistency of vector fields
// ---------------------------------------------------------------------

const FLOAT_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g

/** Is the file written in the "format ascii" flavour of the OpenFOAM writers? */
function asciiMeshFile(text) {
  return /FoamFile\s*\{[\s\S]*?format\s+ascii\s*;/i.test(String(text || '').slice(0, 2000))
}

/**
 * Bounding box of a region's mesh, cheaply:
 *   1. `system/[<region>/]blockMeshDict` — `vertices (...)` scaled by `convertToMeters`;
 *   2. otherwise an ASCII `constant/[<region>/]polyMesh/points` under a size cap.
 * A binary points file or a huge mesh returns null rather than guessing.
 */
export function meshBounds(caseDir, region = '', { maxPointsBytes = 12 * 1024 * 1024 } = {}) {
  const bmdCandidates = region
    ? [`system/${region}/blockMeshDict`, 'system/blockMeshDict']
    : ['system/blockMeshDict']
  for (const rel of bmdCandidates) {
    const text = safeRead(join(caseDir, rel))
    if (!text) continue
    const scale = Number((stripComments(text).match(/convertToMeters\s+([-\d.eE+]+)\s*;/) || [])[1] ?? 1)
    const body = stripComments(text).match(/vertices\s*\(([\s\S]*?)\)\s*;/)
    if (!body) continue
    const nums = (body[1].match(FLOAT_RE) || []).map(Number).filter((n) => Number.isFinite(n))
    if (nums.length < 9 || nums.length % 3 !== 0) continue
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i + 2 < nums.length; i += 3) {
      for (let k = 0; k < 3; k += 1) {
        const v = nums[i + k] * (Number.isFinite(scale) && scale > 0 ? scale : 1)
        if (v < min[k]) min[k] = v
        if (v > max[k]) max[k] = v
      }
    }
    return { min, max, source: rel }
  }
  const ptsRel = region ? `constant/${region}/polyMesh/points` : 'constant/polyMesh/points'
  const full = join(caseDir, ptsRel)
  let size = 0
  try {
    const st = statSync(full)
    if (!st.isFile()) return null
    size = st.size
  } catch {
    return null
  }
  if (size > maxPointsBytes) return null
  const text = safeRead(full)
  if (!text || !asciiMeshFile(text)) return null
  const body = text.replace(/^[\s\S]*?\n\s*\(\s*\n/, '')
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  let k = 0
  let seen = 0
  FLOAT_RE.lastIndex = 0
  let m
  while ((m = FLOAT_RE.exec(body))) {
    const v = Number(m[0])
    if (!Number.isFinite(v)) continue
    if (v < min[k]) min[k] = v
    if (v > max[k]) max[k] = v
    k = (k + 1) % 3
    seen += 1
  }
  if (seen < 3 || !Number.isFinite(min[0])) return null
  return { min, max, source: ptsRel }
}

/** "uniform (0 1.75 0)" / "(0 1.75 0)" / "nonuniform List<vector> ..." -> [x,y,z] */
export function vectorValue(raw) {
  if (Array.isArray(raw)) return raw.length === 3 && raw.every((n) => Number.isFinite(Number(n))) ? raw.map(Number) : null
  const text = String(raw == null ? '' : raw)
  const m = /\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)/.exec(text)
  if (!m) return null
  const v = [Number(m[1]), Number(m[2]), Number(m[3])]
  return v.every(Number.isFinite) ? v : null
}

/** Per-region patches; falls back to the base mesh of a single-region case. */
function boundaryPatches(caseDir, region = '') {
  const rel = region ? `constant/${region}/polyMesh/boundary` : 'constant/polyMesh/boundary'
  const text = safeRead(join(caseDir, rel)) ?? safeRead(join(caseDir, 'constant/polyMesh/boundary'))
  return text ? parseBoundaryPatches(text) : []
}

/**
 * Chemistry runs on a clock of its own: a loose ODE tolerance passes every
 * residual check while the reaction rates are simply under-resolved, and a
 * missing composition limiter lets a short chemistry step push a species
 * negative on the way to a fatal `signal 8` with no `FOAM FATAL` line.
 *
 * Static: it reads `chemistryProperties`, the region `fvSolution` and the
 * `divSchemes` of a reacting case, and never runs anything.
 */
export function checkChemistry(caseDir, region = '') {
  const out = []
  const chem = readCaseDict(caseDir, 'constant/chemistryProperties', region)
  if (!chem) return out
  const where = region ? `constant/${region}/chemistryProperties` : 'constant/chemistryProperties'

  // 1. ODE solver tolerances. `seulex` is stiff-capable but only as accurate as
  //    its tolerances; the defaults are far looser than a flame needs.
  const ode = chem.ode && typeof chem.ode === 'object' ? chem.ode : null
  if (!ode) {
    out.push(
      F(
        'chem-ode-block-missing',
        'warn',
        `no \`ode\` block in ${where}`,
        'Without an `ode { solver …; absTol …; relTol …; }` block the chemistry integrator runs on its built-in tolerances, which are not tight enough for a flame and give no clue in the log when they are not.',
        'Add `ode { solver seulex; absTol 1e-12; relTol 1e-8; }` (or the solver that matches your mechanism) and compare two runs.',
      ),
    )
  } else {
    const absTol = Number(ode.absTol)
    const relTol = Number(ode.relTol)
    if (Number.isFinite(absTol) && absTol > 1e-8) {
      out.push(
        F(
          'chem-tolerances-loose',
          'warn',
          `chemistry absTol ${absTol} is loose for a flame`,
          `The ODE integrator accepts a species error up to ${absTol} per step, so the reaction rates are under-resolved while the flow residuals stay healthy — the run "converges" with the wrong heat release.`,
          'Tighten `ode { absTol 1e-12; relTol 1e-8; }` and check that the temperature history does not change between the two runs.',
        ),
      )
    }
    // 1e-1 is what the two-species OpenFOAM reacting tutorials use (absTol 1e-8),
    // so for a small mechanism only something looser than the reference is worth a
    // warning. A real mechanism is a different problem: DRM-19 (54 species) with
    // relTol 1e-2 made seulex return 1e12 and the flame collapsed — measured in a
    // session. Scale the threshold with the mechanism instead of guessing one number.
    const speciesCount = (() => {
      const zero = zeroDirOf(caseDir, region)
      let names = []
      try { names = readdirSync(zero) } catch { return 0 }
      return names.filter((n) => /^[A-Z][A-Za-z0-9]*\d$|^(Ar|He|Ne|Kr|Xe)$/.test(n)).length
    })()
    const relTolLimit = speciesCount >= 20 ? 1e-3 : 1e-1
    if (Number.isFinite(relTol) && relTol > relTolLimit) {
      out.push(
        F(
          'chem-rtol-loose',
          'warn',
          `chemistry relTol ${relTol} is loose for a mechanism with ${speciesCount} species`,
          `A relative tolerance above ${relTolLimit} lets the integrator take large steps through the stiff region, which is where a flame is decided. The larger the mechanism, the smaller the fraction of it that a loose tolerance resolves.`,
          'Tighten `ode { relTol 1e-8; }` (a factor of 1e4 in cost at most, and only in the reacting cells).',
        ),
      )
    }
  }

  // 2. The first chemical step: without it the integrator starts from the flow
  //    step, which in a flame is orders of magnitude too large.
  if (chem.initialChemicalTimeStep == null) {
    out.push(
      F(
        'chem-initial-step-missing',
        'info',
        `no \`initialChemicalTimeStep\` in ${where}`,
        'The first chemistry step then inherits the flow time scale; in a flame that is large enough for the integrator to fail or to burn through the whole fuel in one step.',
        'Set `initialChemicalTimeStep 1e-09;` — cheap insurance for the first few steps only.',
      ),
    )
  }

  // 3. Step limiters live in the region PIMPLE dictionary and are off by default.
  const fvSol = readCaseDict(caseDir, 'system/fvSolution', region)
  const pimple = fvSol && (fvSol.PIMPLE || fvSol.PISO) && typeof (fvSol.PIMPLE || fvSol.PISO) === 'object' ? fvSol.PIMPLE || fvSol.PISO : null
  const at = region ? `system/${region}/fvSolution` : 'system/fvSolution'
  const alphaY = pimple ? Number(pimple.alphaY) : NaN
  const alphaTemp = pimple ? Number(pimple.alphaTemp) : NaN
  if (!pimple || pimple.alphaY == null) {
    out.push(
      F(
        'chem-alphaY-missing',
        'info',
        `no \`alphaY\` in the ${region || 'case'} PIMPLE block`,
        'The composition limiter is off unless `alphaY` is present: a short chemistry step can then take a mass fraction negative, after which the kinetics produce NaN or abort with `signal 8` and no `FOAM FATAL` line.',
        `Add \`alphaY 0.02;\` to the PIMPLE block of ${at}.`,
      ),
    )
  } else if (!(alphaY > 0 && alphaY <= 1)) {
    out.push(F('chem-alphaY-range', 'warn', `alphaY ${pimple.alphaY} is outside (0, 1]`, 'A limiter coefficient outside (0, 1] either disables the relaxation or overshoots it.', 'Use a value between 0.01 and 0.1.'))
  }
  if (!pimple || pimple.alphaTemp == null) {
    out.push(
      F(
        'chem-alphaTemp-missing',
        'info',
        `no \`alphaTemp\` in the ${region || 'case'} PIMPLE block`,
        'The temperature limiter is off unless `alphaTemp < 1`; the default `alphaTemp 1` disables it, so raising `maxDeltaT` with a flame in the domain overheats a cell and kills the kinetics.',
        `Add \`alphaTemp 0.02;\` to the PIMPLE block of ${at}, next to alphaY.`,
      ),
    )
  } else if (!(alphaTemp < 1)) {
    out.push(
      F(
        'chem-alphaTemp-off',
        'warn',
        `alphaTemp ${pimple.alphaTemp} disables the temperature limiter`,
        '`alphaTemp 1` (also the default) means no limiting: the temperature may overshoot by the whole reaction enthalpy in one step.',
        'Set `alphaTemp` to something like 0.01–0.05 and re-check the temperature history.',
      ),
    )
  }

  // 4. Unbounded convection of the species: the classic route to a negative Y.
  const schemes = readCaseDict(caseDir, 'system/fvSchemes', region)
  const div = schemes && schemes.divSchemes && typeof schemes.divSchemes === 'object' ? schemes.divSchemes : {}
  for (const [term, scheme] of Object.entries(div)) {
    // `div(phi,Yi_h)` in org 14, `div(phi,Yi)` or a per-species list elsewhere.
    if (!/^div\(phi,.*(Yi|Ydefault)/i.test(String(term).replace(/\s+/g, ''))) continue
    const text = String(scheme)
    // A limiter coefficient so small that the scheme is central in practice:
    // `limitedLinear k` returns max(min(2r/k, 1), 0), so k -> 0 means psi = 1
    // wherever the gradient ratio r is positive (openfoam_source_search
    // "twoByk_", limitedLinear.H:76,95). The family is bounded, the behaviour is
    // not, and a negative mass fraction is the usual result at a flame front.
    const weak = /^(?:bounded\s+)?gauss\s+(?:limitedLinear01|limitedLinearV|limitedCubicV|limitedLinear|limitedCubic)(?:\s+([\d.eE+-]+))?\s*$/i.exec(text)
    const k = weak && weak[1] !== undefined ? Number(weak[1]) : null
    if (k !== null && Number.isFinite(k) && k <= 0.25) {
      out.push(
        F(
          'chem-limiter-near-central',
          'warn',
          `${term}: the limiter coefficient ${k} is nearly central`,
          `\`limitedLinear\` blends central differencing (\u03c8 = 1) with upwind (\u03c8 = 0) through \u03c8 = max(min(2r/k, 1), 0). The coefficient k is the strength of the limiting: 1 is the strongest, and as k tends to 0 the scheme tends to linear, so k = ${k} gives central differencing on every face where the gradient ratio is positive. It also flips to pure upwind wherever the ratio is negative, which is why the family still looks bounded at a front.`,
          'If the intent is a deliberately unbounded benchmark, say so in the case notes and expect undershoots; otherwise use `Gauss limitedLinear 1` (or `limitedLinear01 1` for a field bounded in [0, 1]).',
        ),
      )
    }
    if (!/\b(linear|LUST|cubic|skewLinear)\b/.test(text) || /limited|upwind|vanLeer|Minmod/i.test(text)) continue
    out.push(
      F(
        'chem-unbounded-yi',
        'error',
        `${term} uses the unbounded scheme ${scheme}`,
        'An unbounded species convection lets a mass fraction go negative near the flame, and the kinetics then fail with `signal 8` or NaN rather than a readable error.',
        'Use a bounded scheme, e.g. `Gauss limitedLinear 1;` (or `limitedLinearV` for the dilatation-corrected flux).',
      ),
    )
  }
  return out
}

// Boundary conditions that carry an imposed velocity vector, i.e. a flux the
// mesh must be able to accept. `flowRateInletVelocity` is excluded: its direction
// comes from `flowDirection`, not from the value.
const IMPOSED_VELOCITY_BC = new Set(['fixedValue', 'uniformFixedValue', 'timeVaryingMappedFixedValue'])

/**
 * An inlet whose velocity lies almost in the plane of its own patch moves no
 * fluid, and OpenFOAM does not object: `phi` is zero, continuity is trivially
 * satisfied, residual fall and the log ends with `End`.
 *
 * The check is static — `0/` boundary values against the patch normal from
 * `constant/polyMesh` — so it runs before the first time step and on any case
 * shape, not only on a 2D mesh with `empty` patches.
 */
export function checkInletDirection(caseDir, region = '', skip = () => {}) {
  const out = []
  const where = region ? `region ${region}` : 'the case'
  const uFile = join(caseDir, regionPath(caseDir, '0/U', region))
  // No velocity field at all is not a gap: a solid region has no U, and saying
  // "could not check" about a field that should not exist is noise. A field that
  // is present and unreadable IS a gap.
  if (!existsSync(uFile)) return out
  const dict = readCaseDict(caseDir, '0/U', region)
  if (!dict) {
    skip('inlet-parallel-to-patch', `0/${region ? region + '/' : ''}U exists but could not be parsed, so the velocity boundary conditions of ${where} were not judged`)
    return out
  }
  const bf = dict.boundaryField && typeof dict.boundaryField === 'object' ? dict.boundaryField : {}
  const patches = boundaryPatches(caseDir, region)
  if (!patches.length) {
    skip('inlet-parallel-to-patch', `constant/${region ? region + '/' : ''}polyMesh/boundary is missing or unreadable, so ${where} has no patch list to check the inlet against`)
    return out
  }
  for (const patch of patches) {
    const bc = bf[patch.name]
    if (!bc || typeof bc !== 'object') continue
    const bcType = String(bc.type || '')
    if (!IMPOSED_VELOCITY_BC.has(bcType)) continue
    // A wall with a prescribed tangential velocity is a moving lid (or a belt):
    // no flux is exactly right there. Only a non-wall patch carried zero flow.
    if (String(patch.type || '') === 'wall') continue
    let v = vectorValue(bc.value)
    if (!v && typeof bc.value === 'string' && bc.value.trim().startsWith('$')) v = vectorValue(dict.internalField)
    if (!v) continue
    const mag = Math.hypot(...v)
    if (!(mag > 0)) continue
    let n = null
    try {
      n = patchNormal(caseDir, patch, region)
    } catch {
      n = null
    }
    if (!n) {
      skip('inlet-parallel-to-patch', `the normal of patch ${patch.name} could not be computed (constant/${region ? region + '/' : ''}polyMesh/points or faces is binary, too large or missing), so U was not compared with that inlet plane`)
      continue
    }
    const cos = Math.abs(v[0] * n[0] + v[1] * n[1] + v[2] * n[2]) / mag
    if (cos >= 0.2) continue
    const deg = (Math.acos(Math.min(1, cos)) * 180) / Math.PI
    out.push(
      F(
        'inlet-parallel-to-patch',
        'warn',
        `patch ${patch.name}: U is ${deg.toFixed(1)}° from the patch normal`,
        `U = (${v.join(' ')}) on patch ${patch.name}${region ? ` of region ${region}` : ''} is almost in the plane of the patch (|U·n̂|/|U| = ${cos.toFixed(3)}), while the patch normal is (${n.map((x) => x.toFixed(2)).join(' ')}). The flux through the patch is nearly zero, so the run will converge with almost no flow through the domain and nothing in the log will say so.`,
        `Point U along the patch normal (or fix the geometry/direction: the inlet may belong on another boundary), then confirm with openfoam_flow_check that every inlet carries a non-zero sum(phi).`,
      ),
    )
  }
  return out
}

/**
 * A 2D case has `empty` patches across one axis and zero thickness there, so no
 * vector field may have a component along that axis: the flux through an empty
 * direction is identically zero, and an inlet velocity pointed that way moves no
 * fluid while every number in the log still looks healthy.
 *
 * This is the static half of that check — it reads the mesh bounds and the `0/`
 * boundary conditions, and never runs the solver.
 */
function checkFlatAxisVectors(caseDir, region = '', skip = () => {}) {
  const patches = boundaryPatches(caseDir, region)
  if (!patches.length) {
    skip('vector-along-empty-axis', `constant/${region ? region + '/' : ''}polyMesh/boundary is missing or unreadable, so the case could not be checked for a 2D empty axis`)
    return []
  }
  const emptyPatches = patches.filter((p) => p.type === 'empty').map((p) => p.name)
  if (!emptyPatches.length) return []
  const b = meshBounds(caseDir, region)
  const ext = b ? [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]] : null
  // Preferred: the direction the empty patches are normal to, read from the mesh.
  let axis = null
  try {
    axis = emptyAxisFromMesh(caseDir, patches, region)
  } catch {
    axis = null
  }
  if (axis == null) {
    // Fallback: the shortest extent of a mesh that is one cell thick somewhere.
    if (!ext) {
      skip('vector-along-empty-axis', `the axis of the empty patches could not be determined for ${region ? 'region ' + region : 'the case'}: the mesh points are binary, too large or missing`)
      return []
    }
    const biggest = Math.max(...ext)
    if (!(biggest > 0)) {
      skip('vector-along-empty-axis', `the mesh extents of ${region ? 'region ' + region : 'the case'} are degenerate (${ext.join(', ')}), so no empty axis could be inferred`)
      return []
    }
    const flat = [0, 1, 2].filter((k) => ext[k] <= 0.02 * biggest)
    if (flat.length !== 1) {
      skip('vector-along-empty-axis', `the empty axis is ambiguous for ${region ? 'region ' + region : 'the case'}: ${flat.length} extents are within 2% of the largest, and the empty patches themselves could not be oriented`)
      return []
    }
    axis = flat[0]
  }
  const axisName = 'xyz'[axis]
  const inPlane = [0, 1, 2].filter((k) => k !== axis).map((k) => 'xyz'[k]).join('')
  const findings = []
  for (const field of fieldFiles(caseDir, region)) {
    const dict = readCaseDict(caseDir, `0/${field}`, region)
    if (!dict) continue
    const cls = dict.FoamFile && dict.FoamFile.class
    if (cls && cls !== 'volVectorField') continue
    if (!cls && !/^(U|Ubar|Ub|V|Vc|f|hi)$/.test(field)) continue
    const internal = vectorValue(dict.internalField)
    const probes = []
    if (internal) probes.push({ where: 'internalField', v: internal, bcType: null })
    const bf = dict.boundaryField && typeof dict.boundaryField === 'object' ? dict.boundaryField : {}
    for (const [name, bc] of Object.entries(bf)) {
      if (!bc || typeof bc !== 'object') continue
      let v = vectorValue(bc.value)
      if (!v && typeof bc.value === 'string' && bc.value.trim().startsWith('$')) v = internal
      if (!v) continue
      probes.push({ where: `patch ${name}`, v, bcType: bc.type || '?' })
    }
    if (!probes.length) continue
    const scale = Math.max(...probes.map((p) => Math.hypot(...p.v)))
    if (!(scale > 0)) continue
    const offenders = probes.filter((p) => Math.abs(p.v[axis]) > 0.01 * scale)
    if (!offenders.length) continue
    const worst = offenders.sort((a, b2) => Math.abs(b2.v[axis]) - Math.abs(a.v[axis]))[0]
    findings.push(F(
      'vector-along-empty-axis',
      'error',
      `${field} has a ${axisName}-component but the mesh is 2D in ${inPlane}`,
      `${ext ? `The region is ${ext.map((e, k) => `${'xyz'[k]}=${e.toPrecision(3)} m`).join(', ')} and ` : ''}${emptyPatches.slice(0, 4).join('/')} are 'empty': flux along ${axisName} is identically zero. ${worst.where}${worst.bcType ? ` (${worst.bcType})` : ''} carries ${field} = (${worst.v.join(' ')}) — its ${axisName}-component (${worst.v[axis]}) cannot move any fluid through a mesh that is empty in ${axisName}, so the run completes with every residual healthy and no flow through the domain.`,
      `Set the ${axisName}-component to 0 and point the velocity along the axis that carries the inlet/outlet pair${region ? ` in region ${region}` : ''}; then confirm with openfoam_flow_check that every inlet patch carries a non-zero sum(phi).`,
    ))
  }
  return findings
}

/**
 * A transported species (`CH4`, `CO2`, `H2O`, `N2`, `Ar`, …) rather than a
 * solution field (`U`, `Ux`, `p`, `T`, `h`, `k`, `omega`, `alpha.water`). Their
 * residuals start at the value scale of a few ppm and dominate any "worst of
 * all fields" statistic without meaning anything about convergence.
 */
function isSpeciesField(name) {
  const f = String(name || '')
  if (/^(Ar|He|Ne|Kr|Xe)$/.test(f)) return true
  return /^[A-Z][A-Za-z0-9]*\d/.test(f)
}

/** A run log -> the things worth telling a human about. */
export function parseRunLog(text) {
  const out = {
    errors: [], warnings: [], residualFloor: null, residualFloorAll: null, lastResiduals: [], diverged: false, finished: false,
    iterations: null, times: [], execSeries: [], execSeconds: null, clockSeconds: null,
  }
  const lines = text.split(/\r?\n/)
  // foamMultiRun / parallel runs indent the time line and append a unit:
  // `      Time = 0.071s`, sometimes prefixed by `[0] `. The original
  // /^Time = .../ never matched those, so the residual floor was taken over the
  // whole log and a live run was judged RERUN.
  const TIME_RE = /^\s*(?:\[\d+\]\s*)?Time\s*=\s*([0-9.eE+-]+)s?\s*$/
  const timeIdx = []
  const timeVals = []
  const BANNER_RE = /Enabling floating point exception trapping|sigFpe\s*:\s*Enabling/
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const t = line.trim()
    const tm = TIME_RE.exec(line)
    if (tm) {
      timeIdx.push(i)
      const v = Number(tm[1])
      if (Number.isFinite(v)) timeVals.push(v)
    }
    // `--> FOAM FATAL IO ERROR` is the most common OpenFOAM failure (a missing
    // entry, a malformed dict) and it was excluded by the very guard that was
    // meant to skip the plain FATAL line.
    if (/^--> FOAM FATAL( IO)? ERROR/.test(t)) out.errors.push(t)
    else if (/^--> FOAM FATAL ERROR/.test(t)) out.errors.push(t)
    else if (/ERROR:/.test(line) && !/FOAM FATAL/.test(line)) out.errors.push(t)
    if (/Foam::error::printStack/.test(line)) out.errors.push('stack trace printed (see log head)')
    if (/^--> FOAM Warning/.test(t)) out.warnings.push(t)
    // "bounding box" is printed by every successful mesh run (Overall mesh /
    // domain / Refined mesh bounding box), so matching it called a clean snappy
    // run diverged. Real divergence shows up as the epsilon explosion.
    // The sigFpe banner is printed by every run at startup, not a signal.
    if (!BANNER_RE.test(line) && /bounding epsilon|negative.*determinant|face not found|sigFpe|Foam::sigFpe|bounding .*min: -?[1-9]e\+?\d{2,}/.test(line)) out.diverged = true
    const ex = /ExecutionTime\s*=\s*([0-9.eE+-]+)\s*s/.exec(line)
    if (ex) { out.execSeconds = Number(ex[1]); out.execSeries.push(Number(ex[1])) }
    const cl = /ClockTime\s*=\s*([0-9.eE+-]+)\s*s/.exec(line)
    if (cl) out.clockSeconds = Number(cl[1])
  }
  const final = /^\s*End\s*$/m.test(text)
  out.finished = final
  out.times = [...new Set(timeVals)]
  out.iterations = timeVals.length ? String(timeVals[timeVals.length - 1]) : null
  // residual floor: the WORST initial residual of the last COMPLETE time step,
  // not the last field printed (k often converges to 1e-09 while U is still at
  // 0.5) and not the whole log (which reports the startup transient).
  let start
  let end
  if (final && timeIdx.length) {
    start = timeIdx[timeIdx.length - 1]
    end = lines.length
  } else if (timeIdx.length >= 2) {
    start = timeIdx[timeIdx.length - 2]
    end = timeIdx[timeIdx.length - 1]
  } else {
    start = timeIdx.length ? timeIdx[0] : 0
    end = lines.length
  }
  const tail = lines.slice(start, end)
  // Keep the field name: a reacting case prints one residual per species, and the
  // worst of them is dominated by a species whose value starts at a few ppm (CO2
  // at ignition goes 0.27 -> 1e-4), which says nothing about convergence of U, p
  // or h. `residualFloor` is therefore taken over the solution fields, and the
  // species floor is reported separately instead of driving the verdict.
  const lastByField = new Map()
  for (const l of tail) {
    const m = /Solving for ([A-Za-z_][A-Za-z0-9_]*), Initial residual = ([\d.eE+-]+)/.exec(l)
    if (!m) continue
    const n = Number(m[2])
    if (!Number.isFinite(n)) continue
    // keep the printed token, not Number()'s decimal expansion: the report
    // should read like the log (5.92713e-05, not 0.0000592713)
    lastByField.set(m[1], { tok: m[2], n, field: m[1] })
  }
  if (lastByField.size) {
    const all = [...lastByField.values()]
    const core = all.filter((r) => !isSpeciesField(r.field))
    const species = all.filter((r) => isSpeciesField(r.field))
    const worstOf = (list) => (list.length ? list.reduce((a, b) => (b.n > a.n ? b : a)) : null)
    const worstAll = worstOf(all)
    const worstCore = worstOf(core)
    const worstSpecies = worstOf(species)
    out.residualFloorAll = worstAll.tok
    out.worstFieldAll = worstAll.field
    // the verdict uses the solution fields; a purely-species log falls back
    out.residualFloor = (worstCore || worstAll).tok
    out.worstField = (worstCore || worstAll).field
    if (worstCore) out.residualFloorCore = worstCore.tok
    if (worstSpecies) {
      out.residualFloorSpecies = worstSpecies.tok
      out.worstSpeciesField = worstSpecies.field
    }
    out.lastResiduals = all.map((r) => ({ field: r.field, value: r.tok, species: isSpeciesField(r.field) }))
  }
  return out
}



// =====================================================================
// polyMesh/boundary editing (patch types)
// =====================================================================

/**
 * Locate every patch block in a polyMesh/boundary text: the name line, then a
 * line holding the opening brace, then the body. Comments and the leading count
 * list are ignored because a name is only a patch when a brace follows it.
 */
export function patchBlockRanges(text) {
  const lines = String(text).split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const name = /^\s*([A-Za-z0-9_.:+"'()-]+)\s*$/.exec(lines[i])
    if (!name || name[1] === 'FoamFile') continue
    let j = i + 1
    while (j < lines.length && !/^\s*\{/.test(lines[j]) && !/^\s*[A-Za-z0-9_.:+"'()-]+\s*$/.test(lines[j])) j++
    if (j >= lines.length || !/^\s*\{/.test(lines[j])) continue
    let depth = 0
    let k = j
    for (; k < lines.length; k++) {
      depth += (lines[k].match(/\{/g) || []).length
      depth -= (lines[k].match(/\}/g) || []).length
      if (depth === 0 && /\}/.test(lines[k])) break
    }
    out.push({ name: name[1], nameLine: i, bodyStart: j, bodyEnd: Math.min(k, lines.length - 1) })
    i = k
  }
  return { lines, patches: out }
}

/**
 * Set `type <type>;` inside the named patch blocks. Everything else in the file —
 * indentation, nFaces, startFace, inGroups, comments — is left byte-identical.
 */
export function setPatchTypes(text, names, type) {
  const { lines, patches } = patchBlockRanges(text)
  const byName = new Map(patches.map((p) => [p.name, p]))
  const changed = []
  const unchanged = []
  const missing = []
  for (const name of names) {
    const p = byName.get(name)
    if (!p) {
      missing.push(name)
      continue
    }
    const before = typeOfPatchBlock(lines, p)
    if (before === type) {
      unchanged.push(name)
      continue
    }
    let replaced = false
    for (let i = p.bodyStart; i <= p.bodyEnd; i++) {
      const m = /^(\s*)type\s+([^;]+);(.*)$/.exec(lines[i])
      if (m) {
        lines[i] = `${m[1]}type            ${type};${m[3]}`
        replaced = true
        break
      }
    }
    if (!replaced) {
      // No type line at all: insert one directly after the opening brace.
      lines.splice(p.bodyStart + 1, 0, `        type            ${type};`)
    }
    changed.push({ patch: name, from: before, to: type })
  }
  return { ok: missing.length === 0, text: lines.join('\n'), changed, unchanged, missing }
}

function typeOfPatchBlock(lines, p) {
  for (let i = p.bodyStart; i <= p.bodyEnd; i++) {
    const m = /^\s*type\s+([^;]+);/.exec(lines[i])
    if (m) return m[1].trim()
  }
  return null
}

/**
 * Radiation: the two things that make it silently absent, and the two that make
 * it fail at start-up.
 *
 * The model object is created by the `radiation` entry of `constant/fvModels`
 * (org-14 `src/radiationModels/fvModels/radiation/radiation.C:64` looks the
 * thermo up and constructs `radiationModel`), not by anything in the dictionary
 * itself — so a `radiationProperties` alone solves nothing, silently. The
 * flavours disagree on what a missing dictionary means: org-14 opens it with
 * `MUST_READ` (`radiationModelNew.C:40-51`) and stops, while com reports
 * "Radiation model not active: radiationProperties not found" and runs with
 * radiation off. `fvDOM` reads its view angles with `lookup<label>`
 * (`fvDOM.C:290-291`), so a missing `nPhi`/`nTheta` is fatal during
 * construction. And the boundary conditions are not interchangeable:
 * `specularRadiation` is registered in com only, while `MarshakRadiation*` is a
 * boundary for `G` (the P1 incident radiation), not for `IDefault`.
 */
export function checkRadiation(caseDir, region = '', skip = () => {}) {
  const out = []
  const where = region ? `constant/${region}/radiationProperties` : 'constant/radiationProperties'
  const fvModelsWhere = region ? `constant/${region}/fvModels` : 'constant/fvModels'
  const rp = readCaseDict(caseDir, 'constant/radiationProperties', region)
  const models = readCaseDict(caseDir, 'constant/fvModels', region)
  const entry = models && models.radiation && typeof models.radiation === 'object' ? models.radiation : null
  if (!rp && !entry) return out
  // Which flavour this case is written for decides whether a missing dictionary
  // stops the solver or merely switches radiation off.
  const orgThermo = existsSync(join(caseDir, regionPath(caseDir, 'constant/physicalProperties', region)))
  const comThermo = existsSync(join(caseDir, regionPath(caseDir, 'constant/thermophysicalProperties', region)))
  const flavour = orgThermo && !comThermo ? 'org' : comThermo && !orgThermo ? 'com' : ''
  if (!rp) {
    out.push(
      F(
        'radiation-properties-missing',
        flavour === 'org' ? 'error' : 'warn',
        `the radiation fvModel has no ${where}`,
        `\`${fvModelsWhere}\` instantiates the radiation model, but ${where} does not exist. ` +
          (flavour === 'org'
            ? 'OpenFOAM.org opens that dictionary with MUST_READ (radiationModelNew.C:40-51), so the run stops with a FOAM FATAL IO ERROR before the first time step.'
            : 'com reports "Radiation model not active: radiationProperties not found" and continues with radiation silently off.'),
        `Create ${where} with \`radiationModel …;\` plus its coefficient block and the absorption/emission model (see the openfoam-radiation skill).`,
      ),
    )
    return out
  }
  const model = String(rp.radiationModel ?? '').trim()
  if (/^noRadiation$/i.test(model)) return out
  if (!entry) {
    out.push(
      F(
        'radiation-not-solved',
        'warn',
        `${where} selects ${model || 'a radiation model'} but no radiation fvModel instantiates it`,
        'The dictionary is only a coefficient table: the model object is created by the `radiation` entry of `constant/fvModels`. Without it the case runs to the end with no radiation at all and no log line says so — the incident field stays at its initial value.',
        'Add `radiation { type radiation; libs ("libradiationModels.so"); }` to `constant/[<region>/]fvModels`.',
      ),
    )
  }
  if (/^fvdom$/i.test(model)) {
    const coeffs = rp.fvDOM && typeof rp.fvDOM === 'object' ? rp.fvDOM : rp.fvDOMCoeffs
    const missing = ['nPhi', 'nTheta'].filter((k) => !coeffs || coeffs[k] == null)
    if (missing.length) {
      out.push(
        F(
          'radiation-fvdom-angles-missing',
          'error',
          `fvDOM without ${missing.join('/')}`,
          `fvDOM reads its view angles with lookup<label>("nPhi")/("nTheta") (fvDOM.C:290-291), so ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} mandatory — a missing key is a fatal error while the model is constructed, before the first time step.`,
          'Add the angle block: `fvDOM { nPhi 4; nTheta 0; tolerance 1e-2; maxIter 4; }` (nTheta 0 is the 2D case).',
        ),
      )
    }
  }
  // Boundary conditions, read from the field the model solves.
  const fields = /^p1$/i.test(model) ? ['G', 'IDefault'] : ['IDefault']
  let seen = 0
  for (const field of fields) {
    const dict = readCaseDict(caseDir, `0/${region}/${field}`, region)
    if (!dict || typeof dict !== 'object' || !dict.boundaryField || typeof dict.boundaryField !== 'object') continue
    seen += 1
    for (const patch of Object.keys(dict.boundaryField)) {
      if (patch.startsWith('#')) continue
      const bcType = String(dict.boundaryField[patch]?.type || '')
      if (!bcType) continue
      if (/^specularRadiation$/i.test(bcType) && flavour !== 'com') {
        // A case may carry the boundary in its own library: this repository's
        // libradiationModels.so exports no specular symbol, but a case with
        // `libspecularRadiation.so` in controlDict `libs` provides it, and only
        // the loader knows. Warn, do not refuse — and say so quietly when the
        // case already loads its own libraries.
        const own = caseLibNames(caseDir)
        out.push(
          F(
            'radiation-bc-not-in-this-flavour',
            own.length ? 'info' : 'warn',
            `${field}: specularRadiation on ${patch} exists in com, not in OpenFOAM.org`,
            '`specularRadiation` is registered under the com tree (src/thermophysicalModels/radiation/derivedFvPatchFields) and the org-14 libradiationModels.so exports no such symbol, so the field stops with an unknown patch field type. Ignore this when the case supplies the boundary itself — a library in the `libs` entry of `system/controlDict` registers it and only the loader knows which types it adds.',
            'Use `greyDiffusiveRadiation` on that wall (same emissivity entry), or run the case on the com distribution.',
          ),
        )
      } else if (/^MarshakRadiation/i.test(bcType) && /^fvdom$/i.test(model)) {
        out.push(
          F(
            'radiation-bc-not-in-this-flavour',
            'error',
            `${field}: ${bcType} on ${patch} belongs to P1, not to fvDOM`,
            '`MarshakRadiation` prescribes the incident radiation `G` of the P1 model as a mixed condition with 4·emissivity·σ·T⁴. With fvDOM the solved field is the directional intensity `IDefault`, so this boundary describes the wrong quantity.',
            'With fvDOM use `greyDiffusiveRadiation` on walls; with P1 keep `MarshakRadiation` and solve for `G`.',
          ),
        )
      }
    }
  }
  if (!seen) skip('radiation-bc-not-in-this-flavour', `no ${fields.join('/')} field in 0/${region ? `${region}/` : ''} to read boundary conditions from`)
  return out
}
