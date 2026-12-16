// A run started by hand on a cluster/ssh is registered in the case-local
// registry so it appears in run_list/solver_status without pretending to be a
// locally observed process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { resetSessionCwd, setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function mount(session, legacy, extra = {}) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => session } : undefined),
  }, { ...cwdOf(legacy), enforceWorkspaceLayout: 'off', ...extra })
  return { tools, exec: { agent: { id: 'a' }, signal: undefined } }
}

function caseFixture(root) {
  const dir = join(root, 'cases/remote')
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), 'application foamRun;\nendTime 100;\n')
  return dir
}

test('openfoam_run_attach registers a remote run as unverified and run_list finds it outside the session workspace', async () => {
  const session = mkdtempSync(join(tmpdir(), 'ofw-attach-session-'))
  const legacy = mkdtempSync(join(tmpdir(), 'ofw-attach-legacy-'))
  try {
    const caseDir = caseFixture(session)
    const { tools, exec } = mount(session, legacy)
    const attach = tools.openfoam_run_attach
    const r = await attach.execute({
      casePath: caseDir,
      site: 'amd2',
      pid: 9999999,
      log: '/remote/amd2/log.run',
      command: 'mpirun -np 8 foamMultiRun -parallel',
      remoteCasePath: '/remote/amd2/lc-cht',
    }, exec)
    assert.equal(r.ok, true, r.error)
    assert.equal(r.status, 'unverified')
    assert.equal(r.declaredStatus, 'running')
    assert.equal(r.verified, false)
    const registry = join(caseDir, '.openfoam-runs', r.runId + '.json')
    assert.ok(existsSync(registry))
    const rec = JSON.parse(readFileSync(registry, 'utf8'))
    assert.equal(rec.host, 'amd2')
    assert.equal(rec.site, 'amd2')
    assert.equal(rec.transport, 'ssh')
    assert.equal(rec.pid, 9999999)
    assert.equal(rec.remoteLog, '/remote/amd2/log.run')
    assert.equal(rec.remoteCasePath, '/remote/amd2/lc-cht')
    assert.equal(rec.verified, false)
    assert.equal(rec.status, 'running')

    const list = await tools.openfoam_run_list.execute({}, exec)
    assert.equal(list.ok, true)
    assert.equal(list.runningRanks, 0, 'a remote run must not consume local ranks')
    const row = list.runs.find((x) => x.runId === r.runId)
    assert.ok(row, 'run_list must find the attached run via the session workspace')
    assert.equal(row.status, 'unverified')
    assert.equal(row.declaredStatus, 'running')
    assert.equal(row.remote, true)
    assert.equal(row.site, 'amd2')
    assert.equal(row.pid, 9999999)
    assert.deepEqual(list.unverifiedRuns, [r.runId])

    const status = await tools.openfoam_solver_status.execute({ run_id: r.runId }, exec)
    assert.equal(status.ok, true)
    assert.equal(status.status, 'unverified')
    assert.equal(status.declaredStatus, 'running')
    assert.equal(status.verified, false)
    assert.equal(status.site, 'amd2')
    assert.equal(status.pid, 9999999)
    assert.equal(status.logState, undefined, 'a remote PID must not be checked locally')

    const only = await tools.openfoam_run_list.execute({ status: 'unverified' }, exec)
    assert.ok(only.runs.some((x) => x.runId === r.runId))
    const running = await tools.openfoam_run_list.execute({ status: 'running' }, exec)
    assert.equal(running.runs.some((x) => x.runId === r.runId), false)
    const filtered = await tools.openfoam_run_list.execute({ site: 'amd2' }, exec)
    assert.ok(filtered.runs.some((x) => x.runId === r.runId))

    const stop = await tools.openfoam_solver_stop.execute({ run_id: r.runId }, exec)
    assert.equal(stop.ok, false)
    assert.match(stop.error, /local stop cannot signal/)
    // run_watch on a remote record polls the host; without the host in
    // remoteHosts the probe refuses before any ssh call.
    const watch = await tools.openfoam_run_watch.execute({ run_id: r.runId }, exec)
    assert.equal(watch.ok, false)
    assert.match(watch.error, /not in remoteHosts/)
  } finally {
    resetSessionCwd()
    rmSync(session, { recursive: true, force: true })
    rmSync(legacy, { recursive: true, force: true })
  }
})

test('openfoam_run_attach needs a site and a pid or pgid', async () => {
  const session = mkdtempSync(join(tmpdir(), 'ofw-attach-validate-'))
  const legacy = mkdtempSync(join(tmpdir(), 'ofw-attach-validate-legacy-'))
  try {
    const caseDir = caseFixture(session)
    const { tools, exec } = mount(session, legacy)
    const noSite = await tools.openfoam_run_attach.execute({ casePath: caseDir, pid: 123 }, exec)
    assert.equal(noSite.ok, false)
    const noPid = await tools.openfoam_run_attach.execute({ casePath: caseDir, site: 't6' }, exec)
    assert.equal(noPid.ok, false)
  } finally {
    resetSessionCwd()
    rmSync(session, { recursive: true, force: true })
    rmSync(legacy, { recursive: true, force: true })
  }
})

test('openfoam_run_attach tells the caller whether the host can be probed', async () => {
  const session = mkdtempSync(join(tmpdir(), 'ofw-attach-hosts-'))
  const legacy = mkdtempSync(join(tmpdir(), 'ofw-attach-hosts-legacy-'))
  try {
    const caseDir = caseFixture(session)
    const empty = mount(session, legacy)
    const r1 = await empty.tools.openfoam_run_attach.execute({
      casePath: caseDir, site: 't6', host: 't6', pid: 11, log: '/remote/log',
    }, empty.exec)
    assert.equal(r1.ok, true, r1.error)
    assert.equal(r1.probeAllowed, false)
    assert.match(r1.warning, /not in remoteHosts/)
    assert.match(r1.warning, /the list is empty/)
    assert.match(r1.note, /stays declared/)

    const listed = mount(session, legacy, { remoteHosts: ['t6'] })
    const r2 = await listed.tools.openfoam_run_attach.execute({
      casePath: caseDir, site: 't6', host: 't6', pid: 12, log: '/remote/log',
    }, listed.exec)
    assert.equal(r2.ok, true, r2.error)
    assert.equal(r2.probeAllowed, true)
    assert.equal(r2.warning, undefined)

    const other = mount(session, legacy, { remoteHosts: ['amd2'] })
    const r3 = await other.tools.openfoam_run_attach.execute({
      casePath: caseDir, site: 't6', host: 't6', pid: 13, log: '/remote/log',
    }, other.exec)
    assert.equal(r3.probeAllowed, false)
    assert.match(r3.warning, /allowed now: amd2/)
  } finally {
    resetSessionCwd()
    rmSync(session, { recursive: true, force: true })
    rmSync(legacy, { recursive: true, force: true })
  }
})
