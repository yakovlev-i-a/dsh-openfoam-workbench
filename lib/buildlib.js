import { statSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { readText } from './runtime.js'

export function readMakeFiles(modulePath) {
  const text = readText(join(modulePath, 'Make/files')) || ''
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean)
  const isLib = /^\s*LIB\s*=/m.test(text)
  const sources = lines.filter((l) => /\.C$/.test(l) && !/^\s*(LIB|EXE)\s*=/.test(l))
  const mainSource = sources[0] || null
  const targetMatch = text.match(/^\s*(EXE|LIB)\s*=\s*(\S+)/m)
  return { text, isLib, mainSource, sources, target: targetMatch ? targetMatch[2] : null }
}

export function firstError(log) {
  const lines = String(log || '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (/(^|\s)(error|Error):|\bundefined reference\b|make: \*\*\*|Error \d+/.test(lines[i])) {
      return lines.slice(Math.max(0, i - 2), i + 2).join('\n')
    }
  }
  return null
}

/**
 * Inspect a module: a solver (EXE) or a run-time library (LIB).
 *
 * A library has no main loop and no createFields.H, so the solver-shaped checks
 * were three false conclusions on a real library repository ("no control header",
 * "mainSource = the first .C"). The mode is decided by `Make/files` (`LIB = …`),
 * and only then are loop/control questions asked at all.
 */
export function inspectSolverModule(modulePath) {
  const make = readMakeFiles(modulePath)
  const kind = make.isLib ? 'library' : 'solver'
  const sources = make.sources && make.sources.length ? make.sources : make.mainSource ? [make.mainSource] : []
  const texts = sources.map((rel) => ({ file: rel, code: readText(join(modulePath, rel)) || '' }))
  const code = texts.length === 1 ? texts[0].code : texts.map((t) => t.code).join('\n')
  const header = readText(join(modulePath, 'createFields.H')) || ''
  const fields = []
  const fre = /(volScalarField|volVectorField|volTensorField|volSymmTensorField|surfaceScalarField|surfaceVectorField)\s+(\w+)/g
  let m
  while ((m = fre.exec(header)) && fields.length < 60) fields.push({ name: m[2], type: m[1] })
  const includes = []
  const ire = /#include\s+"([^"]+)"/g
  while ((m = ire.exec(code)) && includes.length < 60) includes.push(m[1])
  const loop = kind === 'solver'
    ? ['UEqn', 'pEqn', 'rhoU', 'rhoE', 'simpleControl', 'pimpleControl', 'pisoControl', 'CorrectPhi', 'fvModels', 'fvConstraints', 'thermophysicalTransport'].filter((k) => code.includes(k))
    : []
  const risks = []
  if (!make.target) risks.push('Make/files has no EXE/LIB target')
  if (!sources.length) risks.push('Make/files lists no .C source')
  if (make.target && make.target.includes('$(FOAM_APPBIN)')) risks.push('target points at the system install; use $(FOAM_USER_APPBIN)')
  if (kind === 'solver' && code && !/simpleControl|pimpleControl|pisoControl/.test(code)) risks.push('no simple/pimple/piso control header detected')
  if (kind === 'library' && !make.target.includes('$(FOAM_USER_LIBBIN)') && !make.target.includes('libbin')) {
    risks.push('library target is not $(FOAM_USER_LIBBIN) — a build may write outside the workspace; pass libbin')
  }
  // A library registers its models through templates compiled in another unit:
  // a `NoRepository` file plus explicit instantiation is the shape to look for.
  const noRepository = texts.filter((t) => /NoRepository/.test(t.code)).map((t) => t.file)
  return {
    kind,
    make,
    mainSource: make.mainSource,
    sources: sources.map((rel) => ({ file: rel, lines: (readText(join(modulePath, rel)) || '').split('\n').length })),
    noRepository,
    fields,
    includes,
    loop,
    risks,
  }
}

/**
 * Post-build check for a library: there is no `-help` to run, so the file itself
 * is the evidence. A `.so` that does not exist, is empty, exports no symbols or
 * misses a dependency is a build that "succeeded" and cannot be loaded — which is
 * exactly how a library fails the first time a case tries to use it.
 */
export async function verifyLibraryFile(libPath, { run = null } = {}) {
  const out = { path: libPath, exists: false, bytes: 0, symbols: null, missingDeps: [] }
  try {
    const st = statSync(libPath)
    out.exists = st.isFile()
    out.bytes = st.size
  } catch {
    return { ok: false, ...out, problems: [`the library was not written: ${libPath}`] }
  }
  const problems = []
  if (!out.bytes) problems.push('the library is empty (0 bytes)')
  const call = run || ((argv) => {
    const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' })
    return { stdout: r.stdout || '', stderr: r.stderr || '' }
  })
  const invoke = async (argv) => (run ? await call(argv) : call(argv))
  try {
    const nm = await invoke(['nm', '-D', '--defined-only', libPath])
    const text = String(nm.stdout || '')
    out.symbols = text.split('\n').filter((l) => /\s[TDBRW]\s/.test(l)).length
    if (out.symbols === 0) problems.push('the library exports no dynamic symbols (nm -D --defined-only found none)')
  } catch {
    out.symbols = null
  }
  try {
    const ldd = await invoke(['ldd', libPath])
    const text = String(ldd.stdout || '') + String(ldd.stderr || '')
    out.missingDeps = text.split('\n').filter((l) => /not found/.test(l)).map((l) => l.trim())
    if (out.missingDeps.length) problems.push(`unresolved dependencies: ${out.missingDeps.join('; ')}`)
  } catch {
    out.missingDeps = []
  }
  return { ok: problems.length === 0, ...out, problems }
}
