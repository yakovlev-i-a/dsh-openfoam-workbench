// Reconstruct a decomposed run: org-14 reconstructPar rebuilds mesh and fields
// together, so the tool must accept time/latestTime, refuse a case that was never
// decomposed, and refuse an unknown time before launching anything.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, setSessionCwd} from '../lib/runtime.js'
import { discoverFoamRoots } from '../lib/discover.js'
import { commandAllowed } from '../lib/of-case.js'
import runTools from '../lib/tools/run.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function makeCase({ procTimes = ['0.1'], makeProcessor = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-recon-'))
  const caseDir = join(root, 'case')
  mkdirSync(join(caseDir, 'constant'), { recursive: true })
  if (makeProcessor) {
    mkdirSync(join(caseDir, 'processor0'), { recursive: true })
    for (const t of procTimes) mkdirSync(join(caseDir, 'processor0', t))
  }
  return caseDir
}

const cfg = { ...DEFAULTS }
const toolsOf = () => runTools({ cfg, getJobs: () => null })
const reconstruct = () => toolsOf().find((t) => t.name === 'openfoam_reconstruct')
const run = () => toolsOf().find((t) => t.name === 'openfoam_run')

function dict(text, name, cls = 'dictionary') {
  return `FoamFile\n{\n    format ascii;\n    class ${cls};\n    location "system";\n    object ${name};\n}\n${text}`
}

// A multi-region case has constant/<region>/polyMesh and, after decomposePar
// -allRegions, processorN/<time>/<region>. Empty directories are enough to reach
// reconstructPar; the fake mesh makes the call fail after the command is built.
function makeMultiCase({ regionSolvers = true, regionFirst = false, regions = ['fluid', 'solid'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ofwb-recon-mr-'))
  const caseDir = join(root, 'case')
  mkdirSync(join(caseDir, 'system'), { recursive: true })
  const rs = regionSolvers ? `regionSolvers\n{\n${regions.map((r) => `    ${r} ${r};`).join('\n')}\n}\n` : ''
  writeFileSync(join(caseDir, 'system', 'controlDict'), dict(`application foamMultiRun;\nstartFrom startTime;\nstartTime 0;\nendTime 1;\n${rs}`, 'controlDict'))
  writeFileSync(join(caseDir, 'system', 'decomposeParDict'), dict('numberOfSubdomains 2;\nmethod scotch;\n', 'decomposeParDict'))
  for (const r of regions) {
    mkdirSync(join(caseDir, 'constant', r, 'polyMesh'), { recursive: true })
    writeFileSync(join(caseDir, 'constant', r, 'polyMesh', 'boundary'), '')
  }
  for (const p of ['processor0', 'processor1']) {
    for (const r of regions) {
      const dir = regionFirst ? join(caseDir, p, r, '0.1', 'polyMesh') : join(caseDir, p, '0.1', r, 'polyMesh')
      mkdirSync(dir, { recursive: true })
    }
  }
  return caseDir
}

function foamCfg(want = null) {
  const { foamRoots } = discoverFoamRoots()
  const key = want
    ? Object.keys(foamRoots).find((k) => k.startsWith(want))
    : (Object.keys(foamRoots).find((k) => k.startsWith('org')) || Object.keys(foamRoots)[0])
  if (!key) return null
  return { ...DEFAULTS, foamRoots, defaultDistribution: key }
}

test('reconstruct refuses a case that was never decomposed', async () => {
  const dir = makeCase({ makeProcessor: false })
  const r = await reconstruct().execute({ casePath: dir, time: '0.1' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /not a decomposed case/)
  assert.match(r.hint, /decomposePar/)
})

test('reconstruct validates the time before touching the case', async () => {
  const dir = makeCase()
  let r = await reconstruct().execute({ casePath: dir, time: 'not-a-time' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /latest.*non-negative number/)
  r = await reconstruct().execute({ casePath: dir, time: '9.9' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /not present in processor0/)
  assert.deepEqual(r.available, ['0.1'])
  r = await reconstruct().execute({ casePath: dir, time: 'latest' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /bashrc|foamRoot/) // the failure is the missing OpenFOAM, not the request
})

test('reconstruct needs a written time step for latestTime', async () => {
  const dir = makeCase({ procTimes: [] })
  const r = await reconstruct().execute({ casePath: dir }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /no time directories under processor0/)
})

test('time is accepted for decomposePar and refused elsewhere', async () => {
  const dir = makeCase()
  const r = await run().execute({ casePath: dir, command: 'checkMesh', time: '0.1' }, {})
  assert.equal(r.ok, false)
  assert.match(r.error, /only applied to decomposePar/)
  assert.match(r.hint, /openfoam_reconstruct/)
  const bad = await run().execute({ casePath: dir, command: 'decomposePar', time: 'abc' }, {})
  assert.equal(bad.ok, false)
  assert.match(bad.error, /latest.*non-negative number/)
})

test('reconstructPar is whitelisted with the flags the tool builds', () => {
  for (const cmd of ['reconstructPar -latestTime', 'reconstructPar -time 0.05', 'reconstructPar -time 0.05 -noFields']) {
    assert.equal(commandAllowed(cmd).ok, true, cmd)
  }
  // The org-14 binary does not exist, but the whitelist is distribution-agnostic:
  // com builds ship reconstructParMesh and the plugin must not reject it.
  assert.equal(commandAllowed('reconstructParMesh -time 0.05').ok, true)
})

test('a multi-region case reconstructs with -allRegions, not region0 only', async (t) => {
  const c = foamCfg('org')
  if (!c) return t.skip('no OpenFOAM.org installation to build the command')
  const dir = makeMultiCase({ regionSolvers: true })
  const r = await runTools({ cfg: c, getJobs: () => null }).find((x) => x.name === 'openfoam_reconstruct').execute({ casePath: dir, time: '0.1' }, {})
  assert.equal(r.ok, false) // the mesh directories are deliberately empty
  assert.match(r.command, /-allRegions/)
  assert.deepEqual(r.regionNames, ['fluid', 'solid'])
  assert.ok(Array.isArray(r.commands) && r.commands.length === 1)
})

test('without a regionSolvers block every region is reconstructed by name', async (t) => {
  const c = foamCfg()
  if (!c) return t.skip('no OpenFOAM installation to build the command')
  const dir = makeMultiCase({ regionSolvers: false })
  const r = await runTools({ cfg: c, getJobs: () => null }).find((x) => x.name === 'openfoam_reconstruct').execute({ casePath: dir, time: '0.1' }, {})
  assert.equal(r.ok, false)
  assert.match(r.command, /-region fluid/)
  assert.doesNotMatch(r.command, /-allRegions/)
})

test('a region-first decomposed layout still finds its times', async () => {
  // .com writes processorN/<region>/<time>; the time must not be read as a region.
  const dir = makeMultiCase({ regionSolvers: false, regionFirst: true })
  const r = await reconstruct().execute({ casePath: dir, time: '0.1' }, {})
  assert.doesNotMatch(r.error, /no time directories/)
})
