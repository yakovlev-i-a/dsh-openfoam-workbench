// `binDir` installs an EXE where FOAM_USER_APPBIN is read-only, and the built
// absolute path must be trusted by openfoam_run even though the directory is not
// on PATH. The validation cases fail before wmake; the build case is skipped when
// no OpenFOAM installation or compiler is available.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, setSessionCwd} from '../lib/runtime.js'
import { discoverFoamRoots } from '../lib/discover.js'
import { builtExeNames, commandAllowed } from '../lib/of-case.js'
import buildTools from '../lib/tools/build.js'
import runTools from '../lib/tools/run.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function moduleAt(root, { lib = false } = {}) {
  const mod = join(root, 'mod')
  mkdirSync(join(mod, 'Make'), { recursive: true })
  writeFileSync(join(mod, 'Make', 'files'), `main.C\n\n${lib ? 'LIB = $(FOAM_USER_LIBBIN)/libdshProbe' : 'EXE = $(FOAM_USER_APPBIN)/dshProbe'}\n`)
  writeFileSync(join(mod, 'Make', 'options'), '')
  writeFileSync(join(mod, 'main.C'), '#include <cstdio>\nint main() { std::printf("probe ok\\n"); return 0; }\n')
  return mod
}

const buildTool = (cfg) => buildTools({ cfg }).find((t) => t.name === 'openfoam_solver_build')

function foamCfg() {
  const { foamRoots } = discoverFoamRoots()
  const key = Object.keys(foamRoots).find((k) => k.startsWith('org')) || Object.keys(foamRoots)[0]
  return key ? { ...DEFAULTS, foamRoots, defaultDistribution: key } : null
}

test('binDir and libbin are checked against the target kind and each other', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-bindir-'))
  try {
    const fakeFoam = join(root, 'foam')
    mkdirSync(join(fakeFoam, 'etc'), { recursive: true })
    writeFileSync(join(fakeFoam, 'etc', 'bashrc'), '')
    const cfg = { ...DEFAULTS, foamRoot: fakeFoam }
    const exe = moduleAt(join(root, 'exe'), { lib: false })
    const lib = moduleAt(join(root, 'lib'), { lib: true })

    let r = await buildTool(cfg).execute({ modulePath: exe, binDir: 'relative/bin' }, {})
    assert.equal(r.ok, false)
    assert.match(r.error, /binDir must be an absolute directory/)

    r = await buildTool(cfg).execute({ modulePath: exe, libbin: join(root, 'libs') }, {})
    assert.equal(r.ok, false)
    assert.match(r.error, /libbin is for a library/)

    r = await buildTool(cfg).execute({ modulePath: lib, binDir: join(root, 'bin') }, {})
    assert.equal(r.ok, false)
    assert.match(r.error, /binDir is for an executable/)

    r = await buildTool(cfg).execute({ modulePath: exe, binDir: join(root, 'bin1'), env: { FOAM_USER_APPBIN: join(root, 'bin2') } }, {})
    assert.equal(r.ok, false)
    assert.match(r.error, /different install targets/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a binDir build installs the EXE, smoke-tests it and trusts the path', async (t) => {
  const cfg = foamCfg()
  if (!cfg) return t.skip('no OpenFOAM installation to build against')
  const root = mkdtempSync(join(tmpdir(), 'ofwb-binbuild-'))
  try {
    const mod = moduleAt(root)
    const binDir = join(root, 'bin')
    const out = await buildTool(cfg).execute({ modulePath: mod, binDir, jobs: 1, smoke: true }, {})
    assert.equal(out.ok, true, out.firstError || out.logTail)
    assert.equal(out.binDir, binDir)
    assert.equal(out.installed, true)
    assert.equal(out.binary, join(binDir, 'dshProbe'))
    assert.ok(existsSync(out.binary), 'the binary is in binDir')
    assert.ok(builtExeNames().includes(out.binary), 'the absolute path is trusted')
    assert.equal(commandAllowed(out.binary, [], [], builtExeNames()).ok, true)
    assert.equal(out.smoke.ok, true, out.smoke.logTail)
    assert.match(out.smoke.logTail, /probe ok/)

    const caseDir = join(root, 'case')
    mkdirSync(join(caseDir, 'system'), { recursive: true })
    writeFileSync(join(caseDir, 'system', 'controlDict'), 'application foamRun;\nendTime 1;\n')
    const run = runTools({ cfg, getJobs: () => null }).find((x) => x.name === 'openfoam_run')
    const r = await run.execute({ casePath: caseDir, command: out.binary }, {})
    assert.equal(r.ok, true, r.error || r.logTail)
    assert.match(r.logTail, /probe ok/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
