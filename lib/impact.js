import { existsSync } from 'node:fs'
import { join } from 'node:path'

// Impact of a dictionary change, judged by the semantics of the entry — not by
// the file it lives in. `0/U`, `0/Yi`, `fvSchemes` and `deltaT` can produce a
// perfectly converged, syntactically valid and physically wrong run, so they
// are never "safe"; output/organisation keys in controlDict are.
//
//   low      : output and run organisation (writeInterval, writeFormat, ...)
//   high     : anything that can change the physics or the numerics
//   critical : can execute code or load a library that is not part of the install
//
// `functions` and `libs` are where code execution lives, but a plain function
// object (`fieldMinMax` with `libs ("libfieldFunctionObjects.so")`) is data. The
// caller passes `codeSurface` — the reasons the written text is a code surface
// (a `#codeStream`/`#include` directive, a library that does not resolve in the
// installed OpenFOAM) — and `libsChecked` (true when the install was probed).
// With no options `functions`/`libs` stay critical, conservatively.
const LOW_CONTROL_ENTRIES = new Set([
  'writeInterval', 'writeControl', 'writeFormat', 'writePrecision', 'writeCompression',
  'timeFormat', 'timePrecision',
])

const CRITICAL_CONTROL_ENTRIES = new Set(['libs', 'functions'])

/** Base dictionary name, ignoring region prefixes and the system/ prefix. */
function dictBaseName(file) {
  const rel = String(file || '').replace(/^system\//, '')
  return rel.split('/').pop()
}

/**
 * @param {object} [options]
 * @param {string[]} [options.codeSurface] reasons the written text is a code surface
 * @param {boolean} [options.libsChecked] true when the installed libraries were probed
 * @returns {'low'|'high'|'critical'} — the conservative default is 'high'.
 */
export function classifyImpact(file, entry, value, { codeSurface = [], libsChecked = false } = {}) {
  if (Array.isArray(codeSurface) && codeSurface.length) return 'critical'
  const base = dictBaseName(file)
  const name = String(entry || '').trim()
  if (base === 'controlDict') {
    // `functions` and `libs` are where a code surface lives; they are critical
    // unless the caller has checked the written text and found no code surface.
    if (CRITICAL_CONTROL_ENTRIES.has(name.split('/')[0])) return libsChecked ? 'high' : 'critical'
    // purgeWrite > 0 deletes older time directories: losing a long run's history
    // is not an organisational change, so the *value* decides the impact.
    if (name === 'purgeWrite') {
      // Only a literal zero is harmless; '-1', 'abc' and an empty value all let
      // OpenFOAM write purging behaviour we cannot reason about, so they are high.
      const raw = String(value ?? '').trim()
      return /^0+(\.0*)?$/.test(raw) ? 'low' : 'high'
    }
    if (LOW_CONTROL_ENTRIES.has(name)) return 'low'
    return 'high'
  }
  // fvSchemes, fvSolution, constant/*, 0/* (boundary and initial conditions),
  // blockMeshDict, and anything unknown: capable of changing the physics.
  return 'high'
}

/** What to do with a change: apply, show a preview, or require approval. */
export function decideAction({ impact, writeMode = 'impact', applyRequested = false, dryRun = false }) {
  if (dryRun) return 'preview'
  if (impact === 'critical') return 'approval'
  if (applyRequested) return 'apply'
  if (writeMode === 'preview') return 'preview'
  if (writeMode === 'apply') return 'apply'
  // writeMode === 'impact' (default)
  return impact === 'low' ? 'apply' : 'preview'
}

/** `libs (...)` entries in a written text: the names, quotes stripped. */
export function libNamesIn(text) {
  const names = []
  for (const m of String(text || '').matchAll(/\blibs\s*\(([^)]*)\)/g)) {
    for (const tok of m[1].split(/\s+/)) {
      const n = tok.replace(/^["']+|["']+$/g, '').trim()
      if (n) names.push(n)
    }
  }
  return names
}

/** Filenames a `libs (...)` name can stand for (`libX.so` and `X` are both legal). */
function libFileCandidates(name) {
  return /\.(so|dylib)$/i.test(name) ? [name] : [`lib${name}.so`, `${name}.so`, `lib${name}.dylib`, `${name}.dylib`]
}

/**
 * What a `functions`/`libs` write actually introduces. A library that resolves
 * among the installed ones is data; one that does not is a code surface. An
 * environment path (`$FOAM_USER_LIBBIN/libX.so`) cannot be checked and stays a
 * surface. `checked: false` — the installed libraries could not be probed, so
 * the caller keeps the entry critical conservatively.
 *
 * @param {string} text the written text (entry + value, or block path + body)
 * @param {{libDirs?: string[], searchDirs?: string[]}|null} libCtx where the run looks
 * @returns {{checked: boolean, names: string[], reasons: string[]}}
 */
export function libsSurface(text, libCtx) {
  const names = libNamesIn(text)
  if (!names.length) return { checked: true, names: [], reasons: [] }
  const dirs = libCtx ? [...(libCtx.libDirs || []), ...(libCtx.searchDirs || [])] : []
  if (!dirs.length) return { checked: false, names, reasons: [] }
  const env = names.filter((n) => n.includes('$'))
  const plain = names.filter((n) => !n.includes('$'))
  const unresolved = plain.filter((n) => !libFileCandidates(n).some((f) => dirs.some((d) => existsSync(join(d, f)))))
  return {
    checked: true,
    names,
    reasons: [
      ...unresolved.map((n) => `libs names "${n}", which is not in the installed OpenFOAM`),
      ...env.map((n) => `libs uses "${n}", an environment path this check cannot resolve`),
    ],
  }
}

/** One-line reason for an approval request: never a bare "(critical impact)". */
export function criticalWhy(codeSurface, what) {
  if (codeSurface.length) return codeSurface.join('; ')
  return `edits ${what} and the installed OpenFOAM libraries could not be resolved`
}
