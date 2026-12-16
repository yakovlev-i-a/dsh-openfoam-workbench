// Reading your own sources: the install-scoped default could not answer a single
// question about a library you are developing, and read tools that accept any
// absolute path are a file-exfiltration surface. The scope is therefore explicit
// ("install" | "workspace" | a path inside a configured root) and enforced.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../lib/index.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function harness(roots, foamRoot = '/opt/openfoam14') {
  const tools = {}
  // The workspace scope is the session directory: the first root stands in for it.
  if (roots && roots.length) setSessionCwd(roots[0])
  apply(
    { systemPrompt: { section() {} }, skills: { register() {} }, tools: { register: (t) => (tools[t.name] = t) }, get: () => undefined, on: () => {} },
    { foamRoots: { org: foamRoot }, defaultDistribution: 'org' },
  )
  return (name, args) => tools[name].execute(args, {})
}

// A stand-in installation: the default scope must be testable on a machine that
// has no OpenFOAM (the CI runner does not), so the test builds its own tree.
function fakeInstall() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-install-'))
  mkdirSync(join(root, 'applications', 'modules', 'multi'), { recursive: true })
  mkdirSync(join(root, 'src', 'OpenFOAM'), { recursive: true })
  writeFileSync(join(root, 'applications', 'modules', 'multi', 'setRDeltaT.C'), '// rDeltaT\nconst dictionary& pimpleDict = pimple.dict();\n')
  writeFileSync(join(root, 'src', 'OpenFOAM', 'Time.C'), '// time\n')
  return root
}

function libraryRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-scope-'))
  const mod = join(root, 'myTransport')
  for (const d of ['Make', 'myTransport']) mkdirSync(join(mod, d), { recursive: true })
  writeFileSync(join(mod, 'Make', 'files'), 'myTransport/myTransport.C\nmyTransport/thermos.C\n\nLIB = $(FOAM_USER_LIBBIN)/libmyTransport\n')
  writeFileSync(join(mod, 'Make', 'options'), 'EXE_INC = -I$(LIB_SRC)/finiteVolume/lnInclude\n')
  writeFileSync(join(mod, 'myTransport', 'myTransport.C'), '#include "myTransport.H"\n#include "NoRepository"\n')
  writeFileSync(join(mod, 'myTransport', 'thermos.C'), '// thermos\n')
  return { root, mod }
}

test('read_source reads the workspace with root="workspace" and still reads the install by default', async () => {
  const { root, mod } = libraryRepo()
  const install = fakeInstall()
  const ex = harness([root], install)
  const ws = await ex('openfoam_read_source', { path: 'myTransport/Make/files', root: 'workspace', end_line: 2 })
  assert.equal(ws.ok, true, ws.error)
  assert.equal(ws.scope, 'workspace')
  assert.match(ws.text, /myTransport\.C/)
  assert.equal(ws.path, join(mod, 'Make', 'files'))
  const inst = await ex('openfoam_read_source', { path: 'applications/modules/multi/setRDeltaT.C', end_line: 2 })
  assert.equal(inst.ok, true, inst.error)
  assert.equal(inst.scope, 'install')
  assert.equal(inst.path, join(install, 'applications', 'modules', 'multi', 'setRDeltaT.C'))
})

test('a path outside the configured roots is refused, whatever the scope says', async () => {
  const { root } = libraryRepo()
  const ex = harness([root])
  const outside = await ex('openfoam_read_source', { path: '/etc/passwd', root: 'workspace' })
  assert.equal(outside.ok, false)
  assert.match(outside.error, /outside the workspace roots/)
  const sneaky = await ex('openfoam_read_source', { path: '/etc/passwd' })
  assert.equal(sneaky.ok, false)
  assert.match(sneaky.error, /outside allowed source roots/)
  const bad = await ex('openfoam_read_source', { path: 'x', root: 'does-not-exist' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /must be "install", "workspace" or a path inside a configured root/)
})

test('source_search and find_source search the workspace', async () => {
  const { root, mod } = libraryRepo()
  const ex = harness([root])
  const found = await ex('openfoam_source_search', { query: 'NoRepository', root: 'workspace' })
  assert.equal(found.ok, true, found.error)
  assert.equal(found.count, 1)
  assert.equal(found.hits[0].file, join(mod, 'myTransport', 'myTransport.C'))
  const dirs = await ex('openfoam_find_source', { query: 'mytransport', kind: 'solver', root: 'workspace' })
  assert.equal(dirs.ok, true, dirs.error)
  assert.deepEqual(dirs.candidates.map((c) => c.path), [mod])
  const none = await ex('openfoam_find_source', { query: 'settled', kind: 'source', root: 'workspace' })
  assert.equal(none.count, 0)
})

test('solver_inspect reports a library as a library, without solver-shaped risks', async () => {
  const { mod } = libraryRepo()
  const ex = harness([mod])
  const r = await ex('openfoam_solver_inspect', { modulePath: mod })
  assert.equal(r.ok, true, r.error)
  assert.equal(r.kind, 'library')
  assert.deepEqual(r.loop, [])
  assert.deepEqual(r.risks, [])
  assert.deepEqual(r.sources.map((s) => s.file).sort(), ['myTransport/myTransport.C', 'myTransport/thermos.C'])
  assert.deepEqual(r.noRepository, ['myTransport/myTransport.C'])
  assert.equal(r.make.isLib, true)
})

test('solver_inspect keeps its solver checks for an EXE module', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-scope-exe-'))
  mkdirSync(join(root, 'Make'), { recursive: true })
  writeFileSync(join(root, 'Make', 'files'), 'solver.C\n\nEXE = $(FOAM_USER_APPBIN)/mySolver\n')
  writeFileSync(join(root, 'solver.C'), '#include "fvCFD.H"\npimpleControl pimple(mesh);\n')
  const ex = harness([root])
  const r = await ex('openfoam_solver_inspect', { modulePath: root })
  assert.equal(r.kind, 'solver')
  assert.ok(r.loop.includes('pimpleControl'))
  assert.deepEqual(r.risks, [])
})

test('verifyLibraryFile refuses a library that cannot be loaded', async () => {
  const { verifyLibraryFile } = await import('../lib/buildlib.js')
  const { writeFileSync: wf } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'ofw-lib-'))
  const missing = await verifyLibraryFile(join(dir, 'libnothing.so'))
  assert.equal(missing.ok, false)
  assert.match(missing.problems[0], /was not written/)

  const empty = join(dir, 'libempty.so')
  wf(empty, '')
  const r0 = await verifyLibraryFile(empty, { run: async () => ({ stdout: '' }) })
  assert.equal(r0.ok, false)
  assert.ok(r0.problems.some((p) => /empty/.test(p)))

  const real = join(dir, 'libours.so')
  wf(real, 'x'.repeat(64))
  const good = await verifyLibraryFile(real, {
    run: async (argv) => (argv[0] === 'nm' ? { stdout: '0000 T _ZN4Foam3FooC1Ev\n0000 W _ZN4Foam3FooD1Ev\n' } : { stdout: '\tlinux-vdso.so.1\n\tlibOpenFOAM.so => /opt/openfoam14/lib/libOpenFOAM.so\n' }),
  })
  assert.equal(good.ok, true, good.problems.join('; '))
  assert.equal(good.symbols, 2)

  const broken = await verifyLibraryFile(real, {
    run: async (argv) => (argv[0] === 'nm' ? { stdout: '' } : { stdout: '\tlibOpenFOAM.so => not found\n' }),
  })
  assert.equal(broken.ok, false)
  assert.ok(broken.problems.some((p) => /no dynamic symbols/.test(p)))
  assert.ok(broken.problems.some((p) => /unresolved dependencies/.test(p)))
})

test('read_source names the other scope when the path exists there', async () => {
  const { root } = libraryRepo()
  const install = fakeInstall()
  const ex = harness([root], install)
  // A workspace file read with the default (install) scope.
  const wrong = await ex('openfoam_read_source', { path: 'myTransport/Make/files' })
  assert.equal(wrong.ok, false)
  assert.deepEqual(wrong.foundIn, { scope: 'workspace', path: join(root, 'myTransport', 'Make', 'files') })
  assert.match(wrong.hint, /root="workspace"/)
  // An install file read with root="workspace".
  const wrong2 = await ex('openfoam_read_source', { path: 'applications/modules/multi/setRDeltaT.C', root: 'workspace' })
  assert.equal(wrong2.ok, false)
  assert.equal(wrong2.foundIn.scope, 'install')
  assert.match(wrong2.hint, /root="install"/)
})
